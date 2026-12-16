"""Canonical storage, explicit policies and unit-aware boundaries (no live Garmin calls)."""
import copy
import datetime as dt
import json
import uuid

import pytest
from sqlmodel import Session

from app import services as S
from app.db import PlannedWorkout, User, engine, init_db
from app.integrations.garmin import workout_to_garmin
from app.tenancy import as_user
from app.training import adapt
from app.training import race_plan as RP
from app.training import workouts as W
from app.training.plan import PlanRequest, _Ctx, _families, _fit_native, alternatives, generate_plan
from app.training.vdot import training_paces
from app.units import IMPERIAL_POLICY, METRIC_POLICY, MILE_M, DistancePolicy, distance, elevation, pace


def test_formats_and_catalog():
    policy = DistancePolicy(IMPERIAL_POLICY)
    labels = {100: "0.06", 200: "0.13", 300: "0.19", 400: "0.25", 600: "0.38",
              800: "0.5", 1000: "0.63", 1200: "0.75", 1600: "1"}
    for meters, miles in [(100, .06), (200, .125), (300, .1875), (400, .25), (600, .375),
                          (800, .5), (1000, .625), (1200, .75), (1600, 1)]:
        assert policy.rep(meters) == pytest.approx(miles * MILE_M)
        assert distance(policy.rep(meters), "imperial") == labels[meters] + " mi"
        assert DistancePolicy().rep(meters) == meters
    assert pace(300, "imperial") == "8:03/mi"
    assert pace(300) == "5:00/km"
    assert elevation(30.48, "imperial") == "100 ft"
    for cap in [0, .01, .1, .4, 1.1, 5.999999, 20]:
        assert 0 <= policy.floor_km(cap) <= cap + 1e-9
    with pytest.raises(ValueError):
        DistancePolicy("future-policy")


def test_every_family_uses_explicit_native_policy_and_recursive_precision():
    for hills in (True, False):
        p = training_paces(45, IMPERIAL_POLICY)
        ctx = _Ctx("half", p, 60, 18, hills, IMPERIAL_POLICY)
        for family, builders in _families(ctx).items():
            for variant, build in builders:
                for dose in (1., .35):
                    w = build(1, dose)
                    assert w.prescription_policy == IMPERIAL_POLICY, (family, variant)
                    wire = json.loads(json.dumps(w.to_dict()))
                    loaded = W.Workout.from_dict(wire)
                    assert loaded.distance_km == pytest.approx(w.distance_km, abs=1e-12)
                    assert loaded.duration_min == pytest.approx(w.duration_min, abs=1e-12)
                    fitted = _fit_native(w, p, 7.99, ctx)
                    assert fitted.distance_km <= 7.99 + 1e-9
                    assert fitted.prescription_policy == IMPERIAL_POLICY
                    assert "/km" not in W.describe_steps(fitted.steps, unit_system="imperial")


def test_exact_reps_reload_export_and_readiness():
    p = training_paces(45, IMPERIAL_POLICY)
    for original, expected in [(100, 96.56064), (200, 201.168)]:
        w = W.repetitions(p, 6, original)
        wire = json.loads(json.dumps(w.to_dict()))
        repeat = next(s for s in wire["steps"] if s["kind"] == "repeat")
        assert repeat["steps"][0]["duration_value"] == pytest.approx(expected, abs=1e-10)
        assert repeat["steps"][1]["duration_value"] == pytest.approx(expected, abs=1e-10)
        assert distance(expected, "imperial") in W.present_workout(wire, "imperial")["title"]
        before = copy.deepcopy(wire)
        W.present_workout(wire, "imperial")
        assert wire == before
        for status in ("amber", "red"):
            changed, _ = adapt.adjust_for_readiness(wire, status, 45)
            assert changed["prescription_policy"] == IMPERIAL_POLICY
            assert changed["distance_km"] < wire["distance_km"]
        reduced, _ = adapt.adjust_for_readiness(wire, "amber", 45)
        assert "(reduced)" in W.present_workout(reduced, "imperial")["title"]
        count = next(s["repeat"] for s in reduced["steps"] if s["kind"] == "repeat")
        assert f"{count}×" in W.present_workout(reduced, "imperial")["title"]
        assert adapt.deload_workouts([wire], 45)[0]["prescription_policy"] == IMPERIAL_POLICY
        assert adapt.repace_workout(wire, 46)["steps"][1]["steps"][0]["duration_value"] == pytest.approx(expected)


