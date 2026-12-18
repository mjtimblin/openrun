"""Date-only conflict advice. A prompt has no effect on delivery until accepted."""

import math
import re
from copy import deepcopy
from datetime import date, timedelta

from sqlmodel import select

from . import services
from .db import Activity, PlannedWorkout
from .strength import check, nominal, options
from .strength_watch import digest


def lower(x):
    ex = x["details"]
    return bool(
        re.search(
            r"leg|quad|hamstring|glut|calf|calves|squat|lunge|deadlift|jump|plyo|explosi|pierna|muslo|gemelo|sentadilla|peso muerto|salto|isquio|cuádr",
            " ".join([ex["muscles"], ex["pattern"], ex["name"]]),
            re.I,
        )
    )


def muscles(steps):
    return {m.strip().casefold() for x in steps for m in x["details"]["muscles"].split(",") if m.strip()}


def prompt(data, o, today, races, runs, ready):
    day = date.fromisoformat(o["date"])
    plan = data["plans"].get(o["plan"], {})
    goals = plan.get("goals", [])
    focus = next((r["focus"] for r in data.get("priorities", []) if r["start"] <= o["date"] <= r["end"]), "balanced")
    legs = any(lower(x) for x in o["steps"])
    proposals = []
    for race in races:
        gap = (date.fromisoformat(race["date"]) - day).days
        priority = race["priority"]
        distance = race.get("distance_m") or 0
        span = 21 if distance >= 42000 else 14 if distance >= 21000 else 7
        if priority == "A" and 0 <= gap <= 2:
            proposals.append((100, "race", race["date"]))
        elif priority == "A" and 2 < gap <= span:
            proposals.append((55 if gap <= 7 or gap <= span // 2 else 35, "legs" if legs and gap <= 7 else "taper", race["date"]))
        elif priority == "B" and 0 <= gap <= 3 or priority == "C" and legs and 0 <= gap <= 1:
            proposals.append((35, "tune", race["date"]))
        elif -min(7, max(1, round(distance / 6000))) <= gap < 0:
            proposals.append((50 if priority == "A" else 30, "return", race["date"]))
    if not proposals:
        pct = {"running": 40, "balanced": 30, "strength": 15}[focus]
        if goals and goals[0]["kind"] == "running" and focus == "balanced":
            pct = 35
        for run in runs:
            if legs and 0 <= (date.fromisoformat(run["date"]) - day).days <= 1:
                proposals.append((pct, "run", run["date"]))
        if today == o["date"] and ready.get("as_of") == today and ready.get("status") in ("red", "amber"):
            proposals.append((50 if ready["status"] == "red" else 30, "recovery", today))
        targets = muscles(o["steps"])
        for other in data["sessions"].values():
            if other["status"] not in ("early", "done") or not 0 <= (day - date.fromisoformat(other["performed"])).days < 2:
                continue
            done = [x for x in other["work"] if not x["warmup"] and not other["actual"].get(x["id"], {}).get("skip", True)]
            if targets & muscles(done):
                proposals.append((pct, "muscles", other["performed"]))
    if not proposals:
        return None
    pct, reason, when = max(proposals)
    item = dict(id=o["id"], reason=reason, percent=pct, when=when, focus=focus)
    item["token"] = digest([item, o["date"], o["steps"]])
    if item["token"] not in data.get("responses", {}):
        return item
    return None


def guidance(s, data, today):
    if not data["sessions"]:
        return dict(prompts=[], runs=[], readiness={})
    plan = services.active_plan(s)
    races = services.list_races(s)
    if plan and (goal := plan.summary.get("race_date")) and not any(r["date"] == goal and r["priority"] == "A" for r in races):
        races.append(dict(date=goal, priority="A", distance_m={"marathon": 42195, "half": 21098}.get(plan.goal)))
    runs = [
        dict(date=w.date, type=w.data.get("type"))
        for w in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= today))
        if w.status in ("planned", "modified")
        and w.data.get("sport", "running") == "running"
        and w.data.get("type") in ("intervals", "long", "race", "threshold", "reps", "tempo", "hills", "race_pace")
        and (not w.plan_id or plan and w.plan_id == plan.id)
    ]
    readiness = services.readiness_today(s)
    prompts = []
    for o in data["sessions"].values():
        if o["status"] == "planned" and o["date"] >= today and not o.get("adjustment"):
            item = prompt(data, o, today, races, runs, readiness)
            if item:
                prompts.append(item)
    recent = str(date.fromisoformat(today) - timedelta(days=90))
    activity = [
        dict(date=a.date, trimp=a.trimp, duration=a.data.get("duration_s"), hr=a.data.get("avg_hr"))
        for a in s.exec(select(Activity).where(Activity.date >= recent, Activity.sport == "running").order_by(Activity.date))
    ]
    return dict(prompts=prompts, runs=activity, readiness={k: readiness.get(k) for k in ("status", "as_of", "confidence", "missing_inputs")})


def reduce_work(o):
    change = o["adjustment"]
    factor = 1 - change["percent"] / 100
    work = [x for x in o["steps"] if not x["warmup"]]
    if change["mode"] == "legs":
        o["steps"] = [x for x in o["steps"] if not lower(x)]
    elif change["mode"] == "sets":
        # Remove later rounds first; don't leave warm-ups for removed exercises.
        keep = sorted(work, key=lambda x: x["round"])[: max(1, round(len(work) * factor))]
        slots = {x["slot"] for x in keep}
        o["steps"] = [x for x in o["steps"] if x in keep or x["warmup"] and x["slot"] in slots]
    else:
        for x in work:
            if change["mode"] == "reps":
                for k in ("target", "right_target"):
                    if not x[k].endswith("s"):
                        x[k] = re.sub(r"\d+", lambda m: str(max(1, math.floor(int(m[0]) * factor))), x[k])
            else:
                assisted = x["details"]["loading"] == "assistance"
                for k in ("weight", "right"):
                    if x[k] is not None:
                        w = x[k] * (2 - factor if assisted else factor)
                        choices = options(w, x["machine"], assisted)
                        x[k] = choices[0] if choices else w
                x.update(nominal(x["details"], x, x["machine"].get("base")))
    if not any(not x["warmup"] for x in o["steps"]):
        o["status"] = "skipped"


def respond(data, p, prompts):
    item = next((v for v in prompts if v["token"] == p["token"]), None)
    if not item:
        raise ValueError("Expired recommendation")
    o = data["sessions"][item["id"]]
    choice = p["choice"]
    check(choice in ("accept", "custom", "skip", "keep"))
    data.setdefault("responses", {})[item["token"]] = item | dict(choice=choice)
    if choice == "keep":
        return
    o["baseline"] = deepcopy(o["steps"])
    mode = "legs" if item["reason"] == "legs" else "sets"
    pct = item["percent"]
    if choice == "custom":
        mode, pct = p["mode"], p["percent"]
        check(mode in ("sets", "weight", "reps") and type(pct) is int and 1 <= pct < 100)
    o["adjustment"] = item | dict(mode=mode, percent=pct)
    if choice == "skip" or pct == 100:
        o["status"] = "skipped"
    else:
        reduce_work(o)
