"""Strength commands. Persist kilograms; project the same athlete contract on every surface."""

import hashlib
import json
import math
import re
from copy import deepcopy
from datetime import date, timedelta
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlmodel import Session, col, select

from . import i18n, services
from . import strength_watch as watch
from .ai.measurements import Measurements
from .db import PlannedWorkout, get_session
from .tenancy import current_user_id
from .training.strength import SESSIONS, session
from .units import LB_KG

router = APIRouter(prefix="/api/strength")
Id = Annotated[str, Field(pattern=r"^[a-zA-Z0-9:_-]{1,128}$")]
Weight = Annotated[float, Field(ge=0, allow_inf_nan=False)]
Positive = Annotated[float, Field(gt=0, allow_inf_nan=False)]
CATALOG = watch.CATALOG


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Named(Model):
    id: Id
    name: str = Field(min_length=1, max_length=200)


class Plate(Model):
    weight: Positive
    count: int = Field(ge=1, le=100)


class Equipment(Named):
    kind: str
    base: Weight | None = None
    increment: Positive | None = None
    maximum: Positive | None = None
    plates: list[Plate] = Field(default_factory=list, max_length=30)


class Gym(Named):
    equipment: list[Equipment]
    default: bool = False


class Load(Model):
    weight: Weight | None = None
    right: Weight | None = None
    band: str = ""


class Warmup(Model):
    percent: int = Field(ge=1, le=100)
    reps: int = Field(ge=1)
    rest: int = Field(ge=0)


class Progression(Model):
    increment: Positive | None = None
    ceiling: Positive | None = None
    amount: int = Field(1, ge=1)
    limit: int | None = Field(None, ge=1)
    successes: int = Field(2, ge=1)
    review: int = Field(3, ge=1)
    deload: int = Field(5, ge=1)
    reduction: int = Field(10, ge=1, le=99)
    amrap: int | None = Field(None, ge=1)
    both: bool = True


class Exercise(Named):
    progression: Progression = Field(default_factory=lambda: Progression.model_validate({}))
    warmups: list[Warmup] = []
    mode: Literal["manual", "full", "adaptive"] = "adaptive"
    heaviest: bool = False
    mapping: str = ""
    instructions: str = ""
    equipment: str = ""
    pattern: str = ""
    muscles: str = ""
    substitutes: list[Id] = []
    loading: Literal["total", "each", "stack", "plates", "side", "additional", "assistance", "none", "band"] = "total"
    movement: Literal["combined", "simultaneous", "alternating", "unilateral"] = "combined"
    independent: bool = False
    per_side: bool = False
    specific: bool = False
    loads: dict[Id, Load] = {}
    strategy: Literal["off", "weight", "reps", "sets", "duration", "assistance", "double"] = "off"


def check(ok, message_id=i18n.N_("strength.invalidData")):
    if not ok:
        raise ValueError(i18n._(message_id))


def resolve(ex, machine="", *layers):
    key = machine or "home" if ex["specific"] else "shared"
    result = {"context": key, "weight": None, "right": None, "band": "", "sources": {}}
    for source, values in zip(("saved", "template", "local"), (ex["loads"], *layers)):
        for field, value in values.get(key, {}).items():
            if value is not None and value != "":
                result[field] = value
                result["sources"][field] = source
    if ex["loading"] == "none":
        result.update(weight=None, right=None)
    return result


def nominal(ex, load, base=None):
    w, mode = load["weight"], ex["loading"]
    if w is None or mode in ("none", "assistance", "band"):
        return {}
    right = load.get("right") if load.get("right") is not None else w
    added = w + right if mode in ("side", "each") or ex["independent"] else w
    if mode in ("plates", "side"):
        return {"added": added, "nominal": None if base is None else added + base}
    return {"nominal": added}


def options(target, machine, assisted=False):
    step = machine.get("increment")
    if target is None or not step:
        return []
    n = min(target, machine.get("maximum") or target) / step
    choices = sorted(
        {round(i * step, 9) for i in (math.floor(n + 1e-8), math.ceil(n - 1e-8)) if i * step <= (machine.get("maximum") or math.inf) + 1e-8}, reverse=assisted
    )
    return [] if any(math.isclose(target, x, abs_tol=1e-8) for x in choices) else choices


MASS = {"weight", "right", "base", "increment", "maximum", "added", "nominal", "ceiling", "volume", "estimate"}


def convert(value, factor, field="") -> Any:
    if isinstance(value, dict):
        return {k: convert(v, factor, k) for k, v in value.items()}
    if isinstance(value, list):
        return [convert(v, factor, field) for v in value]
    return value * factor if field in MASS and type(value) in (int, float) else value


class Target(Model):
    floors: dict[Literal["target", "right_target"], int] = {}
    id: Id
    target: str = Field(pattern=r"^(?:[1-9]\d*(?:\+|s|-[1-9]\d*)?|AMRAP|\?)$")
    right_target: str = Field("", pattern=r"^(?:[1-9]\d*(?:\+|s|-[1-9]\d*)?|AMRAP|\?)?$")
    warmup: bool = False
    rest: int = Field(default=60, ge=0)
    loads: dict[Id, Load] = {}
    rir: int | None = Field(None, ge=0)
    rpe: float | None = Field(None, ge=1, le=10)


