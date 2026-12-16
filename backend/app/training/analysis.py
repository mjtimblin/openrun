"""Post-workout analysis: real laps vs the planned workout, and automatic pace insights.

Garmin records one lap per executed workout step (`wktStepIndex` = stepOrder - 1 of the uploaded
workout, repeats share the child's index), so each lap maps back to the planned step and its
pace range.

Session verdict (quality sessions only, i.e. steps at marathon pace or faster):
- too_easy: work reps on average >= 2 % faster than the fast end of the range, without HR above
  the zone ceiling (threshold work <= LTHR + 2 %). Fitness has likely improved.
- too_hard: >= half of the work reps >= 3 % slower than the slow end, or threshold work with HR
  > LTHR + 5 % while on pace. Paces are too ambitious or fatigue is high.
- on_target otherwise.
Pace insight (like Runna's): 2 of the last 3 analysed quality sessions (21 days) in the same
direction -> VDOT ±0.5, at most once every 7 days and never within 10 days of a goal race.
This is conservative on purpose: one great day (or a hot one) should not move all the paces.
"""

from __future__ import annotations

import datetime as dt
from statistics import median
from typing import Final

from ..i18n import _

QUALITY_ZONES = {"marathon", "half", "threshold", "ten_k", "five_k", "interval", "repetition"}
HR_CHECKED = {"marathon", "half", "threshold"}  # HR lags too much in short I/R reps to judge
EASY_ZONES = {"recovery", "easy", "long"}

# Broad estimates for the entire planned session (including easy parts), not
# targets for repetitions or thresholds for changing the training plan.
SESSION_RPE = {
    "recovery": (1, 3), "easy": (2, 4), "strides": (2, 5), "long": (3, 6),
    "progression": (4, 7), "fartlek": (4, 7), "hills": (5, 8), "tempo": (5, 8),
    "threshold": (5, 8), "intervals": (6, 9), "reps": (5, 8), "race_pace": (5, 8),
    "race": (7, 10),
}
FEEDBACK_HISTORY_DAYS: Final = 42
MIN_PERSONAL_RATINGS = 5


def perceived_effort_note(evaluation: dict, workout_type: str | None) -> str | None:
    bounds = SESSION_RPE.get(workout_type or "")
    rpe = evaluation.get("rpe")
    if bounds and rpe is not None and not bounds[0] <= rpe <= bounds[1]:
        return _("training.analysis.perceivedEffortEstimate", rpe=rpe, low=bounds[0], high=bounds[1])
    return None


def feedback_trends(current: list[dict], prior: list[dict]) -> list[dict]:
    """Compare only recorded RPE on like-for-like planned session types."""
    out = []
    for kind in SESSION_RPE:
        ratings = [r["rpe"] for r in current if r.get("workout_type") == kind and "rpe" in r]
        if not ratings:
            continue
        previous = [r["rpe"] for r in prior if r.get("workout_type") == kind and "rpe" in r]
        if not previous:
            continue
        trend = {"workout_type": kind, "rated_runs": len(ratings), "median_rpe": median(ratings),
                 "prior_rated_runs": len(previous)}
        # A sparse sample can be counted, but isn't an athlete baseline.
        if len(previous) >= MIN_PERSONAL_RATINGS:
            trend["personal_median_rpe"] = median(previous)
        out.append(trend)
    return out


def step_index_map(steps: list[dict]) -> dict[int, dict]:
    """stepOrder-1 -> step, in the same pre-order numbering used when uploading to Garmin."""
    out: dict[int, dict] = {}
    counter = [0]

    def walk(items: list[dict]) -> None:
        for st in items:
            idx = counter[0]
            counter[0] += 1
            if st.get("kind") == "repeat":
                walk(st.get("steps") or [])
            else:
                out[idx] = st

    walk(steps)
    return out


def normalize_laps(raw: list[dict]) -> list[dict]:
    laps = []
    for lp in raw:
        dist = lp.get("distance")
        dur = lp.get("movingDuration")
        if dur is None:
            dur = lp.get("duration")
        laps.append({
            "i": lp.get("lapIndex"), "type": (lp.get("intensityType") or "").upper(), "step": lp.get("wktStepIndex"),
            "distance_m": round(dist, 1) if dist is not None else None, "duration_s": round(dur, 1) if dur is not None else None,
            "pace": round(dur / (dist / 1000), 1) if dist is not None and dist > 50 and dur else None,
            "avg_hr": lp.get("averageHR"), "max_hr": lp.get("maxHR"), "compliance": lp.get("directWorkoutComplianceScore"),
        })
    return laps


