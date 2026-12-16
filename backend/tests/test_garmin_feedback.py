import datetime as dt
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest
from garminconnect import GarminConnectAuthenticationError, GarminConnectConnectionError
from sqlmodel import Session, select

from app import db
from app import services as S
from app.db import Activity, PlannedWorkout, User
from app.integrations import garmin as G
from app.tenancy import as_user, current_user_id
from app.training import analysis as AN


def day(offset=0):
    return (dt.date.today() + dt.timedelta(days=offset)).isoformat()


def run(aid, offset=0, **answers):
    return {"activityId": aid, "startTimeLocal": f"{day(offset)} 10:00:00", "activityType": {"typeKey": "running"},
            "activityName": "Run", "distance": 5000, "duration": 1800, **answers}


@pytest.mark.parametrize("raw, expected", [
    ({"directWorkoutRpe": 70, "directWorkoutFeel": 75}, {"rpe": 7, "feeling": "strong"}),
    ({"directWorkoutRpe": 10, "directWorkoutFeel": None}, {"rpe": 1}),
    ({"directWorkoutRpe": None, "directWorkoutFeel": 0}, {"feeling": "very_weak"}),
    ({"directWorkoutRpe": 0, "directWorkoutFeel": 25}, {"feeling": "weak"}),
    ({"directWorkoutRpe": True, "directWorkoutFeel": 50}, {"feeling": "normal"}),
    ({"directWorkoutRpe": 100.0, "directWorkoutFeel": 100.0}, {"rpe": 10, "feeling": "very_strong"}),
    ({"directWorkoutRpe": 20, "directWorkoutFeel": False}, {"rpe": 2}),
    ({"directWorkoutRpe": "70", "directWorkoutFeel": []}, {}),
    ({"directWorkoutRpe": 71, "directWorkoutFeel": 1}, {}),
    ({"directWorkoutRpe": None, "directWorkoutFeel": None}, {}),
    ({}, {}),
])
def test_list_and_summary_fixture(monkeypatch, tmp_path, raw, expected):
    # Synthetic list and summary shapes; no athlete, route or account data.
    service = G.GarminService(tmp_path)
    client = SimpleNamespace(get_activity=lambda _: {"summaryDTO": raw},
                             get_activities_by_date=lambda *_: [run(1, **raw)])
    monkeypatch.setattr(service, "client", lambda: client)
    expected = {"source": "garmin", **expected} if expected else {}
    assert service.fetch_activities(dt.date.today(), dt.date.today())[0].get("self_evaluation", {}) == expected
    assert service.fetch_self_evaluation("garmin:1") == expected
    assert "self_evaluation" not in G.normalize_activity({**run(1, **raw), "activityType": {"typeKey": "cycling"}})
    client.get_activity = lambda _: {"activityDetailMetrics": []}
    with pytest.raises(G.GarminError, match="summary unavailable"):
        service.fetch_self_evaluation("garmin:1")


@pytest.fixture
def env(tmp_path, monkeypatch):
    engine = db.create_engine(f"sqlite:///{tmp_path / 'feedback.db'}")
    monkeypatch.setattr(db, "engine", engine)
    db.init_db()
    with Session(engine) as s:
        s.add(User(id=2, username="second"))
        s.commit()
    remote = SimpleNamespace(rows=[], calls=[], notified=[], laps=[], answers={}, now=10000, connected=True)

    def summary(key):
        remote.calls.append((current_user_id(), key))
        answer = remote.answers.get((current_user_id(), key), {})
        if isinstance(answer, Exception):
            raise answer
        return G.normalize_self_evaluation(answer)

    def laps(key):
        remote.laps.append(key)
        return [{"lapIndex": 1, "distance": 5000, "duration": 1800}]

    for method, fake in {
        "status": lambda: {"connected": remote.connected},
        "fetch_activities": lambda *_: [G.normalize_activity(r) for r in remote.rows],
        "fetch_all_activities": lambda: [G.normalize_activity(r) for r in remote.rows],
        "fetch_self_evaluation": summary,
        "fetch_laps": laps,
        "fetch_wellness": lambda date: {"date": date.isoformat()},
        "fetch_profile_metrics": dict,
        "fetch_personal_records": dict,
    }.items():
        monkeypatch.setattr(S.garmin, method, fake)
    monkeypatch.setattr(G, "_cooldown", {"until": 0.0})
    monkeypatch.setattr(S, "epoch_time", lambda: remote.now)
    monkeypatch.setattr(S, "_cleanup_garmin_workouts", lambda *_: {})
    monkeypatch.setattr(S, "notify", lambda *args: remote.notified.append(args[-1]))
    yield engine, remote
    engine.dispose()


