"""Rebuild evidence from locked sets. Decisions alone write future prescriptions."""

import math
from collections import defaultdict
from copy import deepcopy
from datetime import date, timedelta

from .strength import Template, check, nominal, resolve
from .strength_watch import digest


def outcome(x, a):
    if not a or a["skip"] or x["exercise"] != a["exercise"]:
        return "partial"
    if a["limited"] or any(x[k] is not None and a[k] is not None and (a[k] - x[k]) * direction > 0 for k, direction in [("rir", -1), ("rpe", 1)]):
        return "effort"
    ex = x["details"]
    states = []
    sides = [False, True] if x["progression"]["both"] and (ex["independent"] or x["right_target"]) else [False]
    for right in sides:
        t = (x["right_target"] if right else "") or x["target"]
        reps = a["seconds"] if t.endswith("s") else a["right_reps"] if right else a["reps"]
        if t == "AMRAP":
            t = str(x["progression"]["amrap"] or "?")
        if reps is None or t == "?":
            return "unknown"
        bounds = [float(n) for n in t.rstrip("+s").split("-")]
        states.append("miss" if reps < bounds[0] else "range" if reps < bounds[-1] else "success")
        expected = x["right"] if right and x["right"] is not None else x["weight"]
        actual = a["right"] if right and a["right"] is not None else a["weight"]
        if expected is not None:
            if actual is None:
                return "unknown"
            if (actual - expected) * (-1 if ex["loading"] == "assistance" else 1) < -1e-7:
                states.append("miss")
        if x["band"] and x["band"] != a["band"]:
            return "unknown"
    return next(k for k in ("miss", "range", "success") if k in states)


def volume(x, a):
    ex = x["details"]
    n = a["reps"]
    w = a["weight"]
    if n is None or w is None or ex.get("generic"):
        return None
    if ex["independent"] or ex["loading"] == "each":
        r = a["right_reps"]
        if r is None and ex["independent"]:
            return None
        if ex["loading"] in ("stack", "each", "total"):
            rw = w if a["right"] is None else a["right"]
            if r is None and ex["movement"] == "alternating" and not ex["per_side"]:
                return n * w if rw == w else None
            return n * w + (n if r is None else r) * rw
    total = nominal(ex, a, x["machine"].get("base")).get("nominal")
    if total is None:
        return None
    if ex["per_side"] and ex["movement"] in ("alternating", "unilateral"):
        if ex["independent"]:
            return None  # No evidence of how base resistance is divided between arms.
        n += n if a["right_reps"] is None else a["right_reps"]
    return total * n


def proposal(slot, ex, steps, kind, token):
    cfg = slot["progression"] or ex["progression"]
    strategy = slot["strategy"] or ex["strategy"]
    sets = deepcopy(slot["sets"])
    work = [t for t in sets if not t["warmup"]]
    down = kind not in ("increase", "advance")
    scale = 1 - cfg["reduction"] / 100
    ctx = steps[0]["context"]
    machine = steps[0]["machine"]
    result = {"sets": sets, "strategy": strategy}
    if strategy == "sets":
        count = math.floor(len(work) * scale) if down else len(work) + cfg["amount"]
        if not 1 <= count <= min(cfg["limit"] or 100, 100 - len(sets) + len(work)):
            return None
        for t in work[count:]:
            sets.remove(t)
        for i in range(len(work), count):
            sets.append(deepcopy(work[-1]) | {"id": token + str(i)})
        return result
    if strategy in ("reps", "duration", "double"):
        fields = [(t, k) for t in work for k in ("target", "right_target") if t[k]]
        if any(t[k] in ("?", "AMRAP") or t[k].endswith("s") != (strategy == "duration") for t, k in fields):
            return None
        for t, k in fields:
            bounds = t[k].rstrip("s+").split("-")
            n = int(bounds[0])
            if strategy == "double" and not down:
                if len(bounds) != 2:
                    return None
                floor = t["floors"].setdefault(k, n)
                t[k] = str(min(n + cfg["amount"], int(bounds[-1])) if kind == "advance" else floor) + "-" + bounds[-1]
                continue
            n = math.floor(n * scale) if down else n + cfg["amount"]
            if n < 1 or cfg["limit"] and n > cfg["limit"]:
                return None
            t[k] = str(n) + ("-" + str(int(bounds[1]) + n - int(bounds[0])) if len(bounds) > 1 else t[k][len(bounds[0]) :])
        if strategy != "double" or down or kind == "advance":
            return result
    assisted = ex["loading"] == "assistance"
    if (strategy == "assistance") != assisted or ex["loading"] in ("none", "band"):
        return None
    sign = -1 if down != assisted else 1
    step = machine.get("increment")
    amount = cfg["increment"] or step
    if not amount and not down:
        return None
    for t in work:
        load = resolve(ex, machine["id"], t["loads"])
        if load["weight"] is None:
            return None
        for field in ("weight", "right"):
            w = load[field]
            if w is None:
                continue
            new = w + sign * (w * (1 - scale) if down else amount)
            if step:
                new = (math.ceil(new / step - 1e-8) if sign > 0 else math.floor(new / step + 1e-8)) * step
            if new < 0 or new == w or new > min(cfg["ceiling"] or math.inf, machine.get("maximum") or math.inf) + 1e-8:
                return None
            if load["sources"][field] == "template":
                t["loads"][ctx][field] = new
            else:
                result.setdefault("saved", {})[field] = new
    return result


