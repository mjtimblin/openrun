"""One disposable Garmin round trip per athlete, outside the training calendar."""

from copy import deepcopy
from secrets import token_hex
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from garminconnect import GarminConnectNotFoundError
from sqlmodel import Session, select

from . import services
from . import strength_watch as watch
from .db import Activity, ActivityStream, Meta, get_session
from .i18n import _

router = APIRouter(prefix="/api/garmin/strength-test")
KEY = "garmin_strength_test"
REPS = [3, 5]
REST = 15


def workout(test):
    steps = [
        dict(
            id=str(i),
            name=watch.CATALOG["SQUAT:AIR_SQUAT"],
            target=str(reps),
            details=dict(mapping="SQUAT:AIR_SQUAT", loading="none", independent=False, per_side=False),
            rest=REST if i == 0 else 0,
            weight=None,
            right=None,
            right_target="",
            instruction="",
            warmup=False,
            rir=None,
            rpe=None,
        )
        for i, reps in enumerate(REPS)
    ]
    return watch.preview([dict(id="test", name=test["name"], date=test["date"], steps=steps)])["payload"]


def signature(payload):
    return [
        (step.get("category"), step.get("exerciseName"), step["endCondition"]["conditionTypeKey"], step["endConditionValue"])
        for segment in payload.get("workoutSegments", [])
        for step in segment["workoutSteps"]
    ]


def status(test: dict) -> dict:
    return dict(reps=REPS, rest=REST, **{k: v for k, v in test.items() if k != "account"})


@router.get("")
def read(s: Session = Depends(get_session)):
    return status(services.meta_get(s, KEY))


def inspect_workout(client, test):
    row = client.get_workout_by_id(test["remote"])
    if str(row.get("ownerId")) != test["account"] or str(row.get("workoutId")) != test["remote"] or row.get("workoutName") != test["name"]:
        raise HTTPException(409, _("garmin.testMismatch"))
    return row


def recording(client, test, today):
    # Never identify a recording by its title, date or reps. Garmin may rename it.
    for item in client.get_activities_by_date(test["date"], today):
        if (item.get("activityType") or {}).get("typeKey") != "strength_training":
            continue
        aid = str(item["activityId"])
        raw = client.get_activity_exercise_sets(aid) or {}
        ids = {str(v) for v in (item.get("workoutId"), raw.get("workoutId")) if v}
        if not ids:
            ids = {str(w["workoutId"]) for w in client.get_activity_workouts(aid) if w.get("workoutId")}
        if ids != {test["remote"]}:
            continue
        sets = [row for row in raw.get("exerciseSets") or [] if row.get("setType") == "ACTIVE"]

        def squat(row):
            return any(x.get("category") == "SQUAT" and (x.get("name") or x.get("exercise")) == "AIR_SQUAT" for x in row.get("exercises") or [row])

        actual = [row["reps"] for row in watch.observations(raw)]
        test.update(activity=aid, actual=actual, matched=actual == REPS and all(map(squat, sets)), waiting=False)
        return
    test["waiting"] = True


def clear_local(s, test):
    if test.get("remote") and not test.get("deleted"):
        raise HTTPException(409, _("garmin.testDeleteFirst"))
    if test.get("activity"):
        # A regular background sync may have seen the recording before cleanup.
        external = "garmin:" + test["activity"]
        activity = s.exec(select(Activity).where(Activity.external_id == external, Activity.sport == "strength_training")).first()
        if activity:
            stream = s.exec(select(ActivityStream).where(ActivityStream.activity_id == activity.id)).first()
            if stream:
                s.delete(stream)
            s.delete(activity)
        key = watch.digest([test["account"], external])
        row = s.exec(select(Meta).where(Meta.key == "strength").with_for_update()).first()
        if row and key in row.value.get("imports", {}):
            data = deepcopy(row.value)
            del data["imports"][key]
            data["revision"] += 1
            row.value = data
    row = s.exec(select(Meta).where(Meta.key == KEY)).first()
    if row:
        s.delete(row)
    s.commit()
    return status({})


@router.post("/{action}")
def run(action: Literal["send", "sync", "delete-garmin", "delete-local"], s: Session = Depends(get_session)):
    device = services.garmin
    with device.activity_sync_lock, device.workout_lock:
        test = deepcopy(services.meta_get(s, KEY))
        if action == "delete-local":
            return clear_local(s, test)
        if test.get("deleted") or (not test and action != "send"):
            raise HTTPException(409, _("strength.dataChanged"))
        today = services.training_today(s).isoformat()
        s.commit()
        try:
            account = device.workout_account_id()
            if not account or test.get("account", account) != account:
                raise HTTPException(409, _("garmin.testMismatch"))
            client = device.client()
            if not test:
                test.update(name="OpenRun " + token_hex(5), date=today, account=account)
                payload = workout(test)
                # Commit the unique name before IO so an interrupted upload is recoverable.
                services.meta_set(s, KEY, test.copy())
                result = watch.upload(client, payload)
                if not result.get("workoutId"):
                    raise HTTPException(502, _("garmin.garminDidNotReturn"))
                test["remote"] = str(result["workoutId"])
                services.meta_set(s, KEY, test.copy())
            elif not test.get("remote"):
                matches = [w for w in client.get_workouts(my_workouts_only=True) if w.get("workoutName") == test["name"]]
                if len(matches) != 1:
                    raise HTTPException(409, _("garmin.testMissing"))
                test["remote"] = str(matches[0]["workoutId"])
            if action == "delete-garmin":
                if not test.get("activity"):
                    recording(client, test, today)
                    services.meta_set(s, KEY, test.copy())
                try:
                    inspect_workout(client, test)
                except GarminConnectNotFoundError:
                    pass
                if test.get("activity"):
                    try:
                        client.delete_activity(test["activity"])
                    except GarminConnectNotFoundError:
                        pass
                device.delete_workout(test["remote"])
                test["deleted"] = True
            else:
                row = inspect_workout(client, test)
                test["verified"] = signature(row) == signature(workout(test))
                if action == "send" and not device.workout_is_scheduled(test["remote"], test["date"]):
                    device.schedule_workout(test["remote"], test["date"])
                test["scheduled"] = device.workout_is_scheduled(test["remote"], test["date"])
                if action == "sync":
                    recording(client, test, today)
            services.meta_set(s, KEY, test)
            return status(test)
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, _("garmin.testError", reason=type(exc).__name__)) from exc
