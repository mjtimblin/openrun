from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from garminconnect import Garmin
from sqlmodel import Session, SQLModel, create_engine, select

from app import services
from app import strength_test as probe
from app.db import Activity
from app.integrations.garmin import GarminService


@pytest.fixture
def setup(monkeypatch):
    device = GarminService()
    client = Mock(profile_id=42)
    # Exercise the installed library's type validation, mock only its HTTP boundary.
    client.upload_strength_workout.side_effect = lambda w: Garmin.upload_strength_workout(client, w)
    client.upload_workout.side_effect = lambda payload: client.get_workout_by_id.return_value.update(payload) or {"workoutId": 17}
    client.get_workout_by_id.return_value = {"ownerId": 42, "workoutId": 17}
    client.get_scheduled_workouts_by_period.side_effect = lambda *_: [{"workoutId": 17}] if client.schedule_workout.called else []
    client.get_activities_by_date.return_value = []
    monkeypatch.setattr(device, "client", lambda: client)
    monkeypatch.setattr(services, "garmin", device)
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        yield s, client


def test_round_trip_and_scoped_cleanup(setup):
    s, client = setup
    sent = probe.run("send", s)
    assert sent["verified"] and sent["scheduled"] and "account" not in sent
    assert probe.run("send", s) == sent
    client.schedule_workout.assert_called_once_with("17", sent["date"])
    client.upload_workout.assert_called_once()
    assert probe.run("sync", s)["waiting"]
    client.get_activities_by_date.return_value = [dict(activityId=i, activityType={"typeKey": "strength_training"}) for i in (11, 12)]
    client.get_activity_workouts.side_effect = lambda aid: [{"workoutId": 17 if aid == "12" else 18}]
    client.get_activity_exercise_sets.return_value = {
        "exerciseSets": [dict(setType="ACTIVE", repetitionCount=n, exercises=[dict(category="SQUAT", name="AIR_SQUAT")]) for n in (3, 5)]
    }
    assert probe.run("sync", s)["matched"]
    client.get_activity_exercise_sets.return_value["exerciseSets"][0]["repetitionCount"] = 4
    assert not probe.run("sync", s)["matched"]
    for i in (11, 12):
        s.add(Activity(date=sent["date"], external_id=f"garmin:{i}", sport="strength_training"))
    s.commit()
    with pytest.raises(HTTPException):
        probe.run("delete-local", s)
    client.profile_id = 99
    with pytest.raises(HTTPException):
        probe.run("delete-garmin", s)
    client.delete_activity.assert_not_called()
    client.profile_id = 42
    assert probe.run("delete-garmin", s)["deleted"]
    client.delete_activity.assert_called_once_with("12")
    client.delete_workout.assert_called_once_with("17")
    probe.run("delete-local", s)
    assert s.exec(select(Activity)).one().external_id == "garmin:11"
    assert not services.meta_get(s, probe.KEY)


def test_interrupted_upload_recovers_without_duplicate(setup):
    s, client = setup
    client.upload_workout.side_effect = TimeoutError()
    with pytest.raises(HTTPException):
        probe.run("send", s)
    client.get_workouts.return_value = []
    with pytest.raises(HTTPException):
        probe.run("send", s)
    client.get_workout_by_id.return_value.update(probe.workout(probe.read(s)))
    client.get_workouts.return_value = [client.get_workout_by_id.return_value]
    assert probe.run("send", s)["verified"]
    client.upload_workout.assert_called_once()
    client.get_workout_by_id.return_value["ownerId"] = 43
    with pytest.raises(HTTPException):
        probe.run("delete-garmin", s)
    client.delete_workout.assert_not_called()
