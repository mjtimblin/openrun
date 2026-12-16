import datetime as dt
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest
from garminconnect import GarminConnectAuthenticationError, GarminConnectNotFoundError, GarminConnectTooManyRequestsError
from pydantic import ValidationError
from sqlmodel import Session, select

from app import db, main
from app import services as S
from app.db import Activity, GarminWorkoutUpload, Plan, PlannedWorkout
from app.integrations import garmin as G
from app.integrations.garmin import GarminService
from app.tenancy import as_user


def day(offset=0):
    return (dt.date.today() + dt.timedelta(days=offset)).isoformat()


@pytest.fixture
def env(tmp_path, monkeypatch):
    engine = db.create_engine(f"sqlite:///{tmp_path / 'cleanup.db'}")
    monkeypatch.setattr(db, "engine", engine)
    monkeypatch.setattr(G, "_cooldown", {"until": 0.0})
    db.init_db()
    remote = SimpleNamespace(account="10", activities=[], deleted=[], scheduled=[], next_id=100)

    def upload(_):
        remote.next_id += 1
        return str(remote.next_id)

    for method, fake in {
        "status": lambda: {"connected": True},
        "workout_account_id": lambda: remote.account,
        "fetch_all_activities": lambda: remote.activities,
        "fetch_activities": lambda *_: remote.activities,
        "fetch_self_evaluation": lambda _: {},
        "fetch_wellness": lambda date: {"date": date.isoformat()},
        "fetch_profile_metrics": dict,
        "fetch_personal_records": list,
        "upload_workout": upload,
        "schedule_workout": lambda *args: remote.scheduled.append(args),
        "workout_is_scheduled": lambda *args: args in remote.scheduled,
        "delete_workout": remote.deleted.append,
    }.items():
        monkeypatch.setattr(S.garmin, method, fake)
    monkeypatch.setattr(S, "analyze_recent", lambda *_: 0)
    monkeypatch.setattr(S, "analyze_activity", lambda *_: None)
    monkeypatch.setattr(S, "notify", lambda *_: None)
    with Session(engine) as s:
        S.update_settings(s, auto_push=False, auto_adapt=False, auto_pace=False)
    return engine, remote


def workout(s, offset=0, *, sent=None, remote_id=None, account="10", status="planned", plan_id=None):
    pw = PlannedWorkout(date=day(offset), data={"title": "Easy run", "sport": "running", "steps": [], "distance_km": 8, "duration_min": 40},
                        status=status, week=0, garmin_workout_id=remote_id, plan_id=plan_id)
    s.add(pw)
    s.commit()
    if sent is not None:
        s.add(GarminWorkoutUpload(remote_id=remote_id, account_id=account, scheduled_date=day(sent), planned_workout_id=pw.id))
        s.commit()
    return pw


@pytest.mark.parametrize("sync", ["manual", "full", "daily", "intraday"])
def test_sync_matches_before_cleanup_and_preserves_activity(env, sync):
    engine, remote = env
    with Session(engine) as s:
        auto = workout(s, sent=0, remote_id="11")
        manual = workout(s, 4, sent=4, remote_id="12")
        main.mark_done(manual.id, s)
        remote.activities = [{"external_id": "garmin:123", "date": day(), "sport": "running", "distance_m": 8000, "duration_s": 2400}]
        old = workout(s, -9, remote_id="13", status="done")
        created_only = workout(s, remote_id=None, status="done")
        db._backfill_garmin_uploads()
        with pytest.MonkeyPatch.context() as mp:
            mp.setattr(S.garmin, "owns_workout", lambda wid, account: (wid, account) == ("13", "10"))
            if sync == "daily":
                log = S.daily_routine(s)
                result = next(step["result"] for step in log["steps"] if step["step"] == "sync")
                assert not any(step["step"] == "watch" for step in log["steps"])
            elif sync == "intraday":
                result = S.intraday_sync(s)
            else:
                result = S.sync_garmin(s, days=0, full=sync == "full")
        assert result["workout_cleanup"]["removed"] == 3
        assert remote.deleted == ["11", "12", "13"]  # legacy qualifies under both rules
        assert auto.activity_id == s.exec(select(Activity)).one().id
        assert all(pw.status == "done" and pw.garmin_workout_id is None for pw in (auto, manual, old, created_only))
        assert S.push_changed(s) == [] and remote.scheduled == []