class Slot(Model):
    progression: Progression | None = None
    id: Id
    exercise: Id
    machine: str = ""
    instruction: str = ""
    sets: list[Target] = Field(min_length=1, max_length=100)
    strategy: Literal["", "off", "weight", "reps", "sets", "duration", "assistance", "double"] = ""


class Group(Model):
    id: Id
    kind: Literal["straight", "superset", "circuit", "drop"]
    slots: list[Slot] = Field(min_length=1, max_length=50)
    rounds: int = Field(default=1, ge=1, le=50)
    between: int = Field(default=0, ge=0)
    rest: int = Field(default=60, ge=0)


class Template(Named):
    groups: list[Group] = Field(max_length=100)


class Schedule(Model):
    id: Id
    template: Id
    anchor: date
    end: date | None = None
    days: list[Annotated[int, Field(ge=0, le=6)]] = []
    every: int = Field(ge=1, le=365)
    gym: str = ""
    paused: bool = False


class Goal(Model):
    kind: Literal["running", "fitness", "hypertrophy", "maximal", "endurance", "maintenance", "custom"]
    description: str = ""
    exercise: str = ""
    weight: Weight | None = None
    reps: int | None = Field(None, ge=1)
    seconds: Positive | None = None


class Priority(Model):
    start: date
    end: date
    focus: Literal["balanced", "strength", "running"]


class Plan(Named):
    goals: list[Goal] = Field(default_factory=list, max_length=2)
    schedules: list[Schedule]
    paused: bool = False
    restart: date | None = None


def occurrence(key, template, day, gym="", plan="", rule="") -> dict:
    return dict(id=key, template=template, date=day, original=day, status="planned", gym=gym, plan=plan, rule=rule, overrides={}, machines={})


def equipment(data, o, slot, ex):
    gym = o["gym"] or next((g["id"] for g in data["gyms"].values() if g["default"]), "")
    machines = data["gyms"].get(gym, {}).get("equipment", [])
    selected = o["machines"].get(slot["id"], slot["machine"])
    matches = [m for m in machines if m["kind"] and m["kind"] == ex["equipment"]]
    return next((m for m in machines if m["id"] == selected), matches[0] if len(matches) == 1 else {"id": f"gym:{gym}" if gym else ""})


def snapshot(data, o):
    template = data["templates"][o["template"]]
    ids = [s["id"] for g in template["groups"] for s in g["slots"]]
    check(len(set(ids)) == len(ids))
    steps = []
    for group in template["groups"]:
        slots = group["slots"]
        kind = group["kind"]
        check(len(slots) >= 3 if kind == "circuit" else len(slots) == (2 if kind == "superset" else 1), i18n.N_("strength.groupSize"))
        for r in range(group["rounds"]):
            for slot in slots:
                ex = data["exercises"][slot["exercise"]]
                machine = equipment(data, o, slot, ex)
                for target in slot["sets"]:
                    for text in (target["target"], target["right_target"]):
                        if "-" in text:
                            lo, hi = map(int, text.split("-"))
                            check(lo <= hi)
                    key = f"{slot['id']}:{ex['id']}:{target['id']}:{r}"
                    local = o["overrides"].get(key, {})
                    load = resolve(ex, machine["id"], target["loads"], local.get("loads", {}))
                    step = {
                        **target,
                        **local,
                        **load,
                        "id": key,
                        "slot": slot["id"],
                        "set": target["id"],
                        "group": group["id"],
                        "round": r,
                        "exercise": ex["id"],
                        "name": ex["name"],
                        "details": {k: v for k, v in ex.items() if k != "loads"},
                        "machine": machine,
                        "instruction": slot["instruction"] or ex["instructions"],
                        "strategy": slot["strategy"] or ex["strategy"],
                        "progression": slot.get("progression") or ex.get("progression", {}),
                        **nominal(ex, load, machine.get("base")),
                    }
                    step.pop("loads", None)
                    if kind == "drop" and target != slot["sets"][-1]:
                        step["rest"] = group["between"]
                    if len(slots) > 1 and target == slot["sets"][-1]:
                        step["rest"] = group["rest"] if slot == slots[-1] else group["between"]
                    step["alternatives"] = options_for_step(step)
                    steps.append(step)
                    check(len(steps) <= 500)
    check(len({x["id"] for x in steps}) == len(steps))
    valid = {x["id"] for x in steps}
    sequence = []
    seen = set()
    patterns = set()
    for x in steps:
        ex = x["details"]
        if x["slot"] not in seen and not x["warmup"] and ex["mode"] != "manual":
            seen.add(x["slot"])
            basis = x["weight"]
            if ex["heaviest"]:
                basis = max((y["weight"] for y in steps if y["slot"] == x["slot"] and not y["warmup"] and y["weight"] is not None), default=None)
            if basis is not None and ex["loading"] not in ("assistance", "band", "none"):
                for i, w in enumerate(ex["warmups"]):
                    load = basis * w["percent"] / 100
                    choices = options(load, x["machine"])
                    load = choices[0] if choices else load
                    generated = x | dict(
                        id=x["id"] + f":warm{i}",
                        warmup=True,
                        generated=True,
                        weight=load,
                        right=None,
                        target=str(w["reps"]),
                        right_target="",
                        rest=w["rest"],
                        optional=ex["mode"] == "adaptive" and bool(ex["pattern"]) and ex["pattern"] in patterns and i == 0,
                    )
                    valid.add(generated["id"])
                    edit = o["overrides"].get(generated["id"], {})
                    if edit.get("omit"):
                        continue
                    generated.update({k: v for k, v in edit.items() if k not in ("loads", "warmup")})
                    # Generated loads start from the percentage, never the saved working load.
                    generated.update(resolve(ex | {"loads": {}}, x["machine"]["id"], {x["context"]: dict(weight=load)}, edit.get("loads", {})))
                    generated["percent"] = w["percent"]
                    generated.update(nominal(ex, generated, x["machine"].get("base")))
                    generated["alternatives"] = options_for_step(generated)
                    sequence.append(generated)
            patterns.add(ex["pattern"])
        sequence.append(x)
    check(set(o["overrides"]) <= valid, i18n.N_("strength.removedSetEdited"))
    o.update(name=template["name"], steps=sequence)
    if o.get("adjustment"):
        from .strength_guidance import reduce_work

        reduce_work(o)


