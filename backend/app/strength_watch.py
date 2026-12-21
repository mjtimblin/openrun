"""Strength delivery ledger. Connect catalogue evidence is not device verification."""

import hashlib
import json
from collections.abc import Iterator
from copy import deepcopy
from datetime import date, timedelta

from garminconnect.exercises import EXERCISES
from garminconnect.workout import StrengthWorkout, WorkoutSegment, create_strength_exercise_step, create_strength_rest_step, create_strength_timed_step

CATALOG = {f"{e['category']}:{e['exercise']}": e["display_name"] for e in EXERCISES if e["exercise"]}
# No configuration or client request can waive the 970 hardware gate.
VERIFIED = False


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def preview(members) -> dict:
    steps, correspondence, differences, blocks = [], [], {}, set()
    for o in members:
        for x in o["steps"]:
            ex = x["details"]
            mapping = ex["mapping"]
            if mapping not in CATALOG:
                blocks.add("mapping")
                continue
            if ex["loading"] not in ("total", "none") or ex["independent"] or ex["per_side"] or x["right"] is not None or x["right_target"]:
                blocks.add("load convention")
                continue
            if ex["loading"] != "none" and x["weight"] is None:
                blocks.add("unknown weight")
                continue
            if x.get("alternatives"):
                blocks.add("equipment")
                continue
            target = x["target"]
            timed = target.endswith("s")
            if not target.removesuffix("s").isdigit():
                blocks.add("target")
                continue
            notes = [x["name"], x["instruction"]]
            losses = []
            if x["warmup"]:
                notes.append("Warm-up")
                losses.append("warmup-note")
            for field in ("rir", "rpe"):
                if x[field] is not None:
                    notes.append(f"{field.upper()} {x[field]}")
                    losses.append(field + "-note")
            if losses:
                differences.setdefault(o["template"] or o["id"], set()).update(losses)
            category, name = mapping.split(":")
            make = create_strength_timed_step if timed else create_strength_exercise_step
            order = len(steps) + 1
            steps.append(make(category, order, int(target.removesuffix("s")), name, x["weight"], " · ".join(filter(None, notes))))
            correspondence.append(dict(session=o["id"], step=x["id"], order=order))
            if x["rest"]:
                steps.append(create_strength_rest_step(x["rest"], order + 1))
    payload = None
    if steps and not blocks:
        segment = WorkoutSegment(segmentOrder=1, sportType={"sportTypeId": 5, "sportTypeKey": "strength_training"}, workoutSteps=steps)
        payload = StrengthWorkout.model_validate(
            dict(workoutName=" + ".join(o["name"] for o in members), estimatedDurationInSecs=0, workoutSegments=[segment])
        ).to_dict()
    return dict(
        payload=payload,
        steps=correspondence,
        blocks=sorted(blocks),
        differences={k: sorted(v) for k, v in differences.items()},
        revision=digest(members),
        date=members[0]["date"],
    )


def upload(client, payload):
    return client.upload_strength_workout(StrengthWorkout.model_validate(payload))


def batches(data, today, days=7) -> Iterator[dict]:
    end = (date.fromisoformat(today) + timedelta(days=days)).isoformat()
    eligible = {k: o for k, o in data["sessions"].items() if o["status"] == "planned" and today <= o["date"] <= end and not o.get("excluded")}
    groups = list(data.get("pairs", {}).values())
    for templates in data.get("pair_rules", []):
        for day in sorted({o["date"] for o in eligible.values()}):
            matches = [[k for k, o in eligible.items() if o["date"] == day and o["template"] == t] for t in templates]
            if all(len(m) == 1 and not eligible[m[0]].get("separate") for m in matches):
                groups.append([m[0] for m in matches])
    for ids in groups + [[k] for k in eligible]:
        if not all(k in eligible for k in ids) or len({eligible[k]["date"] for k in ids}) != 1:
            continue
        members = [eligible.pop(k) for k in ids]
        plan = preview(members)
        pending = [(t, d) for t, losses in plan["differences"].items() for d in losses if d not in data.get("consent", {}).get(t, [])]
        yield plan | dict(ids=ids, pending=pending, eligible=bool(VERIFIED and plan["payload"] and not pending))