def analyze(laps: list[dict], planned: dict | None, lthr: int | None = None) -> dict:
    """laps: normalize_laps output. planned: workout dict (steps with zone/pace_slow/pace_fast)."""
    steps = step_index_map(planned.get("steps") or []) if planned else {}
    rows, work = [], []
    for lp in laps:
        st = steps.get(lp["step"]) if lp["step"] is not None else None
        row = {**lp, "zone": st.get("zone") if st else None, "kind": st.get("kind") if st else None,
               "target": [st.get("pace_slow"), st.get("pace_fast")] if st and st.get("pace_slow") else None, "status": None, "dev_pct": None}
        if row["target"] and all(v is not None and v > 0 for v in row["target"]) and lp["pace"] and (lp["distance_m"] or 0) >= 150:
            slow, fast = row["target"]
            if lp["pace"] < fast:
                row["dev_pct"] = round((fast - lp["pace"]) / fast * 100, 1)  # positive = faster than range
                row["status"] = "fast" if row["dev_pct"] > 2 else "ok"
            elif lp["pace"] > slow:
                row["dev_pct"] = round(-(lp["pace"] - slow) / slow * 100, 1)
                row["status"] = "slow" if row["dev_pct"] < -2 else "ok"
            else:
                row["dev_pct"], row["status"] = 0.0, "ok"
            if st.get("kind") == "run" and row["zone"] in QUALITY_ZONES:
                work.append(row)
        rows.append(row)

    out: dict = {"laps": rows, "n_work": len(work), "verdict": None, "notes": []}
    if planned:
        easy_rows = [r for r in rows if r["zone"] in EASY_ZONES and r["kind"] == "run" and r["dev_pct"] is not None]
        if easy_rows and sum(r["dev_pct"] for r in easy_rows) / len(easy_rows) > 5:
            out["notes"].append(_("training.analysis.easyPartsWereToo"))
    if not work:
        return out
    on = sum(1 for r in work if r["status"] == "ok")
    avg_dev = sum(r["dev_pct"] for r in work) / len(work)
    slow_n = sum(1 for r in work if r["dev_pct"] < -3)
    hr_work = [r for r in work if r["zone"] in HR_CHECKED and r["avg_hr"]]
    hr_avg = sum(r["avg_hr"] for r in hr_work) / len(hr_work) if hr_work else None
    out.update(on_target_pct=round(on / len(work) * 100), avg_dev_pct=round(avg_dev, 1), work_hr=round(hr_avg) if hr_avg else None)

    if slow_n * 2 >= len(work) or (lthr and hr_avg and hr_avg > lthr * 1.05 and avg_dev >= -2):
        out["verdict"] = "too_hard"
        out["notes"].append(_("training.analysis.repsWereHarderThan"))
    elif avg_dev >= 2 and not (lthr and hr_avg and hr_avg > lthr * 1.02):
        out["verdict"] = "too_easy"
        out["notes"].append(_("training.analysis.repsFasterThanTarget"))
    else:
        out["verdict"] = "on_target"
        out["notes"].append(_("training.analysis.sessionWithinTargetPaces"))
    return out


def session_order(row: dict) -> tuple:
    return row["date"], row.get("start") or "", row.get("id") or 0


def pace_insight(sessions: list[dict], today: dt.date, last_change: str | None, goal_race: str | None,
                 vdot: float) -> dict | None:
    """Evaluate the latest three distinct, eligible quality sessions."""
    ordered = sorted(sessions, key=session_order)
    eligible = {}
    for index, row in enumerate(ordered):
        if (row.get("verdict") in ("too_easy", "too_hard", "on_target")
                and 0 <= (today - dt.date.fromisoformat(row["date"])).days <= 21
                and (not last_change or row["date"] > last_change or row.get("after_boundary"))):
            eligible[row.get("id", f"legacy:{index}")] = row
    recent = list(eligible.values())[-3:]
    if len(recent) < 2:
        return None
    if last_change and (today - dt.date.fromisoformat(last_change)).days < 7:
        return None
    if goal_race and 0 <= (dt.date.fromisoformat(goal_race) - today).days <= 10:
        return None
    easy = sum(1 for x in recent if x["verdict"] == "too_easy")
    hard = sum(1 for x in recent if x["verdict"] == "too_hard")
    if easy >= 2 and hard == 0:
        direction, reason = 1, _("training.analysis.lastQualitySessionsWere", n=easy, total=len(recent))
    elif hard >= 2:
        direction, reason = -1, _("training.analysis.lastQualitySessionsWereHarder", n=hard, total=len(recent))
    else:
        return None
    return {"from": vdot, "to": round(vdot + direction * 0.5, 1), "reason": reason, "evidence": recent}
