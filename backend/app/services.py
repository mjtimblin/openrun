"""Domain services shared by the REST API and the AI coach tools."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import math
import os
from collections import defaultdict
from dataclasses import asdict
from time import time as epoch_time

from sqlalchemy import and_, or_, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlmodel import Session, col, select

from . import i18n, share_image
from .db import Activity, Athlete, GarminWorkoutUpload, Meta, Plan, PlannedWorkout, Race, User, Wellness, engine
from .i18n import N_, _, language_name
from .integrations.garmin import GARMIN_FORMAT, auth_error_message, cleanup_stop_reason, cooling_down, garmin, note_error
from .tenancy import current_user_id
from .training import adapt, load, matching
from .training import records as R
from .training import workouts as W
from .training.plan import TYPE_FAMILY, PlanRequest, _fit_native, alternatives, generate_plan, resolve_vdot, week_monday
from .training.vdot import RACE_DISTANCES_M, fmt_time, parse_time, race_predictions, training_paces, vdot_from_race
from .units import METRIC_POLICY, MILE_M, elevation, pace, pace_range, policy_for, validate_unit_system
from .units import distance as units_distance
from .units import duration as units_duration

log = logging.getLogger(__name__)


def get_athlete(s: Session, *, commit: bool = True) -> Athlete:
    a = s.exec(select(Athlete)).first()
    if not a:
        a = Athlete()
        s.add(a)
        if commit:
            s.commit()
            s.refresh(a)
        else:
            s.flush()
    return a


def athlete_profile(s: Session) -> dict:
    a = get_athlete(s)
    out = a.model_dump()
    if a.vdot:
        out["paces"] = training_paces(a.vdot).as_dict()
        out["predictions"] = race_predictions(a.vdot)
    if a.max_hr and a.rest_hr:
        out["hr_zones"] = load.hr_zones(a.max_hr, a.rest_hr, a.lthr)
    return out


def update_athlete(s: Session, **fields) -> dict:
    _set_athlete_fields(s, fields)
    s.commit()
    return athlete_profile(s)


def _set_athlete_fields(s: Session, fields: dict) -> None:
    if fields.keys() & {"id", "user_id"}:
        raise ValueError("Athlete identity fields cannot be updated")
    a = get_athlete(s, commit=False)
    for k, v in fields.items():
        if v is not None and k in Athlete.model_fields:
            setattr(a, k, v)
    s.add(a)


def set_race_result(s: Session, distance: str, time: str) -> dict:
    v = vdot_from_race(RACE_DISTANCES_M[distance], parse_time(time))
    update_athlete(s, vdot=round(v, 1), vdot_source=f"race {distance} {time}")
    return athlete_profile(s)


def active_plan(s: Session) -> Plan | None:
    return s.exec(select(Plan).where(Plan.active == True).order_by(Plan.id.desc())).first()  # noqa: E712


def create_plan(s: Session, params: dict, *, preview: bool = False) -> dict:
    p = dict(params)
    for k in ("start_date", "race_date"):
        if p.get(k):
            p[k] = dt.date.fromisoformat(p[k])
    explicit_start = bool(p.get("start_date"))
    if explicit_start:
        p["start_date"] = week_monday(p["start_date"])
    else:
        p["start_date"] = dt.date.today() + dt.timedelta(days=1)
    if p.get("goal_time") and not p.get("goal_time_s"):
        p["goal_time_s"] = parse_time(p.pop("goal_time"))
    p.pop("goal_time", None)
    if p.get("recent_race_time") and not p.get("recent_race_time_s"):
        p["recent_race_time_s"] = parse_time(p.pop("recent_race_time"))
    p.pop("recent_race_time", None)
    # get_athlete would create a profile before we've validated the plan.
    a = s.exec(select(Athlete)).first()
    if a and a.vdot and not p.get("vdot") and not p.get("recent_race_distance"):
        p["vdot"] = a.vdot
    if a and a.age and not p.get("age"):
        p["age"] = a.age
    if p.get("seed") is None:  # different session formats per athlete, stable for the same request
        try:
            uid = current_user_id()
        except Exception:  # noqa: BLE001 - scripts/tests without a user context
            uid = 0
        p["seed"] = uid * 100_003 + p["start_date"].toordinal()
    p["prescription_policy"] = policy_for(get_settings(s)["unit_system"])
    req = PlanRequest(**{k: v for k, v in p.items() if k in PlanRequest.__dataclass_fields__})
    summary = generate_plan(req, explicit_start=explicit_start)
    if preview:
        weeks = summary["weeks"]
        runs = (w["distance_km"] for week in weeks for w in week["workouts"]
                if w["sport"] == "running" and w["type"] != "race")
        return {"name": summary["name"], "warnings": summary["warnings"],
                "weekly_km": [week["planned_km"] for week in weeks], "longest_km": max(runs, default=0)}
    if not a or not a.vdot or p.get("recent_race_distance"):
        _set_athlete_fields(s, {"vdot": round(resolve_vdot(req), 1), "vdot_source": "plan setup"})

    plan = Plan(name=summary["name"], goal=summary["goal"],
                request={k: v if v is None or isinstance(v, (bool, int, float, list)) else str(v) for k, v in {**params, "prescription_policy": req.prescription_policy}.items()},
                summary={k: v for k, v in summary.items() if k != "weeks"})
    with garmin.workout_lock:
        _match_write_guard(s)
        for old in s.exec(select(Plan).where(Plan.active == True)).all():  # noqa: E712
            old.active = False
            s.add(old)
            for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.plan_id == old.id, PlannedWorkout.status == "planned")).all():
                _detach_garmin_uploads(s, pw.id)
                s.delete(pw)
        s.add(plan)
        s.flush()
        for wk in summary["weeks"]:
            for w in wk["workouts"]:
                s.add(PlannedWorkout(plan_id=plan.id, date=w["date"], week=wk["index"], data=w))
        plan.summary = {**plan.summary, "weeks": [{k: v for k, v in wk.items() if k != "workouts"} for wk in summary["weeks"]]}
        s.commit()
    return plan_overview(s)


def plan_overview(s: Session) -> dict | None:
    plan = active_plan(s)
    if not plan or not plan.summary.get("start_date"):
        return None
    pws = s.exec(select(PlannedWorkout).where(PlannedWorkout.plan_id == plan.id).order_by(PlannedWorkout.date)).all()
    meta = {w["index"]: w for w in plan.summary.get("weeks", [])}
    weeks: dict[int, list] = defaultdict(list)
    for pw in pws:
        # Older race entries could create a workout beyond the generated plan.
        if pw.data.get("race_id") and pw.week not in meta:
            continue
        weeks[pw.week].append(workout_dict(pw, get_settings(s)["unit_system"]))
    start = dt.date.fromisoformat(plan.summary["start_date"])
    acts = s.exec(select(Activity).where(Activity.sport == "running", Activity.date >= start.isoformat())).all()

    def week_info(i: int) -> dict:
        mon = start + dt.timedelta(weeks=i - 1)
        sun = mon + dt.timedelta(days=6)
        done = sum((a.data.get("distance_m") or 0) for a in acts if mon.isoformat() <= a.date <= sun.isoformat()) / 1000
        planned = sum(w.get("distance_km") or 0 for w in weeks[i] if w.get("sport") == "running" and w["status"] != "skipped")
        return {"start": mon.isoformat(), "end": sun.isoformat(), "done_km": done, "planned_km": planned}

    return {
        "id": plan.id, "name": plan.name, "goal": plan.goal,
        **{k: v for k, v in plan.summary.items() if k != "weeks"},
        "weeks": [{**meta.get(i, {"index": i}), **week_info(i), "workouts": weeks[i]} for i in sorted(weeks)],
    }


def workout_dict(pw: PlannedWorkout, unit_system: str = "metric") -> dict:
    d = {"id": pw.id, "week": pw.week, "status": pw.status, "garmin_workout_id": pw.garmin_workout_id,
         "activity_id": pw.activity_id, "note": pw.note, **pw.data, "date": pw.date}
    if d.get("sport") == "strength" and not d.get("exercises"):  # plans made before structured sessions
        from .training.strength import focus_for_title, session
        d["exercises"] = session(focus_for_title(d.get("title", "")))["exercises"]
    if pw.automatic_change:
        if _is_restored_workout(pw):
            d["automatic_change_status"] = "restored"
        else:
            d["automatic_change_status"] = "adjusted" if _can_restore_workout(pw) else "changed"
    return W.present_workout(d, unit_system)


def _can_restore_workout(pw: PlannedWorkout) -> bool:
    change = pw.automatic_change
    return bool(change and not change.get("restored_at")
                and pw.data == {**change["adjusted"], "date": pw.date} and pw.note == change["reason"])


def _is_restored_workout(pw: PlannedWorkout) -> bool:
    change = pw.automatic_change
    return bool(change and change.get("restored_at") and pw.data == {**change["original"], "date": pw.date})


def workout_change_history(s: Session, workout_id: int) -> dict | None:
    pw = s.exec(select(PlannedWorkout).where(PlannedWorkout.id == workout_id)).first()
    if not pw or not pw.automatic_change:
        return None
    change = pw.automatic_change
    units = get_settings(s)["unit_system"]
    act = s.get(Activity, pw.activity_id) if pw.activity_id else None
    return {"original": W.present_workout(change["original"], units),
            "adjusted": W.present_workout(change["adjusted"], units), "reason": change["reason"],
            "changed_at": change["changed_at"], "sent_at": change.get("sent_at"),
            "linked_at": change.get("linked_at"), "restored_at": change.get("restored_at"),
            "can_restore": _can_restore_workout(pw), "original_current": _is_restored_workout(pw),
            "status": pw.status, "activity_id": pw.activity_id,
            "activity": {"name": act.data.get("name"), "start_time": act.data.get("start_time"), "distance_m": act.data.get("distance_m"),
                         "duration_s": act.data.get("duration_s"), "garmin": act.external_id.startswith("garmin:")}
            if act else None, "current_title": W.present_workout(pw.data, units).get("title")}


def restore_workout_change(s: Session, workout_id: int, activity_id: int | None, status: str) -> dict | None:
    with garmin.workout_lock:
        pw = s.get(PlannedWorkout, workout_id, populate_existing=True)
        if not pw or not pw.automatic_change:
            return None
        # Acquire a database write lock before re-reading: coach edits and other writers
        # need not use the Garmin lock. A no-op UPDATE works on SQLite and Postgres.
        s.exec(update(PlannedWorkout).where(
            col(PlannedWorkout.id) == workout_id, col(PlannedWorkout.user_id) == current_user_id(),
        ).values(status=col(PlannedWorkout.status)).execution_options(synchronize_session=False))
        pw = s.get(PlannedWorkout, workout_id, populate_existing=True)
        if not pw or not pw.automatic_change:
            s.rollback()
            return None
        change = pw.automatic_change
        if change.get("restored_at"):  # a retry after a successful commit
            result = workout_dict(pw, get_settings(s)["unit_system"])
            s.rollback()
            return result
        if not _can_restore_workout(pw) or pw.activity_id != activity_id or pw.status != status:
            s.rollback()
            raise ValueError(_("service.workoutChangedSinceReview"))

        _queue_garmin_removal(s, pw)
        pw.garmin_workout_id = None
        pw.data = {**change["original"], "date": pw.date}
        pw.note = change["original_note"]
        if pw.status == "modified":
            pw.status = "planned"
        if pw.activity_link_previous_status == "modified":
            pw.activity_link_previous_status = "planned"
        pw.automatic_change = {**change, "restored_at": dt.datetime.now().isoformat(timespec="seconds")}

        # The activity already points at this workout. Rebuild cached comparisons without
        # fetching anything from Garmin, so the recording and the plan commit together.
        act = s.get(Activity, activity_id) if activity_id else None
        if act:
            cached = act.data.get("analysis")
            if isinstance(cached, dict) and isinstance(cached.get("laps"), list):
                act.data = {**act.data, "analysis": _activity_comparison(s, _recorded_laps(cached), pw)}
            elif "analysis" in act.data:
                act.data = {k: v for k, v in act.data.items() if k != "analysis"}
        s.commit()
        return workout_dict(pw, get_settings(s)["unit_system"])


def list_workouts(s: Session, start: str, end: str) -> list[dict]:
    q = select(PlannedWorkout).where(PlannedWorkout.date >= start, PlannedWorkout.date <= end).order_by(PlannedWorkout.date)
    return [workout_dict(pw, get_settings(s)["unit_system"]) for pw in s.exec(q).all()]


def _fill_paces(steps: list[dict], vdot: float) -> list[dict]:
    paces = training_paces(vdot)
    out = []
    for st in steps:
        st = dict(st)
        if st.get("kind") == "repeat":
            st["steps"] = _fill_paces(st.get("steps", []), vdot)
            st["repeat"] = int(st.get("repeat") or 1)
        elif st.get("zone"):
            pr = paces.get(st["zone"])
            st["pace_slow"], st["pace_fast"] = pr.slow, pr.fast
        out.append(st)
    return out


def save_custom_workout(s: Session, date: str, title: str, type: str, steps: list[dict], description: str = "",
                        intensity: str = "moderate", replace_id: int | None = None) -> dict:
    """Validate a workout from structured steps; pace targets are derived from the athlete's VDOT zones."""
    a = get_athlete(s, commit=False)
    vdot = a.vdot or 40.0
    w = W.Workout.from_dict({"type": type, "title": title, "description": description,
                             "steps": _fill_paces(steps, vdot), "intensity": intensity, "date": date})
    plan = active_plan(s)
    w.prescription_policy = plan.summary.get("prescription_policy", METRIC_POLICY) if plan else policy_for(get_settings(s)["unit_system"])
    if replace_id:
        pw = _guarded_workout(s, replace_id)
        if not pw:
            raise ValueError(_("workout.notFound", id=replace_id))
        if pw.activity_id:
            raise ValueError(_("service.workoutAlreadyDone"))
        w.prescription_policy = pw.data.get("prescription_policy", METRIC_POLICY)
        pw.data = {**w.to_dict(), "phase": pw.data.get("phase", "")}
        pw.date, pw.status = date, "modified"
    else:
        pw = PlannedWorkout(plan_id=plan.id if plan else None, date=date, data=w.to_dict(),
                            week=_week_of(s, plan, date))
    s.add(pw)
    s.commit()
    s.refresh(pw)
    return {**workout_dict(pw, get_settings(s)["unit_system"]), "readable": W.describe_steps(w.steps, unit_system=get_settings(s)["unit_system"])}


def _run_km(s: Session, start: dt.date, days: int = 7) -> float:
    ws = list_workouts(s, start.isoformat(), (start + dt.timedelta(days=days - 1)).isoformat())
    return sum(w.get("distance_km") or 0 for w in ws if w.get("sport") == "running" and w["status"] != "skipped")


def add_extra_run(s: Session, date: str, km: float | None = None, *, tool_projection: bool = False) -> dict:
    """Add an optional easy run to a week. Extra volume stays at E pace so the 80/20 split holds,
    and we warn when it pushes the week > 10 % above the previous one (Nielsen 2014; Gabbett 2016)."""
    a = get_athlete(s, commit=False)
    d = dt.date.fromisoformat(date)
    monday = d - dt.timedelta(days=d.weekday())
    week_km = _run_km(s, monday)
    prev_km = _run_km(s, monday - dt.timedelta(days=7))
    plan = active_plan(s)
    policy = plan.summary.get("prescription_policy", METRIC_POLICY) if plan else policy_for(get_settings(s)["unit_system"])
    explicit = km is not None
    km = km if explicit else min(max(round(week_km * 0.2), 4), 10)
    paces = training_paces(a.vdot or 40.0, policy)
    w = W.easy_run(paces, km)
    if explicit:
        w.steps[0].duration_value = km * 1000
        W.recompute(w)
    title = W.measurement_title("service.extraRun", {"km": w.distance_km * 1000})
    w.title, w.title_measurements = str(title), title.measurements
    w.description += " " + _("service.optionalAddedOutsideBase")
    plan = active_plan(s)
    pw = PlannedWorkout(plan_id=plan.id if plan else None, date=date, data={**w.to_dict(), "extra": True},
                        week=_week_of(s, plan, date))
    s.add(pw)
    s.commit()
    s.refresh(pw)
    warnings = []
    same_day = [x for x in list_workouts(s, date, date) if x["id"] != pw.id]
    if same_day:
        warnings.append(_("service.alreadyHaveWorkoutDay"))
    new_km = week_km + w.distance_km
    if prev_km and new_km > prev_km * 1.1:
        warnings.append(_("service.weekGoesUpVs", distance=units_distance(new_km * 1000, get_settings(s)["unit_system"]), pct=f"{(new_km / prev_km - 1) * 100:.0f}"))
    nxt = list_workouts(s, (d + dt.timedelta(days=1)).isoformat(), (d + dt.timedelta(days=1)).isoformat())
    if any(x.get("intensity") in ("moderate", "high") or x.get("type") == "long" for x in nxt):
        warnings.append(_("service.tomorrowKeySessionKeep"))
    return {**workout_dict(pw, get_settings(s)["unit_system"]), "week_km": new_km if tool_projection else round(new_km, 1), "warnings": warnings}


def _week_of(s: Session, plan: Plan | None, date: str) -> int:
    if not plan or not plan.summary.get("start_date"):
        return 0
    start = dt.date.fromisoformat(plan.summary["start_date"])
    return (dt.date.fromisoformat(date) - start).days // 7 + 1


def change_workout_status(s: Session, workout_id: int, *, skip: bool) -> dict | None:
    with garmin.workout_lock:
        pw = _guarded_workout(s, workout_id)
        if not pw or pw.activity_id:
            s.rollback()
            if pw:
                raise ValueError(_("service.workoutAlreadyDone"))
            return None
        pw.status = "skipped" if skip else ("planned" if pw.status == "done" else "done")
        _invalidate_match_weeks(s, {pw.date})
        s.commit()
        return workout_dict(pw, get_settings(s)["unit_system"])


