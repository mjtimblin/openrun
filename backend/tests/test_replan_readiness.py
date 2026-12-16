import datetime as dt
import os
import tempfile

os.environ.setdefault("OPENRUN_DB", os.path.join(tempfile.mkdtemp(), "auto.db"))
os.environ["OPENRUN_SCHEDULER"] = "0"

import pytest  # noqa: E402
from sqlmodel import Session, select  # noqa: E402

from app import auth  # noqa: E402
from app import services as S  # noqa: E402
from app.db import GarminWorkoutUpload, PlannedWorkout, User, engine, init_db  # noqa: E402
from app.tenancy import as_user  # noqa: E402
from app.training import load, replan  # noqa: E402

init_db()
TODAY = dt.date.today()


def day(n: int) -> str:
    return (TODAY + dt.timedelta(days=n)).isoformat()


def new_user(name: str, admin: bool = False) -> int:
    with Session(engine) as s:
        u = User(username=name, is_admin=admin)
        s.add(u)
        s.commit()
        return u.id


def run(title: str, date: str, typ: str = "easy", inten: str = "low", km: float = 8) -> PlannedWorkout:
    return PlannedWorkout(date=date, data={"title": title, "sport": "running", "type": typ, "intensity": inten,
                                           "distance_km": km, "steps": [], "date": date})


def test_readiness_score_combines_parts():
    rows = [{"date": (TODAY - dt.timedelta(days=30 - i)).isoformat(), "hrv_rmssd": 60 + (i % 3), "rest_hr": 48} for i in range(30)]
    good = load.readiness(rows + [{"date": TODAY.isoformat(), "sleep_score": 85, "feel": 4, "legs": 4}], TODAY, {"tsb": 2, "acwr": 1.0})
    assert good.status == "green" and good.score >= 65 and {c["key"] for c in good.components} == {"hrv", "rhr", "sleep", "load", "feel"}
    bad = load.readiness(rows + [{"date": TODAY.isoformat(), "rest_hr": 56, "sleep_score": 35, "feel": 2, "legs": 1}], TODAY, {"tsb": -28, "acwr": 1.6})
    assert bad.status in ("amber", "red") and bad.score < good.score
    sick = load.readiness(rows + [{"date": TODAY.isoformat(), "sick": True, "feel": 3}], TODAY)
    assert sick.status == "red"
    assert load.readiness([], TODAY).score is None  # no data, no made-up number


def test_slot_for_missed_key_session():
    missed = {"id": 1, "date": day(-1), "status": "planned", "data": {"sport": "running", "type": "intervals", "intensity": "high"}}
    up = [{"id": 2, "date": day(0), "status": "planned", "data": {"sport": "running", "type": "easy", "intensity": "low"}},
          {"id": 3, "date": day(1), "status": "planned", "data": {"sport": "running", "type": "threshold", "intensity": "moderate"}},
          {"id": 4, "date": day(3), "status": "planned", "data": {"sport": "running", "type": "easy", "intensity": "low"}}]
    sl = replan.slot_for(missed, up, TODAY)
    assert sl["date"] == day(3) and sl["replaces"]["id"] == 4  # today is next to tomorrow's threshold
    assert replan.vdot_factor(4) == 1.0 and 0.92 < replan.vdot_factor(28) < 0.94
    p = replan.break_protocol(6, "illness")
    assert p["easy_days"] == 6 and p["notes"]


def test_illness_only_checkin_and_stale_sleep():
    result = load.readiness([{"date": day(-4), "sleep_score": 20}, {"date": day(0), "sick": True}], TODAY)
    assert result.status == "red" and result.score is None
    assert result.confidence == "limited"
    assert all(component["key"] != "sleep" for component in result.components)


