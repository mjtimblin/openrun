"""Allowlisted projections from service results to the configured AI vocabulary."""
from __future__ import annotations

import json
import math

from . import nutrition_tools
from .measurements import Measurements, ToolInputError
from .tool_inputs import EVENT_IDS, EVENT_METERS, GOALS, ZONE_IDS


def fields(row: dict, names: str) -> dict:
    return {key: value for key in names.split() if key in row and (
        (value := row[key]) is None or type(value) in (str, int, bool) or (type(value) is float and math.isfinite(value))
    )}


def seconds(minutes):
    return minutes * 60 if minutes is not None else None


def safe_messages(u, items, *, generated=False):
    return [text for item in items or [] if isinstance(item, str)
            and (text := u.context_text(item, generated=generated))]


def event_results(u, rows):
    out = {}
    for event, row in rows.items():
        if event not in EVENT_IDS:
            continue
        event_id = EVENT_IDS[event]
        elapsed = row.get("seconds", row.get("time_s"))
        out[event_id] = fields(row, "date activity_id approx") | {
            "distance": u.distance(EVENT_METERS[event_id]), "duration_s": elapsed,
            "pace": u.pace(row.get("pace_s_km") or (elapsed * 1000 / EVENT_METERS[event_id] if elapsed else None)),
        }
        if row.get("source") == "garmin":
            out[event_id]["source"] = "garmin"
    return out


def paces(u, rows):
    return {ZONE_IDS[k]: u.pace_range(v.get("fast"), v.get("slow"))
            for k, v in rows.items() if k in ZONE_IDS and isinstance(v, dict)}


def profile(u, row):
    volume = row.get("weekly_km")
    return fields(row, "age sex max_hr rest_hr lthr vdot") | {
        "name": u.context_text(row.get("name")) or "Athlete", "vdot_source": u.context_text(row.get("vdot_source")),
        "weekly_distance": u.from_km(volume), "weight": u.weight(row.get("weight_kg")),
        "paces": paces(u, row.get("paces", {})), "predictions": event_results(u, row.get("predictions", {})),
        "hr_zones": [{"zone": zone["zone"], "low_bpm": zone["low"], "high_bpm": zone["high"]}
                     for zone in row.get("hr_zones", [])],
        "events": {key: {"distance": u.distance(m), "label": f"{u.distance(m):.2f} {u.legend['distance']}"}
                   for key, m in EVENT_METERS.items()},
        "zone_labels": {key: key.replace("_", " ") for key in ZONE_IDS.values()},
        "plan_goals": list(GOALS),
        "training_limits": {
            "threshold_weekly_pct": 10, "interval_weekly_pct": 8, "repetition_weekly_pct": 5,
            "threshold_distance": u.from_km(volume * .10) if volume is not None else None,
            "interval_distance": u.from_km(min(10, volume * .08) if volume is not None else 10),
            "repetition_distance": u.from_km(min(8, volume * .05) if volume is not None else 8),
        },
    }


def step(u, row):
    out = fields(row, "kind duration_type duration_value repeat")
    if row.get("kind") == "repeat":
        out = fields(row, "kind repeat") | {"steps": [step(u, child) for child in row.get("steps", [])]}
    elif row.get("duration_type") == "distance":
        out["duration_value"] = u.distance(row.get("duration_value"))
    if row.get("zone") in ZONE_IDS:
        out["zone"] = ZONE_IDS[row["zone"]]
    if target := u.pace_range(row.get("pace_fast"), row.get("pace_slow")):
        out["target_pace"] = target
    if row.get("hr_low") is not None or row.get("hr_high") is not None:
        out.update(fields(row, "hr_low hr_high"))
    if note := u.context_text(row.get("note")):
        out["note"] = note
    return out