def options_for_step(x):
    return [{"weight": w} for w in options(x["weight"], x["machine"], x["details"]["loading"] == "assistance")]


def expand(data, today):
    sessions = data["sessions"]
    desired = set()
    for plan in data["plans"].values():
        if plan["paused"] or plan["id"] in data["archived"]:
            continue
        for rule in plan["schedules"]:
            if rule["paused"] or not data['templates'][rule['template']]['groups']:
                continue
            anchor = date.fromisoformat(rule["anchor"])
            start = max(today, plan["restart"] or today, rule["anchor"])
            day = date.fromisoformat(start)
            end = date.fromisoformat(today) + timedelta(days=180)
            while day <= end and (not rule["end"] or day.isoformat() <= rule["end"]):
                n = (day - anchor).days
                days = rule["days"]
                if day.weekday() in days and (n + anchor.weekday()) // 7 % rule["every"] == 0 if days else n % rule["every"] == 0:
                    key = f"{plan['id']}:{rule['id']}:{day}"
                    desired.add(key)
                    key = data.get("aliases", {}).get(key, key)
                    desired.add(key)
                    o = sessions.setdefault(key, occurrence(key, rule["template"], day.isoformat(), rule["gym"], plan["id"], rule["id"]))
                    if o["status"] in ("planned", "paused") and o["date"] >= today:
                        o.update(template=rule["template"], status="planned")
                        if not o.get("local_gym"):
                            o["gym"] = rule["gym"]
                day += timedelta(days=1)
    for o in sessions.values():
        if o["status"] != "planned" or o["date"] < today or not o["template"]:
            continue
        if o["template"] in data["archived"] or (o["plan"] and o["original"] >= today and o["id"] not in desired):
            o["status"] = "paused"
        else:
            snapshot(data, o)


def legacy(data, key, title, items):
    groups = []
    for i, item in enumerate(items or []):
        eid = f"{key}_{i}"
        check(eid not in data['archived'])
        # Preserve uncertain text verbatim instead of guessing a device variation or resistance.
        data["exercises"].setdefault(eid, Exercise(id=eid, name=item["name"], instructions=item.get("cue") or "").model_dump())
        text = str(item.get("reps", ""))
        target = text if re.fullmatch(r"[1-9]\d*(?:-[1-9]\d*)?", text) else "?"
        sets = [Target(id=str(j), target=target, right_target="", rest=item.get("rest_s") or 0, rir=None, rpe=None) for j in range(item.get("sets") or 1)]
        slot = Slot(id=eid, exercise=eid, sets=sets, instruction=" · ".join(filter(None, [text, item.get("cue"), item.get("load")])))
        groups.append(Group(id=eid, kind="straight", slots=[slot]))
    data["templates"][key] = Template(id=key, name=title, groups=groups).model_dump()


def migrate(s, data, today):
    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= today, col(PlannedWorkout.status).in_(["planned", "modified"]))):
        key = f"legacy_{pw.id}"
        if pw.data.get("sport") != "strength" or pw.activity_id or key in data["sessions"]:
            continue
        legacy(data, key, pw.data.get("title") or "Strength", pw.data.get("exercises"))
        data["sessions"][key] = occurrence(key, key, pw.date) | {"legacy": pw.id, "legacy_status": pw.status}
        # Retire the legacy calendar entry atomically with its standalone copy.
        pw.status = "migrated"
        s.add(pw)
    data["migrated"] = True