def test_readiness_confidence_is_independent_of_score_and_requires_current_evidence():
    baseline = [{"date": day(-i), "rest_hr": 50} for i in range(1, 15)]
    limited = load.readiness([{"date": day(-1), "sleep_score": 75}], TODAY)
    moderate = load.readiness([{"date": day(-1), "sleep_score": 75, "sleep_hours": 8},
                               {"date": day(0), "feel": 3, "legs": 5}], TODAY)
    high = load.readiness(baseline + [{"date": day(0), "sleep_score": 72, "rest_hr": 50}], TODAY,
                          {"tsb": 0, "acwr": 1, "date": day(0)})
    assert (limited.confidence, moderate.confidence, high.confidence) == ("limited", "moderate", "high")
    assert limited.score == high.score == 75
    assert load.readiness([{"date": day(-1), "feel": 5}, {"date": day(1), "sleep_score": 90}], TODAY).score is None
    assert load.readiness([], TODAY, {"tsb": 0}).score is None
    assert not S._auto_readiness_supported({"status": "red", "confidence": "moderate", "as_of": day(0), "illness": False},
                                           {"type": "threshold"}, {"type": "easy"}, day(0))


def test_replan_apply_and_break(monkeypatch):
    monkeypatch.setattr(S, "push_to_garmin", lambda s, ids: [{"id": i, "ok": True} for i in ids])
    uid = new_user("replan")
    with as_user(uid), Session(engine) as s:
        S.update_athlete(s, vdot=45.0)
        miss = run("Series 6×800", day(-1), "intervals", "high")
        easy_lost = run("Rodaje", day(-3))
        tgt = run("Rodaje suave", day(2))
        for w in (miss, easy_lost, tgt, run("Tempo", day(0), "threshold", "moderate")):
            s.add(w)
        s.commit()
        chk = S.replan_check(s)
        m = {x["title"]: x for x in chk["missed"]}
        assert m["Series 6×800"]["slot"]["date"] == day(2) and not m["Rodaje"]["key"]
        r = S.replan_apply(s, miss.id, True)
        s.refresh(miss)
        s.refresh(tgt)
        assert miss.date == day(2) and tgt.status == "skipped" and "moves to" in r["message"]
        assert [x["title"] for x in S.auto_skip_missed(s)] == []
        s.refresh(easy_lost)
        assert easy_lost.status == "skipped"
        # A plausible late run without repeat evidence asks for confirmation.
        late = run("Umbral", day(-2), "threshold", "moderate")
        s.add(late)
        s.commit()
        act = S.upsert_activity(s, {"external_id": "file:late", "date": day(-1), "sport": "running", "distance_m": 9000, "duration_s": 2700})
        S.assign_imported_runs(s, {day(-1)})
        review = S.activity_match_review(s, act.id)
        candidate = next(c for c in review["candidates"] if c["id"] == late.id)
        assert late.status == "planned"
        S.change_activity_match(s, act.id, "link", review["token"], late.id, candidate["token"])
        s.refresh(late)
        assert late.status == "done"
        # 10 days ill: past sessions closed, paces eased, next days easy
        s.add(run("Series", day(-2), "intervals", "high"))
        q = run("Cuestas", day(1), "hills", "high")
        s.add(q)
        s.commit()
        b = S.report_break(s, 10, "illness")
        s.refresh(q)
        assert b["vdot"] < 45 and q.data["intensity"] == "low" and q.status == "modified" and "illness" in q.note


def test_ai_daily_limit():
    uid = new_user("quota")
    admin = new_user("quota-admin", admin=True)
    with as_user(uid), Session(engine) as s:
        with Session(engine) as s2:
            u = s2.get(User, uid)
            u.ai_daily_limit = 2
            s2.add(u)
            s2.commit()
        assert S.ai_allowed(s) and S.ai_allowed(s, "readiness") and not S.ai_allowed(s)
        assert S.ai_usage(s)["count"] == 2 and "limit of 2" in S.ai_limit_message(s)
    with as_user(admin), Session(engine) as s:
        assert S.ai_usage(s)["limit"] is None and all(S.ai_allowed(s) for _ in range(5))


def test_readiness_view_proposal(monkeypatch):
    monkeypatch.setattr(S, "push_to_garmin", lambda s, ids: [{"id": i, "ok": True} for i in ids])
    from app.ai import coach
    monkeypatch.setattr(coach, "complete", lambda *a, **k: "Hoy mejor suave.")
    uid = new_user("ready")
    with as_user(uid), Session(engine) as s:
        S.update_athlete(s, vdot=45.0)
        w = run("Series 5×1000", TODAY.isoformat(), "intervals", "high")
        w.data["steps"] = [{"kind": "repeat", "repeat": 5, "steps": [{"kind": "run", "duration_type": "distance", "duration_value": 1000}]}]
        s.add(w)
        s.commit()
        v = S.save_checkin(s, 1, 1, sick=True)
        assert v["readiness"]["status"] == "red" and v["proposal"]["from"] == "Series 5×1000"
        assert S.readiness_view(s, explain=True)["explanation"] == "Hoy mejor suave."
        v = S.apply_readiness(s, True)
        s.refresh(w)
        assert w.status == "modified" and v["proposal"] is None