def test_cutoff_uses_sent_date_and_respects_user_and_account(env, monkeypatch):
    engine, remote = env
    with as_user(2), Session(engine) as s:
        workout(s, -10, sent=-10, remote_id="21")
    with Session(engine) as s:
        cutoff = workout(s, 4, sent=-7, remote_id="22")
        recent = workout(s, -20, sent=-6, remote_id="23")
        workout(s, 5, sent=5, remote_id="24")
        workout(s, -8, sent=-8, remote_id="25", account="20")
        legacy = workout(s, 2, remote_id="26", status="done")
        db._backfill_garmin_uploads()
        monkeypatch.setattr(S.garmin, "owns_workout", lambda *_: False)
        result = S.intraday_sync(s)["workout_cleanup"]
        assert result["removed"] == result["unverified"] == 1
        assert remote.deleted == ["22"] and cutoff.garmin_workout_id is None
        assert recent.garmin_workout_id == "23" and legacy.garmin_workout_id == "26"
        S.update_settings(s, garmin_workout_retention_days=6)
        assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 1
        remote.account = "20"
        assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 1
        assert remote.deleted == ["22", "23", "25"]
    with as_user(2), Session(engine) as s:
        assert s.exec(select(GarminWorkoutUpload)).one().remote_id == "21"


def test_legacy_ownership_requires_exact_id_and_authenticated_profile(monkeypatch):
    service = GarminService(None)
    requested = []

    def get_workout(wid):
        requested.append(wid)
        if wid == "404":
            raise GarminConnectNotFoundError("missing")
        return {"workoutId": 101, "ownerId": 10}

    monkeypatch.setattr(service, "client", lambda: SimpleNamespace(profile_id=10, get_workout_by_id=get_workout))
    account = service.workout_account_id()
    assert service.owns_workout("101", account)
    assert not service.owns_workout("101", "20")
    assert not service.owns_workout("102", account)
    assert not service.owns_workout("404", account)
    assert requested == ["101", "101", "102", "404"]


def test_backfill_and_plan_replacement_preserve_original_date(env):
    engine, remote = env
    with Session(engine) as s:
        plan = Plan(name="Old plan", goal="base")
        s.add(plan)
        s.commit()
        pw = workout(s, -7, remote_id="31", plan_id=plan.id)
        db._backfill_garmin_uploads()
        pw.date = day(1)
        s.commit()
        db._backfill_garmin_uploads()
        assert s.exec(select(GarminWorkoutUpload)).one().scheduled_date == day(-7)
        S.create_plan(s, {"goal": "base", "vdot": 40})
        assert s.exec(select(GarminWorkoutUpload)).one().detached
        with pytest.MonkeyPatch.context() as mp:
            mp.setattr(S.garmin, "owns_workout", lambda wid, _: wid == "31")
            assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 1
        assert remote.deleted == ["31"]


def test_initial_watch_delivery_retries_current_prescription_after_concurrent_repace(env, monkeypatch):
    engine, remote = env

    def schedule_then_repace(*args):
        remote.scheduled.append(args)
        with Session(engine) as other:
            S.recalibrate_paces(other, 45, "manual")

    with Session(engine) as s:
        saved = S.save_custom_workout(s, day(3), "Easy run", "easy", [{"kind": "run", "duration_s": 1800, "zone": "easy"}])
        wid = saved["id"]
        with monkeypatch.context() as mp:
            mp.setattr(S.garmin, "schedule_workout", schedule_then_repace)
            assert not S.push_to_garmin(s, [wid])[0]["ok"]
        assert s.get(PlannedWorkout, wid).garmin_workout_id is None
        assert str(wid) in S.meta_get(s, "watch_pending")
        assert remote.deleted == ["101"]
        assert S.retry_watch_deliveries(s)[0]["garmin_workout_id"] == "102"
        assert s.get(PlannedWorkout, wid).garmin_workout_id == "102"
        assert not S.meta_get(s, "watch_pending")
        assert S.retry_watch_deliveries(s) == []
        assert remote.scheduled == [("101", day(3)), ("102", day(3))]


def test_partial_upload_and_failed_replacement_and_explicit_delete_retry(env, monkeypatch):
    engine, remote = env

    def offline(*_):
        raise OSError("offline")

    with Session(engine) as s:
        pw = workout(s, 4, sent=1, remote_id="old")
        with monkeypatch.context() as mp:
            mp.setattr(S.garmin, "schedule_workout", offline)
            assert not S.push_to_garmin(s, [pw.id])[0]["ok"]
        partial = s.exec(select(GarminWorkoutUpload).where(GarminWorkoutUpload.remote_id == "101")).one()
        assert partial.pending_delete and partial.scheduled_date is None
        assert pw.garmin_workout_id == "old"
        with monkeypatch.context() as mp:
            mp.setattr(S.garmin, "delete_workout", offline)
            assert S.push_to_garmin(s, [pw.id])[0]["ok"]
            assert pw.garmin_workout_id == "101" and remote.scheduled == [("101", day(4))]
            wid = pw.id
            S.delete_workout(s, wid)
            assert s.get(PlannedWorkout, wid) is None
            assert S.intraday_sync(s)["workout_cleanup"]["failed"] == 2
        assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 2
        assert remote.deleted == ["old", "101"]