def delete_workout(s: Session, workout_id: int) -> None:
    with garmin.workout_lock:
        pw = _guarded_workout(s, workout_id)
        if pw:
            upload = _queue_garmin_removal(s, pw)
            _detach_garmin_uploads(s, workout_id)
            act = s.exec(select(Activity).where(Activity.id == pw.activity_id)).first() if pw.activity_id else None
            dates = {pw.date}
            s.delete(pw)
            if act:
                s.flush()
                _refresh_link_analysis(s, act, _linked_workout(s, act))
                dates.add(act.date)
            _invalidate_match_weeks(s, dates)
            s.commit()
            _try_garmin_removal(s, upload)
        else:
            s.rollback()


def move_workout(s: Session, workout_id: int, new_date: str, swap: bool = False) -> dict:
    """Move a session to another day. With `swap`, sessions already planned that day take the
    moved one's place (drag & drop in the plan). Warns when two hard days end up back to back."""
    # Remember copies visible when the move starts, even if a running sweep removes them
    # before we acquire the lock. Re-read the rows before making any changes.
    watch_copies = select(PlannedWorkout.id).where(col(PlannedWorkout.garmin_workout_id).is_not(None))
    at_destination = (col(PlannedWorkout.date) == new_date,
                      col(PlannedWorkout.status).in_(["planned", "modified"]),
                      col(PlannedWorkout.id) != workout_id)
    already_sent = set(s.exec(watch_copies.where(col(PlannedWorkout.id) == workout_id)).all())
    if swap:
        already_sent.update(s.exec(watch_copies.where(*at_destination)).all())
    with garmin.workout_lock:
        conditions = (col(PlannedWorkout.id) == workout_id,)
        if swap:
            conditions = (conditions[0] | and_(*at_destination),)
        _match_write_guard(s, conditions)
        pw = s.exec(select(PlannedWorkout).where(PlannedWorkout.id == workout_id)
                    .execution_options(populate_existing=True)).first()
        if not pw:
            raise ValueError(_("service.workoutDoesNotExist"))
        if pw.status == "done":
            raise ValueError(_("service.workoutAlreadyDone"))
        dt.date.fromisoformat(new_date)
        if new_date < dt.date.today().isoformat():
            raise ValueError(_("service.tMovePastDay"))
        old_date = pw.date
        if old_date == new_date:
            return {**workout_dict(pw, get_settings(s)["unit_system"]), "moved": [], "warnings": []}
        others = s.exec(select(PlannedWorkout).where(*at_destination).execution_options(populate_existing=True)).all() if swap else []
        changed = [pw, *others]
        on_watch = [x.id for x in changed if x.id is not None and (x.garmin_workout_id or x.id in already_sent)]
        for x in changed:
            d = new_date if x is pw else old_date
            x.date = d
            x.data = {**x.data, "date": d}
        s.commit()
        pushed = push_to_garmin(s, on_watch) if on_watch else []
    return {**workout_dict(pw, get_settings(s)["unit_system"]), "moved": [{"id": x.id, "date": x.date, "title": W.present_workout(x.data, get_settings(s)["unit_system"]).get("title")} for x in changed],
            "warnings": _hard_day_warnings(s, {old_date, new_date}),
            "watch": {"ok": sum(1 for r in pushed if r.get("ok")), "failed": sum(1 for r in pushed if not r.get("ok"))}}


def _swap_context(s: Session, pw: PlannedWorkout) -> dict:
    """Fitness and weekly volume the plan had in mind for that week (falls back to the athlete's)."""
    a = get_athlete(s)
    plan = s.get(Plan, pw.plan_id) if pw.plan_id else active_plan(s)
    meta = next((w for w in (plan.summary.get("weeks", []) if plan else []) if w.get("index") == pw.week), {})
    d = dt.date.fromisoformat(pw.date)
    return {"goal": plan.goal if plan else "base", "vdot": a.vdot or meta.get("vdot") or 40.0,
            "weekly_km": meta.get("target_km") or _run_km(s, d - dt.timedelta(days=d.weekday())) or 30.0,
            "hills": bool(plan.summary.get("hills", True)) if plan else True,
            "prescription_policy": pw.data.get("prescription_policy", plan.summary.get("prescription_policy", METRIC_POLICY) if pw.plan_id and plan else METRIC_POLICY)}


def workout_alternatives(s: Session, workout_id: int) -> list[dict]:
    pw = _guarded_workout(s, workout_id)
    if not pw:
        raise ValueError(_("service.workoutDoesNotExist"))
    if pw.status == "done":
        return []
    own = pw.data.get("family") or TYPE_FAMILY.get(pw.data.get("type", ""))
    return [{"key": f"{w.family}:{w.variant}", "same_stimulus": w.family == own or pw.data.get("type") in ("long", "easy", "recovery") and w.family in ("long", "easy"),
             **{k: v for k, v in W.present_workout(w.to_dict(), get_settings(s)["unit_system"]).items() if k in ("type", "title", "description", "intensity", "distance_km", "duration_min", "steps")}}
            for w in alternatives(pw.data, **_swap_context(s, pw))]


def swap_workout(s: Session, workout_id: int, key: str) -> dict:
    """Replace a planned session with one of its alternatives (same day)."""
    get_athlete(s)  # Initial athlete creation commits; finish it before taking the write guard.
    pw = s.get(PlannedWorkout, workout_id)
    if not pw:
        raise ValueError(_("service.workoutDoesNotExist"))
    if pw.status == "done":
        raise ValueError(_("service.workoutAlreadyDone"))
    w = next((x for x in alternatives(pw.data, **_swap_context(s, pw)) if f"{x.family}:{x.variant}" == key), None)
    if not w:
        raise ValueError(_("service.alternativeNotAvailableWorkout"))
    w.date, w.phase = pw.date, pw.data.get("phase", "")
    original = pw.data
    pw.data = {**w.to_dict(), "swapped_from": original.get("swapped_from") or original.get("title"),
               "swapped_from_measurements": original.get("swapped_from_measurements") if original.get("swapped_from") else original.get("title_measurements")}
    pw.status = "modified"
    s.add(pw)
    s.commit()
    pushed = push_to_garmin(s, [pw.id]) if pw.garmin_workout_id else []
    return {**workout_dict(pw, get_settings(s)["unit_system"]), "warnings": _hard_day_warnings(s, {pw.date}),
            "watch": {"ok": sum(1 for r in pushed if r.get("ok")), "failed": sum(1 for r in pushed if not r.get("ok"))}}


def _is_hard(data: dict) -> bool:
    return data.get("sport") == "running" and (data.get("intensity") in ("high", "moderate") or data.get("type") in ("long", "race"))


def _hard_day_warnings(s: Session, dates: set[str]) -> list[str]:
    out = []
    for d in sorted(dates):
        day = dt.date.fromisoformat(d)
        rows = s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= (day - dt.timedelta(days=1)).isoformat(),
                                                   PlannedWorkout.date <= (day + dt.timedelta(days=1)).isoformat(),
                                                   PlannedWorkout.status != "skipped")).all()
        hard = {r.date for r in rows if _is_hard(r.data)}
        for a in sorted(hard):
            b = (dt.date.fromisoformat(a) + dt.timedelta(days=1)).isoformat()
            msg = _("service.twoHardDaysRow", a=f"{a[8:]}/{a[5:7]}", b=f"{b[8:]}/{b[5:7]}")
            if b in hard and msg not in out:
                out.append(msg)
    return out


def _detach_garmin_uploads(s: Session, workout_id: int) -> None:
    s.exec(update(GarminWorkoutUpload).where(
        GarminWorkoutUpload.user_id == current_user_id(),
        GarminWorkoutUpload.planned_workout_id == workout_id,
    ).values(detached=True))


def _queue_garmin_removal(s: Session, pw: PlannedWorkout) -> GarminWorkoutUpload | None:
    if pw.id is None or not pw.garmin_workout_id:
        return None
    upload = s.exec(select(GarminWorkoutUpload).where(
        GarminWorkoutUpload.remote_id == pw.garmin_workout_id,
    )).first()
    if upload is None:
        upload = GarminWorkoutUpload(remote_id=pw.garmin_workout_id, planned_workout_id=pw.id, scheduled_date=pw.date)
        s.add(upload)
    elif upload.detached or upload.planned_workout_id != pw.id:
        return None
    upload.pending_delete = True
    return upload


def _remove_garmin_upload(s: Session, upload: GarminWorkoutUpload, account_id: str, today: dt.date) -> bool:
    if upload.account_id is None:
        if (upload.last_unverified_account == account_id and upload.retry_ownership_on
                and today.isoformat() < upload.retry_ownership_on):
            return False
        if not garmin.owns_workout(upload.remote_id, account_id):
            upload.last_unverified_account = account_id
            upload.retry_ownership_on = (today + dt.timedelta(days=7)).isoformat()
            s.commit()
            return False
        # Persist verified ownership even if the following delete fails or its response is lost.
        upload.account_id = account_id
        upload.last_unverified_account = None
        upload.retry_ownership_on = None
        s.commit()
    elif upload.account_id != account_id:
        return False

    garmin.delete_workout(upload.remote_id)
    if not upload.detached:
        s.exec(update(PlannedWorkout).where(
            PlannedWorkout.user_id == current_user_id(),
            PlannedWorkout.id == upload.planned_workout_id,
            PlannedWorkout.garmin_workout_id == upload.remote_id,
        ).values(garmin_workout_id=None))
    s.delete(upload)
    s.commit()
    return True


def _try_garmin_removal(s: Session, upload: GarminWorkoutUpload | None) -> None:
    if upload is None:
        return
    try:
        account_id = garmin.workout_account_id()
        if account_id:
            _remove_garmin_upload(s, upload, account_id, dt.date.today())
    except Exception as e:  # noqa: BLE001 - the queued removal will be retried after sync
        note_error(e)
        s.rollback()
        log.warning("Garmin workout removal deferred (%s)", type(e).__name__)


def _cleanup_garmin_workouts(s: Session, today: dt.date) -> dict:
    """Sweep after matching activities, while holding this user's Garmin workout lock."""
    result: dict = {"removed": 0, "failed": 0, "failures": [], "unverified": 0}
    retention = get_settings(s)["garmin_workout_retention_days"]
    account_id = None
    for upload in s.exec(select(GarminWorkoutUpload).order_by(GarminWorkoutUpload.id)).all():
        if account_id and upload.account_id not in (None, account_id):
            continue
        remote_id = upload.remote_id
        try:
            pw = None if upload.detached else s.get(PlannedWorkout, upload.planned_workout_id, populate_existing=True)
            if not (upload.pending_delete or (pw and pw.status == "done")):
                if not upload.scheduled_date:
                    continue
                try:
                    scheduled = dt.date.fromisoformat(upload.scheduled_date)
                except ValueError:
                    result["failed"] += 1
                    result["failures"].append({"garmin_workout_id": remote_id, "error": _("service.invalidGarminWorkoutScheduled")})
                    continue
                if (today - scheduled).days < retention:
                    continue
            account_id = account_id or garmin.workout_account_id()
            if account_id is None:
                result["stopped"] = "unverified_account"
                break
            if upload.account_id not in (None, account_id):
                continue
            if _remove_garmin_upload(s, upload, account_id, today):
                result["removed"] += 1
            else:
                result["unverified"] += 1
        except Exception as e:  # noqa: BLE001 - imported activities are already committed
            note_error(e)
            s.rollback()
            result["failed"] += 1
            result["failures"].append({"garmin_workout_id": remote_id, "error": auth_error_message(e)})
            if reason := cleanup_stop_reason(e):
                result["stopped"] = reason
                break
    return result


def push_to_garmin(s: Session, workout_ids: list[int]) -> list[dict]:
    res = []
    with garmin.workout_lock:
        for wid in workout_ids:
            pw = s.get(PlannedWorkout, wid, populate_existing=True)
            if not pw or pw.data.get("sport") != "running" or pw.status == "done" or pw.date < dt.date.today().isoformat():
                res.append({"id": wid, "ok": False, "error": _("service.notRunningWorkout")})
                continue
            try:
                account_id = garmin.workout_account_id()
                date = pw.date
                remote_id = garmin.upload_workout({**pw.data, "date": date, "unit_system": get_settings(s)["unit_system"]})
                # Keep the previous scheduled copy if the new one fails to schedule.
                upload = GarminWorkoutUpload(remote_id=remote_id, account_id=account_id,
                                             planned_workout_id=wid, pending_delete=True)
                s.add(upload)
                s.commit()
                garmin.schedule_workout(remote_id, date)
                old = _queue_garmin_removal(s, pw)
                upload.scheduled_date = date
                upload.pending_delete = False
                pw.garmin_workout_id = remote_id
                change = pw.automatic_change
                if change and not change.get("sent_at") and _can_restore_workout(pw):
                    pw.automatic_change = {**change, "sent_at": dt.datetime.now().isoformat(timespec="seconds")}
                s.commit()
                _try_garmin_removal(s, old)
                res.append({"id": wid, "ok": True, "garmin_workout_id": remote_id})
            except Exception as e:  # noqa: BLE001
                note_error(e)
                s.rollback()
                res.append({"id": wid, "ok": False, "error": auth_error_message(e)})
    return res


def push_upcoming(s: Session, days: int = 7) -> list[dict]:
    today = dt.date.today()
    ws = list_workouts(s, today.isoformat(), (today + dt.timedelta(days=days)).isoformat())
    return push_to_garmin(s, [w["id"] for w in ws if w["sport"] == "running" and w["status"] != "done"])


# ---------------------------------------------------------------- data ingest


def upsert_activity(s: Session, act: dict, *, feedback_update: dict | None = None) -> Activity:
    a = get_athlete(s)
    _match_write_guard(s)
    existing = s.exec(select(Activity).where(Activity.external_id == act["external_id"])
                      .execution_options(populate_existing=True)).first()
    row = existing or Activity(external_id=act["external_id"], date=act["date"])
    data = dict(act)
    if "analysis" in row.data:
        data.setdefault("analysis", row.data["analysis"])
    answers, state, _changed = _merge_listed_feedback(row.data, act.get("self_evaluation", {}))
    if answers:
        data["self_evaluation"] = answers
    if state:
        data[FEEDBACK_STATE] = state
    data.update(feedback_update or {})
    row.sport, row.data, row.date = act.get("sport", "running"), data, act["date"]
    if existing and "analysis" in data:
        pw = _linked_workout(s, row)
        if not _comparison_is_current(s, data["analysis"], pw):
            _refresh_link_analysis(s, row, pw)
            _invalidate_match_weeks(s, {row.date, pw.date} if pw else {row.date})
    row.trimp = load.trimp((act.get("duration_s") or 0) / 60, act.get("avg_hr") or 0, a.rest_hr or 55, a.max_hr or 190, a.sex)
    s.add(row)
    s.commit()
    s.refresh(row)
    return row


MATCH_GRACE = dt.timedelta(hours=48)
MATCH_LATE = dt.timedelta(days=matching.LATE_DAYS)
MATCHABLE_STATUSES = ("planned", "modified")


def _match_write_guard(s: Session, workouts=()) -> None:
    uid = current_user_id()
    # Serialize each tenant's ingestion and link decisions across worker processes. Lock
    # plan/workout rows as well when editing: other plan writers need not take the tenant lock.
    s.exec(update(User).where(col(User.id) == uid).values(name=col(User.name)).execution_options(synchronize_session=False))
    if workouts:
        s.exec(update(Plan).where(col(Plan.user_id) == uid, col(Plan.active).is_(True))
               .values(active=col(Plan.active)).execution_options(synchronize_session=False))
        s.exec(update(PlannedWorkout).where(col(PlannedWorkout.user_id) == uid, *workouts)
               .values(status=col(PlannedWorkout.status)).execution_options(synchronize_session=False))


def _guarded_workout(s: Session, workout_id: int) -> PlannedWorkout | None:
    _match_write_guard(s, (col(PlannedWorkout.id) == workout_id,))
    return s.exec(select(PlannedWorkout).where(PlannedWorkout.id == workout_id)
                  .execution_options(populate_existing=True)).first()


def _matching_workouts(s: Session, first: dt.date, last: dt.date) -> list[PlannedWorkout]:
    plans = select(Plan.id).where(col(Plan.active).is_(True))
    return [pw for pw in s.exec(select(PlannedWorkout).where(
        col(PlannedWorkout.date).between(first.isoformat(), last.isoformat()),
        col(PlannedWorkout.plan_id).is_(None) | col(PlannedWorkout.plan_id).in_(plans),
    ).execution_options(populate_existing=True)).all() if pw.data.get("sport") == "running"]


def _match_group(s: Session, first: dt.date, last: dt.date, recorded_laps: dict[int, list[dict]] | None = None):
    workouts = {pw.id: pw for pw in _matching_workouts(s, first, last)
                if pw.status in MATCHABLE_STATUSES or pw.activity_id}
    activities = {act.id: act for act in s.exec(select(Activity).where(
        Activity.sport == "running", col(Activity.keep_unplanned).is_not(True),
        col(Activity.date).between(first.isoformat(), (last + MATCH_LATE).isoformat()),
        ~select(PlannedWorkout.id).where(PlannedWorkout.activity_id == Activity.id).exists(),
    ).execution_options(populate_existing=True)).all()}
    slots = defaultdict(list)
    occupied = {pw.activity_id for pw in workouts.values() if pw.activity_id}
    incumbents = {act.id: act for act in s.exec(select(Activity).where(col(Activity.id).in_(occupied))
                                               .execution_options(populate_existing=True)).all()} if occupied else {}
    incumbent_scores = {}
    for pw in workouts.values():
        day = dt.date.fromisoformat(pw.date)
        slots[day].append(pw)
        if current := incumbents.get(pw.activity_id):
            late = max(0, (dt.date.fromisoformat(current.date) - day).days)
            incumbent_scores[pw.id] = matching.compare(current.id, pw.id, current.data, pw.data, late).score
    edges = []
    for act in activities.values():
        day = dt.date.fromisoformat(act.date)
        data = act.data
        if recorded_laps and act.id in recorded_laps:
            data = {**data, "analysis": {"laps": recorded_laps[act.id]}}
        for late in range(matching.LATE_DAYS + 1):
            for pw in slots[day - dt.timedelta(days=late)]:
                candidate = matching.compare(act.id, pw.id, data, pw.data, late)
                if pw.id not in incumbent_scores or candidate.score - incumbent_scores[pw.id] >= matching.BETTER_RECORDING_MARGIN:
                    edges.append(candidate)
    return workouts, activities, edges


