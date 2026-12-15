import datetime as dt
from concurrent.futures import ThreadPoolExecutor
from itertools import permutations
from threading import Barrier

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlmodel import Session, select

from app import db, main
from app import services as S
from app.db import Activity, ActivityStream, Plan, PlannedWorkout, User
from app.tenancy import as_user
from app.training import matching as M


def easy(meters=10000):
    return {"sport": "running", "title": "Easy run", "steps": [
        {"kind": "run", "duration_type": "distance", "duration_value": meters, "pace_fast": 300, "pace_slow": 300},
    ]}


def activity(meters, seconds=None, **extra):
    return {"distance_m": meters, "duration_s": seconds, **extra}


def intervals():
    return {"sport": "running", "title": "Intervals", "steps": [
        {"kind": "warmup", "duration_type": "distance", "duration_value": 2000},
        {"kind": "repeat", "repeat": 3, "steps": [
            {"kind": "run", "duration_type": "distance", "duration_value": 1500},
            {"kind": "recovery", "duration_type": "time", "duration_value": 90},
        ]},
        {"kind": "cooldown", "duration_type": "distance", "duration_value": 1500},
    ]}


def interval_run():
    laps = [{"step": 0, "distance_m": 2000}]
    laps += [{"step": 2, "distance_m": 1500}, {"step": 3, "duration_s": 90}] * 3
    laps += [{"step": 4, "distance_m": 1500}]
    distance, duration, _ = M.prescription(intervals())
    return activity(distance, duration, analysis={"laps": laps})


def test_labeled_fixtures_against_first_match():
    # Each batch is labeled in advance. The old matcher consumed each run in arrival
    # order and completed the first available same-day workout (then a late fallback).
    cases = [
        ([(1, activity(9900, 3000))], [(11, easy(), 0)], {(1, 11)}, False),
        ([(1, activity(2000, 600)), (2, activity(10000, 3000))], [(11, easy(), 0)], {(2, 11)}, False),
        ([(1, activity(9800, 3000)), (2, activity(10100, 3150))], [(11, easy(), 0)], set(), True),
        ([(1, activity(10000, 3000))], [(11, easy(), 0), (12, easy(10200), 0)], set(), True),
        ([(1, activity(4000, 1300))], [(11, easy(20000), 0)], set(), False),
        ([(1, interval_run())], [(11, easy(20000), 0), (12, intervals(), 1)], {(1, 12)}, False),
        ([(1, activity(None, None))], [(11, easy(), 0)], set(), False),
        ([(1, activity(None, 3000))], [(11, easy(), 0)], set(), True),
    ]
    old_correct = old_wrong = old_missed = reviewed = 0
    for runs, slots, expected, review in cases:
        # Compare a fixed arrival order with the former rule; verify the new decisions in every order.
        old_available = sorted(slots, key=lambda row: row[2])
        old = {(aid, old_available.pop(0)[0]) for aid, _ in runs if old_available}
        old_correct += len(old & expected)
        old_wrong += len(old - expected)
        old_missed += len(expected - old)
        for run_order in permutations(runs):
            for workout_order in permutations(slots):
                ranked = M.rank([M.compare(aid, wid, data, prescription, late)
                                 for aid, data in run_order for wid, prescription, late in workout_order])
                assert {(c.activity_id, c.workout_id) for rows in ranked.values() for c in rows if c.confidence == "high"} == expected
                assert any(c.confidence == "medium" for rows in ranked.values() for c in rows) is review
        reviewed += review
    assert (old_correct, old_wrong, old_missed, reviewed) == (1, 7, 2, 3)


def test_prescribed_dimension_and_verified_identity():
    timed = {"steps": [{"kind": "run", "duration_type": "time", "duration_value": 1800}]}
    assert M.compare(1, 1, activity(None, 1780), timed, 0).confidence == "high"
    assert M.compare(1, 1, activity(10000, None), easy(), 0).confidence == "high"
    short = M.compare(1, 1, activity(2000, 600), easy(), 0, verified_identity=True)
    assert short.confidence == "high" and short.reason == "identity"
    other = M.compare(2, 1, activity(3000, 600), easy(), 0, verified_identity=True)
    assert M.rank([short, other])[1][0].confidence == "medium"
    assert M.compare(1, 1, interval_run(), intervals(), 2).confidence == "high"
    assert M.compare(1, 1, activity(*M.prescription(intervals())[:2]), intervals(), 1).confidence == "medium"


@pytest.fixture
def database(tmp_path, monkeypatch):
    engine = db.create_engine(f"sqlite:///{tmp_path / 'matching.db'}")
    monkeypatch.setattr(db, "engine", engine)
    db.init_db()
    with Session(engine) as s:
        s.add_all([User(id=1, username="runner"), User(id=2, username="other")])
        s.commit()
    return engine