def delete_item(data, key, today, replacement=None):
    exercises, templates, plans = data['exercises'], data['templates'], data['plans']
    check(key in exercises or key in templates or key in plans)
    if replacement:
        check(replacement != key and replacement not in data['archived'])
        check((key in exercises and replacement in exercises) or (key in templates and replacement in templates))
    data['archived'][key] = True  # Reserve the ID even after the record disappears.
    changed = {}
    if key in exercises:
        del exercises[key]
        for ex in exercises.values():
            ex['substitutes'] = [i for i in ex['substitutes'] if i != key]
        for plan in plans.values():
            plan['goals'] = [g for g in plan['goals'] if g['exercise'] != key]
        for tid, template in templates.items():
            for group in template['groups']:
                slots = group['slots']
                for slot in slots[:]:
                    if slot['exercise'] != key:
                        continue
                    changed.setdefault(tid, set()).add(slot['id'])
                    if replacement:
                        slot.update(exercise=replacement, machine='', strategy='', progression=None)
                        for target in slot['sets']:
                            target['loads'] = {}
                    else:
                        slots.remove(slot)
                        if len(slots) in (1, 2):
                            group['kind'] = 'straight' if len(slots) == 1 else 'superset'
            template['groups'] = [g for g in template['groups'] if g['slots']]
    elif key in templates:
        del templates[key]
        for plan in plans.values():
            for rule in plan['schedules'][:]:
                if rule['template'] == key:
                    if replacement:
                        rule['template'] = replacement
                    else:
                        plan['schedules'].remove(rule)
    else:
        del plans[key]
    for o in data['sessions'].values():
        if o['status'] not in ('planned', 'paused', 'skipped'):
            if o['status'] != 'deleted':
                detach_history(o, data['archived'])
            continue
        tid = o['template']
        if tid == key and replacement and o['date'] >= today and o['status'] != 'skipped':
            o.update(template=replacement, machines={}, overrides={})
            snapshot(data, o)
        elif tid == key or o['plan'] == key or (tid in changed and not templates[tid]['groups']):
            o['status'] = 'deleted'
        elif tid in changed:
            o['machines'] = {k: v for k, v in o['machines'].items() if k not in changed[tid]}
            o['overrides'] = {k: v for k, v in o['overrides'].items() if not any(k.startswith(f'{slot}:{key}:') for slot in changed[tid])}
            snapshot(data, o)
        elif o.get('steps') and any(x['exercise'] == key for x in o['steps']):
            o['steps'] = [x for x in o['steps'] if x['exercise'] != key]
            if not o['steps']:
                o['status'] = 'deleted'
    for token, item in list(data.get('decisions', {}).items()):
        if key in (item['exercise'], item['template']):
            del data['decisions'][token]


def detach_history(o, deleted):
    # Preserve the session and unrelated sets, including substitutions.
    if o['plan'] in deleted:
        o.update(plan='', rule='')
    if o['template'] in deleted:
        o.update(template='', name=i18n._('strength.loggedSession'))
    for field in ('steps', 'work', 'baseline', 'calendar_snapshot'):
        if field in o:
            o[field] = [x for x in o[field] if x['exercise'] not in deleted]
    if 'actual' in o:
        o['actual'] = {k: v for k, v in o['actual'].items() if v['exercise'] not in deleted}
        o['audit'] = [a for a in o['audit'] if a['previous']['exercise'] not in deleted]


def schedule(data, action, p, today):
    key = p["id"]
    if action == "starter":
        check(p["focus"] in SESSIONS and key not in data["templates"])
        routine = session(p["focus"])
        legacy(data, key, routine["title"], routine["exercises"])
    elif action == "template":
        template = Template.model_validate(p).model_dump()
        snapshot(data | {"templates": {key: template}}, occurrence("preview", key, today))
        data["templates"][key] = template
    elif action == "convert":
        o = data["sessions"][key]
        check(p['plan'] not in data['archived'])
        check(not o["plan"] and o["status"] == "planned" and o["date"] >= today and p["plan"] not in data["plans"])
        rule = Schedule(id=p["rule"], template=o["template"], anchor=o["date"], every=p["every"], gym=o["gym"])
        data["plans"][p["plan"]] = Plan(id=p["plan"], name=o["name"], schedules=[rule]).model_dump(mode="json")
        o.update(plan=p["plan"], rule=rule.id)
        alias = f"{o['plan']}:{o['rule']}:{o['date']}"
        data.setdefault("aliases", {})[alias] = key
    elif action == "plan":
        plan = Plan.model_validate(p).model_dump(mode="json")
        for goal in plan["goals"]:
            check(not goal["exercise"] or goal["exercise"] in data["exercises"])
        check(len({r["id"] for r in plan["schedules"]}) == len(plan["schedules"]))
        for rule in plan["schedules"]:
            check(rule["template"] in data["templates"] and (not rule["end"] or rule["end"] >= rule["anchor"]))
        data["plans"][key] = plan
    elif action == "once":
        check(key not in data["sessions"] and date.fromisoformat(p["date"]).isoformat() >= today and p["template"] not in data["archived"])
        data["sessions"][key] = occurrence(key, p["template"], p["date"], p.get("gym", ""))
    elif action == 'delete':
        delete_item(data, key, today, p.get('replacement'))
    elif action in ('move', 'skip', 'override'):
        o = data["sessions"][key]
        check(o["status"] == "planned")
        if action == "move":
            day = date.fromisoformat(p["date"])
            check(day.isoformat() >= today)
            if p.get("future") and o["plan"]:
                plan = data["plans"][o["plan"]]
                rule = next(r for r in plan["schedules"] if r["id"] == o["rule"])
                delta = (day - date.fromisoformat(o["original"])).days
                # Split the rule so earlier dates and exceptions retain their identities.
                new = rule | dict(id=p["rule"], anchor=str(day), days=[(d + delta) % 7 for d in rule["days"]])
                rule["end"] = o["original"]
                plan["schedules"].append(new)
                first = f"{o['plan']}:{new['id']}:{day}"
                data["sessions"][first] = occurrence(first, o["template"], str(day), plan=o["plan"], rule=new["id"]) | {"status": "replaced"}
            o["date"] = str(day)
        elif action == "skip":
            o["status"] = "skipped"
        elif action == "override":
            check(o["date"] >= today)
            if "gym" in p:
                o.update(gym=p["gym"], local_gym=True)
            if "slot" in p:
                o["machines"][p["slot"]] = p["machine"]
            if "step" in p:
                if p.get("omit"):
                    check(any(x["id"] == p["step"] and x.get("generated") for x in o["steps"]))
                    o["overrides"][p["step"]] = {"omit": True}
                elif p.get("values"):
                    prev = o["overrides"].get(p["step"], {})
                    loads = deepcopy(prev.get("loads", {}))
                    for context, fields in p["values"].get("loads", {}).items():
                        loads.setdefault(context, {}).update(fields)
                    values = prev | p["values"] | {"loads": loads}
                    o["overrides"][p["step"]] = Target.model_validate({"id": "local", "target": "?"} | values).model_dump(include=set(values) - {"id"})
                else:
                    o["overrides"].pop(p["step"], None)
    else:
        check(False)