@pytest.mark.parametrize("goal", ["5k", "10k", "half", "marathon", "base"])
@pytest.mark.parametrize("days", [1, 2, 4, 7])
def test_native_plan_actual_safety_and_official_races(goal, days):
    cap = 18.19 if days == 2 else 36.09
    req = PlanRequest(goal=goal, start_date=dt.date(2027, 1, 4), days_per_week=days,
                      current_weekly_km=cap, max_weekly_km=cap, longest_recent_run_km=8.19,
                      prescription_policy=IMPERIAL_POLICY, seed=17)
    result = generate_plan(req)
    assert result["prescription_policy"] == IMPERIAL_POLICY
    previous_longs = [8.19]
    previous_load = cap
    for week in result["weeks"]:
        runs = week["workouts"]
        if week["phase"] != "taper":
            assert week["low_intensity_pct"] >= 70
        is_race = any(w["type"] == "race" for w in runs)
        if not is_race:
            actual = sum(w["distance_km"] for w in runs)
            assert actual <= week["target_km"] + 1e-9
            assert actual <= cap + 1e-9
            assert week["planned_km"] == pytest.approx(actual)
            assert all(w["distance_km"] <= max(previous_longs[-4:]) * 1.1 + 1e-9 for w in runs)
        if not week["is_recovery"] and week["phase"] != "taper":
            assert week["planned_km"] <= previous_load * 1.1 + 1e-9
            previous_load = week["planned_km"]
        previous_longs.append(max(w["distance_km"] for w in runs))
        assert all(w["prescription_policy"] == IMPERIAL_POLICY for w in runs)
    if goal != "base":
        race = next(w for w in result["weeks"][-1]["workouts"] if w["type"] == "race")
        assert race["steps"][0]["duration_value"] == {"5k": 5000, "10k": 10000, "half": 21097.5, "marathon": 42195}[goal]


def test_metric_default_and_legacy_alternatives():
    req = dict(goal="10k", start_date=dt.date(2027, 1, 4), seed=3)
    assert generate_plan(PlanRequest(**req)) == generate_plan(PlanRequest(**req, prescription_policy=METRIC_POLICY))
    legacy = W.vo2_intervals(training_paces(45), 4, 800).to_dict()
    legacy.pop("prescription_policy")
    assert W.Workout.from_dict(legacy).prescription_policy == METRIC_POLICY
    assert all(w.prescription_policy == METRIC_POLICY for w in alternatives(legacy, goal="10k", vdot=45, weekly_km=40))
    native = W.vo2_intervals(training_paces(45, IMPERIAL_POLICY), 4, 800).to_dict()
    assert all(w.prescription_policy == IMPERIAL_POLICY for w in alternatives(native, goal="10k", vdot=45, weekly_km=40, prescription_policy=IMPERIAL_POLICY))
    custom = {"title": "My exact 200 m test", "description": "Keep this 5:00/km text", "steps": []}
    assert W.present_workout(custom, "imperial") == custom


def test_mile_splits_conserve_sparse_samples_stationary_and_partial():
    stream = {"d": [0, 0, 100, 2000, 2 * MILE_M, 2 * MILE_M, 3500], "t": [0, 10, 40, 650, 1000, 1020, 1110],
              "ele": [0, 0, 5, 25, 35, 35, 45], "hr": [120] * 7}
    rows = S.segment_splits(stream, MILE_M)
    assert len(rows) == 3
    assert [r["distance_m"] for r in rows[:2]] == pytest.approx([MILE_M] * 2)
    assert sum(r["distance_m"] for r in rows) == pytest.approx(3500)
    assert sum(r["time_s"] for r in rows) == pytest.approx(1110)
    assert sum(r["gain_m"] for r in rows) == pytest.approx(45)
    assert rows[0]["hr"] == 120
    assert S.km_splits(stream)[0]["distance_m"] == 1000
    assert S.segment_splits({"d": [None, 0, 100, 90, 200], "t": [None, 0, 30, 35, 60]}, MILE_M)[0]["distance_m"] == 200
    assert S.segment_splits({}) == []