def _refresh_link_analysis(s: Session, act: Activity, pw: PlannedWorkout | None) -> None:
    cached = act.data.get("analysis")
    if isinstance(cached, dict) and isinstance(cached.get("laps"), list):
        act.data = {**act.data, "analysis": _activity_comparison(s, _recorded_laps(cached), pw)}
    elif "analysis" in act.data:
        act.data = {key: value for key, value in act.data.items() if key != "analysis"}


def _link_run(s: Session, act: Activity, pw: PlannedWorkout, source: str) -> bool:
    change = pw.automatic_change
    if change and _can_restore_workout(pw):
        pw.automatic_change = {**change, "linked_at": dt.datetime.now().isoformat(timespec="seconds")}
    pw.activity_link_previous_status = pw.status
    pw.activity_link_source = source
    pw.status, pw.activity_id = "done", act.id
    first = not act.workout_linked_once
    act.workout_linked_once = True
    act.keep_unplanned = False
    _refresh_link_analysis(s, act, pw)
    return first


def _invalidate_match_weeks(s: Session, dates: set[str]) -> None:
    if not dates:
        return
    weeks = {_monday(dt.date.fromisoformat(day)).isoformat() for day in dates}
    cache = s.exec(select(Meta).where(Meta.key == "weekly_reviews").execution_options(populate_existing=True)).first()
    if cache and weeks & cache.value.keys():
        cache.value = {week: review for week, review in cache.value.items() if week not in weeks}


FEEDBACK_STATE = "_garmin_self_evaluation_fetch"
FEEDBACK_DAYS = 21
FEEDBACK_REQUESTS = 5
FEEDBACK_RECHECK_S = 2 * 60 * 60


def _merge_listed_feedback(previous: dict, listed: dict) -> tuple[dict, dict, dict]:
    state = previous.get(FEEDBACK_STATE, {})
    last_listed = state.get("listed", {})
    # Repeated list values can lag behind a correction from the summary.
    changed = {k: v for k, v in listed.items() if k not in last_listed or last_listed[k] != v}
    if listed:
        state = {**state, "listed": {**last_listed, **listed}}
    return {**previous.get("self_evaluation", {}), **changed}, state, changed


def _fetch_garmin_feedback(external_id: str) -> tuple[dict, str | None]:
    """One optional request; return a stop reason for provider-wide failures."""
    try:
        return garmin.fetch_self_evaluation(external_id), None
    except Exception as e:  # noqa: BLE001 - feedback must never block importing the run
        reason = cleanup_stop_reason(e)
        note_error(e)
        log.debug("Garmin feedback lookup failed (%s)", type(e).__name__)
        return {}, reason or "failed"


def _garmin_feedback_updates(s: Session, acts: list[dict], end: dt.date) -> dict[str, dict]:
    """Select recent runs from the incoming batch and from already-imported history."""
    cutoff = (end - dt.timedelta(days=FEEDBACK_DAYS - 1)).isoformat()
    latest = end.isoformat()
    recent = (end - dt.timedelta(days=1)).isoformat()
    stored = {r.external_id: {**r.data, "date": r.date} for r in s.exec(select(Activity).where(
        Activity.date >= cutoff, Activity.date <= latest, Activity.sport == "running",
        col(Activity.external_id).startswith("garmin:"),
    )).all()}
    incoming = {a["external_id"]: a for a in acts}
    candidates = {**stored, **incoming}
    ordered = sorted(candidates, key=lambda key: (key not in stored, candidates[key].get("start_time") or candidates[key]["date"], key), reverse=True)
    updates = {}
    attempts = 0
    provider_stopped = False
    now = epoch_time()
    for key in ordered:
        act = candidates[key]
        if (act.get("sport", "running") != "running" or not cutoff <= act["date"] <= latest
                or attempts >= FEEDBACK_REQUESTS or provider_stopped or cooling_down()):
            continue
        previous = stored.get(key, {})
        listed = incoming.get(key, {}).get("self_evaluation", {})
        answers, state, changed = _merge_listed_feedback(previous, listed)
        checks, failures = state.get("checks", 0), state.get("failures", 0)
        # An activity from today/yesterday can gain answers after its first upload.
        max_checks = 2 if act["date"] >= recent or state.get("recheck") else 1
        if ("rpe" in answers and "feeling" in answers) or checks >= max_checks or failures >= 3 or state.get("after", 0) > now:
            continue
        fetched, error = _fetch_garmin_feedback(key)
        attempts += 1
        if error in ("rate_limit", "reconnect_required"):
            provider_stopped = True
        # A shared rate limit already has its own cooldown. Record auth failures
        # per run so a rejected summary cannot block the rest of the next sync.
        if error == "rate_limit":
            continue
        state = {**state, "checks": checks + (error is None), "failures": failures + 1 if error else 0,
                  "after": now + FEEDBACK_RECHECK_S, "recheck": max_checks == 2}
        updates[key] = {FEEDBACK_STATE: state}
        if answers := {**answers, **fetched, **changed}:
            updates[key]["self_evaluation"] = answers
    return updates


def _import_garmin_activities(s: Session, start: dt.date, end: dt.date, *, intraday: bool = False,
                              full: bool = False) -> tuple[list[int], int, dict, dict[int, list[dict] | None]]:
    with garmin.activity_sync_lock:
        if intraday and not garmin.status().get("connected"):
            return [], 0, {"skipped": "garmin"}, {}
        first_sync = not intraday and s.exec(select(Activity.id).limit(1)).first() is None
        acts = garmin.fetch_all_activities() if full or first_sync else garmin.fetch_activities(start, end)
        updates = _garmin_feedback_updates(s, acts, end)
        with garmin.workout_lock:
            ids, dates = _ingest_garmin_runs(s, acts, start, updates)
            if updates:
                # Backfill modifies feedback only: no matching, sharing or notifications.
                _match_write_guard(s)
                rows = s.exec(select(Activity).where(col(Activity.external_id).in_(updates))
                              .execution_options(populate_existing=True)).all()
                for row in rows:
                    row.data = {**row.data, **updates[row.external_id]}
                    s.add(row)
                s.commit()
            lap_runs = select(Activity).where(Activity.sport == "running")
            if intraday:
                lap_runs = lap_runs.where(col(Activity.id).in_(ids))
            else:
                cutoff = max(start, end - dt.timedelta(days=30))
                lap_runs = lap_runs.where(Activity.date >= cutoff.isoformat())
            laps = _collect_garmin_laps(s.exec(lap_runs).all())
            assign_imported_runs(s, dates, {aid: AN.normalize_laps(raw) for aid, raw in laps.items() if raw is not None})
            cleanup = _cleanup_garmin_workouts(s, end)
    return ids, len(acts), cleanup, laps


def assign_imported_runs(s: Session, dates: set[str], recorded_laps: dict[int, list[dict]] | None = None) -> None:
    """Resolve a whole ingestion batch; adjacent weeks supply competing recordings and sessions."""
    if not dates:
        return
    eligible = {dt.date.fromisoformat(day) - dt.timedelta(days=i)
                for day in dates for i in range(matching.LATE_DAYS + 1)}
    weeks = sorted({_monday(day) for day in eligible})
    with garmin.workout_lock:
        # Lock only the bounded neighbourhoods used by this batch. Evaluate the overlapping
        # windows together so the same workout can't win differently on a week boundary.
        windows = [(week - MATCH_LATE, week + dt.timedelta(days=6) + MATCH_LATE) for week in weeks]
        for start in range(0, len(windows), 100):
            _match_write_guard(s, (or_(*(col(PlannedWorkout.date).between(a.isoformat(), b.isoformat())
                                        for a, b in windows[start:start + 100])),))
        workouts, activities, edges = {}, {}, {}
        for first, last in windows:
            pws, acts, group = _match_group(s, first, last, recorded_laps)
            workouts.update(pws)
            activities.update(acts)
            edges.update({(c.activity_id, c.workout_id): c for c in group})
        ranked = matching.rank(list(edges.values()))
        images = []
        changed = set()
        now = dt.datetime.now(dt.UTC).isoformat()
        eligible_dates = {day.isoformat() for day in eligible}
        for aid, choices in ranked.items():
            act = activities[aid]
            for choice in choices:
                pw = workouts[choice.workout_id]
                if pw.date not in eligible_dates or pw.activity_id:
                    continue
                if choice.confidence == "high":
                    if _link_run(s, act, pw, "automatic") and act.external_id.startswith("garmin:"):
                        images.append((act, pw))
                    changed.update((act.date, pw.date))
                    break
            else:
                for choice in choices:
                    pw = workouts[choice.workout_id]
                    if (choice.confidence == "medium" and pw.date in eligible_dates
                            and not pw.activity_id and not pw.match_review_started_at):
                        pw.match_review_started_at = now
        _invalidate_match_weeks(s, changed)
        s.commit()
        if images:
            settings = get_settings(s)
            if settings["auto_share_garmin"]:
                for act, pw in images:
                    try:
                        image = share_image.render(act.data, pw.data, settings["unit_system"])
                        garmin.upload_activity_image(act.external_id.split(":", 1)[1], image)
                    except Exception as exc:  # noqa: BLE001 - the committed link survives a failed upload
                        log.warning("Activity %s photo upload failed (%s)", act.id, type(exc).__name__)


# The date picker allows corrections in either direction without exposing an unbounded history picker.
MANUAL_MATCH_WINDOW = dt.timedelta(days=14)


class MatchConflict(ValueError):
    def __init__(self, choices: dict):
        self.choices = choices


def _match_activity(s: Session, aid: int) -> Activity:
    act = s.exec(select(Activity).where(Activity.id == aid).execution_options(populate_existing=True)).first()
    if not act or act.sport != "running":
        raise ActivityNotFound("Running activity not found")
    return act


def _link_rows(s: Session, aid: int) -> list[PlannedWorkout]:
    return list(s.exec(select(PlannedWorkout).where(PlannedWorkout.activity_id == aid)
                       .order_by(PlannedWorkout.id).execution_options(populate_existing=True)).all())


def _match_token(*values) -> str:
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def _reopen_status(pw: PlannedWorkout) -> str:
    # Before provenance was stored, an unchanged readiness adjustment is the best
    # indicator of a former modified status. Always preview this fallback.
    return pw.activity_link_previous_status or ("modified" if _can_restore_workout(pw) else "planned")


def _match_workout_view(pw: PlannedWorkout, units: str) -> dict:
    meters, seconds, _ = matching.prescription(pw.data)
    return {"id": pw.id, "date": pw.date, "title": workout_dict(pw, units)["title"], "status": pw.status,
            "activity_id": pw.activity_id, "distance_m": meters, "duration_s": seconds,
            "step_count": sum(count for _, count in W._iter_leaf([W.Step.from_dict(st) for st in pw.data.get("steps") or []])),
            "source": pw.activity_link_source,
            "reopen_status": _reopen_status(pw) if pw.activity_id else None,
            "legacy": bool(pw.activity_id and not pw.activity_link_previous_status),
            "token": _match_token(pw.model_dump())}


def _match_activity_view(act: Activity) -> dict:
    return {"id": act.id, "date": act.date, "name": act.data.get("name"),
            "distance_m": act.data.get("distance_m"), "duration_s": act.data.get("duration_s"),
            "lap_count": len((act.data.get("analysis") or {}).get("laps") or [])}


def activity_match_review(s: Session, aid: int, day: dt.date | None = None) -> dict:
    act = _match_activity(s, aid)
    linked = _link_rows(s, aid)
    local = dt.date.fromisoformat(act.date)
    units = get_settings(s)["unit_system"]
    candidates = []
    if day is None and not linked and not act.keep_unplanned:
        start = local - MATCH_LATE
        workouts, _, edges = _match_group(s, start - MATCH_LATE, local + MATCH_LATE)
        ranked = {c.workout_id: c for c in matching.rank(edges).get(aid, [])}
        candidates = [{**_match_workout_view(workouts[c.workout_id], units), "match": asdict(c)}
                      for c in ranked.values() if c.confidence != "low"]
        for candidate in candidates:
            if candidate["activity_id"]:
                candidate["match"]["reason"] = "occupied"
    elif day is not None and abs(day - local) <= MANUAL_MATCH_WINDOW:
        candidates = [_match_workout_view(pw, units) for pw in _matching_workouts(s, day, day)
                      if not pw.activity_id and pw.status in (*MATCHABLE_STATUSES, "skipped")]
    return {"activity": _match_activity_view(act), "linked": _match_workout_view(linked[0], units) if linked else None,
            "token": _match_token(aid, act.date, bool(act.keep_unplanned), [pw.model_dump() for pw in linked]),
            "keep_unplanned": bool(act.keep_unplanned), "candidates": candidates,
            "first_date": (local - MANUAL_MATCH_WINDOW).isoformat(), "last_date": (local + MANUAL_MATCH_WINDOW).isoformat()}


def workout_match_review(s: Session, wid: int, activity_date: dt.date | None = None) -> dict:
    pw = s.exec(select(PlannedWorkout).where(PlannedWorkout.id == wid)).first()
    if not pw or pw.data.get("sport") != "running":
        raise ActivityNotFound("Running workout not found")
    day = dt.date.fromisoformat(pw.date)
    can_select = (not pw.activity_id and pw.status in (*MATCHABLE_STATUSES, "skipped")
                  and any(slot.id == wid for slot in _matching_workouts(s, day, day)))
    candidates = []
    if activity_date is None:
        _, acts, edges = _match_group(s, day - MATCH_LATE, day + MATCH_LATE)
        ranked = matching.rank(edges)
        candidates = [_match_activity_view(acts[aid]) for aid, choices in ranked.items()
                      if any(c.workout_id == wid and c.confidence != "low" for c in choices)]
    elif can_select and abs(activity_date - day) <= MANUAL_MATCH_WINDOW:
        candidates = [_match_activity_view(act) for act in s.exec(select(Activity).where(
            Activity.sport == "running", Activity.date == activity_date.isoformat(),
            ~select(PlannedWorkout.id).where(PlannedWorkout.activity_id == Activity.id).exists(),
        ).order_by(col(Activity.id))).all()]
    return {"workout": _match_workout_view(pw, get_settings(s)["unit_system"]), "candidates": candidates,
            "can_select": can_select, "first_date": (day - MANUAL_MATCH_WINDOW).isoformat(),
            "last_date": (day + MANUAL_MATCH_WINDOW).isoformat()}


def change_activity_match(s: Session, aid: int, action: str, expected: str,
                          workout_id: int | None = None, workout_token: str | None = None) -> dict:
    with garmin.workout_lock:
        _match_write_guard(s, ((col(PlannedWorkout.activity_id) == aid) | (col(PlannedWorkout.id) == workout_id),))
        act = _match_activity(s, aid)
        linked = _link_rows(s, aid)
        current = linked[0] if linked else None
        if ((action == "link" and current and current.id == workout_id and current.activity_link_source == "confirmed")
                or (action in ("unlink", "keep") and not linked and act.keep_unplanned)
                or (action == "enable" and not act.keep_unplanned)):
            s.rollback()
            return activity_match_review(s, aid)

        def conflict():
            s.rollback()
            raise MatchConflict(activity_match_review(s, aid))

        if expected != _match_token(aid, act.date, bool(act.keep_unplanned), [pw.model_dump() for pw in linked]):
            conflict()
        target = None
        dates = set()
        if action == "link":
            local = dt.date.fromisoformat(act.date)
            target = next((pw for pw in _matching_workouts(s, local - MANUAL_MATCH_WINDOW, local + MANUAL_MATCH_WINDOW)
                           if pw.id == workout_id), None)
            if (not target or _match_token(target.model_dump()) != workout_token or target.activity_id
                    or target.status not in (*MATCHABLE_STATUSES, "skipped") or len(linked) > 1):
                conflict()
        if current and action in ("link", "unlink"):
            current.status, current.activity_id = _reopen_status(current), None
            current.activity_link_source = current.activity_link_previous_status = None
            dates.update((act.date, current.date))
            _refresh_link_analysis(s, act, linked[1] if len(linked) > 1 else None)
        if target:
            _link_run(s, act, target, "confirmed")
            dates.update((act.date, target.date))
        elif action in ("keep", "unlink"):
            if action == "keep" and linked:
                conflict()
            act.keep_unplanned = True
        elif action == "enable":
            act.keep_unplanned = False
        _invalidate_match_weeks(s, dates)
        s.commit()
        return activity_match_review(s, aid)


def upsert_wellness(s: Session, row: dict) -> None:
    w = s.exec(select(Wellness).where(Wellness.date == row["date"], Wellness.source == row.get("source", "garmin"))).first()
    w = w or Wellness(date=row["date"], source=row.get("source", "garmin"))
    for k in ("hrv_rmssd", "rest_hr", "sleep_score", "sleep_hours"):
        if row.get(k) is not None:
            setattr(w, k, row[k])
    w.extra = {**(w.extra or {}), **{k: v for k, v in row.items() if k not in ("date", "source", "hrv_rmssd", "rest_hr", "sleep_score", "sleep_hours")}}
    s.add(w)
    s.commit()


def meta_get(s: Session, key: str) -> dict:
    m = s.exec(select(Meta).where(Meta.key == key)).first()
    return m.value if m else {}


def meta_set(s: Session, key: str, value: dict) -> None:
    m = s.exec(select(Meta).where(Meta.key == key)).first() or Meta(key=key)
    m.value = value
    s.add(m)
    s.commit()