def day(offset=0):
    return (dt.date.today() + dt.timedelta(days=offset)).isoformat()


def add_run(s, key, meters=10000, when=None, **extra):
    return S.upsert_activity(s, {"external_id": key, "date": when or day(), "sport": "running", "name": key,
                                  **activity(meters, meters * 0.3, **extra)})


def add_workout(s, when=None, *, data=None, **extra):
    row = PlannedWorkout(date=when or day(), data=data or easy(), **extra)
    s.add(row)
    s.commit()
    return row


def confirm(s, aid, wid, when=None):
    review = S.activity_match_review(s, aid, dt.date.fromisoformat(when or day()))
    slot = next(c for c in review["candidates"] if c["id"] == wid)
    return S.change_activity_match(s, aid, "link", review["token"], wid, slot["token"])


def test_tie_grace_dismissal_and_repeat_refresh(database):
    with Session(database) as s:
        pw = add_workout(s, day(-2))
        a = add_run(s, "garmin:a", when=day(-2))
        b = add_run(s, "garmin:b", when=day(-2))
        S.assign_imported_runs(s, {day(-2)})
        assert pw.activity_id is None
        assert [r["workout_id"] for r in S.pending_match_reviews(s)] == [pw.id]
        started = pw.match_review_started_at
        S.assign_imported_runs(s, {day(-2)})
        assert pw.match_review_started_at == started
        for act in (a, b):
            assert S.activity_match_review(s, act.id)["candidates"][0]["match"]["reason"] == "competing"
        for act in (a, b):
            r = S.activity_match_review(s, act.id)
            assert S.change_activity_match(s, act.id, "keep", r["token"])["keep_unplanned"]
        assert not S.pending_match_reviews(s)
        a = add_run(s, "garmin:a", when=day(-2))
        S.assign_imported_runs(s, {day(-2)})
        assert S.activity_match_review(s, a.id)["candidates"] == [] and pw.activity_id is None
        review = S.activity_match_review(s, a.id)
        assert S.change_activity_match(s, a.id, "enable", review["token"])["candidates"]
        pw.match_review_started_at = (dt.datetime.now(dt.UTC) - dt.timedelta(hours=49)).isoformat()
        s.commit()
        assert not S.pending_match_reviews(s)
        S.auto_skip_missed(s)
        assert pw.status == "skipped"
        assert confirm(s, a.id, pw.id, day(-2))["linked"]["reopen_status"] == "skipped"


def test_correction_keeps_laps_notes_history_and_share_guard(database, monkeypatch):
    def no_provider(*_):
        pytest.fail("A correction must not call Garmin")

    monkeypatch.setattr(S.garmin, "fetch_laps", no_provider)
    monkeypatch.setattr(S.garmin, "upload_activity_image", no_provider)
    with Session(database) as s:
        S.update_settings(s, auto_share_garmin=True)
        a = add_run(s, "garmin:a", analysis={"laps": [{"i": 1, "distance_m": 1000, "duration_s": 300}]})
        change = {"original": easy(9000), "adjusted": easy(), "reason": "Readiness change"}
        orig = add_workout(s, status="modified", note="Personal note", automatic_change=change)
        target = add_workout(s, day(5), status="skipped")
        confirm(s, a.id, orig.id)
        assert a.workout_linked_once
        review = S.activity_match_review(s, a.id, dt.date.fromisoformat(day(5)))
        assert review["linked"]["reopen_status"] == "modified"
        slot = review["candidates"][0]
        with pytest.raises(S.MatchConflict):
            S.change_activity_match(s, a.id, "link", review["token"], target.id, "changed")
        assert orig.activity_id == a.id and target.activity_id is None
        moved = S.change_activity_match(s, a.id, "link", review["token"], target.id, slot["token"])
        assert S.change_activity_match(s, a.id, "link", review["token"], target.id, slot["token"]) == moved
        assert orig.status == "modified" and orig.note == "Personal note" and orig.automatic_change
        assert a.data["analysis"]["planned_id"] == target.id
        assert S.load_activity_analysis(s, a.id)["laps"][0]["distance_m"] == 1000
        unlinked = S.change_activity_match(s, a.id, "unlink", moved["token"])
        assert target.status == "skipped" and unlinked["keep_unplanned"]
        a = add_run(s, "garmin:a")
        assert a.workout_linked_once and a.keep_unplanned and a.data["analysis"]["planned_id"] is None
        assert a.data["analysis"]["laps"][0]["distance_m"] == 1000