class Actual(Load):
    exercise: Id
    reps: int | None = Field(None, ge=0)
    right_reps: int | None = Field(None, ge=0)
    seconds: Weight | None = None
    rir: int | None = Field(None, ge=0)
    rpe: float | None = Field(None, ge=1, le=10)
    failed: bool = False
    limited: bool = False
    skip: bool = False
    notes: str = ""
    at: int = 0
    rest: int = 0


def repeat(data, source, mode):
    steps = deepcopy(source["steps"])
    if mode == "actual":
        steps = []
        for x in source["work"]:
            a = source["actual"].get(x["id"])
            if not a or a["skip"]:
                continue
            target = str(a["seconds"]) + "s" if a["seconds"] is not None else str(a["reps"]) if a["reps"] is not None else "?"
            steps.append(
                x | dict(weight=a["weight"], right=a["right"], target=target, right_target=str(a["right_reps"]) if a["right_reps"] is not None else "")
            )
    elif mode == "current":
        for x in steps:
            ex = data["exercises"][x["exercise"]]
            x.update(resolve(ex, x["machine"]["id"]))
            if x.get("generated"):
                for field in ("weight", "right"):
                    if x[field] is not None:
                        value = x[field] * x["percent"] / 100
                        x[field] = (options(value, x["machine"]) or [value])[0]
            x.update(nominal(ex, x, x["machine"].get("base")))
    return steps