def sync_garmin(s: Session, days: int = 14, full: bool = False) -> dict:
    """Pull activities (last `days`, or the whole history when `full`), wellness and watch metrics."""
    end = dt.date.today()
    start = end - dt.timedelta(days=days)
    _, activities, cleanup, laps = _import_garmin_activities(s, start, end, full=full)
    n_w = 0
    for i in range(min(days, 30) + 1):
        upsert_wellness(s, garmin.fetch_wellness(end - dt.timedelta(days=i)))
        n_w += 1
    metrics = garmin.fetch_profile_metrics()
    meta_set(s, "garmin_metrics", {**metrics, "synced_at": dt.datetime.now().isoformat(timespec="seconds")})
    analyzed = analyze_recent(s, min(days, 30), laps)
    try:
        meta_set(s, "garmin_prs", garmin.fetch_personal_records())
    except Exception:  # noqa: BLE001 - PR endpoint is optional
        pass
    if metrics.get("lthr"):
        update_athlete(s, lthr=int(metrics["lthr"]))
    rhr = [w.rest_hr for w in s.exec(select(Wellness).where(Wellness.rest_hr != None)).all()]  # noqa: E711
    a = get_athlete(s)
    if rhr and not a.rest_hr:
        update_athlete(s, rest_hr=int(sorted(rhr)[len(rhr) // 2]))
    return {"activities": activities, "wellness_days": n_w, "analyzed": analyzed, "metrics": metrics, "workout_cleanup": cleanup}


def _ingest_garmin_runs(s: Session, activities: list[dict], start: dt.date, feedback_updates: dict[str, dict]) -> tuple[list[int], set[str]]:
    # Only fetch existing IDs in the incoming batch. A full refresh shouldn't rematch old history.
    external_ids = [a["external_id"] for a in activities]
    existing = set()
    for i in range(0, len(external_ids), 500):
        existing.update(s.exec(select(Activity.external_id).where(col(Activity.external_id).in_(external_ids[i:i + 500]))).all())
    dates, new = set(), []
    for data in activities:
        row = upsert_activity(s, data, feedback_update=feedback_updates.pop(data["external_id"], None))
        if row.sport != "running":
            continue
        if row.external_id not in existing:
            new.append(row.id)
            existing.add(row.external_id)
            dates.add(row.date)
        elif row.date >= start.isoformat():
            dates.add(row.date)
    return new, dates


def _collect_garmin_laps(activities) -> dict[int, list[dict] | None]:
    """Fetch the laps the sync would analyze anyway, before ranking the recordings."""
    out = {}
    for act in activities:
        if "analysis" in act.data or not act.external_id.startswith("garmin:"):
            continue
        try:
            out[act.id] = garmin.fetch_laps(act.external_id)
        except Exception:  # noqa: BLE001 - recorded structure is optional evidence
            out[act.id] = None
    return out


# ---------------------------------------------------------------- analytics


def wellness_rows(s: Session, days: int = 90) -> list[dict]:
    cutoff = (dt.date.today() - dt.timedelta(days=days)).isoformat()
    rows = s.exec(select(Wellness).where(Wellness.date >= cutoff).order_by(Wellness.date)).all()
    merged: dict[str, dict] = {}
    # Prefer chest/arm strap BLE readings > Garmin > Zepp for HRV when several exist for a day.
    prio = {"ble": 3, "garmin": 2, "zepp": 1}
    for r in sorted(rows, key=lambda r: prio.get(r.source, 0)):
        m = merged.setdefault(r.date, {"date": r.date})
        for k in ("hrv_rmssd", "rest_hr", "sleep_score", "sleep_hours"):
            if getattr(r, k) is not None:
                m[k] = getattr(r, k)
                m[f"{k}_source"] = r.source
        m.update({k: v for k, v in (r.extra or {}).items() if v is not None})
    return [merged[d] for d in sorted(merged)]


def readiness_today(s: Session) -> dict:
    try:
        lt = training_load(s, 7)["today"]
    except Exception:  # noqa: BLE001 - readiness must work without load data
        lt = None
    return load.readiness(wellness_rows(s, 70), load_today=lt).to_dict()


def save_checkin(s: Session, feel: int | None, legs: int | None, sick: bool = False, note: str | None = None) -> dict:
    """Daily 2-question check-in (1 = fatal ... 5 = genial). Stored as a 'self' wellness row."""
    row = {"date": dt.date.today().isoformat(), "source": "self", "feel": feel, "legs": legs, "sick": bool(sick)}
    if note:
        row["note"] = note[:200]
    upsert_wellness(s, row)
    return readiness_view(s)


READINESS_SYSTEM = """You are the athlete's running coach (OpenRun). Write in {language}, warm tone, no greetings. From the
JSON with their state today (0-100 readiness score and its parts, planned workout and the app's proposal) explain in 2-3
sentences (60 words max.) why the proposal makes sense or why they can train as planned. Quote 1-2 concrete figures. No lists."""


def readiness_view(s: Session, explain: bool = False, *, tool_projection: bool = False) -> dict:
    """Readiness + what it means for today's session: a proposal the athlete accepts or dismisses."""
    from .ai.measurements import ContextChanged, Measurements

    context = Measurements.resolve(s)
    today = dt.date.today().isoformat()
    r = readiness_today(s)
    a = get_athlete(s)
    pws = [p for p in s.exec(select(PlannedWorkout).where(PlannedWorkout.date == today)).all()
           if p.data.get("sport") == "running" and p.status in ("planned", "modified")]
    pw = pws[0] if pws else None
    units = context.units
    proposal = None
    dismissed = meta_get(s, "readiness_dismissed").get("date") == today
    if pw and pw.status == "planned" and (not pw.automatic_change or _is_restored_workout(pw)) and r["status"] in ("amber", "red") and not dismissed:
        new, msg = adapt.adjust_for_readiness(pw.data, r["status"], a.vdot or 40)
        if new is not pw.data:
            proposal = {"workout_id": pw.id, "from": W.present_workout(pw.data, units).get("title"), "to": W.present_workout(new, units).get("title"),
                        "to_km": new.get("distance_km"), "reason": msg}
            if explain or tool_projection:
                proposal["workout"] = W.present_workout(new, units)
    out = {"readiness": r, "workout": workout_dict(pw, units) if pw else None, "proposal": proposal,
           "checkin": next(({k: w.get(k) for k in ("feel", "legs", "sick")} for w in wellness_rows(s, 1)
                            if w["date"] == today and (w.get("feel") or w.get("legs") or w.get("sick"))), None)}
    cache = meta_get(s, "readiness_explain")
    key = f"{today}:{r.get('score')}:{r['status']}:{bool(proposal)}:{i18n.lang()}:{context.revision}"
    cached_text = cache.get("text")
    out["explanation"] = cached_text if cache.get("key") == key and isinstance(cached_text, str) and context.accepts_reply(cached_text) else None
    if explain and not out["explanation"]:
        import json

        from .ai import coach, tool_results

        facts = context.metadata() | tool_results.readiness(context, out)
        text = coach.complete(coach.UNIT_INSTRUCTIONS + "\n" + READINESS_SYSTEM.format(language=language_name()),
                              json.dumps(facts, ensure_ascii=False, default=str), 300) if ai_allowed(s, "readiness") and context == Measurements.resolve(s) else None
        try:
            context.check(s, write=True)
        except ContextChanged:
            return readiness_view(s, tool_projection=tool_projection)
        text = text if text and context.accepts_reply(text) else _readiness_fallback(r, proposal, pw, units)
        meta_set(s, "readiness_explain", {"key": key, "text": text})
        out["explanation"] = text
    if proposal and not tool_projection:
        proposal.pop("workout", None)
    return out


def _readiness_fallback(r: dict, proposal: dict | None, pw: PlannedWorkout | None, units: str = "metric") -> str:
    from .ai.measurements import Measurements

    context = Measurements(units, "")
    planned = W.present_workout(pw.data, units) if pw else {}
    title = context.context_text(planned.get("title"), generated=bool(planned.get("title_measurements")))
    title = title or _("service.plannedSessionReference")
    comps = sorted(r.get("components") or [], key=lambda c: c["score"])
    weak = ", ".join(f"{c['label'].lower()} {c['value']}" for c in comps[:2] if c["score"] < 60)
    if proposal:
        replacement = proposal.get("workout") or {}
        target = context.context_text(proposal.get("to"), generated=bool(replacement.get("title_measurements")))
        return _("service.todayComeBetterThan",
                 weak=weak or _("service.someFatigue"), to=target or _("service.suggestedSessionReference"), frm=title)
    if pw and r["status"] == "green":
        return _("service.allRangeScore100", score=r.get("score"), title=title)
    return _("service.listenBodyIfLegs")


def apply_readiness(s: Session, accept: bool) -> dict:
    if not accept:
        meta_set(s, "readiness_dismissed", {"date": dt.date.today().isoformat()})
        return readiness_view(s)
    adapt_today(s)
    return readiness_view(s)


def training_load(s: Session, days: int = 90) -> dict:
    daily: dict[str, float] = defaultdict(float)
    for a in s.exec(select(Activity)).all():
        daily[a.date] += a.trimp
    series = load.load_series(daily, days)
    return {"series": series, "today": series[-1] if series else None}


def _present_activity(act: Activity, units: str) -> dict:
    data = dict(act.data)
    data.pop(FEEDBACK_STATE, None)
    demo_title = data.pop("_demo_title", None)
    if act.external_id.startswith("demo:") and demo_title:
        title = W.present_workout({"title_measurements": demo_title}, units)["title"]
        data["name"] = title.removeprefix("🏁 ")
    return data


def recent_activities(s: Session, days: int | None = 28) -> list[dict]:
    query = select(Activity).order_by(Activity.date.desc())
    if days is not None:
        query = query.where(Activity.date >= (dt.date.today() - dt.timedelta(days=days)).isoformat())
    rows = s.exec(query).all()
    linked = set(s.exec(select(PlannedWorkout.activity_id).where(col(PlannedWorkout.activity_id).is_not(None))).all())
    out = []
    units = get_settings(s)["unit_system"]
    for r in rows:
        d = _present_activity(r, units)
        d["id"], d["trimp"] = r.id, round(r.trimp, 1)
        d["linked_workout"] = r.id in linked
        if d.get("analysis"):  # laps stay in /activities/{id}/analysis; keep lists and the coach light
            an = present_analysis(s, d["analysis"], r)
            d["analysis"] = {k: an.get(k) for k in ("verdict", "on_target_pct", "avg_dev_pct", "work_hr", "notes", "planned_title")}
        if d.get("distance_m") and d.get("duration_s"):
            d["pace_s_km"] = round(d["duration_s"] / (d["distance_m"] / 1000))
        out.append(d)
    return out


def _activity_rows(s: Session) -> list[dict]:
    units = get_settings(s)["unit_system"]
    return [{**_present_activity(r, units), "id": r.id, "date": r.date, "sport": r.sport} for r in s.exec(select(Activity)).all()]


def personal_records(s: Session) -> dict:
    out = R.records(_activity_rows(s))
    # Garmin's own all-time PRs may come from activities older than the synced history
    for k, g in meta_get(s, "garmin_prs").items():
        cur = out["all"].get(k)
        if g.get("time_s") and (cur is None or g["time_s"] < cur["time_s"] - 0.5):
            out["all"][k] = {"time_s": g["time_s"], "time": fmt_time(g["time_s"]), "approx": False,
                             "pace": fmt_time(g["time_s"] / (R.PR_DISTANCES[k] / 1000)), "date": g.get("date"),
                             "name": g.get("name"), "activity_id": None, "source": "garmin"}
    acts = s.exec(select(Activity)).all()
    first = min((a.date for a in acts), default=None)
    return {"records": out, "distances": list(R.PR_DISTANCES), "labels": R.LABEL, "history_since": first,
            "n_activities": len(acts)}


def race_time_predictions(s: Session) -> dict:
    acts = _activity_rows(s)
    fe = fitness_estimate(s)
    p = R.predictions(acts, meta_get(s, "garmin_metrics").get("race_predictions"), fe["vdot"] if fe else None)
    a = get_athlete(s)
    p["current_vdot"] = a.vdot
    p["trend"] = R.vdot_trend(acts)
    best = p.get("best_effort_vdot")
    # Pace insight (like Runna): suggest re-pacing when recent efforts disagree with plan VDOT by >= 1
    p["suggest_vdot"] = best if best and a.vdot and abs(best - a.vdot) >= 1.0 else None
    return p


def fitness_estimate(s: Session) -> dict | None:
    a = get_athlete(s)
    if not (a.max_hr and a.rest_hr):
        return None
    return load.estimate_vdot([r.data for r in s.exec(select(Activity)).all()], a.rest_hr, a.max_hr)


def adapt_today(s: Session, date: str | None = None, *, automatic: bool = False) -> dict:
    date = date or dt.date.today().isoformat()
    r = readiness_today(s)
    a = get_athlete(s)
    changes = []
    with garmin.workout_lock:
        rows = s.exec(select(PlannedWorkout).where(PlannedWorkout.date == date, PlannedWorkout.status == "planned")
                      .execution_options(populate_existing=True)).all()
        units = get_settings(s)["unit_system"]
        on_watch = []
        for pw in rows:
            if automatic and pw.automatic_change:  # an undone adjustment must not be reapplied on the next sync
                continue
            new, msg = adapt.adjust_for_readiness(pw.data, r["status"], a.vdot or 40)
            if new is pw.data:
                continue
            adjusted = {**pw.data, **new, "date": pw.date}
            if automatic:
                pw.automatic_change = {"original": pw.data, "original_note": pw.note, "adjusted": adjusted,
                                       "reason": msg, "changed_at": dt.datetime.now().isoformat(timespec="seconds")}
            pw.data, pw.status, pw.note = adjusted, "modified", msg
            changes.append({"id": pw.id, "title": W.present_workout(new, units)["title"], "reason": msg})
            if pw.garmin_workout_id:
                on_watch.append(pw.id)
        s.commit()
        if on_watch:
            push_to_garmin(s, on_watch)
    return {"readiness": r, "changes": changes}


def not_feeling_well(s: Session, days: int, mode: str = "reduce") -> list[dict]:
    a = get_athlete(s)
    today = dt.date.today()
    pws = s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= today.isoformat(),
                                              PlannedWorkout.date < (today + dt.timedelta(days=days)).isoformat(),
                                              PlannedWorkout.status == "planned")).all()
    new = adapt.deload_workouts([p.data for p in pws], a.vdot or 40, mode)
    for pw, nd in zip(pws, new):
        pw.data, pw.status = {**pw.data, **nd}, "modified"
        pw.note = _("service.adjustedNotFeeling100")
        s.add(pw)
    s.commit()
    on_watch = [p.id for p in pws if p.garmin_workout_id and p.data.get("sport") == "running"]
    if on_watch:
        push_to_garmin(s, on_watch)
    return [workout_dict(p, get_settings(s)["unit_system"]) for p in pws]


# ---------------------------------------------------------------- missed sessions & breaks

from .training import replan as RPL  # noqa: E402


def _rows(pws: list[PlannedWorkout], units: str = "metric") -> list[dict]:
    return [{"id": p.id, "date": p.date, "status": p.status, "data": W.present_workout(p.data, units), "activity_id": p.activity_id} for p in pws]


def replan_check(s: Session) -> dict:
    """Missed sessions of the last days and what to do with them (proposals, nothing is changed)."""
    today = dt.date.today()
    pws = s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= (today - dt.timedelta(days=6)).isoformat(),
                                              PlannedWorkout.date <= (today + dt.timedelta(days=7)).isoformat())).all()
    rows = _rows(pws, get_settings(s)["unit_system"])
    review = pending_match_reviews(s)
    held = {r["workout_id"] for r in review}
    upcoming = [r for r in rows if r["date"] >= today.isoformat()]
    out = []
    for m in RPL.missed(rows, today):
        if m["id"] in held:
            continue
        item = {"id": m["id"], "date": m["date"], "title": m["data"].get("title"), "key": RPL.is_key(m["data"]), "slot": None}
        if item["key"]:
            sl = RPL.slot_for(m, upcoming, today)
            if sl:
                rep = sl["replaces"]
                item["slot"] = {"date": sl["date"], "replaces_id": rep["id"] if rep else None,
                                "replaces_title": rep["data"].get("title") if rep else None}
        out.append(item)
    last_run = s.exec(select(Activity).where(Activity.sport == "running").order_by(Activity.date.desc())).first()
    gap = (today - dt.date.fromisoformat(last_run.date)).days if last_run else None
    return {"missed": out, "match_review": review, "days_since_run": gap,
            "suggest_break": bool(gap and gap >= 4 and sum(1 for r in rows if r["date"] < today.isoformat() and r["status"] != "done"
                                                            and r["id"] not in held and r["data"].get("sport") == "running") >= 2)}


def pending_match_reviews(s: Session) -> list[dict]:
    today = dt.date.today()
    cutoff = (dt.datetime.now(dt.UTC) - MATCH_GRACE).isoformat()
    first = today - dt.timedelta(days=6)
    eligible = set(s.exec(select(PlannedWorkout.id).where(
        PlannedWorkout.match_review_started_at > cutoff,
        col(PlannedWorkout.date).between(first.isoformat(), today.isoformat()),
        col(PlannedWorkout.status).in_(MATCHABLE_STATUSES), col(PlannedWorkout.activity_id).is_(None),
    )).all())
    if not eligible:
        return []
    workouts, _, edges = _match_group(s, first - MATCH_LATE, today + MATCH_LATE)
    ids = {c.workout_id for c in edges if c.workout_id in eligible and c.confidence != "low"}
    units = get_settings(s)["unit_system"]
    return [{"workout_id": wid, "title": workout_dict(workouts[wid], units)["title"]} for wid in sorted(ids)]


def replan_apply(s: Session, workout_id: int, accept: bool) -> dict:
    """accept: move the missed key session to its proposed day (replacing the easy run there);
    otherwise mark it as not done."""
    _match_write_guard(s, (col(PlannedWorkout.id) == workout_id,))
    pw = s.exec(select(PlannedWorkout).where(PlannedWorkout.id == workout_id)
                .execution_options(populate_existing=True)).first()
    if not pw or pw.status not in MATCHABLE_STATUSES:
        s.rollback()
        raise ValueError(_("service.workoutNoLongerPending"))
    check = replan_check(s)
    if any(review["workout_id"] == workout_id for review in check["match_review"]):
        s.rollback()
        raise ValueError(_("service.workoutNoLongerPending"))
    item = next((m for m in check["missed"] if m["id"] == workout_id), None)
    touched = [pw]
    if accept and item and item["slot"]:
        sl = item["slot"]
        old = pw.date
        pw.date, pw.data = sl["date"], {**pw.data, "date": sl["date"]}
        pw.status, pw.note = "modified", _("service.moved", date=f"{old[8:]}/{old[5:7]}")
        if sl["replaces_id"]:
            rep = s.get(PlannedWorkout, sl["replaces_id"])
            rep.status, rep.note = "skipped", _("service.replacedRescheduled", title=W.present_workout(pw.data, get_settings(s)["unit_system"]).get("title"))
            s.add(rep)
            touched.append(rep)
        result = _("service.moves", title=W.present_workout(pw.data, get_settings(s)["unit_system"]).get("title"), date=f"{sl['date'][8:]}/{sl['date'][5:7]}")
    else:
        pw.status, pw.note = "skipped", _("common.skipped")
        result = _("service.markedSkipped", title=W.present_workout(pw.data, get_settings(s)["unit_system"]).get("title"))
    s.add(pw)
    s.commit()
    _resync_garmin(s, touched)
    return {"message": result, **replan_check(s)}