def test_competing_writers_and_tenant_scope(database):
    with Session(database) as s:
        pw = add_workout(s)
        a, b = add_run(s, "file:a"), add_run(s, "file:b")
        ids = [a.id, b.id]
        wid = pw.id
    ready = Barrier(2)

    def link(aid):
        with as_user(1), Session(database) as s:
            review = S.activity_match_review(s, aid, dt.date.today())
            slot = review["candidates"][0]
            ready.wait(timeout=5)
            result = main.activity_match_change(aid, main.ActivityMatchIn(action="link", expected=review["token"],
                                                workout_id=wid, workout_token=slot["token"]), s)
            return 200 if isinstance(result, dict) else result.status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(link, ids)) == [200, 409]
    with as_user(2), Session(database) as s:
        own = add_run(s, "file:a")
        assert S.activity_match_review(s, own.id)["candidates"] == []
        with pytest.raises(S.ActivityNotFound):
            S.activity_match_review(s, ids[0])
        with pytest.raises(S.MatchConflict):
            S.change_activity_match(s, own.id, "link", S.activity_match_review(s, own.id)["token"], wid, "other")


def test_stale_skip_cannot_overwrite_confirmed_match(database):
    with Session(database, expire_on_commit=False) as editor, Session(database) as sync:
        pw = add_workout(editor)
        act = add_run(sync, "file:run")
        assert pw.status == "planned" and pw.activity_id is None  # The editor still has the old row.
        confirm(sync, act.id, pw.id)
        with pytest.raises(HTTPException) as exc:
            main.skip(pw.id, editor)
        assert exc.value.status_code == 409
        assert pw.status == "done" and pw.activity_id == act.id


def test_skip_before_confirmation_rejects_stale_workout_token(database):
    with Session(database) as s:
        pw = add_workout(s)
        act = add_run(s, "file:run")
        review = S.activity_match_review(s, act.id, dt.date.today())
        main.skip(pw.id, s)
        with pytest.raises(S.MatchConflict):
            S.change_activity_match(s, act.id, "link", review["token"], pw.id, review["candidates"][0]["token"])
        assert pw.status == "skipped" and pw.activity_id is None


def test_deleted_comparisons_do_not_feed_pace_insights(database):
    with Session(database) as s:
        S.get_athlete(s).vdot = 45
        prescription = easy()
        prescription["steps"][0]["zone"] = "threshold"
        lap = {"step": 0, "distance_m": 1000, "duration_s": 270, "pace": 270}
        slots = [add_workout(s, day(offset), data=prescription) for offset in (-8, -7)]
        runs = [add_run(s, f"garmin:{slot.id}", when=slot.date, analysis={"laps": [lap]}) for slot in slots]
        for slot, run in zip(slots, runs):
            confirm(s, run.id, slot.id, slot.date)
        assert S.pace_insights(s, apply=False)["pending"]["to"] == 45.5
        before = S.weekly_review(s, slots[0].date, ai=False)["facts"]["hechas"]
        S.delete_workout(s, slots[0].id)
        assert S.weekly_review(s, runs[0].date, ai=False)["facts"]["hechas"] == before - 1
        assert runs[0].data["analysis"]["planned_id"] is None
        # Simulate a cache stranded by a deletion performed with the previous code.
        s.delete(slots[1])
        s.commit()
        runs[1] = add_run(s, runs[1].external_id, when=runs[1].date)
        for run in runs:
            cached = run.data["analysis"]
            assert cached["planned_id"] is None and cached["verdict"] is None
            assert cached["laps"][0]["distance_m"] == 1000 and cached["laps"][0]["target"] is None
        assert S.pace_insights(s, apply=False)["pending"] is None


def test_skipped_workout_review_allows_manual_date_selection(database):
    with Session(database) as s:
        pw = add_workout(s, status="skipped")
        run = add_run(s, "file:run", when=day(7))
        far = add_run(s, "file:too-far", when=day(15))
        add_run(s, "file:ride", when=run.date).sport = "cycling"
        s.commit()
        review = main.workout_activity_match(pw.id, s=s)
        assert review["can_select"] and not review["candidates"]
        assert not main.workout_activity_match(pw.id, dt.date.fromisoformat(far.date), s)["candidates"]
        manual = main.workout_activity_match(pw.id, dt.date.fromisoformat(run.date), s)
        assert [row["id"] for row in manual["candidates"]] == [run.id]
        assert confirm(s, run.id, pw.id)["linked"]["reopen_status"] == "skipped"