def execute(data, action, p, today):
    sessions = data["sessions"]
    key = p["id"]
    if action == "start":
        if key not in sessions:
            day = date.fromisoformat(p.get("date", today)).isoformat()
            check(day <= today)
            o = occurrence(key, p.get("template", ""), day, p.get("gym", ""))
            if p.get("source"):
                src = sessions[p["source"]]
                check(src["status"] in ("done", "early"))
                check(p["mode"] in ("current", "actual", "original"))
                o.update(name=src["name"], steps=repeat(data, src, p["mode"]))
                for x in o["steps"]:
                    edit = p.get("edits", {}).get(x["id"], {})
                    if edit:
                        check(set(edit) <= {"target", "right_target", "weight", "right", "rest"})
                        t = Target.model_validate({"id": "local", "target": "?"} | {k: v for k, v in edit.items() if k not in ("weight", "right")})
                        load = Load.model_validate({k: v for k, v in edit.items() if k in ("weight", "right")})
                        x.update(t.model_dump(include=set(edit)))
                        x.update(load.model_dump(include=set(edit)))
                    x.pop("nominal", None)
                    x.pop("added", None)
                    x.update(nominal(x["details"], x, x["machine"].get("base")))
                    x["alternatives"] = options_for_step(x)
            elif o["template"]:
                snapshot(data, o)
            else:
                o.update(name=p["name"], steps=[])
            sessions[key] = o
        o = sessions[key]
        check(o["status"] == "planned")
        performed = date.fromisoformat(p.get("performed", today)).isoformat()
        check(performed <= today)
        o.update(status="live", started=p["at"], performed=performed, work=deepcopy(o["steps"]), actual={}, audit=[], events=[])
        return
    o = sessions[key]
    check(o['status'] != 'deleted')
    if action == "save_template":
        check(p["template"] not in data["templates"] and p['template'] not in data['archived'])
        groups = []
        for i, x in enumerate(o["work"]):
            a = o["actual"].get(x["id"], {})
            if a.get("skip"):
                continue
            target = x["target"] if x["target"] != "?" else str(a.get("reps") or "?")
            t = Target.model_validate(dict(id="set", target=target, rest=x["rest"], warmup=x["warmup"]))
            groups.append(Group(id=str(i), kind="straight", slots=[Slot(id=str(i), exercise=x["exercise"], sets=[t])]))
        data["templates"][p["template"]] = Template(id=p["template"], name=p["name"], groups=groups).model_dump()
        return
    if action == "link":
        dest = sessions[p["destination"]]
        check(dest["status"] == "planned" and o["status"] in ("done", "early") and not o["template"])
        check([x["exercise"] for x in o["work"]] == [x["exercise"] for x in dest["steps"]])
        dest.update({k: deepcopy(o[k]) for k in ("started", "ended", "performed", "status", "audit", "events")})
        dest.update(
            work=deepcopy(dest["steps"]), actual={y["id"]: o["actual"][x["id"]] for x, y in zip(o["work"], dest["steps"]) if x["id"] in o["actual"]}, source=key
        )
        o["status"] = "linked"
        return
    check(o["status"] == "live" or action == "record" and o["status"] in ("done", "early"))
    for event in p["events"]:
        if event["token"] in o["events"]:
            continue
        o["events"].append(event["token"])
        sid = event["step"]
        x = next((x for x in o["work"] if x["id"] == sid), None)
        if event.get("add"):
            check(o["status"] == "live" and x is None)
            ex = data["exercises"][event["add"]]
            slot = Slot(id=sid, exercise=ex["id"], sets=[Target.model_validate({"id": "set", "target": "?"})])
            t = Template(id="extra", name=ex["name"], groups=[Group(id=sid, kind="straight", slots=[slot])])
            temp = occurrence("extra", "extra", today, o["gym"])
            snapshot(data | {"templates": {"extra": t.model_dump()}}, temp)
            x = temp["steps"][-1] | dict(id=sid, extra=True, warmup=event.get("warmup", False))
            o["work"].append(x)
        if x is None:
            raise ValueError("Unknown set")
        a = Actual.model_validate(event["actual"]).model_dump()
        if a["exercise"] != x["exercise"]:
            ex = data["exercises"][a["exercise"]]
            machine = equipment(data, o, {"id": sid, "machine": ""}, ex)
            x.update(exercise=ex["id"], name=ex["name"], details=ex, machine=machine, substitute=True, **resolve(ex, machine["id"]))
        if sid in o["actual"]:
            o["audit"].append(dict(step=sid, previous=o["actual"][sid], at=a["at"]))
        o["actual"][sid] = a | {"source": "manual"}
    if action == "finish":
        left = [x for x in o["steps"] if not x["warmup"] and (x["id"] not in o["actual"] or o["actual"][x["id"]]["skip"])]
        o.update(status="early" if left or p.get("early") else "done", reason=p.get("reason", ""), ended=p["at"])
        if left and p.get("reschedule"):
            day = date.fromisoformat(p["reschedule"]).isoformat()
            check(day >= today and p["new"] not in sessions)
            sessions[p["new"]] = occurrence(p["new"], "", day, o["gym"]) | dict(name=o["name"], steps=left, source=key)


def review(data, p, today):
    entry = data["imports"][p["id"]]
    version = entry["versions"][-1]
    summary = version["summary"]
    key = p.get("destination") or "import:" + p["id"]
    day = summary["date"]
    if key not in data["sessions"]:
        check(not p.get("destination"))
        execute(data, "start", dict(id=key, date=day, performed=day, name=summary["name"] or "Garmin", at=0), today)
    o = data["sessions"][key]
    if o["status"] == "planned":
        sent = entry.get("sent", {}).get(key)
        if sent and (sent['template'] in data['archived'] or any(x['exercise'] in data['archived'] for x in sent['steps'])):
            sent = None
        if sent:
            o["calendar_snapshot"] = deepcopy(o["steps"])
            o["steps"] = deepcopy(sent["steps"])
            o["sent_revision"] = entry["revision"]
        execute(data, "start", dict(id=key, performed=day, at=0), today)
        o["uncertain_revision"] = not sent
    check(o.get("performed") == day and o["status"] in ("done", "early", "live"))
    o["avg_hr"] = summary.get("avg_hr") or o.get("avg_hr")
    rows = {r["index"]: r for r in watch.observations(version["raw"])}
    for link in p["links"]:
        index = link["index"]
        row = rows[index]
        sid = link.get("step") or "garmin:" + p["id"] + ":" + index
        check(all(i == index or pair != [key, sid] for i, pair in entry["links"].items()))
        check(entry["links"].get(index, [key, sid]) == [key, sid])
        entry["links"][index] = [key, sid]
        old = o["actual"].get(sid, {})
        ex = link.get("exercise") or old.get("exercise") or next((x["exercise"] for x in o["work"] if x["id"] == sid), None)
        if not ex:
            ex = "generic:" + watch.digest(row["label"])
            data["exercises"].setdefault(ex, Exercise(id=ex, name=row["label"][:200]).model_dump() | {"generic": True})
        values = {k: v for k, v in row.items() if k in ("weight", "reps") and v is not None}
        manual = {k: v for k, v in old.items() if k != "source" and v is not None}
        observation = (manual | values if link.get("prefer_device") else values | manual) | {"exercise": ex}
        event = dict(step=sid, token=watch.digest([p["id"], index, observation]), actual=observation)
        if not link.get("step") and not old:
            event["add"] = ex
        status = o["status"]
        o["status"] = "live"
        execute(data, "record", dict(id=key, events=[event]), today)
        o["status"] = status
        if not old or link.get("prefer_device"):
            o["actual"][sid]["source"] = "garmin"
    if o["status"] == "live" and o["started"] == 0:
        execute(data, "finish", dict(id=key, events=[], at=int((summary.get("duration_s") or 0) * 1000)), today)