def test_race_segments_conserve_exact_course_and_time():
    profile = [(0, 10), (713, 40), (2500, 0), (5000, 60)]
    result = RP.pace_plan(profile, 1537, {2: "Official km 2"}, segment_m=MILE_M)
    assert len(result["kms"]) == 5
    assert len(result["segments"]) == 4
    assert result["segments"][0]["distance_m"] == pytest.approx(MILE_M)
    assert sum(s["distance_m"] for s in result["segments"]) == pytest.approx(5000)
    assert sum(s["split_s"] for s in result["segments"]) == pytest.approx(1537)
    assert sum(s["split_s"] for s in result["kms"]) == pytest.approx(1537)
    assert result["segments"][0]["landmarks"][0]["at_m"] == 1000
    steps = RP.watch_steps(result["segments"], unit_system="imperial")
    assert sum(s["duration_value"] for s in steps) == pytest.approx(5000)


def test_garmin_recursive_metadata_does_not_change_execution():
    wire = W.repetitions(training_paces(45, IMPERIAL_POLICY), 4, 200).to_dict()
    imperial = workout_to_garmin({**wire, "unit_system": "imperial"})
    metric = workout_to_garmin({**wire, "unit_system": "metric"})
    def leaves(steps):
        for step in steps:
            if step["type"] == "RepeatGroupDTO":
                yield from leaves(step["workoutSteps"])
            else:
                yield step
    one = list(leaves(imperial["workoutSegments"][0]["workoutSteps"]))
    two = list(leaves(metric["workoutSegments"][0]["workoutSteps"]))
    for a, b in zip(one, two):
        assert a["endConditionValue"] == b["endConditionValue"]
        assert a.get("targetValueOne") == b.get("targetValueOne")
        assert a.get("targetValueTwo") == b.get("targetValueTwo")
        assert a["preferredEndConditionUnit"] == {"unitKey": "mile", "factor": 160934.4}
        assert "preferredTargetUnit" not in a
        assert "targetValueUnit" not in a
    assert "0.13 mi" in imperial["workoutName"]
    assert "/mi" in one[0]["description"]
    assert "/km" in two[0]["description"]


def test_per_user_settings_policy_persistence_and_export_resync(monkeypatch):
    init_db()
    with Session(engine) as s:
        if s.get(User, 1) is None:
            s.add(User(id=1, username="unit-default"))
            s.commit()
        users = [User(username=f"unit-{uuid.uuid4().hex}", lang=lang) for lang in ("en", "es")]
        s.add_all(users)
        s.commit()
        ids = [u.id for u in users]
    for uid, units in zip(ids, ("imperial", "metric")):
        with as_user(uid), Session(engine) as s:
            assert S.get_settings(s)["unit_system"] == "metric"
            S.update_settings(s, unit_system=units)
            S.update_settings(s, auto_push=False)
            assert S.get_settings(s)["unit_system"] == units
            with pytest.raises(ValueError):
                S.update_settings(s, unit_system="yards")
    pushes = []
    monkeypatch.setattr(S.garmin, "status", lambda: {"connected": True})
    monkeypatch.setattr(S.garmin, "workout_account_id", lambda: "test-account")
    monkeypatch.setattr(S.garmin, "upload_workout", lambda data: pushes.append(data) or str(len(pushes)))
    monkeypatch.setattr(S.garmin, "schedule_workout", lambda *_: None)
    monkeypatch.setattr(S.garmin, "delete_workout", lambda wid: None)
    with as_user(ids[0]), Session(engine) as s:
        plan = S.create_plan(s, {"goal": "base", "start_date": dt.date.today().isoformat(), "weeks": 4, "seed": 42})
        assert plan["prescription_policy"] == IMPERIAL_POLICY
        exact = S.add_extra_run(s, dt.date.today().isoformat(), .125 * MILE_M / 1000)
        assert exact["distance_km"] * 1000 == pytest.approx(201.168)
        pw = s.get(PlannedWorkout, exact["id"])
        before = copy.deepcopy(pw.data)
        S.push_changed(s)
        count = len(pushes)
        assert count > 0
        assert S.push_changed(s) == []
        S.update_settings(s, unit_system="metric")
        assert S.plan_overview(s)["prescription_policy"] == IMPERIAL_POLICY
        S.push_changed(s)
        assert len(pushes) > count
        s.refresh(pw)
        assert pw.data == before
        pw.status = "done"
        s.add(pw)
        s.commit()
        count = len(pushes)
        assert not S.push_to_garmin(s, [pw.id])[0]["ok"]
        assert len(pushes) == count
    with as_user(ids[1]), Session(engine) as s:
        assert S.get_settings(s)["unit_system"] == "metric"
        assert S.plan_overview(s) is None