def workout(u, row, *, details=True):
    out = fields(row, "id date type sport status intensity phase week activity_id automatic_change_status") | {
        "title": u.context_text(row.get("title"), generated=bool(row.get("title_measurements"))) or row.get("type") or "Workout",
        "distance": u.from_km(row.get("distance_km")), "duration_s": seconds(row.get("duration_min")),
        "low_intensity_s": seconds(row.get("low_intensity_min")), "on_garmin": bool(row.get("garmin_workout_id")),
    }
    if details:
        out["steps"] = [step(u, st) for st in row.get("steps", [])]
        for key in ("description", "note"):
            if text := u.context_text(row.get(key), generated=bool(row.get(key + "_measurements"))):
                out[key] = text
        if row.get("exercises"):
            out["exercises"] = [fields(ex, "sets reps rest_s") | {
                k: u.context_text(ex.get(k)) for k in ("name", "cue", "load") if isinstance(ex.get(k), str)
            } for ex in row["exercises"]]
    return out


def plan(u, row):
    if not row:
        return None
    return fields(row, "id start_date race_date vdot days_per_week low_intensity_pct") | {
        "name": u.context_text(row.get("name")) or "Training plan",
        "goal": EVENT_IDS.get(row.get("goal"), "base"),
        "warnings": safe_messages(u, row.get("warnings")),
        "weeks": [fields(w, "index start end phase low_intensity_pct") | {
            "planned_distance": u.from_km(w.get("planned_km")), "completed_distance": u.from_km(w.get("done_km")),
            "workout_count": len(w.get("workouts", [])),
        } for w in row.get("weeks", [])],
    }


def feedback(row):
    return fields(row, "rpe feeling effort feel source")


def feedback_summary(row):
    return fields(row, "responding_runs") | {
        "runs": [fields(r, "id date workout_type") | feedback(r) for r in row.get("runs", [])],
        "comparable_sessions": [fields(r, "workout_type rated_runs median_rpe prior_rated_runs personal_median_rpe")
                                for r in row.get("comparable_sessions", [])],
    }


def analysis(u, row):
    return fields(row, "status reason available analyzed_at verdict n_work on_target_pct avg_dev_pct work_hr") | {
        "notes": safe_messages(u, row.get("notes")), "warning": u.context_text(row.get("warning")),
    }


def activity(u, row):
    dist, duration = row.get("distance_m"), row.get("duration_s")
    return fields(row, "id date sport source duration_s avg_hr max_hr trimp training_effect linked_workout") | {
        "name": u.context_text(row.get("name")) or "Activity", "distance": u.distance(dist),
        "pace": u.pace(duration * 1000 / dist if dist and duration else row.get("pace_s_km")),
        **({"analysis": analysis(u, row["analysis"])} if row.get("analysis") else {}),
        **({"self_evaluation": feedback(row["self_evaluation"])} if row.get("self_evaluation") else {}),
    }


def activity_detail(u, row):
    linked = row.get("planned_workout")
    return {"activity": activity(u, row["activity"]), "analysis": analysis(u, row["analysis"]),
            "planned_workout": (fields(linked, "id date type duration_s") | {
                 "title": u.context_text(linked.get("title"), generated=bool(linked.get("generated_title"))) or linked.get("type"),
                "distance": u.distance(linked.get("distance_m")),
            }) if linked else None,
            "laps": [fields(lap, "lap_index workout_step_index type kind duration_s avg_hr max_hr compliance status dev_pct") | {
                "zone": ZONE_IDS.get(lap.get("zone")), "distance": u.distance(lap.get("distance_m")),
                "pace": u.pace(lap.get("pace_s_km")),
                "target_pace": u.pace_range(lap.get("target_pace_fast_s_km"), lap.get("target_pace_slow_s_km")),
            } for lap in row["laps"]],
            "pagination": fields(row["pagination"], "total returned offset next_offset truncated")}


def training_decision(row):
    return fields(row, "status reason retry_at") | {
        "evidence_dates": [date for date in row.get("evidence_dates", []) if isinstance(date, str)],
    } if row else None