def match_import(data, entry, source, today):
    matches = entry.get("matches", {})
    if not matches or len(set(map(tuple, matches.values()))) != len(matches):
        return
    for key in entry["sent"]:
        o = data["sessions"].get(key)
        if not o or o["status"] != "planned":
            continue  # Manual or concurrent work requires conflict review.
        links = [dict(index=i, step=sid) for i, (dest, sid) in matches.items() if dest == key and i not in entry["links"]]
        if links:
            review(data, dict(id=source, destination=key, links=links), today)


def apply(data, action, payload, today):
    if action in ('exercise', 'starter', 'template', 'plan', 'delete'):
        check(payload['id'] not in data['archived'])
    if action == "priorities":
        ranges = sorted([Priority.model_validate(v).model_dump(mode="json") for v in payload["ranges"]], key=lambda x: x["start"])
        check(all(v["start"] <= v["end"] and (not i or ranges[i - 1]["end"] < v["start"]) for i, v in enumerate(ranges)))
        data["priorities"] = ranges
        return
    if action == "progression":
        check(type(payload["enabled"]) is bool)
        data["recommendations"] = payload["enabled"]
        return
    if action == "decision":
        from .strength_progress import decide

        decide(data, payload, today)
        expand(data, today)
        return
    if action == "review":
        review(data, payload, today)
        return
    if action == "watch":
        ids = payload["ids"]
        check(ids and len(ids) == len(set(ids)) and len({data["sessions"][k]["date"] for k in ids}) == 1)
        pairs = data.setdefault("pairs", {})
        for k, v in list(pairs.items()):
            if set(ids) & set(v):
                del pairs[k]
        for k in ids:
            check(data["sessions"][k]["status"] == "planned")
            data["sessions"][k]["excluded"] = bool(payload.get("exclude"))
            if not payload.get("approve"):
                data["sessions"][k]["separate"] = len(ids) == 1
        if len(ids) > 1:
            pairs[ids[0]] = ids
            if payload.get("remember"):
                templates = [data["sessions"][k]["template"] for k in ids]
                check(all(templates) and len(set(templates)) == len(ids))
                data.setdefault("pair_rules", []).append(templates)
        if payload.get("approve"):
            b = watch.preview([data["sessions"][k] for k in ids])
            check(watch.VERIFIED and b["payload"])
            for t, losses in b["differences"].items():
                data.setdefault("consent", {}).setdefault(t, []).extend(losses)
        return
    if action in ("start", "record", "finish", "save_template", "link"):
        execute(data, action, payload, today)
        return
    if action == "exercise":
        ex = Exercise.model_validate(payload)
        check(not ex.mapping or ex.mapping in CATALOG)
        check(all(i in data["exercises"] and i != ex.id for i in ex.substitutes))
        data["exercises"][ex.id] = ex.model_dump()
    elif action == "gym":
        gym = Gym.model_validate(payload)
        ids = [m.id for m in gym.equipment]
        check(len(set(ids)) == len(ids) and not any(m["id"] in ids for g in data["gyms"].values() if g["id"] != gym.id for m in g["equipment"]))
        if gym.default:
            for g in data["gyms"].values():
                g["default"] = False
        data["gyms"][gym.id] = gym.model_dump()
    else:
        schedule(data, action, payload, today)
    expand(data, today)


class Command(Model):
    action: Id
    payload: dict
    contract_revision: str
    revision: int
    approval: str = ""