def test_http_scheduler_coach_and_mcp_keep_account_units(monkeypatch):
    from fastapi.testclient import TestClient

    from app import auth, main, mcp_server, scheduler
    from app.ai import coach

    init_db()
    monkeypatch.setattr(S, "recent_activities", lambda s, days: [
        {"date": dt.date.today().isoformat(), "distance_m": 10000, "pace_s_km": 300},
    ])
    monkeypatch.setattr(S, "list_workouts", lambda s, start, end: [{"id": 1, "date": start, "title": "Easy", "status": "planned",
                        "steps": [{"kind": "run", "duration_type": "distance", "duration_value": MILE_M,
                                   "pace_fast": 300, "pace_slow": 330}]}])
    with Session(engine) as s:
        users = [User(username=f"unit-context-{uuid.uuid4().hex}", lang=lang) for lang in ("es", "en")]
        s.add_all(users)
        s.commit()
        ids = [u.id for u in users]
    for uid, units in zip(ids, ("imperial", "metric")):
        token = auth.new_personal_token(uid)
        client = TestClient(main.app, headers={"Authorization": f"Bearer {token}"})
        response = client.put("/api/settings", json={"unit_system": units})
        assert response.status_code == 200
        assert response.json()["unit_system"] == units
        assert client.put("/api/settings", json={"unit_system": "yards"}).status_code == 422
        assert client.put("/api/settings", json={"auto_push": False}).json()["unit_system"] == units
        expected_pace = "8:03/mi" if units == "imperial" else "5:00/km"
        with as_user(uid), Session(engine) as s:
            S.update_settings(s, sync_time="00:00", auto_sync=True)
            S.update_athlete(s, vdot=45)
            race = S.add_race(s, "Unit Test 5K", "2030-01-01", 5000, "A")
            snapshot = json.loads(coach.context_snapshot(s))
            assert snapshot["activities_14d"][0]["pace"] == expected_pace
        monkeypatch.setenv("OPENRUN_USER_ID", str(uid))
        monkeypatch.setattr(mcp_server, "REMOTE_URL", "")
        result = mcp_server.call("get_athlete_profile", {})
        profile = json.loads(result.content[0].text)
        assert profile["units"]["distance"] == ("mi" if units == "imperial" else "km")
        assert profile["contract_revision"] == snapshot["contract_revision"]
        assert profile["paces"] == snapshot["profile"]["paces"]
        result = mcp_server.call("get_recent_activities", {})
        activity = json.loads(result.content[0].text)["activities"][0]
        assert "pace_s_km" not in activity
        assert activity["pace"] == expected_pace
        result = mcp_server.call("get_workouts", {"start": "2027-01-01", "end": "2027-01-02"})
        assert json.loads(result.content[0].text)["workouts"][0]["steps"][0]["target_pace"].startswith(expected_pace)
        result = mcp_server.call("get_race_strategy", {"id": race["id"]})
        strategy = json.loads(result.content[0].text)
        first = strategy["segments"][0]
        assert first["distance"] == pytest.approx(1)
        assert first["pace"].endswith("/" + profile["units"]["distance"])
        assert strategy["average_pace"].endswith("/" + profile["units"]["distance"])
        assert strategy["segments"][-1]["to"] == pytest.approx(5000 / (MILE_M if units == "imperial" else 1000))
    monkeypatch.setattr(scheduler, "user_ids", lambda: ids)
    monkeypatch.setattr(scheduler.G, "cooling_down", lambda: False)
    monkeypatch.setattr(scheduler, "_hourly", lambda ran: None)
    monkeypatch.setattr(S, "backup_db", lambda: {})
    monkeypatch.setattr(S, "daily_routine", lambda s: S.get_settings(s)["unit_system"])
    assert scheduler.tick() == dict(zip(ids, ("imperial", "metric")))
    for uid, units in zip(ids, ("imperial", "metric")):
        with as_user(uid), Session(engine) as s:
            assert S.get_settings(s)["unit_system"] == units


