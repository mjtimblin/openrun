import datetime as dt
import os
import tempfile

os.environ.setdefault("OPENRUN_DB", os.path.join(tempfile.mkdtemp(), "test.db"))

import pytest  # noqa: E402

from app.integrations.garmin import workout_to_garmin  # noqa: E402
from app.integrations.zepp import parse_csv  # noqa: E402
from app.training import adapt, load, workouts  # noqa: E402
from app.training.plan import PlanRequest, generate_plan  # noqa: E402
from app.training.vdot import parse_time, predict_race_time, training_paces, vdot_from_race  # noqa: E402


def test_vdot_matches_daniels_tables():
    # Daniels' table: 5K 19:57 ~ VDOT 50; marathon 3:10:49 ~ VDOT 50
    assert vdot_from_race(5000, parse_time("19:57")) == pytest.approx(50, abs=0.3)
    assert vdot_from_race(42195, parse_time("3:10:49")) == pytest.approx(50, abs=0.3)
    assert predict_race_time(50, 10000) == pytest.approx(parse_time("41:21"), abs=15)


def test_training_day_across_midnight_and_dst():
    from app import clock

    instant = dt.datetime(2027, 3, 15, 0, 30, tzinfo=dt.UTC)
    assert clock.local_date("America/New_York", instant) == dt.date(2027, 3, 14)
    assert clock.local_date("Europe/Madrid", instant) == dt.date(2027, 3, 15)
    start, stop = clock.day_bounds(dt.date(2027, 3, 14), "America/New_York")
    assert stop - start == dt.timedelta(hours=23)
    start, stop = clock.day_bounds(dt.date(2027, 11, 7), "America/New_York")
    assert stop - start == dt.timedelta(hours=25)


def test_pace_order():
    p = training_paces(50)
    order = [p.easy.mid(), p.marathon.mid(), p.threshold.mid(), p.interval.mid(), p.repetition.mid()]
    assert order == sorted(order, reverse=True)
    assert p.threshold.mid() == pytest.approx(4 * 60 + 15, abs=8)  # Daniels T ~4:15/km @ VDOT 50


@pytest.mark.parametrize("goal,days,level,km", [("5k", 3, "beginner", 10), ("10k", 5, "intermediate", 35),
                                                ("half", 4, "intermediate", 30), ("marathon", 5, "intermediate", 40),
                                                ("marathon", 7, "advanced", 80), ("base", 4, "beginner", 12)])
def test_plan_principles(goal, days, level, km):
    plan = generate_plan(PlanRequest(goal=goal, start_date=dt.date(2026, 11, 2), days_per_week=days, level=level,
                                     current_weekly_km=km, longest_recent_run_km=km / 3,
                                     recent_race_distance="5k", recent_race_time_s=1500))
    weeks = plan["weeks"]
    prev = None
    for w in weeks:
        runs = [x for x in w["workouts"] if x["sport"] == "running"]
        hard = [x for x in runs if x["intensity"] == "high"]
        assert len(hard) <= 2, f"week {w['index']} has {len(hard)} high-intensity sessions"
        assert len({x["date"] for x in runs}) <= days
        if w["phase"] not in ("taper",) and not w["is_recovery"] and prev:
            assert w["target_km"] <= prev * 1.11, "weekly volume jump > 10%"
        if w["phase"] != "taper":
            assert w["low_intensity_pct"] >= 70
        prev = w["target_km"] if not w["is_recovery"] else prev
    if goal != "base":
        assert weeks[-1]["workouts"][-1]["type"] == "race"
        assert weeks[-1]["phase"] == "taper"


def test_race_date_alignment():
    plan = generate_plan(PlanRequest(goal="half", start_date=dt.date(2026, 11, 2), race_date=dt.date(2027, 2, 14),
                                     days_per_week=4, current_weekly_km=30))
    assert plan["weeks"][-1]["workouts"][-1]["date"] == "2027-02-14"


def test_garmin_json_shape():
    plan = generate_plan(PlanRequest(goal="10k", start_date=dt.date(2026, 11, 2), days_per_week=5, current_weekly_km=40))
    w = next(x for wk in plan["weeks"] for x in wk["workouts"] if x["type"] == "intervals")
    g = workout_to_garmin(w)
    steps = g["workoutSegments"][0]["workoutSteps"]
    rep = next(s for s in steps if s["type"] == "RepeatGroupDTO")
    work = rep["workoutSteps"][0]
    assert work["targetType"]["workoutTargetTypeKey"] == "pace.zone"
    assert work["targetValueOne"] > work["targetValueTwo"]  # faster pace = higher m/s first
    orders = []

    def collect(ss):
        for s in ss:
            orders.append(s["stepOrder"])
            collect(s.get("workoutSteps", []))
    collect(steps)
    assert len(orders) == len(set(orders))