def workspace(s, cmd=None) -> dict:
    from .strength_guidance import guidance, respond

    context = Measurements.resolve(s)
    if cmd:
        check(cmd.contract_revision == context.revision, i18n.N_("strength.unitsChanged"))
    context.check(s, write=True)
    today = services.training_today(s).isoformat()
    row = services._lock_meta(s, "strength")
    data = deepcopy(row.value) or dict(revision=0, exercises={}, gyms={}, sessions={}, templates={}, plans={}, archived={})
    if not data.get("migrated"):
        migrate(s, data, today)
    # Older workspaces kept archived records in the editable collections.
    retired = [k for section in ('plans', 'templates', 'exercises') for k in data[section] if k in data['archived']]
    for key in retired:
        delete_item(data, key, today)
    if retired or data.get("through") != today:
        expand(data, today)
        data["through"] = today
        row.value = deepcopy(data)
        s.add(row)
        if not cmd:
            s.commit()
    factor = LB_KG if context.imperial else 1
    result = dict(today=today, owner=current_user_id(), **context.metadata())
    if cmd:
        check(cmd.revision == data["revision"], i18n.N_("strength.dataChanged"))
        before = deepcopy(data["sessions"])
        if cmd.action == "respond":
            respond(data, cmd.payload, guidance(s, data, today)["prompts"])
        else:
            apply(data, cmd.action, convert(cmd.payload, factor), today)
        affected = [dict(v) for k, v in data["sessions"].items() if before.get(k) != v and v["status"] != "replaced"]
        for v in affected:
            if any(
                other["id"] != v["id"]
                and other["status"] == "planned"
                and other["date"] == v["date"]
                and {x["exercise"] for x in other["steps"]} & {x["exercise"] for x in v.get("steps", [])}
                for other in data["sessions"].values()
            ):
                v["overlap"] = True
        digest = hashlib.sha256(json.dumps([today, context.revision, data], sort_keys=True).encode()).hexdigest()
        if not cmd.approval:
            return result | dict(approval=digest, affected=convert(affected, 1 / factor))
        check(cmd.approval == digest, i18n.N_("strength.previewExpired"))
        data["revision"] += 1
        row.value = data
        s.add(row)
        s.commit()
    past = [o["date"] for o in data["sessions"].values() if o["date"] < today and o["status"] == "planned"]
    from .strength_progress import report

    public = {k: v for k, v in data.items() if k not in ('imports', 'deliveries', 'archived', 'aliases', 'pairs', 'pair_rules', 'consent')}
    public['sessions'] = {k: v for k, v in data['sessions'].items() if v['status'] != 'deleted'}
    public["progress"] = report(data, today)
    public.update(guidance(s, data, today))
    public["inbox"] = {
        k: dict(date=v["versions"][-1]["summary"]["date"], sets=list(watch.observations(v["versions"][-1]["raw"])), links=v["links"])
        for k, v in data.get("imports", {}).items()
    }
    account = services.garmin.workout_account_id() if watch.VERIFIED else None
    public["watch"] = list(watch.status(data, today, account))
    return (
        result
        | convert(public, 1 / factor)
        | {
            "verified": watch.VERIFIED,
            "catalog": CATALOG,
            "starters": {k: session(k)["title"] for k in SESSIONS},
            "covered": sorted(services._activity_covered(s, past)) if past else [],
        }
    )


def collect(s, activities):
    device = services.garmin
    incoming = [a for a in activities if a["sport"] == "strength_training"]
    if not incoming or not (account := device.workout_account_id()):
        return
    for a in incoming:
        raw = device.client().get_activity_exercise_sets(int(a["external_id"].split(":")[1]))
        row = services._lock_meta(s, "strength")
        data = deepcopy(row.value) or dict(revision=0, exercises={}, gyms={}, templates={}, plans={}, sessions={}, archived={})
        entry = watch.observe(data, account, a, raw)
        match_import(data, entry, watch.digest([account, a["external_id"]]), services.training_today(s).isoformat())
        if data != row.value:
            data["revision"] += 1
            row.value = data
            s.add(row)
        s.commit()


@router.post("/history")
def history(start: date | None = None, end: date | None = None, s: Session = Depends(get_session)):
    if (start is None) != (end is None) or (start and end and start > end):
        raise HTTPException(422, "Invalid date range")
    with services.garmin.activity_sync_lock, services.garmin.workout_lock:
        acts = services.garmin.fetch_activities(start, end) if start and end else services.garmin.fetch_all_activities()
        collect(s, acts)
    return workspace(s)


@router.post("/send")
def manual(revision: str, s: Session = Depends(get_session)):
    if not watch.VERIFIED:
        raise HTTPException(409, "Forerunner 970")
    deliver(s, revision=revision)
    return workspace(s)


def deliver(s, days=7, *, revision=None):
    if not watch.VERIFIED:
        return
    with services.garmin.workout_lock:
        today = workspace(s)["today"]
        row = services._lock_meta(s, "strength")
        data = deepcopy(row.value)

        def persist():
            current = services._lock_meta(s, "strength")
            if current.value["revision"] != data["revision"]:
                # A change during network IO must not lose an accepted remote ID or overwrite edits.
                current.value = current.value | {"deliveries": deepcopy(data["deliveries"])}
                s.add(current)
                s.commit()
                raise ValueError("Strength calendar changed during delivery")
            current.value = deepcopy(data)
            s.add(current)
            s.commit()

        account = services.garmin.workout_account_id()
        if revision is not None:
            check(account and any(b['revision'] == revision and b['eligible'] for b in watch.batches(data, today, days)),
                  i18n.N_('strength.previewExpired'))
        watch.reconcile(data, today, account, services.garmin, persist, days, revision=revision)


@router.get("")
def read(s: Session = Depends(get_session)):
    return workspace(s)


@router.post("")
def write(cmd: Command, s: Session = Depends(get_session)):
    try:
        return workspace(s, cmd)
    except (ValidationError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(422, str(exc)) from exc