def readiness(u, row):
    r = row.get("readiness") or {}
    proposal = row.get("proposal")
    checkin = row.get("checkin")
    return {"readiness": fields(r, "status score hrv_7d hrv_baseline swc_low swc_high as_of confidence illness") | {
                "missing_inputs": [key for key in (r.get("missing_inputs") or []) if key in ("hrv", "sleep", "rhr", "load", "feel")],
                "components": [fields(c, "key score status weight date source baseline_days") | {
                    k: u.context_text(c[k]) if isinstance(c[k], str) else c[k]
                    for k in fields(c, "value label")
                } for c in r.get("components") or []],
                "reasons": safe_messages(u, r.get("reasons"), generated=True),
            }, "workout": workout(u, row["workout"]) if row.get("workout") else None,
            "proposal": (fields(proposal, "workout_id") | {"distance": u.from_km(proposal.get("to_km")),
                         "reason": u.context_text(proposal.get("reason")),
                         "workout": workout(u, proposal["workout"]) if proposal.get("workout") else None}) if proposal else None,
             "checkin": fields(checkin, "feel legs sick") if checkin else None,
             "decision": training_decision(row.get("decision")),
            "last_14_days": [fields(w, "date hrv_rmssd hrv_status rest_hr sleep_score sleep_hours feel legs sick")
                             for w in row.get("last_14_days", [])]}


def load(u, row):
    estimate = row.get("fitness_estimate_from_hr")
    return {"series": [fields(r, "date load ctl atl tsb acwr") for r in row["series"]],
            "fitness_estimate_from_hr": fields(estimate, "vdot confidence n n_runs") if estimate else None}


def records(u, row):
    windows = {"all": "all", "1y": "last_year", "6m": "last_six_months", "1m": "last_thirty_days"}
    return fields(row, "history_since n_activities") | {
        "records": {label: event_results(u, r) for key, label in windows.items() if (r := row["records"].get(key)) is not None},
    }


def predictions(u, row):
    return fields(row, "current_vdot consensus_vdot suggest_vdot best_effort_vdot") | {
        "consensus": event_results(u, row.get("consensus", {})),
        "models": {key: fields(model, "vdot") | {"times": event_results(u, model["times"])}
                   for key in ("vdot", "riegel", "garmin", "hr") if (model := row.get("models", {}).get(key))},
        "trend": [fields(r, "month vdot") for r in row.get("trend", [])],
    }


def race(u, row):
    return fields(row, "id date priority goal_time_s has_course strategy_target_s days_to_go") | {
        "name": u.context_text(row.get("name")) or "Race", "location": u.context_text(row.get("location")),
        "distance": u.distance(row.get("distance_m")),
        "easy_recovery_days": min(7, max(2, round(row["distance_m"] / 3000))) if row.get("distance_m") and row.get("priority") == "B" else None,
    }


def calendar_event(u, row):
    return fields(row, "external_id date time running") | {
        "name": u.context_text(row.get("name")) or "Calendar event", "location": u.context_text(row.get("location")),
        "courses": [{"course_option": index, "distance": u.from_km(km)}
                    for index, km in enumerate(row.get("distances_km", []), 1)],
    }


def strategy(u, row):
    course, weather = row["course"], row.get("weather")
    fuel = row["fuel_quantities"]
    return fields(row, "mode start_time target_s half_s heat_pct") | {
        "race": race(u, row["race"]), "average_pace": u.pace(row["avg_pace_s"]),
        "course": fields(course, "approx flat factor") | {"name": u.context_text(course.get("name")),
                   "distance": u.distance(course.get("distance_m")), "gain": u.elevation(course.get("gain_m")),
                   "loss": u.elevation(course.get("loss_m"))},
        "prediction": fields(row["prediction"], "vdot flat_s course_s goal_s") | {
            "modes": fields(row["prediction"].get("modes", {}), "conservative realistic ambitious")},
        "weather": (fields(weather, "rain_pct hour days_ahead slowdown_pct") | {
            "temperature": u.temperature(weather.get("temp")), "dew_point": u.temperature(weather.get("dew")),
            "wind_speed": u.speed(weather.get("wind_kmh")),
        }) if weather else None,
        "fuel": fields(fuel, "carb_loading_g gels during_carbs_g") | {
            "breakfast_carbs_g": fuel["breakfast_carbs_g"], "breakfast_before_s": fuel["breakfast_before_s"],
            "gel_distances": [u.distance(m) for m in fuel["gel_distances_m"]]},
        "segments": [fields(seg, "segment split_s cum_s grade_pct max_grade_pct") | {
            "from": u.distance(seg["from_m"]), "to": u.distance(seg["to_m"]), "distance": u.distance(seg["distance_m"]),
            "pace": u.pace(seg["pace_s"]), "gain": u.elevation(seg["gain_m"]), "loss": u.elevation(seg["loss_m"]),
            "landmarks": [{"at": u.distance(lm["at_m"]), "note": u.context_text(lm.get("note"))}
                          for lm in seg.get("landmarks", [])],
        } for seg in row["segments"]],
    }