@pytest.mark.parametrize("km", [0.0, 0.2, 1.0, 3.0])
def test_short_native_adaptations_never_grow_to_constructor_minimums(km):
    paces = training_paces(45, IMPERIAL_POLICY)
    w = W.easy_run(paces, km)
    w.steps[0].duration_value = km * 1000  # explicit custom distances are not snapped
    W.recompute(w)
    w.intensity = "high"
    data = w.to_dict()
    for status in ("red", "amber"):
        adjusted, _ = adapt.adjust_for_readiness(data, status, 45)
        assert adjusted["distance_km"] <= data["distance_km"] + 1e-9
        assert adjusted["prescription_policy"] == IMPERIAL_POLICY
    for mode in ("rest", "reduce"):
        adjusted = adapt.deload_workouts([data], 45, mode)[0]
        assert adjusted["distance_km"] <= data["distance_km"] * (.5 if mode == "rest" else .7) + 1e-9
    for mode in ("shakeout", "recovery", "easy"):
        pw = PlannedWorkout(date="2030-01-01", data=copy.deepcopy(data))
        S._soften(pw, 45, "test", mode)
        assert pw.data["distance_km"] <= data["distance_km"] + 1e-9
        assert pw.data["prescription_policy"] == IMPERIAL_POLICY


@pytest.mark.parametrize("goal,days,longest,seed", [("half", 4, 12, 1), ("5k", 5, 4.8, 3)])
def test_native_weeks_keep_positive_long_runs_and_fit_actual_budgets(goal, days, longest, seed):
    result = generate_plan(PlanRequest(goal=goal, start_date=dt.date(2027, 1, 4), days_per_week=days,
                                      current_weekly_km=12, longest_recent_run_km=longest,
                                      prescription_policy=IMPERIAL_POLICY, seed=seed))
    for week in result["weeks"]:
        runs = [w for w in week["workouts"] if w["sport"] == "running"]
        assert all(w["distance_km"] > 0 and w["duration_min"] > 0 for w in runs)
        if any(w["type"] == "race" for w in runs):
            continue
        long = next(w for w in runs if w["type"] == "long")
        assert len(runs) == days
        assert max(w["distance_km"] for w in runs) <= long["distance_km"] + 1e-9
        assert sum(w["distance_km"] for w in runs) <= week["target_km"] + 1e-9
        for w in runs:
            steps = workout_to_garmin({**w, "unit_system": "imperial"})["workoutSegments"][0]["workoutSteps"]
            for step in steps:
                if step["type"] == "RepeatGroupDTO":
                    continue
                if step["endCondition"]["conditionTypeKey"] == "lap.button":
                    assert step["endConditionValue"] is None
                else:
                    assert step["endConditionValue"] > 0


def test_native_fitting_and_readiness_refresh_all_repeat_title_formats():
    paces = training_paces(45, IMPERIAL_POLICY)
    for w in [W.fartlek(paces), W.fartlek(paces, "pyramid"), W.long_run(paces, 10, style="strides")]:
        original = next(s.repeat for s in w.steps if s.kind == "repeat")
        fitted = _fit_native(w, paces, w.distance_km - .2)
        count = next(s.repeat for s in fitted.steps if s.kind == "repeat")
        assert count < original
        for units in ("metric", "imperial"):
            title = W.present_workout(fitted.to_dict(), units)["title"]
            assert (f"{count}×" if fitted.type == "fartlek" else f"+ {count} strides") in title
    w = W.fartlek(paces, "mona")
    fitted = _fit_native(w, paces, w.distance_km - .2)
    body_s = sum(s.duration_value * mult for s, mult in W._iter_leaf([s for s in fitted.steps if s.kind == "repeat"]))
    assert f"({body_s / 60:g}′)" in fitted.title
    adjusted, _ = adapt.adjust_for_readiness(W.fartlek(paces).to_dict(), "amber", 45)
    count = next(s["repeat"] for s in adjusted["steps"] if s["kind"] == "repeat")
    assert f"{count}×" in W.present_workout(adjusted, "imperial")["title"]
    # The originally reported low-volume plan goes through both session and weekly fitting.
    result = generate_plan(PlanRequest(goal="base", start_date=dt.date(2027, 1, 4), days_per_week=2,
                                      current_weekly_km=10, longest_recent_run_km=3,
                                      prescription_policy=IMPERIAL_POLICY, seed=0))
    for week in result["weeks"]:
        for data in week["workouts"]:
            if data["type"] == "fartlek" and data.get("title_measurements", {}).get("values", {}).get("n"):
                count = next(s["repeat"] for s in data["steps"] if s["kind"] == "repeat")
                assert f"{count}×" in W.present_workout(data, "imperial")["title"]