def activity(s, aid):
    return s.exec(select(Activity).where(Activity.external_id == f"garmin:{aid}")).one()


def test_delayed_partial_answers_and_corrections(env, monkeypatch):
    engine, remote = env
    remote.rows = [run(1, directWorkoutRpe=70)]
    remote.answers[1, "garmin:1"] = {"directWorkoutRpe": 60}

    def offline(_):
        raise OSError("streams offline")

    monkeypatch.setattr(S.garmin, "fetch_streams", offline)
    with as_user(1), Session(engine) as s:
        assert S.intraday_sync(s)["new"] == 1
        act = activity(s, 1)
        assert act.data["self_evaluation"] == {"source": "garmin", "rpe": 7}
        saved_analysis = act.data["analysis"]
        assert S.sync_garmin(s, days=0)["activities"] == 1
        assert len(remote.calls) == 1
        remote.now += S.FEEDBACK_RECHECK_S
        remote.answers[1, "garmin:1"] = {"directWorkoutFeel": 0}
        assert S.sync_garmin(s, days=0)["activities"] == 1
        assert activity(s, 1).data["self_evaluation"] == {"source": "garmin", "rpe": 7, "feeling": "very_weak"}
        assert act.data["analysis"] == saved_analysis
        offline_detail = S.activity_detail(s, act.id)
        assert offline_detail["streams_unavailable"] and not offline_detail["has_streams"]
        assert offline_detail["activity"]["self_evaluation"]["feeling"] == "very_weak"
        assert S.FEEDBACK_STATE not in offline_detail["activity"] and len(remote.calls) == 2
        remote.answers[1, "garmin:1"] = {"directWorkoutRpe": 80}
        assert S.activity_detail(s, act.id, refresh_feedback=True)["activity"]["self_evaluation"]["rpe"] == 8
        remote.now += S.FEEDBACK_RECHECK_S
        assert S.intraday_sync(s)["new"] == 0
        assert activity(s, 1).data["self_evaluation"]["rpe"] == 8  # same old list value
        remote.rows = [run(1, directWorkoutRpe=90)]
        assert S.intraday_sync(s)["new"] == 0
        assert activity(s, 1).data["self_evaluation"]["rpe"] == 9
        remote.answers[1, "garmin:1"] = OSError("summary offline")
        detail = S.activity_detail(s, act.id, refresh_feedback=True)
        assert detail["feedback_refresh_failed"] and detail["activity"]["self_evaluation"]["rpe"] == 9
        assert len(remote.notified) == 1


def test_backfill_budget_and_retry_bounds(env):
    engine, remote = env
    remote.rows = [run(i, -i) for i in range(6)] + [run(21, -21)]
    remote.answers[1, "garmin:0"] = OSError("offline summary")
    with as_user(1), Session(engine) as s:
        # Start with an existing recent run that's absent from the incoming activity list.
        S.upsert_activity(s, G.normalize_activity(run(50, -4)))
        assert S.sync_garmin(s, days=0, full=True)["activities"] == 7
        assert [key for _, key in remote.calls] == [f"garmin:{i}" for i in range(5)]
        assert "analysis" in activity(s, 0).data  # optional failure did not block analysis
        remote.rows = []
        assert S.intraday_sync(s)["new"] == 0
        assert [key for _, key in remote.calls[5:]] == ["garmin:50", "garmin:5"]
        state = activity(s, 0).data[S.FEEDBACK_STATE]
        assert state["checks"] == 0 and state["failures"] == 1
        for _ in range(4):
            remote.now += S.FEEDBACK_RECHECK_S
            S.intraday_sync(s)
        assert remote.calls.count((1, "garmin:0")) == 3
        assert remote.calls.count((1, "garmin:1")) == 2
        assert remote.calls.count((1, "garmin:2")) == 1
        assert (1, "garmin:21") not in remote.calls and not remote.notified