def test_schedule_timeout_after_remote_commit_is_not_replayed(env, monkeypatch):
    engine, remote = env

    def schedule(wid, day):
        remote.scheduled.append((wid, day))
        raise TimeoutError("calendar write accepted, response lost")

    monkeypatch.setattr(S.garmin, "schedule_workout", schedule)
    with Session(engine) as s:
        pw = workout(s, 1)
        wid = pw.id
        assert not S.push_to_garmin(s, [wid])[0]["ok"]
    with Session(engine) as restarted:
        assert S.push_to_garmin(restarted, [wid], changed_only=True)[0]["ok"]
        assert restarted.get(PlannedWorkout, wid).garmin_workout_id == "101"
        assert not S.sync_status(restarted)["watch_pending"]
    assert remote.scheduled == [("101", day(1))] and remote.next_id == 101


@pytest.mark.parametrize("error, reason", [
    (GarminConnectTooManyRequestsError, "rate_limit"),
    (GarminConnectAuthenticationError, "reconnect_required"),
])
def test_cleanup_stops_on_auth_or_throttle_keeps_import_and_retries(env, monkeypatch, error, reason):
    engine, remote = env
    client = GarminService(None)
    attempts = []

    def delete(wid):
        attempts.append(wid)
        raise (error if len(attempts) == 1 else GarminConnectNotFoundError)("remote response")

    monkeypatch.setattr(client, "client", lambda: SimpleNamespace(delete_workout=delete))
    monkeypatch.setattr(S.garmin, "delete_workout", client.delete_workout)
    remote.activities = [{"external_id": "garmin:123", "date": day(), "distance_m": 8000, "duration_s": 2400}]
    with Session(engine) as s:
        workout(s, sent=0, remote_id="one")
        workout(s, -10, sent=-10, remote_id="two")
        result = S.sync_garmin(s, days=0)
        cleanup = result["workout_cleanup"]
        assert cleanup["stopped"] == reason and cleanup["failed"] == 1
        assert cleanup["failures"][0]["garmin_workout_id"] == "one" and attempts == ["one"]
        assert s.exec(select(Activity)).one().external_id == "garmin:123"
        assert S.sync_garmin(s, days=0)["workout_cleanup"]["removed"] == 2
        assert attempts == ["one", "one", "two"]


def test_overlapping_sync_and_replacement_preserve_new_upload(env, monkeypatch):
    engine, remote = env
    deleting, resume, replacing = Event(), Event(), Event()

    def delete(wid):
        remote.deleted.append(wid)
        deleting.set()
        assert resume.wait(5)

    def sync():
        with as_user(1), Session(engine) as s:
            return S.intraday_sync(s)

    def replace(wid):
        with as_user(1), Session(engine) as s:
            replacing.set()
            return S.push_to_garmin(s, [wid])

    monkeypatch.setattr(S.garmin, "delete_workout", delete)
    with Session(engine) as s:
        wid = workout(s, 4, sent=-7, remote_id="old").id
    with ThreadPoolExecutor(max_workers=3) as pool:
        sweep = pool.submit(sync)
        try:
            assert deleting.wait(5)
            replacement = pool.submit(replace, wid)
            assert replacing.wait(5)
            overlap = pool.submit(sync)
            assert not replacement.done() and not overlap.done()
        finally:
            resume.set()
        assert sweep.result(timeout=5)["workout_cleanup"]["removed"] == 1
        assert replacement.result(timeout=5)[0]["ok"]
        assert overlap.result(timeout=5)["workout_cleanup"]["removed"] == 0
    with Session(engine) as s:
        assert s.get(PlannedWorkout, wid).garmin_workout_id == "101"
    assert remote.deleted == ["old"]


def test_retention_settings_default_persistence_and_validation(env):
    engine, _ = env
    key = "garmin_workout_retention_days"
    with Session(engine) as s:
        assert main.settings_get(s)[key] == 7
        assert main.settings_put(main.SettingsIn(**{key: 12}), s)[key] == 12
        assert main.settings_put(main.SettingsIn(auto_push=True), s)[key] == 12
    with Session(engine) as s:
        assert main.settings_get(s)[key] == 12
    with as_user(2), Session(engine) as s:
        assert main.settings_get(s)[key] == 7
    for value in (0, -1, 1.5, 7.0, "7", True, None):
        with pytest.raises(ValidationError):
            main.SettingsIn(**{key: value})