@pytest.mark.parametrize("goal", ["5k", "10k", "half", "marathon"])
def test_full_dose_race_sets_select_catalog_before_scaling(goal):
    from app.training.plan import RACE_SETS
    paces = training_paces(45, IMPERIAL_POLICY)
    ctx = _Ctx(goal, paces, 100, 40, True, IMPERIAL_POLICY)
    builders = dict(_families(ctx)["race"])
    for i, (reps, meters, _rest) in enumerate(RACE_SETS[goal]):
        w = builders[f"race_{i}"](0, 1.)
        repeat = next(s for s in w.steps if s.kind == "repeat")
        assert repeat.repeat == reps
        assert repeat.steps[0].duration_value == pytest.approx(paces.distance_policy.rep(meters))


def test_metric_alternations_preserve_pre_units_baseline():
    result = generate_plan(PlanRequest(goal="10k", start_date=dt.date(2027, 1, 4), days_per_week=5,
                                      current_weekly_km=30, seed=1))
    w = next(w for w in result["weeks"][5]["workouts"] if w.get("variant") == "alternations")
    assert next(s["repeat"] for s in w["steps"] if s["kind"] == "repeat") == 3
    assert w["distance_km"] == 9.5


def test_standalone_policy_and_message_presentation_survive_swaps_and_preference_changes(monkeypatch):
    init_db()
    with Session(engine) as s:
        user = User(username=f"unit-swap-{uuid.uuid4().hex}", lang="en")
        s.add(user)
        s.commit()
        uid = user.id
    with as_user(uid), Session(engine) as s:
        S.update_settings(s, unit_system="imperial", auto_push=False)
        extra = S.add_extra_run(s, "2030-01-01", 8.)
        moved = S.move_workout(s, extra["id"], "2030-01-02")
        assert moved["moved"][0]["title"] == moved["title"]
        assert "mi" in moved["title"]
        swapped = S.swap_workout(s, extra["id"], "light:strides")
        assert swapped["prescription_policy"] == IMPERIAL_POLICY
        assert swapped["swapped_from"] == moved["title"]
        # Keep canonical metadata, so an existing replacement note follows later unit changes.
        S.update_settings(s, unit_system="metric")
        pw = s.get(PlannedWorkout, extra["id"])
        assert S.workout_dict(pw, "metric")["swapped_from"] == "Extra run 8 km"
        S.update_settings(s, unit_system="imperial")
        monkeypatch.setattr(S, "replan_check", lambda s: {"match_review": [], "missed": [{"id": pw.id, "slot": {"date": "2030-01-03", "replaces_id": None}}]})
        message = S.replan_apply(s, pw.id, True)["message"]
        assert W.present_workout(pw.data, "imperial")["title"] in message
        assert "km" not in message
        # A legacy standalone workout stays metric even if a new imperial plan is active.
        legacy = PlannedWorkout(date="2030-01-04", data=W.easy_run(training_paces(45), 8).to_dict())
        legacy.data.pop("prescription_policy")
        s.add(legacy)
        s.commit()
        S.create_plan(s, {"goal": "base", "start_date": "2030-01-01", "weeks": 4})
        assert S._swap_context(s, legacy)["prescription_policy"] == METRIC_POLICY
        assert S._swap_context(s, pw)["prescription_policy"] == IMPERIAL_POLICY
        custom = {"title": "My exact 8 km effort", "swapped_from": "Original 1 km test"}
        assert W.present_workout(custom, "imperial") == custom


@pytest.mark.parametrize("policy", [METRIC_POLICY, IMPERIAL_POLICY])
def test_generated_time_symbols_follow_presentation_not_prescription(policy):
    p = training_paces(45, policy)
    ctx = _Ctx("half", p, 60, 18, True, policy)
    for builders in _families(ctx).values():
        for _, build in builders:
            w = build(0, 1.)
            data = w.to_dict()
            before = copy.deepcopy(data)
            imperial = W.present_workout(data, "imperial")
            for part in ("title", "description"):
                assert "′" not in imperial[part]
                assert "″" not in imperial[part]
            assert W.present_workout(data, "metric")["title"] == data["title"]
            assert data == before
    w = W.fartlek(p, style="classic", reps=8).to_dict()
    assert "1 min" in W.present_workout(w, "imperial")["title"]
    payload = workout_to_garmin({**w, "unit_system": "imperial"})
    assert "1 min" in payload["workoutName"]
    assert "′" not in payload["description"]
    # User prose is not a generated measurement template.
    custom = {"title": "My 5′ run", "description": "30″ rest", "steps": []}
    assert W.present_workout(custom, "imperial") == custom
    steps = [W.Step("run", "time", seconds) for seconds in (30, 90, 3665)]
    readable = W.describe_steps(steps, unit_system="imperial")
    assert "30 s" in readable
    assert "1 min 30 s" in readable
    assert "1 h 1 min 5 s" in readable