def test_exhausted_optional_feedback_clears_retry(env):
    engine, remote = env
    remote.rows = [run(1)]
    remote.answers[1, "garmin:1"] = OSError("summary offline")
    with as_user(1), Session(engine) as s:
        for _ in range(3):
            S.intraday_sync(s)
            remote.now += S.FEEDBACK_RECHECK_S
        assert activity(s, 1).data[S.FEEDBACK_STATE]["failures"] == 3
        result = S.sync_status(s)["sources"]["feedback"]
        assert not result.get("retry_at")
        # Upgrading can leave an expired retry from before terminal failures were cleared.
        S._sync_outcome(s, "feedback", False, reason="failed")
        assert S.sync_status(s)["sources"]["feedback"]["retry_at"]
        S.intraday_sync(s)
        assert not S.sync_status(s)["sources"]["feedback"].get("retry_at")
    assert remote.calls == [(1, "garmin:1")] * 3


def test_tenant_boundaries_disconnect_and_provider_cooldown(env):
    engine, remote = env
    remote.rows = [run(1), run(2)]
    throttled = GarminConnectConnectionError("throttled")
    throttled.response = SimpleNamespace(status_code=429)
    remote.answers[1, "garmin:2"] = throttled
    remote.answers[2, "garmin:2"] = {"directWorkoutRpe": 80, "directWorkoutFeel": 50}
    with as_user(1), Session(engine) as s:
        remote.connected = False
        assert S.intraday_sync(s) == {"skipped": "garmin"}
        assert not remote.calls
        remote.connected = True
        assert S.intraday_sync(s)["new"] == 2
        assert remote.calls == [(1, "garmin:2")] and G.cooling_down()
        assert "self_evaluation" not in activity(s, 2).data
    with as_user(2), Session(engine) as s:
        assert S.intraday_sync(s)["new"] == 2
        assert len(remote.calls) == 1  # cooldown is server-wide
        G._cooldown["until"] = 0
        S.intraday_sync(s)
        assert activity(s, 2).data["self_evaluation"]["rpe"] == 8
    with as_user(1), Session(engine) as s:
        assert "self_evaluation" not in activity(s, 2).data


def test_summary_auth_failure_stops_pass_but_does_not_starve_backfill(env):
    engine, remote = env
    remote.rows = [run(2), run(1, -1)]
    remote.answers[1, "garmin:2"] = GarminConnectAuthenticationError("summary rejected")
    remote.answers[1, "garmin:1"] = {"directWorkoutRpe": 60, "directWorkoutFeel": 75}
    with as_user(1), Session(engine) as s:
        assert S.intraday_sync(s)["new"] == 2
        assert remote.calls == [(1, "garmin:2")]
        state = activity(s, 2).data[S.FEEDBACK_STATE]
        assert state["checks"] == 0 and state["failures"] == 1
        assert state["after"] == remote.now + S.FEEDBACK_RECHECK_S
        S.sync_garmin(s, days=0)
        assert remote.calls == [(1, "garmin:2"), (1, "garmin:1")]
        assert activity(s, 1).data["self_evaluation"]["rpe"] == 6
        for _ in range(4):
            remote.now += S.FEEDBACK_RECHECK_S
            S.intraday_sync(s)
        assert remote.calls.count((1, "garmin:2")) == 3