def auto_skip_missed(s: Session) -> list[str]:
    """Daily: easy sessions missed before yesterday and key sessions with no slot left become 'skipped'
    (the plan stays honest and the weekly numbers right). Returns the titles of key sessions that
    still have a proposal, for the morning notification."""
    today = dt.date.today()
    _match_write_guard(s, (col(PlannedWorkout.date).between((today - dt.timedelta(days=6)).isoformat(), today.isoformat()),))
    chk = replan_check(s)
    pending = []
    for m in chk["missed"]:
        old = (today - dt.date.fromisoformat(m["date"])).days
        if (not m["key"] and old >= 2) or (m["key"] and not m["slot"] and old >= 2):
            pw = s.get(PlannedWorkout, m["id"], populate_existing=True)
            pw.status, pw.note = "skipped", _("common.skipped")
            s.add(pw)
        elif m["key"] and m["slot"]:
            pending.append(m)
    s.commit()
    return pending


def _soften_range(s: Session, start: dt.date, days: int, mode: str, pct: int, note: str, vdot: float) -> list[PlannedWorkout]:
    """mode 'easy': every run becomes easy (quality -> easy, long -> shorter long); 'reduce': only volume -pct %."""
    out = []
    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= start.isoformat(),
                                                  PlannedWorkout.date < (start + dt.timedelta(days=days)).isoformat(),
                                                  PlannedWorkout.status.in_(["planned", "modified"]))).all():
        d = pw.data
        paces = training_paces(vdot, d.get("prescription_policy", METRIC_POLICY))
        if d.get("sport") != "running" or d.get("type") == "race":
            continue
        km = d.get("distance_km", 6) * (1 - pct / 100)
        if mode == "easy" or d.get("intensity") == "high":
            w = W.long_run(paces, km) if d.get("type") == "long" else W.easy_run(paces, max(3.0, km))
        elif d.get("type") == "long":
            w = W.long_run(paces, km)
        elif d.get("intensity") == "moderate":
            w = W.easy_with_strides(paces, max(3.0, km), 4)
        else:
            w = W.easy_run(paces, max(3.0, km))
        w = _fit_native(w, paces, km)
        w.date, w.phase = pw.date, d.get("phase", "")
        pw.data, pw.status, pw.note = {**w.to_dict(), "_orig": d.get("_orig") or d}, "modified", note
        s.add(pw)
        out.append(pw)
    s.commit()
    return out


def report_break(s: Session, days_off: int, reason: str = "other") -> dict:
    """'I've been off N days': close the gap in the plan and ease back in (see training/replan.py)."""
    days_off = max(1, min(int(days_off), 120))
    today = dt.date.today()
    p = RPL.break_protocol(days_off, reason)
    label = {"illness": _("service.illness"), "injury": _("service.injury"), "travel": _("service.travel")}.get(reason) or _("service.break")
    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= (today - dt.timedelta(days=days_off)).isoformat(),
                                                  PlannedWorkout.date < today.isoformat(),
                                                  PlannedWorkout.status.in_(["planned", "modified"]))).all():
        pw.status, pw.note = "skipped", f"{_("common.skipped")} ({label})"
        s.add(pw)
    s.commit()
    a = get_athlete(s)
    vdot = a.vdot or 40.0
    if p["vdot_factor"] < 1 and a.vdot:
        vdot = round(a.vdot * p["vdot_factor"], 1)
        recalibrate_paces(s, vdot, _("service.returnAfterDays", n=days_off, label=label))
    note = _("service.returnAfterD", label=label, n=days_off)
    touched = _soften_range(s, today, p["easy_days"], "easy", 30 if days_off > 7 else 20, note, vdot)
    if p["reduce_days"] > p["easy_days"]:
        touched += _soften_range(s, today + dt.timedelta(days=p["easy_days"]), p["reduce_days"] - p["easy_days"],
                                 "reduce", p["reduce_pct"], note, vdot)
    _resync_garmin(s, touched)
    log = meta_get(s, "breaks").get("items", [])
    meta_set(s, "breaks", {"items": (log + [{"date": today.isoformat(), "days": days_off, "reason": reason}])[-20:]})
    return {**p, "changed": len(touched), "vdot": vdot}


def recalibrate_paces(s: Session, new_vdot: float, source: str) -> dict:
    """Update VDOT and re-pace all future planned workouts (like Runna's pace insights)."""
    _set_athlete_fields(s, {"vdot": round(new_vdot, 1), "vdot_source": source})
    today = dt.date.today().isoformat()
    n, to_push = 0, []
    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= today, PlannedWorkout.status.in_(["planned", "modified"]))).all():
        pw.data = {k: v for k, v in adapt.repace_workout(pw.data, new_vdot).items() if k != "_heat"}
        if pw.garmin_workout_id:
            to_push.append(pw.id)
        s.add(pw)
        n += 1
    s.commit()
    # Workouts already on the watch get replaced (push_to_garmin deletes the old copy first)
    pushed = push_to_garmin(s, to_push) if to_push else []
    return {"vdot": round(new_vdot, 1), "workouts_updated": n, "garmin_updated": sum(1 for r in pushed if r["ok"]),
            "paces": training_paces(new_vdot).as_dict()}


# ---------------------------------------------------------------- races during the build


def _zone_for(distance_m: float) -> str:
    return min((("five_k", 5000), ("ten_k", 10000), ("half", 21097.5), ("marathon", 42195)),
               key=lambda z: abs(math.log(distance_m / z[1])))[0]


def race_dict(r: Race) -> dict:
    d = r.model_dump(exclude={"course", "strategy"})
    d["has_course"] = bool(r.course and r.course.get("profile"))
    d["strategy_target_s"] = (r.strategy or {}).get("target_s")
    d["days_to_go"] = (dt.date.fromisoformat(r.date) - dt.date.today()).days
    return d


def _soften(pw: PlannedWorkout, vdot: float, note: str, mode: str) -> None:
    """Keep the original so deleting the race restores it."""
    if pw.data.get("sport") != "running" or pw.data.get("type") == "race":
        return
    km = pw.data.get("distance_km", 6)
    paces = training_paces(vdot, pw.data.get("prescription_policy", METRIC_POLICY))
    if mode == "shakeout":
        w = W.shakeout(paces)
    elif mode == "recovery":
        w = W.recovery_run(paces, max(4, km * 0.6))
    else:  # quality -> easy (+ strides keeps neuromuscular sharpness)
        w = W.easy_with_strides(paces, max(4, km * 0.7)) if pw.data.get("intensity") != "low" else W.easy_run(paces, max(4, km * 0.8))
    w = _fit_native(w, paces, km)
    pw.data = {**w.to_dict(), "phase": pw.data.get("phase", ""), "_orig": pw.data.get("_orig") or pw.data}
    pw.status, pw.note = "modified", note


def _resync_garmin(s: Session, pws: list[PlannedWorkout]) -> None:
    """Keep the watch calendar consistent with workouts changed by race adjustments."""
    with garmin.workout_lock:
        for wid in [pw.id for pw in pws]:
            pw = s.get(PlannedWorkout, wid, populate_existing=True)
            if not pw or not pw.garmin_workout_id:
                continue
            if pw.status == "skipped":
                upload = _queue_garmin_removal(s, pw)
                s.commit()
                _try_garmin_removal(s, upload)
            else:
                push_to_garmin(s, [wid])


def apply_race(s: Session, r: Race) -> dict:
    """Fit a race into the active plan if it falls within a generated week.

    B (tune-up): mini-taper — quality sessions in the 3 days before become easy + strides, the day
    before is a shake-out; afterwards ~1 easy day per 3 km raced without quality (Daniels), capped at 7.
    C (training race): run it as a hard workout; only the day after becomes recovery.
    A (goal race): the plan should be generated around it (race_date) — return a suggestion.
    The race replaces whatever was planned that day (Mujika & Padilla 2003; Bosquet 2007 for taper logic).
    """
    plan = active_plan(s)
    suggestion = None
    if r.priority == "A" and (not plan or plan.summary.get("race_date") != r.date):
        suggestion = _("service.sGoalRaceGenerate")
    week = _week_of(s, plan, r.date)
    if plan is None or not any(w["index"] == week for w in plan.summary.get("weeks", [])):
        return {"changes": [], "suggestion": suggestion}

    a = get_athlete(s, commit=False)
    vdot = a.vdot or 40.0
    changes: list[str] = []
    touched: list[PlannedWorkout] = []
    note = _("race.adjustment.adjustedForRace", name=r.name)
    d = dt.date.fromisoformat(r.date)
    dist = r.distance_m or 10000

    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date == r.date)).all():
        if pw.data.get("sport") == "running" and pw.data.get("race_id") != r.id:
            pw.data = {**pw.data, "_orig": pw.data.get("_orig") or dict(pw.data)}
            pw.status, pw.note = "skipped", _("race.adjustment.replacedByRace", name=r.name)
            s.add(pw)
            touched.append(pw)
            title = W.present_workout(pw.data, get_settings(s)["unit_system"]).get("title")
            changes.append(f"{pw.date}: {title} → " + _("service.replacedRace"))

    w = W.race(training_paces(vdot), "", dist, _zone_for(dist))
    w.title = f"🏁 {r.name}" + (" " + _("service.cTrainingPace") if r.priority == "C" else "")
    if r.priority == "C":
        w.intensity = "moderate"
        w.description = _("service.trainingRaceControlledEffort")
    pw = PlannedWorkout(plan_id=plan.id, date=r.date, week=week,
                        data={**w.to_dict(), "race_id": r.id, "phase": "race"})
    s.add(pw)

    if r.priority == "B":
        for i in (1, 2, 3):
            day = (d - dt.timedelta(days=i)).isoformat()
            for x in s.exec(select(PlannedWorkout).where(PlannedWorkout.date == day, PlannedWorkout.status.in_(["planned", "modified"]))).all():
                if i == 1 and x.data.get("sport") == "running":
                    _soften(x, vdot, note, "shakeout")
                    touched.append(x)
                    changes.append(f"{day}: " + _("service.preRaceShakeout"))
                elif x.data.get("intensity") in ("moderate", "high") or x.data.get("type") == "long":
                    _soften(x, vdot, note, "easy")
                    touched.append(x)
                    changes.append(f"{day}: " + _("service.qualityEasyStrides"))
    rec_days = 1 if r.priority == "C" else min(7, max(2, round(dist / 3000)))
    for i in range(1, rec_days + 1):
        day = (d + dt.timedelta(days=i)).isoformat()
        for x in s.exec(select(PlannedWorkout).where(PlannedWorkout.date == day, PlannedWorkout.status.in_(["planned", "modified"]))).all():
            if x.data.get("sport") == "running" and (i == 1 or x.data.get("intensity") in ("moderate", "high") or x.data.get("type") == "long"):
                _soften(x, vdot, note, "recovery" if i == 1 else "easy")
                touched.append(x)
                changes.append(f"{day}: " + (_("service.recoveryRun") if i == 1 else _("service.qualityEasy")) + " " + _("service.postRaceRecovery"))
    s.commit()
    _resync_garmin(s, touched)
    return {"changes": changes, "recovery_days": rec_days, "suggestion": suggestion}


def _restore_race_changes(s: Session, r: Race) -> None:
    notes = i18n.all_langs("race.adjustment.adjustedForRace", name=r.name) | i18n.all_langs("race.adjustment.replacedByRace", name=r.name)
    restored: list[PlannedWorkout] = []
    with garmin.workout_lock:
        uploads = []
        for pw in s.exec(select(PlannedWorkout).execution_options(populate_existing=True)).all():
            if pw.data.get("race_id") == r.id:
                uploads.append(_queue_garmin_removal(s, pw))
                _detach_garmin_uploads(s, pw.id)
                s.delete(pw)
            elif pw.note in notes and pw.data.get("_orig"):
                pw.data, pw.status, pw.note = pw.data["_orig"], "planned", None
                s.add(pw)
                restored.append(pw)
        s.commit()
        for upload in uploads:
            _try_garmin_removal(s, upload)
        _resync_garmin(s, restored)


def list_races(s: Session) -> list[dict]:
    return [race_dict(r) for r in s.exec(select(Race).order_by(Race.date)).all()]


def add_race(s: Session, name: str, date: str, distance_m: float | None = None, priority: str = "B", **extra) -> dict:
    if priority not in ("A", "B", "C"):
        raise ValueError(_("service.priorityBC"))
    r = Race(name=name, date=date, distance_m=distance_m, priority=priority,
             **{k: v for k, v in extra.items() if k in Race.model_fields and v is not None})
    s.add(r)
    s.flush()
    applied = apply_race(s, r) if dt.date.fromisoformat(date) >= dt.date.today() else {"changes": []}
    s.commit()
    s.refresh(r)
    return {**race_dict(r), **applied}


def update_race(s: Session, race_id: int, **fields) -> dict:
    r = s.get(Race, race_id)
    if not r:
        raise ValueError(_("service.raceDoesNotExist"))
    _restore_race_changes(s, r)
    for k, v in fields.items():
        if k in Race.model_fields and k != "id" and v is not None:
            setattr(r, k, v)
    s.add(r)
    s.commit()
    applied = apply_race(s, r) if dt.date.fromisoformat(r.date) >= dt.date.today() else {"changes": []}
    s.refresh(r)
    return {**race_dict(r), **applied}


def delete_race(s: Session, race_id: int) -> None:
    r = s.get(Race, race_id)
    if r:
        _restore_race_changes(s, r)
        s.delete(r)
        s.commit()


# ---------------------------------------------------------------- history import (Strava export / FIT / GPX / TCX)

IMPORT_JOBS: dict[str, dict] = {}


def _is_duplicate(index: list[tuple[dt.date, float, float]], a: dict) -> bool:
    """Same run already stored (e.g. from Garmin): date ±1 day, distance ±3 %, duration ±5 %.
    Timezone-agnostic on purpose: sources disagree on local vs UTC start times."""
    d = dt.date.fromisoformat(a["date"])
    dist, dur = a.get("distance_m") or 0, a.get("duration_s") or 0
    for d2, dist2, dur2 in index:
        if abs((d - d2).days) <= 1 and dist2 and abs(dist - dist2) <= 0.03 * dist2 and (not dur2 or abs(dur - dur2) <= 0.05 * dur2):
            return True
    return False


def import_history(s: Session, files: list[tuple[str, object]], progress=None) -> dict:
    from .db import ActivityStream
    from .integrations.history_import import activities_from_upload

    keep_streams_from = (dt.date.today() - dt.timedelta(days=365)).isoformat()
    index = [(dt.date.fromisoformat(r.date), r.data.get("distance_m") or 0, r.data.get("duration_s") or 0)
             for r in s.exec(select(Activity).where(Activity.sport == "running")).all()]
    known = {r.external_id for r in s.exec(select(Activity)).all()}
    dates = set()
    stats = {"imported": 0, "duplicates": 0, "with_efforts": 0, "oldest": None, "newest": None,
             "newest_id": None, "empty_files": []}
    for fi, (name, source) in enumerate(files):
        found_run = False
        def prog(done: int, total: int, fi=fi) -> None:
            if progress:
                progress(fi, len(files), done, total, stats)

        for a in activities_from_upload(name, source, prog):
            if a.get("sport") != "running":
                continue
            found_run = True
            if a["external_id"] in known or _is_duplicate(index, a):
                stats["duplicates"] += 1
                continue
            streams = a.pop("_streams", None)
            laps = a.pop("_laps", None)
            if laps:
                a["analysis"] = _activity_comparison(s, AN.normalize_laps(laps), None)
            row = upsert_activity(s, a)
            dates.add(row.date)
            if streams and a["date"] >= keep_streams_from:  # old history: summary only (keeps the DB small)
                s.add(ActivityStream(activity_id=row.id, data=streams))
                s.commit()
            known.add(a["external_id"])
            index.append((dt.date.fromisoformat(a["date"]), a.get("distance_m") or 0, a.get("duration_s") or 0))
            stats["imported"] += 1
            stats["with_efforts"] += bool(a.get("best_efforts"))
            stats["oldest"] = min(filter(None, [stats["oldest"], a["date"]]))
            if not stats["newest"] or a["date"] > stats["newest"]:
                stats["newest"], stats["newest_id"] = a["date"], row.id
        if not found_run:
            stats["empty_files"].append(name)
    assign_imported_runs(s, dates)
    return stats


def start_import_job(files: list[tuple[str, str]], cleanup: list[str]) -> str:
    """Run import_history in a background thread; files are (original name, temp path)."""
    import os
    import threading
    import uuid

    from .db import engine
    from .tenancy import as_user, current_user_id

    uid = current_user_id()
    job_id = uuid.uuid4().hex[:12]
    job = IMPORT_JOBS[job_id] = {"id": job_id, "user_id": uid, "state": "running", "file": 0, "files": len(files), "done": 0, "total": 0,
                                 "stats": {}, "error": None}

    def progress(fi, nf, done, total, stats):
        job.update(file=fi + 1, files=nf, done=done, total=total, stats=dict(stats))

    def run():
        try:
            with as_user(uid), Session(engine) as s:
                job["stats"] = import_history(s, files, progress)
            job["state"] = "done"
        except Exception as e:  # noqa: BLE001 - surfaced to the UI
            job.update(state="error", error=str(e))
        finally:
            for p in cleanup:
                try:
                    os.remove(p)
                except OSError:
                    pass

    threading.Thread(target=run, daemon=True).start()
    return job_id


