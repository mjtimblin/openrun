import datetime as dt

import pytest
from fastapi import HTTPException
from sqlmodel import Session, SQLModel, create_engine, select

from app import main
from app import services as S
from app.db import Athlete


@pytest.fixture
def session():
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        yield s
    engine.dispose()


def create(session, **params):
    return main.create_plan(main.PlanIn(**params), session)


def race_workout(plan):
    race, = [w for week in plan["weeks"] for w in week["workouts"] if w["type"] == "race"]
    return race


def test_preview_matches_replacement_without_changing_active_plan_or_fitness(session):
    old = create(session, goal="base")
    athlete = S.athlete_profile(session)
    request = main.PlanIn(goal="half", recent_race_distance="5k", recent_race_time="22:00")
    preview = main.create_plan(request, session, preview=True)
    assert S.plan_overview(session) == old
    assert S.athlete_profile(session) == athlete
    replacement = main.create_plan(request, session)
    assert preview["weekly_km"] == pytest.approx([week["planned_km"] for week in replacement["weeks"]])
    assert preview["longest_km"] == max(w["distance_km"] for week in replacement["weeks"]
                                        for w in week["workouts"] if w["type"] != "race")


def test_selected_week_without_race_keeps_running_weekdays(session):
    plan = create(session, goal="base", start_date="2027-01-02", run_days=[1, 4, 6])
    assert plan == S.plan_overview(session)
    assert plan["start_date"] == plan["weeks"][0]["start"] == "2026-12-28"
    assert plan["weeks"][0]["end"] == "2027-01-03"
    assert plan["run_days"] == [1, 4, 6]
    for week in plan["weeks"]:
        assert [dt.date.fromisoformat(w["date"]).weekday() for w in week["workouts"]] == [1, 4, 6]


def test_maximum_boundary_rejection_preserves_plan_and_allows_retry(session):
    old = create(session, goal="base")
    athlete = S.athlete_profile(session)
    target = {"goal": "5k", "race_date": "2027-04-14", "run_days": [1, 4, 6],
              "recent_race_distance": "5k", "recent_race_time": "22:00"}
    with pytest.raises(HTTPException) as exc:
        create(session, **target, start_date="2026-12-27")
    assert exc.value.status_code == 400
    assert exc.value.detail["field"] == "start_date"
    assert exc.value.detail["earliest_start_date"] == "2026-12-28"
    assert "2026-12-28" in exc.value.detail["message"]
    assert S.plan_overview(session) == old
    assert S.athlete_profile(session) == athlete

    retry = create(session, **target, start_date="2027-01-01")
    assert retry["id"] != old["id"]
    assert retry["start_date"] == "2026-12-28"
    assert retry["run_days"] == [1, 4, 6]
    assert len(retry["weeks"]) == 16
    assert race_workout(retry)["date"] == target["race_date"]


@pytest.mark.parametrize(("start_date", "message"), [
    ("2027-04-18", "at least 2 weeks"),
    ("2027-04-19", "after the race"),
])
def test_conflicting_start_does_not_create_athlete(session, start_date, message):
    with pytest.raises(HTTPException) as exc:
        create(session, goal="half", race_date="2027-04-14", start_date=start_date)
    assert exc.value.status_code == 400
    assert exc.value.detail["field"] == "start_date"
    assert message in exc.value.detail["message"]
    assert S.active_plan(session) is None
    assert session.exec(select(Athlete)).first() is None


def test_two_week_race_plan_warns_and_places_race_on_actual_date(session):
    plan = create(session, goal="half", race_date="2027-04-14", start_date="2027-04-11")
    assert plan["start_date"] == "2027-04-05"
    assert len(plan["weeks"]) == 2
    assert plan["weeks"][-1]["phase"] == "taper"
    assert race_workout(plan)["date"] == "2027-04-14"
    assert any("Short plan (2 weeks)" in warning for warning in plan["warnings"])


def test_base_plan_can_start_in_race_week(session):
    plan = create(session, goal="base", race_date="2027-04-14", start_date="2027-04-18")
    assert plan["start_date"] == "2027-04-12"
    assert all(w["type"] != "race" for week in plan["weeks"] for w in week["workouts"])


def test_automatic_start_keeps_far_away_race_adjustment(session):
    tomorrow = dt.date.today() + dt.timedelta(days=1)
    first_monday = tomorrow - dt.timedelta(days=tomorrow.weekday())
    plan = create(session, goal="5k")
    assert plan["start_date"] == first_monday.isoformat()

    race = first_monday + dt.timedelta(weeks=30, days=4)
    plan = create(session, goal="5k", race_date=race.isoformat())
    assert plan["start_date"] == (first_monday + dt.timedelta(weeks=15)).isoformat()
    assert race_workout(plan)["date"] == race.isoformat()
    assert any("Race far away" in warning for warning in plan["warnings"])