def report(data, today):
    rows = []
    tracks = defaultdict(list)
    finished = sorted((o for o in data["sessions"].values() if o["status"] in ("done", "early")), key=lambda o: (o["performed"], o["started"]))
    for o in finished:
        by_slot = defaultdict(list)
        for x in o["steps"]:
            if not x["warmup"]:
                by_slot[x["slot"]].append(x)
        for x in o["work"]:
            a = o["actual"].get(x["id"])
            if not a or a["skip"]:
                continue
            ex = x["details"]
            w, n = a["weight"], a["reps"]
            estimate = None
            if not ex.get("generic") and ex["loading"] == "total" and ex["movement"] == "combined" and w and n and 1 <= n <= 10:
                estimate = w if n == 1 else w * (1 + n / 30)
            rows.append(
                dict(
                    session=o["id"],
                    date=o["performed"],
                    exercise=x["exercise"],
                    context=x["context"],
                    loading=ex["loading"],
                    muscles=ex["muscles"],
                    warmup=x["warmup"],
                    weight=w,
                    reps=n,
                    right=a["right"],
                    right_reps=a["right_reps"],
                    seconds=a["seconds"],
                    volume=volume(x, a),
                    estimate=estimate,
                    state="extra" if x.get("extra") or x.get("substitute") else outcome(x, a),
                )
            )
        if not o["template"] or o.get("adjustment") or o.get("uncertain_revision"):
            continue
        for sid, steps in by_slot.items():
            x = steps[0]
            states = [outcome(y, o["actual"].get(y["id"])) for y in steps]
            if all(s == "partial" for s in states):
                continue
            state = next(k for k in ("partial", "unknown", "effort", "miss", "range", "success") if k in states)
            tracks[o["template"], sid, x["exercise"], x["context"]].append((o["id"], steps, state))
    suggestions = []
    for (tid, sid, eid, ctx), history in tracks.items():
        ex = data["exercises"][eid]
        slot = next((s for g in data["templates"][tid]["groups"] for s in g["slots"] if s["id"] == sid and s["exercise"] == eid), None)
        if not slot or ex.get("generic") or tid in data["archived"] or eid in data["archived"]:
            continue
        cfg = slot["progression"] or ex["progression"]
        strategy = slot["strategy"] or ex["strategy"]
        if strategy == "off" or not data.get("recommendations", True):
            continue
        scope = digest([tid, sid, eid, ctx])
        excluded = set(data.get("resets", {}).get(scope, []))
        wins = losses = holds = within = 0
        evidence = []
        current = {t["id"]: t for t in slot["sets"] if not t["warmup"]}
        for key, steps, state in history:
            if key in excluded:
                continue
            if set(current) != {x["set"] for x in steps} or any(not matches(ex, current[x["set"]], x) for x in steps):
                wins = losses = holds = within = 0
                evidence = []
                continue
            evidence.append([key, state])
            if state == "success":
                wins += 1
                within = 0
                losses = holds = 0
            elif state == "miss":
                losses += 1
                within = 0
                wins = holds = 0
            elif state == "range":
                within += 1
                wins = losses = holds = 0
            elif state == "effort":
                holds += 1
        if not evidence:
            continue
        kind = (
            "effort"
            if holds >= 2
            else "increase"
            if wins >= cfg["successes"]
            else "deload"
            if losses >= cfg["deload"]
            else "review"
            if losses >= cfg["review"]
            else "repeat"
        )
        if strategy == "double" and within >= cfg["successes"] and holds < 2:
            kind = "advance"
        token = digest([scope, evidence, slot, ex["loads"], cfg])
        decision = data.get("decisions", {}).get(token, {})
        if decision.get("choice") == "dismiss" or decision.get("until", "") > today:
            continue
        change = proposal(slot, ex, history[-1][1], kind, token) if kind in ("increase", "advance", "review", "deload") else None
        suggestions.append(
            dict(
                id=token,
                scope=scope,
                template=tid,
                slot=sid,
                exercise=eid,
                context=ctx,
                wins=wins,
                losses=losses,
                holds=holds,
                kind=kind,
                change=change,
                history=[k for k, _, _ in history],
            )
        )
    return dict(rows=rows, suggestions=suggestions)


def matches(ex, t, x):
    load = resolve(ex, x["machine"]["id"], t["loads"])
    return (
        load["context"] == x["context"]
        and all(load[k] == x[k] for k in ("weight", "right", "band"))
        and all(t[k] == x[k] for k in ("target", "right_target", "rir", "rpe"))
    )


def decide(data, p, today):
    item = next((i for i in report(data, today)["suggestions"] if i["id"] == p["id"]), None)
    choice = p["choice"]
    if not item:
        raise ValueError("Expired recommendation")
    check(choice in ("accept", "dismiss", "snooze"))
    record = dict(item, choice=choice, date=today)
    if choice == "snooze":
        record["until"] = str(date.fromisoformat(today) + timedelta(days=7))
    if choice == "accept":
        change = item["change"]
        check(change)
        template = data["templates"][item["template"]]
        slot = next(s for g in template["groups"] for s in g["slots"] if s["id"] == item["slot"])
        slot["sets"] = change["sets"]
        Template.model_validate(template)
        if "saved" in change:
            data["exercises"][item["exercise"]]["loads"][item["context"]].update(change["saved"])
        data.setdefault("resets", {})[item["scope"]] = item["history"]
    data.setdefault("decisions", {})[item["id"]] = record