def test_visible_distances_are_rounded_without_changing_canonical_values():
    from app.units import distance

    for units in ("metric", "imperial"):
        for meters in (96.56064, 201.168, 301.752, 12345.6789, 42195):
            label = distance(meters, units).split()[0]
            assert "." not in label or len(label.split(".")[1]) <= 2
    assert distance(12345.6789) == "12.35 km"
    assert distance(201.168, "imperial") == "0.13 mi"
    workout = W.repetitions(training_paces(45, IMPERIAL_POLICY), 4, 200)
    original = workout.to_dict()
    assert "0.13 mi" in W.present_workout(original, "imperial")["title"]
    assert original == workout.to_dict()


@pytest.mark.parametrize("units", ["metric", "imperial"])
def test_pace_ranges_fastest_first_every_boundary(monkeypatch, units):
    from app.ai import coach
    from app.ai.measurements import Measurements
    from app.mcp_server import _instructions
    from app.units import pace_range

    fast, slow = 380, 435
    expected = f"{pace(fast, units)}–{pace(slow, units)}"
    assert pace_range(slow, fast, units) == expected
    assert pace_range(fast, slow, units) == expected
    step = W.Step("run", "time", 600, "threshold", slow, fast)
    assert expected in W.describe_steps([step], unit_system=units)
    wire = W.Workout("tempo", "Test", "", [step], "high").to_dict()
    assert wire["steps"][0]["pace_slow"] == slow
    hard = workout_to_garmin({**wire, "unit_system": units})["workoutSegments"][0]["workoutSteps"][0]
    assert hard["targetValueOne"] == round(1000 / fast, 4)
    assert hard["targetValueTwo"] == round(1000 / slow, 4)
    wire["steps"][0]["zone"] = "easy"
    easy = workout_to_garmin({**wire, "unit_system": units})["workoutSegments"][0]["workoutSteps"][0]
    assert expected in easy["description"]
    monkeypatch.setattr(S, "athlete_profile", lambda s: {"paces": {"easy": {"slow": slow, "fast": fast}}})
    init_db()
    with Session(engine) as s:
        context = Measurements(units, "test")
        assert expected in coach.context_snapshot(s, context)
        assert coach.UNIT_INSTRUCTIONS in coach.system_prompt(s, context)
    assert coach.UNIT_INSTRUCTIONS in _instructions()


@pytest.mark.parametrize("units", ["metric", "imperial"])
def test_garmin_native_pace_range_is_fastest_first_in_nested_repeats(units):
    from copy import deepcopy

    from app.units import MILE_M, pace

    # The reported 7:21–7:11 /mi range must render as 7:11–7:21 /mi.
    fast, slow = 431 / (MILE_M / 1000), 441 / (MILE_M / 1000)
    hard = W.Step("run", "time", 600, "threshold", slow, fast)
    hr = W.Step("run", "time", 60, hr_low=130, hr_high=150)
    group = W.Step("repeat", repeat=3, steps=[hard, hr])
    wire = W.Workout("tempo", "Test", "", [group], "high").to_dict()
    original = deepcopy(wire)
    payload = workout_to_garmin({**wire, "unit_system": units})
    steps = payload["workoutSegments"][0]["workoutSteps"][0]["workoutSteps"]
    target, heart = steps
    assert target["targetType"]["workoutTargetTypeKey"] == "pace.zone"
    assert target["targetValueOne"] == round(1000 / fast, 4)
    assert target["targetValueTwo"] == round(1000 / slow, 4)
    displayed = [pace(1000 / target[key], units) for key in ("targetValueOne", "targetValueTwo")]
    assert displayed == [pace(fast, units), pace(slow, units)]
    if units == "imperial":
        assert displayed == ["7:11/mi", "7:21/mi"]
    assert target["endConditionValue"] == 600
    assert heart["targetValueOne"] == 130
    assert heart["targetValueTwo"] == 150
    assert wire == original