def test_legacy_migration_preserves_duplicate_links_and_preview(database):
    with Session(database) as s:
        a = add_run(s, "file:legacy")
        ids = [add_workout(s, status="done", activity_id=a.id).id for _ in range(2)]
        aid = a.id
        for table, columns in {"activity": ["keep_unplanned"], "plannedworkout": ["activity_link_source",
                                "activity_link_previous_status", "match_review_started_at"]}.items():
            for column in columns:
                s.execute(text(f"ALTER TABLE {table} DROP COLUMN {column}"))
        s.commit()
    db.init_db()
    with Session(database) as s:
        assert [row.id for row in S._link_rows(s, aid)] == ids
        assert s.get(Activity, aid).workout_linked_once is True
        review = S.activity_match_review(s, aid)
        assert review["linked"]["legacy"] and review["linked"]["reopen_status"] == "planned"
        result = S.change_activity_match(s, aid, "unlink", review["token"])
        assert result["linked"]["id"] == ids[1]
        assert s.get(PlannedWorkout, ids[0]).status == "planned"


def test_retired_incompatible_and_manually_completed_slots(database):
    with Session(database) as s:
        retired = Plan(name="Old", goal="10k", active=False)
        s.add(retired)
        s.commit()
        add_workout(s, plan_id=retired.id)
        add_workout(s, status="done")
        add_workout(s, status="skipped")
        strength = add_workout(s)
        strength.data = {"sport": "strength", "title": "Strength"}
        s.commit()
        a = add_run(s, "file:easy")
        S.assign_imported_runs(s, {day()})
        assert S.activity_match_review(s, a.id)["candidates"] == []
        manual = S.activity_match_review(s, a.id, dt.date.today())
        assert [row["status"] for row in manual["candidates"]] == ["skipped"]


@pytest.mark.parametrize("reverse", [False, True])
def test_file_batches_match_best_recording_and_preserve_streams(database, monkeypatch, reverse):
    warmup = {"external_id": "file:warm", "date": day(), "sport": "running", **activity(2000, 600)}
    main_run = {"external_id": "file:main", "date": day(), "sport": "running", "_streams": {"t": [0, 3000]}, **activity(10000, 3000)}
    from app.integrations import history_import

    monkeypatch.setattr(history_import, "activities_from_upload", lambda _, value, __: iter([value.copy()]))
    batch = [("warmup.fit", warmup), ("main.fit", main_run)]
    with Session(database) as s:
        pw = add_workout(s)
        batch = batch[::-1] if reverse else batch
        assert S.import_history(s, batch)["imported"] == 2
        assert s.get(Activity, pw.activity_id).external_id == "file:main"
        assert s.exec(select(ActivityStream)).one().activity_id == pw.activity_id
        assert S.import_history(s, batch)["duplicates"] == 2
        assert s.get(Activity, pw.activity_id).external_id == "file:main"


@pytest.mark.parametrize("intraday", [False, True])
def test_first_garmin_sync_uses_laps_before_assigning_a_late_run(database, monkeypatch, intraday):
    recording = interval_run()
    raw_laps = [{"lapIndex": i, "wktStepIndex": lap["step"], "distance": lap.get("distance_m"),
                 "duration": lap.get("duration_s")} for i, lap in enumerate(recording.pop("analysis")["laps"], 1)]
    recording.update(external_id="garmin:intervals", date=day(), sport="running")
    calls = []

    def fetch_laps(key):
        calls.append(key)
        return raw_laps

    monkeypatch.setattr(S.garmin, "fetch_laps", fetch_laps)
    feedback = {"source": "garmin", "rpe": 7, "feeling": "strong"}
    monkeypatch.setattr(S.garmin, "fetch_self_evaluation", lambda _: feedback)
    monkeypatch.setattr(S.garmin, "fetch_all_activities", lambda: [recording])
    monkeypatch.setattr(S.garmin, "fetch_activities", lambda *_: [recording])
    monkeypatch.setattr(S.garmin, "status", lambda: {"connected": True})
    monkeypatch.setattr(S.garmin, "fetch_wellness", lambda d: {"date": d.isoformat()})
    monkeypatch.setattr(S.garmin, "fetch_profile_metrics", dict)
    monkeypatch.setattr(S.garmin, "fetch_personal_records", list)
    sync = S.intraday_sync if intraday else S.sync_garmin
    with Session(database) as s:
        late = add_workout(s, day(-1), data={**intervals(), "sport": "running"})
        sync(s)
        assert late.status == "done"
        analysis = S.load_activity_analysis(s, late.activity_id)
        assert analysis["planned_id"] == late.id and analysis["self_evaluation"] == feedback
        sync(s)
        assert calls == ["garmin:intervals"]
        assert S.load_activity_analysis(s, late.activity_id)["self_evaluation"] == feedback