def test_overlapping_daily_and_intraday_share_the_import(env, monkeypatch):
    engine, remote = env
    remote.rows = [run(1)]
    started, release = Event(), Event()

    def summary(key):
        remote.calls.append(key)
        started.set()
        assert release.wait(5)
        return {"source": "garmin", "rpe": 7, "feeling": "strong"}

    def sync(intraday):
        with as_user(1), Session(engine) as s:
            return S.intraday_sync(s) if intraday else S.sync_garmin(s, days=0)

    monkeypatch.setattr(S.garmin, "fetch_self_evaluation", summary)
    with ThreadPoolExecutor(max_workers=2) as pool:
        light = pool.submit(sync, True)
        try:
            assert started.wait(5)
            daily = pool.submit(sync, False)
        finally:
            release.set()
        assert light.result(timeout=5)["new"] == 1
        assert daily.result(timeout=5)["activities"] == 1
    with as_user(1), Session(engine) as s:
        assert activity(s, 1).data["self_evaluation"]["rpe"] == 7
        assert "analysis" in activity(s, 1).data
    assert remote.calls == ["garmin:1"] and len(remote.notified) == 1


def test_review_uses_fresh_comparable_history_and_updates_cache(env):
    engine, _ = env
    monday = S._monday(dt.date.today())
    rows = [(-2, 3, "easy"), (-3, 4, "easy"), (-4, 4, "easy"), (-5, 4, "easy"), (-6, 10, "easy"),
            (-50, 1, "easy"), (-8, 2, "intervals"), (0, 9, "easy"), (0, 7, "intervals"), (0, None, None)]
    with as_user(1), Session(engine) as s:
        for aid, (offset, rpe, kind) in enumerate(rows):
            date = (monday + dt.timedelta(days=offset)).isoformat()
            feedback = {"source": "garmin", **({"rpe": rpe} if rpe is not None else {"feeling": "strong"})}
            act = S.upsert_activity(s, {"external_id": f"garmin:{aid}", "date": date, "self_evaluation": feedback})
            if kind:
                s.add(PlannedWorkout(date=date, activity_id=act.id, status="done", data={"type": kind, "sport": "running"}))
                s.commit()
        review = S.weekly_review(s, monday.isoformat(), ai=False)
        feedback = review["facts"]["self_evaluation"]
        assert feedback["responding_runs"] == 3 and "rpe" not in feedback["runs"][-1]
        trends = {x["workout_type"]: x for x in feedback["comparable_sessions"]}
        assert trends["easy"]["median_rpe"] == 9 and trends["easy"]["personal_median_rpe"] == 4
        assert trends["easy"]["prior_rated_runs"] == 5 and "personal_median_rpe" not in trends["intervals"]
        assert "9/10" in review["comment"] and "4/10" in review["comment"] and not review["ai"]
        assert AN.perceived_effort_note({"rpe": 9, "feeling": "strong"}, "easy")
        assert not AN.perceived_effort_note({"feeling": "very_weak"}, "easy")
        assert not AN.perceived_effort_note({"rpe": 9}, None)
        act = activity(s, 7)
        S.upsert_activity(s, {"external_id": act.external_id, "date": act.date, "self_evaluation": {"source": "garmin", "rpe": 8}})
        assert "8/10" in S.weekly_review(s, monday.isoformat(), ai=False)["comment"]


def test_weekly_review_uses_start_time_for_same_day_feedback(env):
    engine, remote = env
    remote.rows = [
        run(1, startTimeLocal=f"{day()} 18:00:00", directWorkoutRpe=80, directWorkoutFeel=75),
        run(2, startTimeLocal=f"{day()} 08:00:00", directWorkoutRpe=30, directWorkoutFeel=25),
    ]
    with as_user(1), Session(engine) as s:
        assert S.sync_garmin(s, days=0, full=True)["activities"] == 2
        assert activity(s, 1).id < activity(s, 2).id
        review = S.weekly_review(s, S._monday(dt.date.today()).isoformat(), ai=False)
        assert [r["rpe"] for r in review["facts"]["self_evaluation"]["runs"]] == [3, 8]
        assert "8/10" in review["comment"] and "feeling strong" in review["comment"]