def test_cleanup_tolerates_bad_legacy_id_date_and_retention(env):
    engine, remote = env
    with Session(engine) as s:
        invalid_id = workout(s, -9, sent=-9, remote_id="None", status="done")
        bad_date = workout(s, -9, sent=-9, remote_id="41")
        workout(s, -7, sent=-7, remote_id="42")
        row = s.exec(select(GarminWorkoutUpload).where(GarminWorkoutUpload.remote_id == "41")).one()
        row.scheduled_date = "unknown"
        s.commit()
        db._backfill_garmin_uploads()
        S.meta_set(s, "settings", {"garmin_workout_retention_days": "invalid"})
        result = S.sync_garmin(s, days=0)
        assert result["wellness_days"] == 1
        cleanup = result["workout_cleanup"]
        assert cleanup["removed"] == cleanup["failed"] == 1
        assert cleanup["failures"][0]["garmin_workout_id"] == "41"
        assert invalid_id.garmin_workout_id is None and invalid_id.status == "done"
        assert remote.deleted == ["42"]
        main.mark_done(bad_date.id, s)
        assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 1  # completion doesn't need a date


def test_unverified_legacy_id_is_rechecked_after_account_change_or_delay(env, monkeypatch):
    engine, remote = env
    probes = []

    def owns(wid, account):
        probes.append((wid, account))
        return False

    monkeypatch.setattr(S.garmin, "owns_workout", owns)
    today = dt.date.today()
    with Session(engine) as s:
        workout(s, -9, sent=-9, remote_id="51", account=None)
        S._cleanup_garmin_workouts(s, today)
    with Session(engine) as s:
        assert S._cleanup_garmin_workouts(s, today + dt.timedelta(days=1))["unverified"] == 1
        remote.account = "20"
        S._cleanup_garmin_workouts(s, today + dt.timedelta(days=1))
        S._cleanup_garmin_workouts(s, today + dt.timedelta(days=8))
    assert probes == [("51", "10"), ("51", "20"), ("51", "20")]
    assert remote.deleted == []


def test_explicit_delete_recovers_untracked_pointer_without_guessing_owner(env, monkeypatch):
    engine, remote = env
    monkeypatch.setattr(S.garmin, "owns_workout", lambda *_: False)
    with Session(engine) as s:
        wid = workout(s, remote_id="61").id
        S.delete_workout(s, wid)
        upload = s.exec(select(GarminWorkoutUpload)).one()
        assert upload.pending_delete and upload.detached and upload.account_id is None
        assert s.get(PlannedWorkout, wid) is None and remote.deleted == []
        remote.account = "20"
        monkeypatch.setattr(S.garmin, "owns_workout", lambda wid, account: (wid, account) == ("61", "20"))
        assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 1
        assert remote.deleted == ["61"]


def test_upload_without_profile_is_tracked_until_ownership_can_be_verified(env, monkeypatch):
    engine, remote = env
    with Session(engine) as s:
        pw = workout(s, 1)
        remote.account = None
        assert S.push_to_garmin(s, [pw.id])[0]["ok"]
        assert s.exec(select(GarminWorkoutUpload)).one().account_id is None
        main.mark_done(pw.id, s)
        assert S.intraday_sync(s)["workout_cleanup"]["stopped"] == "unverified_account"
        assert remote.deleted == []
        remote.account = "10"
        monkeypatch.setattr(S.garmin, "owns_workout", lambda wid, account: (wid, account) == ("101", "10"))
        assert S.intraday_sync(s)["workout_cleanup"]["removed"] == 1
        assert pw.garmin_workout_id is None and remote.deleted == ["101"]


def test_move_preserves_watch_reschedule_when_cleanup_is_already_deleting(env, monkeypatch):
    engine, remote = env
    deleting, snapshot_read, resume = Event(), Event(), Event()

    def delete(wid):
        remote.deleted.append(wid)
        deleting.set()
        assert resume.wait(5)

    class MoveSession(Session):
        def exec(self, *args, **kwargs):
            result = super().exec(*args, **kwargs)
            snapshot_read.set()
            return result

    def sync():
        with as_user(1), Session(engine) as s:
            return S.intraday_sync(s)

    def move(wid):
        with as_user(1), MoveSession(engine) as s:
            return S.move_workout(s, wid, day(2))

    monkeypatch.setattr(S.garmin, "delete_workout", delete)
    with Session(engine) as s:
        wid = workout(s, -9, sent=-9, remote_id="71").id
    with ThreadPoolExecutor(max_workers=2) as pool:
        sweep = pool.submit(sync)
        try:
            assert deleting.wait(5)
            moved = pool.submit(move, wid)
            assert snapshot_read.wait(5) and not moved.done()
        finally:
            resume.set()
        assert sweep.result(timeout=5)["workout_cleanup"]["removed"] == 1
        assert moved.result(timeout=5)["watch"] == {"ok": 1, "failed": 0}
    assert remote.deleted == ["71"] and remote.scheduled == [("101", day(2))]