# ---------------------------------------------------------------- onboarding


def onboarding_state(s: Session) -> dict:
    """What a new user still has to set up; suggestions for the plan form from their history."""
    today = dt.date.today()
    runs = s.exec(select(Activity).where(Activity.sport == "running",
                                         Activity.date >= (today - dt.timedelta(days=42)).isoformat())).all()
    km4 = sum((r.data.get("distance_m") or 0) for r in runs if r.date >= (today - dt.timedelta(days=28)).isoformat()) / 1000
    a = get_athlete(s)
    done = bool(meta_get(s, "onboarding").get("done"))
    return {"done": done, "needed": not done and active_plan(s) is None,
            "activities": len(s.exec(select(Activity)).all()), "garmin": bool(garmin.status().get("connected")),
            "profile": bool(a.age and a.sex), "weekly_km": round(km4 / 4) if runs else None,
            "longest_km": round(max((r.data.get("distance_m") or 0) for r in runs) / 1000) if runs else None,
            "vdot": a.vdot}


def onboarding_done(s: Session) -> dict:
    meta_set(s, "onboarding", {"done": True, "at": dt.datetime.now().isoformat(timespec="seconds")})
    return onboarding_state(s)


# ---------------------------------------------------------------- AI usage limits

AI_DEFAULT_LIMIT = int(os.getenv("OPENRUN_AI_DAILY_LIMIT", "40"))


def ai_limit(uid: int) -> int | None:
    """Requests per day for this user; None = unlimited (admins unless an explicit limit is set)."""
    from .db import User
    with Session(engine) as s2:
        u = s2.get(User, uid)
    if not u:
        return 0
    if u.ai_daily_limit is not None:
        return u.ai_daily_limit
    return None if u.is_admin else AI_DEFAULT_LIMIT


def ai_usage(s: Session) -> dict:
    from .tenancy import current_user_id
    u = meta_get(s, "ai_usage")
    today = dt.date.today().isoformat()
    count = u.get("count", 0) if u.get("date") == today else 0
    return {"date": today, "count": count, "limit": ai_limit(current_user_id())}


def ai_allowed(s: Session, kind: str = "chat") -> bool:
    """Count one AI request for the current user; False when today's limit is reached (always in the demo)."""
    from . import demo
    from .tenancy import current_user_id

    if demo.is_demo(current_user_id()):
        return False
    u = ai_usage(s)
    if u["limit"] is not None and u["count"] >= u["limit"]:
        return False
    cur = meta_get(s, "ai_usage")
    by = cur.get("by_kind", {}) if cur.get("date") == u["date"] else {}
    by[kind] = by.get(kind, 0) + 1
    meta_set(s, "ai_usage", {"date": u["date"], "count": u["count"] + 1, "by_kind": by})
    return True


def ai_limit_message(s: Session) -> str:
    return _("service.haveReachedLimitDaily", n=ai_usage(s)["limit"])


# ---------------------------------------------------------------- settings

DEFAULT_SETTINGS = {
    "unit_system": "metric",
    "auto_sync": True,       # daily routine at sync_time
    "sync_time": "06:30",
    "auto_adapt": True,      # adjust today's session to readiness
    "auto_push": True,       # keep the next 7 days on the watch
    "auto_share_garmin": False,
    "garmin_workout_retention_days": 7,
    "auto_pace": True,       # apply pace insights automatically (VDOT ±0.5)
    "run_hour": 8,           # usual training hour (for the weather forecast)
    "lat": None, "lon": None,
    "notify_morning": True,  # push: today's session after the morning routine
    "notify_analysis": True,  # push: post-run analysis when a run syncs
    "notify_weekly": True,   # push: Monday weekly review
    "tour_seen": False,      # the app tour (frontend) was shown
}


def get_settings(s: Session) -> dict:
    settings = {**DEFAULT_SETTINGS, **meta_get(s, "settings")}
    settings.pop("_unit_generation", None)
    retention = settings["garmin_workout_retention_days"]
    if type(retention) is not int or retention < 1:
        settings["garmin_workout_retention_days"] = DEFAULT_SETTINGS["garmin_workout_retention_days"]
    return settings


def update_settings(s: Session, **kw) -> dict:
    if "unit_system" in kw:
        from .ai.measurements import unit_settings_guard

        validate_unit_system(kw["unit_system"])
        with unit_settings_guard(s):
            return _merge_settings(s, kw)
    return _merge_settings(s, kw)


def _merge_settings(s: Session, kw: dict) -> dict:
    # Serialize read/merge/write even on the first save. SQLite locks on the
    # insert; PostgreSQL locks the user's existing settings row on SELECT.
    insert = sqlite_insert if s.get_bind().dialect.name == "sqlite" else pg_insert
    uid = current_user_id()
    s.execute(insert(Meta).values(user_id=uid, key="settings", value={}).on_conflict_do_nothing())
    row = s.exec(select(Meta).where(Meta.user_id == uid, Meta.key == "settings")
                 .with_for_update().execution_options(populate_existing=True)).one()
    cur = {**DEFAULT_SETTINGS, **row.value}
    previous_units = cur["unit_system"]
    cur.update({k: v for k, v in kw.items() if k in DEFAULT_SETTINGS})
    if cur["unit_system"] != previous_units:
        cur["_unit_generation"] = cur.get("_unit_generation", 0) + 1
    row.value = cur
    s.commit()
    return get_settings(s)


def _location(s: Session) -> tuple[float, float] | None:
    st = get_settings(s)
    if st.get("lat") is not None and st.get("lon") is not None:
        return float(st["lat"]), float(st["lon"])
    for a in s.exec(select(Activity).where(Activity.sport == "running").order_by(Activity.date.desc())).all():
        if a.data.get("start_lat") is not None:
            return a.data["start_lat"], a.data["start_lon"]
    return None


# ---------------------------------------------------------------- post-workout analysis & pace insights

from .training import analysis as AN  # noqa: E402
from .training import heat as HEAT  # noqa: E402


class ActivityNotFound(ValueError):
    pass


class ActivityAnalysisUnavailable(ValueError):
    pass


class ActivityLapProviderError(RuntimeError):
    pass


def _linked_workout(s: Session, act: Activity) -> PlannedWorkout | None:
    return s.exec(select(PlannedWorkout).where(PlannedWorkout.activity_id == act.id)
                  .order_by(PlannedWorkout.id).execution_options(populate_existing=True)).first()


def activity_share_image(s: Session, aid: int) -> bytes:
    act = s.get(Activity, aid)
    if not act or not (pw := _linked_workout(s, act)):
        raise ActivityNotFound
    return share_image.render(act.data, pw.data, get_settings(s)["unit_system"])


def _comparison_key(s: Session, pw: PlannedWorkout | None) -> str:
    athlete = s.exec(select(Athlete)).first()
    data = [1, pw.id if pw else None, pw.data.get("steps", []) if pw else [], athlete.lthr if athlete else None]
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def _comparison_is_current(s: Session, cached: dict, pw: PlannedWorkout | None) -> bool:
    return (isinstance(cached, dict) and cached.get("planned_id") == (pw.id if pw else None)
            and cached.get("comparison_key") == _comparison_key(s, pw))


def _activity_comparison(s: Session, laps: list[dict], pw: PlannedWorkout | None) -> dict:
    athlete = s.exec(select(Athlete)).first()
    res = AN.analyze(laps, pw.data if pw else None, athlete.lthr if athlete else None)
    res.update(planned_id=pw.id if pw else None, planned_title=pw.data.get("title") if pw else None,
               analyzed_at=dt.datetime.now().isoformat(timespec="seconds"), comparison_key=_comparison_key(s, pw))
    return res


def _recorded_laps(cached: dict) -> list[dict]:
    fields = ("i", "type", "step", "distance_m", "duration_s", "pace", "avg_hr", "max_hr", "compliance")
    return [{k: row.get(k) for k in fields} for row in cached["laps"]]


def _save_activity_analysis(s: Session, act: Activity, laps: list[dict]) -> dict:
    _match_write_guard(s)
    act = _match_activity(s, act.id)
    pw = _linked_workout(s, act)
    res = _activity_comparison(s, laps, pw)
    act.data = {**act.data, "analysis": res}
    s.add(act)
    s.commit()
    return present_analysis(s, res, act)


def analyze_activity(s: Session, act: Activity, laps_raw: list[dict] | None = None) -> dict | None:
    if act.sport != "running" or (laps_raw is None and not act.external_id.startswith("garmin:")):
        return None
    if laps_raw is None:
        laps_raw = garmin.fetch_laps(act.external_id)
    return _save_activity_analysis(s, act, AN.normalize_laps(laps_raw))


def load_activity_analysis(s: Session, activity_id: int, refresh: bool = False) -> dict:
    """Shared website/tool cache policy. Cached recorded laps can be re-compared offline."""
    # SELECT, not Session.get: always enforce tenancy even with a warm identity map.
    act = s.exec(select(Activity).where(Activity.id == activity_id)).first()
    if not act:
        raise ActivityNotFound("Activity not found")
    if act.sport != "running":
        raise ActivityAnalysisUnavailable("Recorded lap analysis is only available for Garmin running activities")
    cached = act.data.get("analysis")
    pw = _linked_workout(s, act)
    if isinstance(cached, dict) and isinstance(cached.get("laps"), list) and (not refresh or not act.external_id.startswith("garmin:")):
        if _comparison_is_current(s, cached, pw):
            return present_analysis(s, cached, act)
        # Discard old targets, not recorded data. Also upgrades legacy caches without a fingerprint.
        return _save_activity_analysis(s, act, _recorded_laps(cached))
    if not act.external_id.startswith("garmin:"):
        raise ActivityAnalysisUnavailable("Recorded lap analysis is only available for Garmin running activities")
    try:
        raw = garmin.fetch_laps(act.external_id)
    except Exception as e:  # noqa: BLE001 - shared typed boundary for website 502 / tool partial result
        raise ActivityLapProviderError("Could not read the Garmin laps") from e
    return _save_activity_analysis(s, act, AN.normalize_laps(raw))


ACTIVITY_TOOL_BYTE_BUDGET = 55_000


def _measurement_display(distance_m, duration_s, pace_s_km, units: str) -> dict:
    return {"distance": units_distance(distance_m, units) if distance_m is not None else None,
            "duration": units_duration(duration_s) if duration_s is not None else None,
            "pace": pace(pace_s_km, units) if pace_s_km is not None else None}


def get_activity(s: Session, activity_id: int, lap_offset: int = 0, lap_limit: int = 100, *, tool_projection: bool = False) -> dict:
    """Compact recorded laps and the website's whole-activity comparison; never fetch streams."""
    for name, value, minimum, maximum in (("activity_id", activity_id, 1, None),
                                         ("lap_offset", lap_offset, 0, None), ("lap_limit", lap_limit, 1, 100)):
        if type(value) is not int or value < minimum or (maximum is not None and value > maximum):
            raise ValueError(f"{name} must be an integer >= {minimum}" + (f" and <= {maximum}" if maximum else ""))
    act = s.exec(select(Activity).where(Activity.id == activity_id)).first()
    if not act:
        raise ActivityNotFound("Activity not found")
    units = get_settings(s)["unit_system"]
    pw = _linked_workout(s, act)
    planned = None
    if pw:
        w = workout_dict(pw, units)
        dist = w.get("distance_km")
        dist = dist * 1000 if dist is not None else None
        dur = w.get("duration_min")
        dur = dur * 60 if dur is not None else None
        planned = {"id": pw.id, "date": pw.date, "title": w.get("title"), "type": w.get("type"),
                    "distance_m": dist, "duration_s": dur, "display": _measurement_display(dist, dur, None, units)}
        if tool_projection:
            planned["generated_title"] = bool(w.get("title_measurements"))
    data = act.data
    dist, dur = data.get("distance_m"), data.get("duration_s")
    avg_pace = round(dur / (dist / 1000), 1) if dist and dur else data.get("pace_s_km")
    activity = {"id": act.id, "date": act.date, "name": data.get("name"), "sport": act.sport,
                "source": act.external_id.split(":", 1)[0], "distance_m": dist, "duration_s": dur,
                "pace_s_km": avg_pace, "avg_hr": data.get("avg_hr"), "max_hr": data.get("max_hr"),
                "trimp": act.trimp, "training_effect": data.get("training_effect")}
    if evaluation := data.get("self_evaluation"):
        activity["self_evaluation"] = evaluation
    warning = None
    try:
        an = load_activity_analysis(s, activity_id)
    except ActivityAnalysisUnavailable:
        an = {}
        status, reason = "unavailable", "unsupported_source_or_sport"
    except ActivityLapProviderError:
        an = {}
        status, reason = "unavailable", "provider_error"
        warning = "Garmin laps could not be retrieved; analysis is unavailable. Try again later."
    else:
        if not an["laps"]:
            status, reason = "no_laps", "no_recorded_laps"
        elif pw is None:
            status, reason = "unavailable", "no_linked_workout"
        elif not an.get("n_work"):
            status, reason = "unscored", "no_scored_quality_laps"
        else:
            status, reason = "available", None
    analysis = {"status": status, "reason": reason, "available": status == "available", "warning": warning,
                **{k: an.get(k) for k in ("analyzed_at", "verdict", "n_work", "on_target_pct", "avg_dev_pct", "work_hr")},
                "notes": an.get("notes", [])}
    rows = an.get("laps", [])
    result = {"unit_system": units, "activity": activity, "display": _measurement_display(dist, dur, avg_pace, units),
              "planned_workout": planned, "analysis": analysis, "laps": [],
              "pagination": {"total": len(rows), "returned": 0, "offset": lap_offset, "next_offset": None, "truncated": False}}
    page = result["pagination"]
    for row in rows[lap_offset:lap_offset + lap_limit]:
        target = row.get("target")
        slow, fast = target if target else (None, None)
        lap = {k: row.get(k) for k in ("type", "distance_m", "duration_s", "avg_hr", "max_hr", "compliance", "kind", "zone", "status", "dev_pct")}
        lap.update(lap_index=row.get("i"), workout_step_index=row.get("step"), pace_s_km=row.get("pace"),
                   target_pace_fast_s_km=fast, target_pace_slow_s_km=slow,
                   display={**_measurement_display(row.get("distance_m"), row.get("duration_s"), row.get("pace"), units),
                            "target_pace_range": pace_range(fast, slow, units) if fast is not None and slow is not None else None})
        result["laps"].append(lap)
    # Measure the same serialization used by both coach providers and both MCP transports,
    # in UTF-8 bytes (a stricter limit than their character slicing).
    while True:
        page["returned"] = len(result["laps"])
        end = lap_offset + page["returned"]
        page["next_offset"] = end if end < len(rows) else None
        if tool_projection or len(json.dumps(result, ensure_ascii=False, default=str).encode()) < ACTIVITY_TOOL_BYTE_BUDGET:
            break
        if not result["laps"]:
            raise ValueError("Activity summary exceeds the tool response budget")
        result["laps"].pop()
        page["truncated"] = True
    if page["truncated"] and not page["returned"]:
        raise ValueError("Recorded lap exceeds the tool response budget")
    return result


def present_analysis(s: Session, analysis: dict, act: Activity | None = None) -> dict:
    out = dict(analysis)
    pw = s.exec(select(PlannedWorkout).where(PlannedWorkout.id == analysis["planned_id"])).first() if analysis.get("planned_id") else None
    if pw:
        out["planned_title"] = W.present_workout(pw.data, get_settings(s)["unit_system"])["title"]
    if act and (evaluation := act.data.get("self_evaluation")):
        out["self_evaluation"] = evaluation
        # Derive feedback at presentation time so late answers and corrections do
        # not invalidate the recorded laps or change the measured pace verdict.
        if note := AN.perceived_effort_note(evaluation, pw.data.get("type") if pw else None):
            out["notes"] = [*out.get("notes", []), note]
    return out


def analyze_recent(s: Session, days: int = 14, collected: dict[int, list[dict] | None] | None = None) -> int:
    cutoff = (dt.date.today() - dt.timedelta(days=days)).isoformat()
    n = 0
    for act in s.exec(select(Activity).where(Activity.sport == "running", Activity.date >= cutoff)).all():
        if "analysis" in act.data or not act.external_id.startswith("garmin:"):
            continue
        try:
            if collected is None:
                analyze_activity(s, act)
            elif (laps := collected.get(act.id)) is not None:
                analyze_activity(s, act, laps)
            else:
                continue
            n += 1
        except Exception:  # noqa: BLE001 - analysis is best effort
            pass
    return n


def pace_insights(s: Session, apply: bool | None = None) -> dict:
    """Evaluate recent quality sessions; apply the change if auto_pace (or apply=True)."""
    a = get_athlete(s)
    log = meta_get(s, "pace_log").get("items", [])
    sessions = [{"date": x.date, "verdict": x.data["analysis"].get("verdict")}
                for x in s.exec(select(Activity).where(Activity.sport == "running")).all()
                if (x.data.get("analysis") or {}).get("verdict")]
    plan = active_plan(s)
    goal = plan.summary.get("race_date") if plan else None
    goal = goal or next((r.date for r in s.exec(select(Race).where(Race.priority == "A")).all() if r.date >= dt.date.today().isoformat()), None)
    prop = AN.pace_insight(sessions, dt.date.today(), log[-1]["date"] if log else None, goal, a.vdot or 40.0) if a.vdot else None
    applied = None
    if prop and (apply if apply is not None else get_settings(s)["auto_pace"]):
        res = recalibrate_paces(s, prop["to"], f"pace insight: {prop['reason']}")
        applied = {**prop, "date": dt.date.today().isoformat(), "workouts_updated": res["workouts_updated"],
                   "garmin_updated": res.get("garmin_updated", 0)}
        log.append(applied)
        meta_set(s, "pace_log", {"items": log[-20:]})
        prop = None
    return {"pending": prop, "applied": applied, "log": log[-10:], "sessions": sorted(sessions, key=lambda x: x["date"])[-6:]}


# ---------------------------------------------------------------- heat