@pytest.mark.parametrize("completed", [False, True])
def test_undo_automatic_adjustment(monkeypatch, completed):
    uid = new_user(f"automatic-history-{completed}")
    other_uid = new_user(f"automatic-history-other-{completed}")
    monkeypatch.setattr(S.garmin, "workout_account_id", lambda: "test-account")
    monkeypatch.setattr(S.garmin, "upload_workout", lambda _: "123")
    monkeypatch.setattr(S.garmin, "schedule_workout", lambda *_: None)
    with as_user(uid), Session(engine) as s:
        workout = run("Tempo", day(0), "threshold", "moderate")
        workout.data = {**workout.data, "duration_min": 40, "steps": [
            {"kind": "run", "duration_type": "time", "duration_value": 2400, "zone": "threshold",
             "pace_fast": 270, "pace_slow": 280},
        ]}
        workout.note = "Original note"
        original = workout.data.copy()
        s.add(workout)
        s.commit()
        wid = workout.id
        assert S.workout_change_history(s, wid) is None

        S.save_checkin(s, 1, 1, sick=True)
        assert S.adapt_today(s, automatic=True)["changes"][0]["id"] == wid
        assert S.push_to_garmin(s, [wid])[0]["ok"]
        history = S.workout_change_history(s, wid)
        assert history["original"]["title"] == "Tempo" and history["adjusted"]["title"] != "Tempo"
        assert history["reason"] and history["changed_at"] and history["sent_at"] and history["can_restore"]
        assert history["status"] == "modified" and not history["activity_id"]

        aid = None
        status = "modified"
        if completed:
            status = "done"
            meters, seconds, _ = S.matching.prescription(workout.data)
            act = S.upsert_activity(s, {"external_id": "garmin:history", "date": day(0), "sport": "running",
                                       "name": "Morning Run", "distance_m": meters, "duration_s": seconds})
            S.assign_imported_runs(s, {day(0)})
            aid = act.id
            history = S.workout_change_history(s, wid)
            assert history["activity_id"] == aid and history["activity"]["name"] == "Morning Run"
            assert history["status"] == "done" and history["linked_at"] and history["can_restore"]
            S.analyze_activity(s, act, [{"lapIndex": 1, "wktStepIndex": 1, "distance": 8500, "duration": 2400}])
            adjusted_key = act.data["analysis"]["comparison_key"]
            with pytest.raises(ValueError):
                S.restore_workout_change(s, wid, None, "modified")

        for name in ("upload_workout", "schedule_workout", "delete_workout", "fetch_laps"):
            monkeypatch.setattr(S.garmin, name, lambda *_: pytest.fail("Restoration must work offline"))
        restored = S.restore_workout_change(s, wid, aid, status)
        assert restored["id"] == wid and restored["automatic_change_status"] == "restored"
        assert restored["activity_id"] == aid and restored["status"] == ("done" if completed else "planned")
        assert workout.note == "Original note" and workout.data == original and not restored["garmin_workout_id"]
        assert s.exec(select(GarminWorkoutUpload)).one().pending_delete
        if completed:
            assert act.data["distance_m"] == meters
            assert act.data["analysis"]["comparison_key"] != adjusted_key
            comparison = S.load_activity_analysis(s, aid)
            assert comparison["planned_title"] == "Tempo" and comparison["planned_id"] == wid
            assert comparison["laps"][0]["distance_m"] == 8500
        assert not S.adapt_today(s, automatic=True)["changes"]
        history = S.workout_change_history(s, wid)
        assert history["restored_at"] and history["original_current"] and not history["can_restore"]
        assert S.restore_workout_change(s, wid, aid, status) == restored
        if not completed:
            assert S.readiness_view(s)["proposal"]["workout_id"] == wid
            assert S.apply_readiness(s, True)["workout"]["status"] == "modified"
            assert S.workout_change_history(s, wid)["restored_at"]

    with as_user(other_uid), Session(engine) as s:
        assert S.workout_change_history(s, wid) is None
        assert S.restore_workout_change(s, wid, aid, status) is None