def missed(u, row):
    return fields(row, "days_since_run suggest_break") | {
        "decision": training_decision(row.get("decision")),
        "missed": [fields(w, "id date key") | {"title": u.context_text(w.get("title")) or "Workout",
                   "slot": fields(w["slot"], "date replaces_id") if w.get("slot") else None}
                   for w in row.get("missed", [])],
        "match_review": [fields(w, "workout_id") for w in row.get("match_review", [])],
    }


def vdot(u, row):
    out = {"vdot": row["vdot"], "paces": paces(u, row["paces"]), "predictions": event_results(u, row["predictions"])}
    if row.get("recalibration"):
        out["recalibration"] = fields(row["recalibration"], "vdot workouts_updated garmin_updated")
    return out


def workout_change(u, row):
    out = workout(u, row) | {"warnings": safe_messages(u, row.get("warnings"), generated=True)}
    if "week_km" in row:
        out["weekly_distance"] = u.from_km(row["week_km"])
    if "moved" in row:
        out["moved"] = [fields(w, "id date") for w in row["moved"]]
    if "watch" in row:
        out["watch"] = fields(row["watch"], "ok failed")
    return out


def acknowledge(u, row):
    return {"ok": True}


PROJECTIONS = {
    'get_strength':lambda u,r:r, 'change_strength':lambda u,r:r,
    **dict.fromkeys(nutrition_tools.NAMES, nutrition_tools.project),
    "get_athlete_profile": profile, "update_athlete_profile": profile,
    "get_plan_overview": lambda u, r: {"plan": plan(u, r)}, "generate_plan": lambda u, r: {"plan": plan(u, r)},
    "get_workouts": lambda u, r: {"workouts": [workout(u, w) for w in r]},
    "get_recent_activities": lambda u, r: {"activities": [activity(u, a) for a in r]},
    "get_activity": activity_detail, "get_readiness": readiness, "get_training_load": load, "calculate_vdot": vdot,
    "create_workout": workout_change, "delete_workout": acknowledge, "move_workout": workout_change,
    "add_extra_run": workout_change, "get_personal_records": records, "get_race_predictions": predictions,
    "list_races": lambda u, r: {"races": [race(u, item) for item in r]}, "get_race_strategy": strategy,
    "search_race_calendar": lambda u, r: {"events": [calendar_event(u, item) for item in (r if isinstance(r, list) else [r])]},
    "add_race": lambda u, r: {"race": race(u, r), "change_count": len(r.get("changes", [])),
                               "suggest_plan": bool(r.get("suggestion"))},
    "delete_race": acknowledge,
    "adapt_today_to_readiness": lambda u, r: {"changed_workouts": [fields(w, "id") for w in r["changes"]],
                                             "decision": training_decision(r.get("decision"))},
    "not_feeling_100": lambda u, r: {"workouts": [workout(u, w) for w in r]},
    "get_missed_sessions": missed, "reschedule_missed": missed,
    "report_break": lambda u, r: fields(r, "easy_days reduce_days reduce_pct changed vdot"),
    "push_to_garmin": lambda u, r: {"uploads": [fields(w, "id ok") for w in r]},
}


def project(name: str, units: Measurements, result) -> dict:
    out = units.metadata() | PROJECTIONS[name](units, result)
    if name == "get_activity":
        page, laps = out["pagination"], out["laps"]
        while len(json.dumps(out, ensure_ascii=False, default=str).encode()) >= 55_000:
            if not laps:
                raise ToolInputError("Activity response exceeds the tool limit.")
            laps.pop()
            page.update(returned=len(laps), next_offset=page["offset"] + len(laps), truncated=True)
        if page["truncated"] and not laps:
            raise ToolInputError("Recorded lap exceeds the tool limit.")
    return out