def weather_for(s: Session, date: str) -> dict | None:
    loc = _location(s)
    if not loc:
        return None
    hour = int(get_settings(s)["run_hour"])
    w = HEAT.at(HEAT.forecast(*loc), date, hour)
    if not w or w["temp"] is None or w["dew"] is None:
        return None
    pct, sum_f = HEAT.slowdown_pct(w["temp"], w["dew"])
    return {**w, "date": date, "hour": hour, "pct": pct, "sum_f": sum_f, "too_hot": sum_f > HEAT.TOO_HOT, "lat": loc[0], "lon": loc[1]}


def clear_heat(s: Session) -> list[dict]:
    """Undo the old heat adjustment: restore original paces of future workouts that were slowed for heat.

    Weather is shown for information only; it no longer changes the workout."""
    changes = []
    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= dt.date.today().isoformat(), PlannedWorkout.status.in_(["planned", "modified"]))).all():
        h = pw.data.get("_heat")
        if not h:
            continue
        pw.data = {k: v for k, v in pw.data.items() if k != "_heat"} | {"steps": h.get("orig_steps") or pw.data["steps"]}
        pw.note = None
        changes.append({"id": pw.id, "date": pw.date, "title": pw.data.get("title")})
        s.add(pw)
    s.commit()
    return changes


# ---------------------------------------------------------------- watch sync & daily routine

def _hash(data: dict) -> str:
    import hashlib
    import json
    keep = {k: v for k, v in data.items() if k in ("title", "title_measurements", "steps", "description", "date", "garmin_format", "unit_system", "description_measurements")}
    return hashlib.sha1(json.dumps(keep, sort_keys=True, default=str).encode()).hexdigest()[:16]


def push_changed(s: Session, days: int = 7) -> list[dict]:
    """Push only workouts that are new or changed since their last push (no daily churn on the watch)."""
    today = dt.date.today()
    hashes = meta_get(s, "push_hashes")
    ids = []
    for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= today.isoformat(),
                                                   PlannedWorkout.date <= (today + dt.timedelta(days=days)).isoformat(),
                                                   PlannedWorkout.status.in_(["planned", "modified"]))).all():
        if pw.data.get("sport") == "running" and (not pw.garmin_workout_id or hashes.get(str(pw.id)) != _hash({**pw.data, "date": pw.date, "garmin_format": GARMIN_FORMAT, "unit_system": get_settings(s)["unit_system"]})):
            ids.append(pw.id)
    res = push_to_garmin(s, ids) if ids else []
    for r in res:
        if r["ok"]:
            pw = s.get(PlannedWorkout, r["id"])
            hashes[str(r["id"])] = _hash({**pw.data, "date": pw.date, "garmin_format": GARMIN_FORMAT, "unit_system": get_settings(s)["unit_system"]})
    meta_set(s, "push_hashes", hashes)
    return res


def daily_routine(s: Session, force: bool = False) -> dict:
    """Morning routine: sync → analyse → pace insights → readiness → push next 7 days."""
    st = get_settings(s)
    log: dict = {"at": dt.datetime.now().isoformat(timespec="seconds"), "steps": []}

    def step(name: str, fn):
        try:
            out = fn()
            log["steps"].append({"step": name, "ok": True, "result": out})
        except Exception as e:  # noqa: BLE001 - keep going, report
            from .integrations import garmin as G
            G.note_error(e)
            log["steps"].append({"step": name, "ok": False, "error": str(e)})

    connected = garmin.status().get("connected")
    if connected:
        step("sync", lambda: {k: v for k, v in sync_garmin(s, 3).items() if k != "metrics"})
    step("analysis", lambda: {"analysed": analyze_recent(s)})
    step("missed", lambda: {"pending": [m["title"] for m in auto_skip_missed(s)]})
    step("paces", lambda: (lambda r: {"applied": r["applied"], "pending": r["pending"]})(pace_insights(s)))
    if dt.date.today().weekday() == 0:
        step("weekly review", lambda: (lambda r: {"ai": r["ai"]})(weekly_review(s)))
    step("heat", lambda: clear_heat(s) or None)  # legacy: restore paces slowed by the old heat adjustment
    if st["auto_adapt"]:
        step("readiness", lambda: adapt_today(s, automatic=True)["changes"])
    if connected and st["auto_push"]:
        step("watch", lambda: (lambda r: {"sent": sum(1 for x in r if x["ok"]), "errors": [x.get("error") for x in r if not x["ok"]]})(push_changed(s)))
    hist = meta_get(s, "daily_log").get("items", [])
    meta_set(s, "daily_log", {"items": (hist + [log])[-14:], "last_date": dt.date.today().isoformat()})
    try:
        morning_notifications(s, log, connected)
    except Exception:  # noqa: BLE001 - notifications are best effort
        pass
    return log


# ---------------------------------------------------------------- notifications


def notify(s: Session, kind: str | None, title: str, body: str, url: str = "/", tag: str | None = None) -> int:
    """Push to the current user's devices if they enabled this kind of notification."""
    from . import push
    from .tenancy import current_user_id

    if kind and not get_settings(s).get(f"notify_{kind}", True):
        return 0
    return push.send(current_user_id(), title, body, url, tag)


def today_message(s: Session) -> tuple[str, str] | None:
    today = dt.date.today().isoformat()
    held = {r["workout_id"] for r in pending_match_reviews(s)}
    ws = [w for w in list_workouts(s, today, today) if w["status"] in MATCHABLE_STATUSES and w["id"] not in held]
    if not ws:
        return None
    run = next((w for w in ws if w.get("sport") == "running"), None)
    other = [w["title"] for w in ws if w is not run]
    if run:
        title = _("service.today", title=run["title"])
        bits = [units_distance(run["distance_km"] * 1000, get_settings(s)["unit_system"]) if run.get("distance_km") else None]
        if run["status"] == "modified":
            bits.append(_("service.adjustedHowToday"))
        if other:
            bits.append(" + ".join(other))
        body = " · ".join(b for b in bits if b) or run.get("description", "")[:120]
    else:
        title, body = _("service.today", title=other[0]), _("service.strengthSessionOpenSee")
    return title, body


def morning_notifications(s: Session, log: dict, connected: bool) -> None:
    sync = next((x for x in log["steps"] if x["step"] == "sync"), None)
    if sync and not sync["ok"] and any(k in (sync.get("error") or "").lower() for k in ("auth", "401", "login", "token", "not connected", "no conectado")):
        notify(s, None, _("service.garminDisconnected"), _("service.reconnectGarminSettingsSync"), i18n.route("settings"), "garmin")
    msg = today_message(s)
    if msg:
        notify(s, "morning", msg[0], msg[1], i18n.route("today"), "today")
    review = pending_match_reviews(s)
    if review:
        notify(s, "morning", _("service.reviewActivityMatch"), review[0]["title"], i18n.route("today"), "match-review")
    lost = next((x for x in log["steps"] if x["step"] == "missed" and x["ok"]), None)
    pend = (lost or {}).get("result", {}).get("pending") or []
    if pend:
        notify(s, "morning", _("service.shallWeMakeUp"), _("service.iDidnTSee", title=pend[0]), i18n.route("today"), "replan")
    if dt.date.today().weekday() == 0:
        from .ai.measurements import Measurements

        rev = meta_get(s, "weekly_reviews").get((_monday(dt.date.today()) - dt.timedelta(days=7)).isoformat())
        context = Measurements.resolve(s)
        if (rev and rev.get("contract_revision") == context.revision and rev.get("lang") == i18n.lang()
                and context.accepts_reply(rev["comment"])):
            notify(s, "weekly", _("service.weeklySummary"), rev["comment"][:200], i18n.route("today"), "weekly")


VERDICT_TEXT = {"on_target": N_("service.target"), "too_easy": N_("service.easierThanPlanned"), "too_hard": N_("service.harderThanPlanned")}


def intraday_sync(s: Session) -> dict:
    """Light sync during the day: new runs get analysed and notified right away."""
    end = dt.date.today()
    ids, _activity_count, cleanup, laps = _import_garmin_activities(s, end - dt.timedelta(days=1), end, intraday=True)
    if cleanup.get("skipped") == "garmin":
        return cleanup
    new = s.exec(select(Activity).where(col(Activity.id).in_(ids))).all()
    for act in new:
        try:
            res = analyze_activity(s, act, raw) if (raw := laps.get(act.id)) is not None else (
                present_analysis(s, act.data["analysis"], act) if "analysis" in act.data else None)
        except Exception:  # noqa: BLE001
            res = None
        km = (act.data.get("distance_m") or 0) / 1000
        title = f"{act.data.get('name') or _("service.run")} · {units_distance(km * 1000, get_settings(s)['unit_system'])}"
        if res and res.get("planned_title"):
            verdict_id = VERDICT_TEXT.get(res.get("verdict"), N_("notification.activityAnalyzed"))
            body = f"{res['planned_title']}: {_(verdict_id)}."
            if res.get("notes"):
                body += " " + res["notes"][0]
        else:
            body = _("service.syncedCheckMapSplits")
        notify(s, "analysis", title, body, i18n.route("progress"), f"act-{act.id}")
    return {"new": len(new), "workout_cleanup": cleanup}


def backup_db(keep: int = 14) -> dict | None:
    """Consistent SQLite snapshot (online backup API) into <data>/backups, keeping the last `keep`."""
    import sqlite3

    from .db import DB_PATH, DB_URL

    if DB_URL:
        return None  # external databases have their own backups
    folder = DB_PATH.parent / "backups"
    folder.mkdir(parents=True, exist_ok=True)
    dest = folder / f"openrun-{dt.date.today().isoformat()}.db"
    src = sqlite3.connect(DB_PATH)
    out = sqlite3.connect(dest)
    try:
        src.backup(out)
    finally:
        out.close()
        src.close()
    old = sorted(folder.glob("openrun-*.db"))[:-keep]
    for f in old:
        f.unlink()
    from . import offsite

    remote = offsite.upload_backup(dest)  # encrypted copy off the server (Backblaze B2), when configured
    return {"file": dest.name, "kept": min(keep, len(list(folder.glob('openrun-*.db')))), "offsite": remote}


def delete_user(uid: int) -> None:
    """Remove an account and every row it owns (admin action)."""
    from sqlalchemy import delete

    from .db import PushSubscription, User, engine
    from .tenancy import TENANT_MODELS

    with Session(engine) as s:
        for m in TENANT_MODELS:
            s.exec(delete(m).where(m.user_id == uid))
        s.exec(delete(PushSubscription).where(PushSubscription.user_id == uid))
        u = s.get(User, uid)
        if u:
            s.delete(u)
        s.commit()
    garmin.forget(uid)
    i18n.forget_user(uid)


def export_user(s: Session, uid: int) -> dict:
    """Everything stored for this user, as JSON (GDPR-style self-service export)."""
    from .db import User
    from .tenancy import TENANT_MODELS

    u = s.get(User, uid)
    out: dict = {"exported_at": dt.datetime.now().isoformat(timespec="seconds"),
                 "account": {k: getattr(u, k) for k in ("username", "name", "created_at", "lang", "privacy_accepted_at")}}
    for m in TENANT_MODELS:
        out[m.__tablename__] = [r.model_dump(exclude={"user_id"}) for r in s.exec(select(m)).all()]
    return out


# ---------------------------------------------------------------- race-day strategy

from .training import race_plan as RP  # noqa: E402

MODES = {"conservative": 1.02, "realistic": 1.0, "ambitious": 0.985}


def _race_course(r: Race) -> dict:
    if r.course and r.course.get("profile"):
        return {**r.course, "builtin": False}
    b = RP.builtin_for(r.name)
    if b and (not r.distance_m or abs(r.distance_m - b["distance_m"]) < 1500):
        return {**b, "builtin": True}
    dist = r.distance_m or 10000
    return {"name": _("service.flatCourseUploadGpx"), "profile": RP.flat_profile(dist), "flat": True, "builtin": False}


def race_weather(lat: float, lon: float, date: str, hour: int) -> dict | None:
    """Race-day forecast (Open-Meteo, up to 16 days ahead)."""
    import httpx

    days = (dt.date.fromisoformat(date) - dt.date.today()).days
    if days < 0 or days > 15:
        return None
    r = httpx.get("https://api.open-meteo.com/v1/forecast", timeout=10, params={
        "latitude": round(lat, 3), "longitude": round(lon, 3), "timezone": "auto", "forecast_days": 16,
        "hourly": "temperature_2m,dew_point_2m,precipitation_probability,wind_speed_10m"})
    r.raise_for_status()
    h = r.json()["hourly"]
    key = f"{date}T{hour:02d}:00"
    if key not in h["time"]:
        return None
    i = h["time"].index(key)
    w = {"temp": h["temperature_2m"][i], "dew": h["dew_point_2m"][i], "rain_pct": h["precipitation_probability"][i],
         "wind_kmh": h["wind_speed_10m"][i], "hour": hour, "days_ahead": days}
    if w["temp"] is not None and w["dew"] is not None:
        w["slowdown_pct"], w["hadley_f"] = HEAT.slowdown_pct(w["temp"], w["dew"])
    return w


def race_strategy(s: Session, race_id: int, mode: str | None = None, target_s: float | None = None,
                  start_time: str | None = None, *, tool_projection: bool = False) -> dict:
    r = s.get(Race, race_id)
    if not r:
        raise ValueError(_("service.raceDoesNotExist"))
    saved = r.strategy or {}
    mode = mode or saved.get("mode") or "realistic"
    course = _race_course(r)
    profile = course["profile"]
    distance = profile[-1][0]
    cf = RP.course_factor(profile)
    a = get_athlete(s)
    from .training.vdot import predict_race_time
    flat = predict_race_time(a.vdot, distance) if a.vdot else None
    predicted = flat * cf if flat else None
    start_time = start_time or saved.get("start_time") or course.get("start_time") or "10:00"
    loc = course.get("start") or (_location(s) and list(_location(s)))
    weather = None
    if loc:
        try:
            weather = race_weather(loc[0], loc[1], r.date, int(start_time[:2]))
        except Exception:  # noqa: BLE001 - forecast is optional
            weather = None
    heat_pct = (weather or {}).get("slowdown_pct", 0.0) or 0.0
    custom = target_s or (saved.get("target_s") if mode == "custom" else None)
    if custom:
        mode, base = "custom", float(custom)
    elif predicted:
        base = predicted * MODES.get(mode, 1.0)
    elif r.goal_time_s:
        mode, base = "goal", r.goal_time_s
    else:
        raise ValueError(_("service.iNeedVdotSettings"))
    target = base * (1 + heat_pct / 100)
    units = get_settings(s)["unit_system"]
    plan = RP.pace_plan(profile, target, course.get("notes"), segment_m=MILE_M if units == "imperial" else 1000)
    gain, loss = RP.gain_loss(profile)
    step = max(1, len(profile) // 200)
    return {
        "race": race_dict(r), "mode": mode, "start_time": start_time,
        "course": {"name": course.get("name"), "approx": course.get("approx", False), "flat": course.get("flat", False),
                   "builtin": course.get("builtin", False), "distance_m": distance, "gain_m": gain, "loss_m": loss,
                   "profile": profile[::step] + ([profile[-1]] if (len(profile) - 1) % step else []),
                   "coords": course.get("coords"), "factor": round(cf, 4)},
        "prediction": {"vdot": a.vdot, "flat_s": round(flat) if flat else None, "course_s": round(predicted) if predicted else None,
                       "modes": {k: round(predicted * v * (1 + heat_pct / 100)) for k, v in MODES.items()} if predicted else {},
                       "goal_s": r.goal_time_s},
        "weather": weather, "heat_pct": heat_pct, "target_s": round(target), **plan,
        "fuel": RP.fuelling(target, a.weight_kg, distance),
        **({"fuel_quantities": RP.fuel_quantities(target, a.weight_kg, distance)} if tool_projection else {}),
        "tips": RP.strategy_tips(target, cf, heat_pct),
    }


def save_race_strategy(s: Session, race_id: int, mode: str | None, target_s: float | None, start_time: str | None) -> dict:
    r = s.get(Race, race_id)
    if not r:
        raise ValueError(_("service.raceDoesNotExist"))
    cur = dict(r.strategy or {})
    if mode:
        cur["mode"] = mode
    if target_s:
        cur["target_s"], cur["mode"] = float(target_s), "custom"
    if start_time:
        cur["start_time"] = start_time
    r.strategy = cur
    s.add(r)
    s.commit()
    return race_strategy(s, race_id)


def set_race_course(s: Session, race_id: int, filename: str, content: bytes) -> dict:
    r = s.get(Race, race_id)
    if not r:
        raise ValueError(_("service.raceDoesNotExist"))
    pts = RP.fill_elevation(RP.parse_track(filename, content))
    profile = RP.profile_from_track(pts)
    builtin = RP.builtin_for(r.name)
    r.course = {"name": filename, "profile": profile, "coords": RP.course_coords(pts), "start": [pts[0][0], pts[0][1]],
                "notes": builtin["notes"] if builtin else None,
                "start_time": builtin.get("start_time") if builtin else None}
    if not r.distance_m:
        r.distance_m = round(profile[-1][0])
    s.add(r)
    s.commit()
    return race_strategy(s, race_id)


def clear_race_course(s: Session, race_id: int) -> dict:
    r = s.get(Race, race_id)
    if r:
        r.course = None
        s.add(r)
        s.commit()
    return race_strategy(s, race_id)


def push_race_strategy(s: Session, race_id: int) -> dict:
    """Race-day workout with one step per km at the strategy's target pace; on the watch if connected."""
    st = race_strategy(s, race_id)
    r = s.get(Race, race_id)
    existing = next((pw for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date == r.date)).all()
                     if pw.data.get("race_id") == r.id or pw.data.get("type") == "race"), None)
    units = get_settings(s)["unit_system"]
    description_id = N_("race.strategy.workoutDescription")
    desc = _(description_id,
             name=r.name, goal=fmt_time(st["target_s"]), pace=pace(st["avg_pace_s"], units), gain=elevation(st["course"]["gain_m"], units))
    w = save_custom_workout(s, r.date, f"🏁 {r.name}"[:50], "race", RP.watch_steps(st["segments"], unit_system=get_settings(s)["unit_system"]), desc, "high",
                            existing.id if existing else None)
    pw = s.get(PlannedWorkout, w["id"])
    pw.data = {**pw.data, "race_id": r.id, "description_measurements": {
        "message_id": description_id,
        "values": {"name": r.name, "goal": fmt_time(st["target_s"])},
        "paces": {"pace": st["avg_pace_s"]}, "elevations": {"gain": st["course"]["gain_m"]}}}
    s.add(pw)
    s.commit()
    pushed = None
    if garmin.status().get("connected"):
        pushed = push_to_garmin(s, [pw.id])[0]
    return {"workout": workout_dict(pw, get_settings(s)["unit_system"]), "garmin": pushed}


