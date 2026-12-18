"""Validate public tool inputs and explicitly map them to service arguments."""
from __future__ import annotations

import datetime as dt
import math
import re

from jsonschema import Draft202012Validator, validators

from ..integrations import orycron
from ..training.vdot import RACE_DISTANCES_M, parse_time
from .measurements import Measurements, ToolInputError
from .nutrition_tools import WRITES as NUTRITION_WRITES

EVENTS = {"short_record": "1k", "short_track": "1500", "classic_track": "mile", "long_track": "3k",
          "short_road": "5k", "mid_road": "10k", "long_road": "15k", "half": "half", "marathon": "marathon"}
EVENT_METERS = {event: RACE_DISTANCES_M[key] for event, key in EVENTS.items() if key in RACE_DISTANCES_M}
EVENT_METERS["short_record"] = 1000.0
EVENT_IDS = {key: event for event, key in EVENTS.items()}
GOALS = {key: EVENTS[key] for key in ("short_road", "mid_road", "half", "marathon")} | {"base": "base"}
ZONES = {zone: zone for zone in ("recovery", "easy", "long", "marathon", "half", "threshold", "interval", "repetition")}
ZONES.update(short_road="five_k", mid_road="ten_k")
ZONE_IDS = {value: key for key, value in ZONES.items()}

MEASURED_WRITES = {"update_athlete_profile", "create_workout", "add_race", "generate_plan", "add_extra_run", "change_strength"}
WRITES = MEASURED_WRITES | NUTRITION_WRITES | {"adapt_today_to_readiness", "not_feeling_100", "delete_workout", "move_workout",
                           "delete_race", "report_break", "reschedule_missed", "push_to_garmin"}
ToolValidator = validators.extend(Draft202012Validator, type_checker=Draft202012Validator.TYPE_CHECKER.redefine(
    "integer", lambda _, value: type(value) is int,
))


def requires_revision(name: str, args: dict) -> bool:
    return name in MEASURED_WRITES or (name == "calculate_vdot" and args.get("save") is True)


def add_contract_fields(tools: list[dict]) -> dict:
    validators = {}
    for tool in tools:
        name, schema = tool["name"], tool["input_schema"]
        schema["additionalProperties"] = False
        if name in MEASURED_WRITES | {"calculate_vdot"}:
            schema["properties"]["contract_revision"] = {"type": "string", "description": "Current revision from the athlete profile or snapshot"}
            if name in MEASURED_WRITES:
                schema.setdefault("required", []).append("contract_revision")
        validators[name] = ToolValidator(schema)
    return validators


def _safe_tree(value, depth: int = 0) -> bool:
    if depth > 24:
        return False
    if isinstance(value, dict):
        return all(_safe_tree(item, depth + 1) for item in value.values())
    if isinstance(value, list):
        return all(_safe_tree(item, depth + 1) for item in value)
    if type(value) in (int, float):
        return -1e12 < value < 1e12 and math.isfinite(value)
    return True


def _step(step: dict, units: Measurements) -> dict:
    step = dict(step)
    if not units.accepts(step.get("note", "")):
        raise ToolInputError(units.clarification())
    if step["kind"] == "repeat":
        if not {"repeat", "steps"} <= step.keys() or {"duration_type", "duration_value", "zone"} & step.keys():
            raise ToolInputError("A repeat needs a count and child steps only, with an optional note.")
        step["steps"] = [_step(child, units) for child in step["steps"]]
        return step
    if {"repeat", "steps"} & step.keys():
        raise ToolInputError("Only a repeat can contain a repeat count or child steps.")
    duration_type = step.get("duration_type", "open")
    value = step.get("duration_value", 0)
    if (duration_type == "open") != (value == 0) or (duration_type == "time" and value > 86400):
        raise ToolInputError("Timed and distance steps need a positive duration; open steps do not.")
    if duration_type == "distance":
        step["duration_value"] = value * units.scale
    if "zone" in step:
        step["zone"] = ZONES[step["zone"]]
    return step


def _race_distance(args: dict, units: Measurements, *, catalog: bool = False) -> float:
    options = {"distance", "event", "course_option"} & args.keys()
    if len(options) != 1:
        raise ToolInputError("Specify exactly one configured distance, event ID or catalog option.")
    if "event" in options:
        return EVENT_METERS[args.pop("event")]
    if "distance" in options:
        return args.pop("distance") * units.scale
    if not catalog or not re.fullmatch(r"orycron:\d+", args.get("external_id", "")):
        raise ToolInputError("Select a course option from an event in the race calendar.")
    distances = orycron.event(args["external_id"], exact_distances=True)["distances_km"]
    index = args.pop("course_option") - 1
    if index >= len(distances):
        raise ToolInputError("The catalog option is unavailable; look up the event again.")
    return distances[index] * 1000


def prepare_args(validators: dict, name: str, args: dict, units: Measurements) -> dict:
    if name not in validators:
        raise ToolInputError("Unknown tool.")
    if not isinstance(args, dict) or not _safe_tree(args):
        raise ToolInputError("Invalid tool arguments.")
    if requires_revision(name, args) and args.get("contract_revision") != units.revision:
        raise ToolInputError("Read the latest athlete profile and reconfirm distances before writing.")
    if not validators[name].is_valid(args):
        raise ToolInputError("Invalid tool arguments; use the advertised fields and configured units.")
    args = {k: v for k, v in args.items() if k != "contract_revision"}
    for key in ("date", "start", "end", "start_date", "race_date"):
        if key in args:
            try:
                if dt.date.fromisoformat(args[key]).isoformat() != args[key]:
                    raise ValueError
            except ValueError:
                raise ToolInputError("Dates must use YYYY-MM-DD.") from None
    if name == "get_workouts" and args["start"] > args["end"]:
        raise ToolInputError("The end date must be on or after the start date.")
    if "external_id" in args and not re.fullmatch(r"orycron:\d+", args["external_id"]):
        raise ToolInputError("Select an event ID from the race calendar.")
    for key in ("title", "description", "name", "location"):
        if key in args and not units.accepts(args[key]):
            raise ToolInputError(units.clarification())
    for key in ("time", "goal_time", "recent_race_time"):
        if key in args and (not re.fullmatch(r"(?:\d{1,3}:[0-5]\d|\d{1,3}):[0-5]\d", args[key]) or parse_time(args[key]) <= 0):
            raise ToolInputError("Enter a positive finish time as minutes:seconds or hours:minutes:seconds.")
    if name == "generate_plan":
        args["goal"] = GOALS[args["goal"]]
        if ("recent_race_event" in args) != ("recent_race_time" in args):
            raise ToolInputError("A recent race needs both an event ID and a finish time.")
        if "recent_race_event" in args:
            event = EVENTS[args.pop("recent_race_event")]
            if event not in RACE_DISTANCES_M:
                raise ToolInputError("Select a supported recent race event from the profile.")
            args["recent_race_distance"] = event
    for public, private in (("weekly_distance", "weekly_km"), ("distance", "km")) if name in {"update_athlete_profile", "add_extra_run"} else (
        (("current_weekly_distance", "current_weekly_km"), ("max_weekly_distance", "max_weekly_km"),
         ("longest_recent_run", "longest_recent_run_km")) if name == "generate_plan" else ()
    ):
        if public in args:
            args[private] = args.pop(public) * units.scale / 1000
    if name == "create_workout":
        args["steps"] = [_step(step, units) for step in args["steps"]]
    elif name in {"calculate_vdot", "add_race"}:
        args["distance_m"] = _race_distance(args, units, catalog=name == "add_race")
    return args