def test_restore_preserves_later_workout_edits():
    with as_user(new_user("automatic-history-edited")), Session(engine) as s:
        workout = run("Tempo", day(0), "threshold", "moderate")
        s.add(workout)
        s.commit()
        S.save_checkin(s, 1, 1, sick=True)
        S.adapt_today(s, automatic=True)
        workout.data = {**workout.data, "title": "Edited workout"}
        s.commit()
        assert not S.workout_change_history(s, workout.id)["can_restore"]
        with pytest.raises(ValueError):
            S.restore_workout_change(s, workout.id, None, "modified")
        assert workout.data["title"] == "Edited workout"


def test_restore_rechecks_concurrent_coach_edit(monkeypatch):
    with as_user(new_user("automatic-history-concurrent")), Session(engine) as s:
        workout = run("Tempo", day(0), "threshold", "moderate")
        s.add(workout)
        s.commit()
        wid = workout.id
        S.save_checkin(s, 1, 1, sick=True)
        S.adapt_today(s, automatic=True)

        def get_with_concurrent_edit(*args, **kwargs):
            current = original_get(*args, **kwargs)
            if args == (PlannedWorkout, wid):
                monkeypatch.setattr(s, "get", original_get)
                with Session(engine) as editor:
                    S.save_custom_workout(editor, day(0), "Coach edit", "easy", [
                        {"kind": "run", "duration_type": "time", "duration_value": 1200, "zone": "easy"},
                    ], replace_id=wid)
            return current

        original_get = s.get
        monkeypatch.setattr(s, "get", get_with_concurrent_edit)
        with pytest.raises(ValueError):
            S.restore_workout_change(s, wid, None, "modified")
        assert s.get(PlannedWorkout, wid).data["title"] == "Coach edit"
        assert not S.workout_change_history(s, wid)["restored_at"]


@pytest.mark.parametrize("target_status", ["skipped", "planned"])
def test_restore_http_preserves_skipped_or_unmarked_status(target_status):
    from fastapi.testclient import TestClient

    from app.main import app

    uid = new_user(f"automatic-history-{target_status}")
    with as_user(uid), Session(engine) as s:
        user = s.get(User, uid)
        user.password_hash = auth.hash_password("isolated-test-password")
        workout = run("Tempo", day(0), "threshold", "moderate")
        s.add(workout)
        s.commit()
        wid = workout.id
        token = auth.make_session(user)
        S.save_checkin(s, 1, 1, sick=True)
        S.adapt_today(s, automatic=True)
    client = TestClient(app, cookies={auth.COOKIE: token})
    workout_url = f"/api/workouts/{wid}"
    history_url = f"{workout_url}/change-history"
    if target_status == "planned":
        assert client.post(f"{workout_url}/done").json()["status"] == "done"
    before = client.get(history_url).json()
    action = "skip" if target_status == "skipped" else "done"
    assert client.post(f"{workout_url}/{action}").json()["status"] == target_status
    assert client.post(f"{history_url}/restore", json={"status": before["status"], "activity_id": None}).status_code == 409
    assert client.get(history_url).json()["can_restore"]
    response = client.post(f"{history_url}/restore", json={"status": target_status, "activity_id": None})
    assert response.status_code == 200
    assert response.json()["status"] == target_status and response.json()["title"] == "Tempo"
    assert response.json()["activity_id"] is None


def test_deep_health_reports_stalled_scheduler(monkeypatch):
    from fastapi.testclient import TestClient

    from app import main, scheduler
    c = TestClient(main.app)
    assert c.get("/api/health").json() == {"ok": True}
    monkeypatch.setitem(scheduler.STATE, "running", True)
    monkeypatch.setitem(scheduler.STATE, "interval_s", 60)
    monkeypatch.setitem(scheduler.STATE, "last_tick", dt.datetime.now().isoformat())
    assert c.get("/api/health?deep=1").status_code == 200
    monkeypatch.setitem(scheduler.STATE, "last_tick", (dt.datetime.now() - dt.timedelta(hours=1)).isoformat())
    r = c.get("/api/health?deep=1")
    assert r.status_code == 503 and "scheduler" in r.json()["problems"][0]