def status(data, today, account):
    ledger = data.get("deliveries", {}).get(account, {})
    for b in batches(data, today):
        current = ledger.get(b["revision"], {})
        previous = any(
            row.get("remote") and not row.get("removed") and rev != b["revision"] and set(row["ids"]).intersection(b["ids"]) for rev, row in ledger.items()
        )
        state = "review" if b["pending"] or b["blocks"] else "pending"
        if current and not current.get("removed"):
            state = current["state"]
        yield {k: v for k, v in b.items() if k not in ("payload", "steps")} | dict(state=state, previous=previous)


def reconcile(data, today, account, device, persist, days=7, *, revision=None):
    """Persist intent before IO. An ambiguous upload requires reconciliation, never blind retry."""
    if not VERIFIED or not account:
        return
    ledger = data.setdefault("deliveries", {}).setdefault(account, {})
    desired: dict[str, dict] = {b["revision"]: b for b in batches(data, today, days) if b["eligible"]}
    if revision is not None:
        if revision not in desired:
            return
        desired = {revision: desired[revision]}
    for rev, row in ledger.items():
        if revision is not None and not set(row["ids"]).intersection(desired[revision]["ids"]):
            continue
        if row["date"] < today or rev in desired or row.get("removed") or not row.get("remote"):
            continue
        if any(data["sessions"][k]["status"] in ("live", "early", "done") for k in row["ids"]):
            continue
        if device.owns_workout(row["remote"], account):
            device.delete_workout(row["remote"])
            row["removed"] = True
            persist()
    for rev, b in desired.items():
        row = ledger.get(rev)
        if not row or row.get("removed"):
            row = deepcopy(b) | dict(sent=[deepcopy(data["sessions"][k]) for k in b["ids"]], state="uploading")
            ledger[rev] = row
            persist()
            try:
                response = upload(device.client(), b["payload"])
                if not response.get("workoutId"):
                    raise ValueError("No remote ID")
                row.update(remote=str(response["workoutId"]), state="pending")
            except Exception:
                row["state"] = "review"
            persist()
        if not row.get("remote"):
            continue
        try:
            if not device.workout_is_scheduled(row["remote"], row["date"]):
                device.schedule_workout(row["remote"], row["date"])
            row["state"] = "sent" if device.workout_is_scheduled(row["remote"], row["date"]) else "pending"
        except Exception:
            row["state"] = "failed"
        persist()


def observe(data, account, summary, raw):
    key = digest([account, summary["external_id"]])
    entry = data.setdefault("imports", {}).setdefault(key, dict(versions=[], links={}))
    version = dict(summary=summary, raw=raw)
    if version not in entry["versions"]:
        entry["versions"].append(version)
    # Device gate: never correlate on activity name, date or set position alone.
    remote = (raw or {}).get("workoutId")
    rows = [r for r in data.get("deliveries", {}).get(account, {}).values() if remote and r.get("remote") == str(remote)]
    if VERIFIED and len(rows) == 1:
        delivery = rows[0]
        entry["sent"] = {o["id"]: o for o in delivery["sent"]}
        entry["revision"] = delivery["revision"]
        entry["matches"] = {}
        for item in observations(raw):
            source = raw["exerciseSets"][int(item["index"])]
            order = source.get("workoutStepOrder")
            match = next((m for m in delivery["steps"] if m["order"] == order), None)
            if not match:
                continue
            step = next(x for x in entry["sent"][match["session"]]["steps"] if x["id"] == match["step"])
            if step["details"]["mapping"] == f"{source.get('category')}:{source.get('exercise')}":
                entry["matches"][item["index"]] = [match["session"], match["step"]]
    return entry


def observations(raw) -> list[dict]:
    result = []
    for i, item in enumerate((raw or {}).get("exerciseSets") or []):
        if item.get("setType") != "ACTIVE":
            continue
        unit = item.get("weightUnit")
        weight = item.get("weight")
        # Never assume the wire unit from the display setting or magnitude.
        scale = {"kg": 1, "g": 0.001, "lb": 0.45359237}.get(str(unit).lower())
        result.append(
            dict(
                index=str(i),
                reps=item.get("repetitionCount"),
                weight=weight * scale if scale and isinstance(weight, (int, float)) else None,
                label=str(item.get("exercises") or item.get("category") or "?"),
                unit=str(unit or "?"),
            )
        )
    return result