# ---------------------------------------------------------------- activity detail (map, charts, km splits)


def segment_splits(st: dict, segment_m: float = 1000.0) -> list[dict]:
    """Interpolate exact boundaries; distribute time/elevation without losing the final fragment."""
    d, times = st.get("d") or [], st.get("t") or []
    if len(d) < 2 or len(times) != len(d) or segment_m <= 0:
        return []
    samples = []
    for i, (dist, time) in enumerate(zip(d, times)):
        if dist is None or time is None or not math.isfinite(dist) or not math.isfinite(time):
            continue
        if samples and (dist < samples[-1][0] or time < samples[-1][1]):
            continue
        samples.append((dist, time, i))
    if len(samples) < 2:
        return []
    origin = samples[0][0]
    rows = {}
    for (a, ta, ia), (b, tb, ib) in zip(samples, samples[1:]):
        cuts = [a]
        boundary = origin + (math.floor((a - origin) / segment_m + 1e-9) + 1) * segment_m
        while boundary < b - 1e-9:
            cuts.append(boundary)
            boundary += segment_m
        cuts.append(b)
        for left, right in zip(cuts, cuts[1:]):
            index = int(math.floor((left - origin) / segment_m + 1e-9))
            # A stationary tail belongs to the preceding segment, not a zero-distance row.
            if a == b and index not in rows and index > 0:
                index -= 1
            r = rows.setdefault(index, {"segment": index + 1, "from_m": left, "to_m": left,
                                       "distance_m": 0., "time_s": 0., "gain_m": 0., "hr_num": 0., "hr_den": 0., "cad_num": 0., "cad_den": 0.})
            fraction = (right - left) / (b - a) if b > a else 1.
            seconds = (tb - ta) * fraction
            r["distance_m"] += right - left
            r["to_m"] = right
            r["time_s"] += seconds
            for key in ("hr", "cad"):
                vals = st.get(key) or []
                values = [vals[i] for i in (ia, ib) if i < len(vals) and vals[i] is not None]
                if values:
                    r[key + "_num"] += sum(values) / len(values) * seconds
                    r[key + "_den"] += seconds
            ele = st.get("ele") or []
            if ib < len(ele) and ele[ia] is not None and ele[ib] is not None:
                r["gain_m"] += max(0, ele[ib] - ele[ia]) * fraction
    out = []
    for r in rows.values():
        r["pace_s"] = r["time_s"] / r["distance_m"] * 1000 if r["distance_m"] else None
        for key in ("hr", "cad"):
            den = r.pop(key + "_den")
            num = r.pop(key + "_num")
            r[key] = round(num / den) if den else None
        out.append(r)
    return out


def km_splits(st: dict) -> list[dict]:
    """Compatibility field: km continues to mean kilometres regardless of preference."""
    return [{**r, "km": r["segment"]} for r in segment_splits(st)]


def activity_detail(s: Session, activity_id: int, refresh: bool = False, refresh_feedback: bool = False) -> dict:
    from .db import ActivityStream

    act = s.exec(select(Activity).where(Activity.id == activity_id)).first()
    if not act:
        raise ValueError(_("service.activityDoesNotExist"))
    feedback_available = act.sport == "running" and act.external_id.startswith("garmin:")
    feedback_refresh_failed = False
    if (refresh or refresh_feedback) and feedback_available:
        with garmin.activity_sync_lock:
            answers, error = ({}, "rate_limit") if cooling_down() else _fetch_garmin_feedback(act.external_id)
            feedback_refresh_failed = error is not None
            if not error:
                with garmin.workout_lock:
                    _match_write_guard(s)
                    s.refresh(act)
                    data = {**act.data, FEEDBACK_STATE: {**act.data.get(FEEDBACK_STATE, {}), "checks": 2}}
                    if answers:
                        data["self_evaluation"] = {**data.get("self_evaluation", {}), **answers}
                    act.data = data
                    s.add(act)
                    s.commit()
    row = s.get(ActivityStream, activity_id)
    streams_unavailable = False
    if (row is None or refresh) and act.external_id.startswith("garmin:"):
        try:
            streams = garmin.fetch_streams(act.external_id)
        except Exception as e:  # noqa: BLE001 - keep the stored activity visible offline
            note_error(e)
            streams_unavailable = row is None
        else:
            row = row or ActivityStream(activity_id=activity_id)
            row.data = streams
            s.add(row)
            s.commit()
    st = row.data if row else {}
    lat, lon = st.get("lat") or [], st.get("lon") or []
    coords = [[a, b] for a, b in zip(lat, lon) if a is not None and b is not None]

    def mean(key):
        vals = [v for v in st.get(key) or [] if v]
        return round(sum(vals) / len(vals), 1) if vals else None

    units = get_settings(s)["unit_system"]
    activity = _present_activity(act, units)
    activity.pop("analysis", None)
    return {"activity": {**activity, "id": act.id, "date": act.date},
            "can_refresh_feedback": feedback_available, "feedback_refresh_failed": feedback_refresh_failed,
            "streams_unavailable": streams_unavailable,
            "has_streams": bool(st), "streams": {k: v for k, v in st.items() if k not in ("lat", "lon")},
            "coords": coords, "splits": km_splits(st),
            "segments": segment_splits(st, MILE_M if units == "imperial" else 1000),
            "segment_unit": units,
            "dynamics": {"cadence": mean("cad"), "stride_cm": mean("stride"), "gct_ms": mean("gct"),
                         "vertical_osc_cm": mean("vo"), "power_w": mean("power")}}


# ---------------------------------------------------------------- weekly review

REVIEW_SYSTEM = """You are the athlete's running coach (OpenRun). Write in {language}, warm and direct, no greetings or
sign-offs. From the JSON data of their week write 3 short paragraphs (90 words max. in total):
1) how the week went (completion, how the key sessions felt, load); 2) what it means (fitness, fatigue, risk);
3) a concrete focus for next week. Treat Garmin effort and feeling as optional, whole-run self-reports;
give the number of responding runs if present. Compare only like sessions. Don't infer injury, readiness
or missing answers from feedback. Don't make up data that isn't in the JSON. No lists or headings."""


def _monday(d: dt.date) -> dt.date:
    return d - dt.timedelta(days=d.weekday())


def run_feedback_summary(s: Session, start: dt.date, end: dt.date) -> dict:
    oldest = (start - dt.timedelta(days=AN.FEEDBACK_HISTORY_DAYS)).isoformat()
    runs = s.exec(select(Activity).where(Activity.sport == "running", Activity.date >= oldest,
                                         Activity.date <= end.isoformat())).all()
    # IDs reflect import order; Garmin full history arrives newest first.
    rated = sorted((r for r in runs if r.data.get("self_evaluation")),
                   key=lambda r: (r.date, r.data.get("start_time") or "", r.id or 0))
    types = {}
    if rated:
        links = s.exec(select(PlannedWorkout).where(col(PlannedWorkout.activity_id).in_([r.id for r in rated]))
                       .order_by(col(PlannedWorkout.id))).all()
        for link in links:
            types.setdefault(link.activity_id, link.data.get("type"))
    current, prior = [], []
    for run in rated:
        record = {"id": run.id, "date": run.date, "workout_type": types.get(run.id), **run.data["self_evaluation"]}
        (current if run.date >= start.isoformat() else prior).append(record)
    return {"responding_runs": len(current), "runs": current, "comparable_sessions": AN.feedback_trends(current, prior)}


def weekly_facts(s: Session, week_start: dt.date, feedback: dict | None = None, *, model=None) -> dict:
    end = week_start + dt.timedelta(days=6)
    a0, a1 = week_start.isoformat(), end.isoformat()
    units = model.units if model else get_settings(s)["unit_system"]
    planned = [workout_dict(pw, units) for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= a0, PlannedWorkout.date <= a1)).all()]
    runs_p = [w for w in planned if w.get("sport") == "running"]
    acts = s.exec(select(Activity).where(Activity.date >= a0, Activity.date <= a1)).all()
    runs = [x for x in acts if x.sport == "running"]
    km = sum((x.data.get("distance_m") or 0) for x in runs) / 1000
    km_plan = sum(w.get("distance_km") or 0 for w in runs_p if w["status"] != "skipped")
    done = [w for w in planned if w["status"] == "done"]
    skipped = [w for w in planned if w["status"] == "skipped"]
    key = []
    for x in runs:
        an = present_analysis(s, x.data.get("analysis") or {}, x)
        if an.get("planned_title") or an.get("verdict"):
            key.append({"fecha": x.date, "sesion": an.get("planned_title") or x.data.get("name"), "veredicto": an.get("verdict"),
                        "en_rango_pct": an.get("on_target_pct"), "notas": (an.get("notes") or [])[:2]})
    tl = training_load(s, 60)["series"]
    by_date = {r["date"]: r for r in tl}
    l_end = by_date.get(a1) or (tl[-1] if tl else None)
    l_start = by_date.get((week_start - dt.timedelta(days=1)).isoformat())
    nxt0, nxt1 = (end + dt.timedelta(days=1)).isoformat(), (end + dt.timedelta(days=7)).isoformat()
    upcoming = [workout_dict(pw, units) for pw in s.exec(select(PlannedWorkout).where(PlannedWorkout.date >= nxt0, PlannedWorkout.date <= nxt1)).all()]
    up_runs = [w for w in upcoming if w.get("sport") == "running"]
    hard = [f"{w['date'][8:]}/{w['date'][5:7]} {w['title']}" for w in up_runs if w.get("intensity") in ("high", "moderate") or w.get("type") in ("long", "race")]
    races = [race_dict(r) for r in s.exec(select(Race).where(Race.date >= nxt0).order_by(Race.date)).all()][:2]
    outings = []
    from .training.vdot import fmt_pace
    for x in sorted(runs, key=lambda r: r.date):
        dist, dur = x.data.get("distance_m") or 0, x.data.get("duration_s") or 0
        outings.append({"fecha": x.date, "km": round(dist / 1000, 1), "ritmo": fmt_pace(dur / dist * 1000) if dist > 500 else None, "pace_s_km": dur / dist * 1000 if dist > 500 else None,
                        "fc": x.data.get("avg_hr"), "te": x.data.get("training_effect"), "nombre": (x.data.get("name") or "")[:40]})
    low = sum(w.get("low_intensity_min") or 0 for w in runs_p)
    tot = sum(w.get("duration_min") or 0 for w in runs_p)
    web = {
        "semana": {"desde": a0, "hasta": a1},
        "km": round(km, 1), "km_plan": round(km_plan, 1), "carreras": len(runs),
        "sesiones_plan": len(planned), "hechas": len(done), "saltadas": len(skipped),
        "cumplimiento_pct": round(100 * len(done) / len(planned)) if planned else None,
        "baja_intensidad_plan_pct": round(100 * low / tot) if tot else None,
        "salidas": outings[:10],
        "sesiones_clave": key[:4],
        "self_evaluation": feedback if feedback is not None else run_feedback_summary(s, week_start, end),
        "carga": {"ctl": l_end and l_end["ctl"], "ctl_cambio": l_end and l_start and round(l_end["ctl"] - l_start["ctl"], 1),
                  "tsb": l_end and l_end["tsb"], "acwr": l_end and l_end["acwr"]},
        "vdot": get_athlete(s).vdot,
        "readiness": readiness_today(s).get("status"),
        "proxima_semana": {"km": round(sum(w.get("distance_km") or 0 for w in up_runs), 1), "clave": hard[:4]},
        "proximas_carreras": [{"nombre": r["name"], "fecha": r["date"], "dias": r["days_to_go"]} for r in races],
    }
    if not model:
        return web
    from .ai import tool_results as projected

    return model.metadata() | {
        "week": {"start": a0, "end": a1}, "distance": model.from_km(km), "planned_distance": model.from_km(km_plan),
        "run_count": len(runs), "planned_count": len(planned), "completed_count": len(done), "skipped_count": len(skipped),
        "compliance_pct": web["cumplimiento_pct"], "planned_low_intensity_pct": web["baja_intensidad_plan_pct"],
        "runs": [projected.activity(model, x.data | {"id": x.id, "date": x.date, "sport": x.sport,
                 "analysis": present_analysis(s, x.data.get("analysis") or {}, x)}) for x in sorted(runs, key=lambda row: row.date)[:10]],
        "feedback": projected.feedback_summary(web["self_evaluation"]), "load": web["carga"],
        "vdot": web["vdot"], "readiness": web["readiness"],
        "next_week_distance": model.from_km(sum(w.get("distance_km") or 0 for w in up_runs)),
        "next_week_workouts": [projected.workout(model, w) for w in up_runs],
        "upcoming_races": [projected.race(model, r) for r in races],
    }


def _fallback_comment(f: dict, units: str = "metric") -> str:
    from .ai.measurements import Measurements

    parts = []
    if f["cumplimiento_pct"] is not None:
        parts.append(_("service.completedSessionsRanPlanned",
                       done=f["hechas"], n=f["sesiones_plan"], pct=f["cumplimiento_pct"], distance=units_distance(f["km"] * 1000, units), planned=units_distance(f["km_plan"] * 1000, units)))
    else:
        parts.append(_("service.ranRuns", distance=units_distance(f["km"] * 1000, units), n=f["carreras"]))
    c = f["carga"]
    if c.get("acwr"):
        parts.append(_("service.trainedLotMoreThan") if c["acwr"] > 1.3
                      else _("service.stableLoad") if c["acwr"] >= 0.8 else _("service.easyWeekGoodTime"))
    feedback = f.get("self_evaluation", {})
    if feedback.get("responding_runs"):
        parts.append(_("service.weeklyRunFeedback", n=feedback["responding_runs"], total=f["carreras"]))
        latest = feedback["runs"][-1]
        if "rpe" in latest:
            parts.append(_("service.weeklyLatestEffort", rpe=latest["rpe"]))
        if "feeling" in latest:
            labels = {
                "very_weak": _("service.garminFeeling.veryWeak"), "weak": _("service.garminFeeling.weak"),
                "normal": _("service.garminFeeling.normal"), "strong": _("service.garminFeeling.strong"),
                "very_strong": _("service.garminFeeling.veryStrong"),
            }
            parts.append(_("service.weeklyLatestFeeling", feeling=labels[latest["feeling"]]))
        trend = next((t for t in feedback["comparable_sessions"] if "personal_median_rpe" in t), None)
        if trend:
            parts.append(_("service.weeklyComparableEffort", current=trend["median_rpe"],
                           prior=trend["personal_median_rpe"], n=trend["prior_rated_runs"]))
    if f["proxima_semana"]["clave"]:
        context = Measurements(units, "")
        sessions = [safe for title in f["proxima_semana"]["clave"] if (safe := context.context_text(title))]
        parts.append(_("service.nextWeekWhatMatters") + ", ".join(sessions) + "." if sessions
                     else _("service.nextWeekKeySessions"))
    return " ".join(parts)


def weekly_review(s: Session, week_start: str | None = None, regenerate: bool = False, ai: bool = True) -> dict:
    """Review of a Monday-Sunday week (default: the last finished one). Cached in Meta."""
    from .ai.measurements import ContextChanged, Measurements

    ws = dt.date.fromisoformat(week_start) if week_start else _monday(dt.date.today()) - dt.timedelta(days=7)
    ws = _monday(ws)
    context = Measurements.resolve(s)
    units = context.units
    store = meta_get(s, "weekly_reviews")
    key = ws.isoformat()
    feedback = run_feedback_summary(s, ws, ws + dt.timedelta(days=6))
    if (key in store and not regenerate and store[key].get("lang", "es") == i18n.lang()
            and store[key].get("contract_revision") == context.revision
            and context.accepts_reply(store[key].get("comment") or "")
            and store[key]["facts"].get("self_evaluation") == feedback):
        return {k: v for k, v in store[key].items() if k != "contract_revision"}
    facts = weekly_facts(s, ws, feedback)
    text = None
    if ai:
        from .ai import coach
        if ai_allowed(s, "weekly"):
            model_facts = weekly_facts(s, ws, feedback, model=context)
            if context == Measurements.resolve(s):
                text = coach.complete(coach.UNIT_INSTRUCTIONS + "\n" + REVIEW_SYSTEM.format(language=language_name()),
                                      json.dumps(model_facts, ensure_ascii=False, default=str))
        if text and not context.accepts_reply(text):
            text = None
    try:
        context.check(s, write=True)
    except ContextChanged:
        return weekly_review(s, week_start, regenerate, ai=False)
    review = {"week_start": key, "facts": facts, "comment": text or _fallback_comment(facts, units), "unit_system": units, "ai": bool(text), "lang": i18n.lang(),
               "created_at": dt.datetime.now().isoformat(timespec="seconds")}
    store = dict(meta_get(s, "weekly_reviews"))
    store[key] = review | {"contract_revision": context.revision}
    for old in sorted(store)[:-12]:  # keep ~3 months
        store.pop(old)
    meta_set(s, "weekly_reviews", store)
    return review


def list_reviews(s: Session) -> list[dict]:
    from .ai.measurements import Measurements

    context = Measurements.resolve(s)
    store = meta_get(s, "weekly_reviews")
    reviews = []
    for key in sorted(store, reverse=True):
        review = dict(store[key])
        if (review.pop("contract_revision", None) != context.revision or review.get("lang") != i18n.lang()
                or not context.accepts_reply(review.get("comment") or "")):
            # Keep the recorded weekly facts; regenerate only the presentation for historical reviews.
            facts = review["facts"] | {"proxima_semana": {"clave": []}}
            review.update(comment=_fallback_comment(facts, context.units), ai=False, unit_system=context.units, lang=i18n.lang())
        reviews.append(review)
    return reviews