def test_garmin_easy_steps_have_no_pace_alert():
    plan = generate_plan(PlanRequest(goal="10k", start_date=dt.date(2026, 11, 2), days_per_week=5, current_weekly_km=40))
    ws = [x for wk in plan["weeks"] for x in wk["workouts"] if x["sport"] == "running"]

    def leaves(ss):
        for s in ss:
            yield from leaves(s.get("workoutSteps", [])) if s["type"] == "RepeatGroupDTO" else [s]
    easy = workout_to_garmin(next(x for x in ws if x["type"] == "easy"))
    (step,) = leaves(easy["workoutSegments"][0]["workoutSteps"])
    assert step["targetType"]["workoutTargetTypeKey"] == "no.target"
    assert "/km" in step["description"]  # the range stays as a guide
    tempo = workout_to_garmin(next(x for x in ws if x["type"] in ("tempo", "intervals")))
    keys = [s["targetType"]["workoutTargetTypeKey"] for s in leaves(tempo["workoutSegments"][0]["workoutSteps"])]
    assert keys[0] == "no.target" and "pace.zone" in keys  # easy warm-up silent, hard part keeps its alert


@pytest.mark.parametrize("builder,seconds,recovery_estimate", [
    (workouts.hills, 60, 90), (workouts.hills, 90, 135),
    (workouts.long_hills, 150, 150), (workouts.long_hills, 180, 180),
])
def test_garmin_hill_repeats_use_lap_button_at_the_base(builder, seconds, recovery_estimate):
    paces = training_paces(50)
    data = builder(paces, reps=4, seconds=seconds).to_dict()
    workout = workouts.Workout.from_dict(data)
    payload = workout_to_garmin(data)
    warmup, approach, repeat, cooldown = payload["workoutSegments"][0]["workoutSteps"]
    uphill, recovery = repeat["workoutSteps"]

    def prescription(step):
        return step["stepType"]["stepTypeKey"], step["endCondition"]["conditionTypeKey"], step["endConditionValue"]

    assert prescription(warmup) == ("warmup", "distance", 2500)
    assert prescription(approach) == ("warmup", "lap.button", None)
    assert repeat["numberOfIterations"] == 4
    assert prescription(uphill) == ("interval", "time", seconds)
    assert prescription(recovery) == ("recovery", "lap.button", None)
    assert prescription(cooldown) == ("cooldown", "distance", 2000)
    assert approach["description"] == "Run to the base of the hill"
    assert recovery["description"] == (
        "Walk briefly if needed, then jog easily back to the base. "
        "Press Lap when you’re ready to continue."
    )
    recovery_step = workout.steps[2].steps[1]
    assert recovery_step.duration_value == 0
    assert recovery_step.estimated_duration_s == recovery_estimate
    easy_seconds = 4.5 * paces.easy.mid() + 4 * recovery_estimate
    total_seconds = easy_seconds + 4 * seconds
    assert workout.duration_min == pytest.approx(total_seconds / 60)
    assert workout.low_intensity_min == pytest.approx(easy_seconds / 60)
    assert workout.distance_km == pytest.approx(4.5 + 4 * (seconds + recovery_estimate) / 390)
    assert payload["estimatedDurationInSecs"] == int(total_seconds)
    assert payload["estimatedDistanceInMeters"] == pytest.approx(workout.distance_km * 1000)


def test_readiness_hrv():
    base = [{"date": (dt.date(2026, 10, 1) + dt.timedelta(days=i)).isoformat(), "hrv_rmssd": 60 + (i % 5)} for i in range(20)]
    low = [{"date": (dt.date(2026, 10, 21) + dt.timedelta(days=i)).isoformat(), "hrv_rmssd": 40} for i in range(5)]
    r = load.readiness(base + low, today=dt.date(2026, 10, 25))
    assert r.status in ("amber", "red")
    r2 = load.readiness(base, today=dt.date(2026, 10, 20))
    assert r2.status == "green"


def test_adapt_amber_reduces_reps():
    plan = generate_plan(PlanRequest(goal="10k", start_date=dt.date(2026, 11, 2), days_per_week=5, current_weekly_km=40))
    w = next(x for wk in plan["weeks"] for x in wk["workouts"] if x["type"] == "intervals")
    new, _ = adapt.adjust_for_readiness(w, "amber", 45)
    assert new["distance_km"] < w["distance_km"]
    red, _ = adapt.adjust_for_readiness(w, "red", 45)
    assert red["intensity"] == "low"


def test_rmssd_and_trimp():
    rr = [800 + (20 if i % 2 else -20) for i in range(120)]
    assert load.rmssd(rr) == pytest.approx(40, abs=1)
    assert load.trimp(60, 150, 50, 190) > load.trimp(60, 130, 50, 190)


def test_zepp_csv():
    csv = "date,time,heartRate\n" + "\n".join(f"2026-10-20,0{i % 10}:00,{50 + i % 30}" for i in range(100))
    rows = parse_csv(csv)
    assert rows and rows[0]["rest_hr"] <= 52
    csv2 = "Date,HRV (ms),Resting heart rate,Sleep score\n2026-10-20,55,48,80\n2026-10-21,60,47,85\n"
    rows2 = parse_csv(csv2)
    assert rows2[1] == {"date": "2026-10-21", "source": "zepp", "hrv_rmssd": 60.0, "rest_hr": 47, "sleep_score": 85}

