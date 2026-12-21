import pytest
from sqlmodel import Session, SQLModel, create_engine

from app.db import PlannedWorkout
from app.strength import Command, Exercise, apply, convert, expand, migrate, nominal, options, resolve, workspace
from app.strength_guidance import prompt, respond
from app.strength_progress import outcome, proposal, report, volume
from app.tenancy import as_user
from app.units import LB_KG


def post(s, action, payload):
    d = workspace(s)
    cmd = Command(action=action, payload=payload, revision=d["revision"], contract_revision=d["contract_revision"])
    cmd.approval = workspace(s, cmd)["approval"]
    return workspace(s, cmd)


def test_aliases():
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        for key, w in [("a", 0), ("b", 85)]:
            d = post(s, "exercise", dict(id=key, name=key, mapping="SQUAT:BARBELL_BACK_SQUAT", loads={"shared": {"weight": w}}))
        assert [resolve(x)["weight"] for x in d["exercises"].values()] == [0, 85]
        with as_user(2):
            assert not workspace(s)["exercises"]


def test_context():
    ex = Exercise(id="a", name="Press", loading="side", specific=True, loads={"B": {"weight": 160}}).model_dump()
    assert resolve(ex, "B", {"A": {"weight": 220}})["weight"] == 160
    assert resolve(ex, "C")["weight"] is None
    assert nominal(ex, {"weight": 100}, 40) == {"added": 200, "nominal": 240}
    assert nominal(ex, {"weight": 102.5}, 40)["nominal"] == 245
    assert options(22.5, {"increment": 5}) == [20, 25]
    assert nominal(ex | {"loading": "each"}, {"weight": 20})["nominal"] == 40
    curl = {"weight": 25, "right": 25, "reps": 8, "right_reps": 10}
    assert convert(convert(curl, 1 / LB_KG), LB_KG) == curl
    assert nominal(ex | {"loading": "stack", "independent": True}, curl)["nominal"] == 50


DAY = "2026-12-18"


def sample():
    d = dict(gyms={}, exercises={}, templates={}, plans={}, sessions={}, archived={})
    apply(d, "exercise", dict(id="x", name="Squat", loads={"shared": {"weight": 85}}), DAY)
    apply(
        d,
        "template",
        dict(
            id="t", name="A", groups=[dict(id="g", kind="straight", slots=[dict(id="a", exercise="x", sets=[dict(id=str(i), target="10") for i in range(3)])])]
        ),
        DAY,
    )
    apply(d, "once", dict(id="o", template="t", date=DAY), DAY)
    return d


def test_calendar():
    d = sample()
    for key in ["p", "q"]:
        apply(d, "plan", dict(id=key, name=key, schedules=[dict(id="r", anchor=DAY, end="2026-12-26", template="t", every=4)]), DAY)
    expand(d, DAY)
    assert len(d["sessions"]) == 7
    apply(d, "override", dict(id="o", step="a:x:0:0", values={"target": "8+"}), DAY)
    t = d["templates"]["t"]
    t["groups"][0]["slots"][0]["sets"][0]["target"] = "8-12"
    apply(d, "template", t, DAY)
    assert [o["steps"][0]["target"] for o in d["sessions"].values()] == ["8+"] + ["8-12"] * 6
    apply(d, "move", dict(id="p:r:" + DAY, date="2026-12-19", future=True, rule="shift"), DAY)
    assert sorted(o["date"] for o in d["sessions"].values() if o["plan"] == "p" and o["status"] == "planned") == ["2026-12-19", "2026-12-23"]
    apply(d, "delete", {"id": "q"}, DAY)
    assert 'q' not in d['plans']
    assert all(o['status'] == 'deleted' for o in d['sessions'].values() if o['plan'] == 'q')
    with pytest.raises(ValueError):
        apply(d, 'plan', dict(id='q', name='Recreated', schedules=[]), DAY)


def test_delete_is_final_even_for_existing_archives():
    from app import services

    engine = create_engine('sqlite://')
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        data = sample()
        data.update(migrated=True, revision=1, archived={'x': True})
        row = services._lock_meta(s, 'strength')
        row.value = data
        s.add(row)
        s.commit()
        d = workspace(s)
        assert not d['exercises'] and not d['sessions'] and 'archived' not in d
        assert not d['templates']['t']['groups']
        for action in ('restore', 'archive', 'exercise'):
            with pytest.raises((ValueError, KeyError)):
                post(s, action, dict(id='x', name='Squat'))
        post(s, 'delete', dict(id='t'))
        assert not workspace(s)['templates']


def test_migration():
    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        for day in ["2025-12-18", DAY]:
            s.add(PlannedWorkout(date=day, data={"title": "A", "sport": "strength", "exercises": [{"name": "Unknown", "sets": 2, "reps": "8"}]}))
        s.commit()
        d = sample()
        for _ in range(2):
            migrate(s, d, DAY)
            expand(d, DAY)
        assert len(d["sessions"]) == 2
        assert d["sessions"]["legacy_2"]["steps"][0]["weight"] is None
        assert s.get(PlannedWorkout, 2).status == "migrated"
        assert s.get(PlannedWorkout, 1).status == "planned"
        assert s.get(PlannedWorkout, 1).data["exercises"][0]["reps"] == "8"


def complete(d, key="o", reps=(10, 8, 7)):
    apply(d, "start", dict(id=key, at=1, template="t"), DAY)
    o = d["sessions"][key]
    assert not o["actual"]
    events = [dict(token=str(i), step=x["id"], actual=dict(exercise="x", reps=n, weight=x["weight"])) for i, (x, n) in enumerate(zip(o["steps"], reps))]
    for _ in range(2):
        apply(d, "record", dict(id=key, events=events), DAY)
    apply(d, "finish", dict(id=key, at=10, events=[]), DAY)
    assert len(o["actual"]) == len(reps) and not o["audit"]
    return o


def test_execution():
    d = sample()
    o = complete(d)
    assert o["status"] == "done" and o["steps"][1]["target"] == "10"
    d["exercises"]["x"]["loads"]["shared"]["weight"] = 90
    for mode, w, target in [("current", 90, "10"), ("original", 85, "10"), ("actual", 85, "8")]:
        apply(d, "start", dict(id=mode, source="o", mode=mode, at=10), DAY)
        x = d["sessions"][mode]["steps"][1]
        assert (x["weight"], x["target"]) == (w, target)
    assert complete(d, "short", (10,))["status"] == "early"
    apply(d, "start", dict(id="empty", name="Free", at=10), DAY)
    apply(d, "record", dict(id="empty", events=[dict(token="a", step="a", add="x", actual=dict(exercise="x", reps=0))]), DAY)
    assert d["sessions"]["empty"]["actual"]["a"]["reps"] == 0


def test_warmup_and_repeat_edits():
    d = sample()
    o = complete(d)
    apply(d, "start", dict(id="new", source="o", mode="original", at=11, edits={"a:x:0:0": dict(weight=95, target="5")}), DAY)
    assert d["sessions"]["new"]["steps"][0]["nominal"] == 95 and o["steps"][0]["weight"] == 85
    apply(d, "exercise", d["exercises"]["x"] | dict(warmups=[dict(percent=50, reps=6, rest=30)]), DAY)
    apply(d, "once", dict(id="w", template="t", date=DAY), DAY)
    w = d["sessions"]["w"]
    key = w["steps"][0]["id"]
    for values in [dict(target="8"), dict(loads={"shared": dict(weight=40)})]:
        apply(d, "override", dict(id="w", step=key, values=values), DAY)
    assert w["steps"][0]["target"] == "8" and w["steps"][0]["nominal"] == 40
    apply(d, "override", dict(id="w", step=key, omit=True), DAY)
    assert len(w["steps"]) == 3
    apply(d, "override", dict(id="w", step=key), DAY)
    assert w["steps"][0]["weight"] == 42.5


def test_watch(monkeypatch):
    from unittest.mock import Mock

    from app import strength_watch as watch

    d = sample()
    assert next(watch.batches(d, DAY))["blocks"] == ["mapping"]
    d["exercises"]["x"]["mapping"] = "SQUAT:BARBELL_BACK_SQUAT"
    expand(d, DAY)
    b = next(watch.batches(d, DAY))
    assert not b["eligible"] and len(b["steps"]) == 3
    assert len(b["payload"]["workoutSegments"][0]["workoutSteps"]) == 6
    device = Mock()
    device.client().upload_strength_workout.return_value = {"workoutId": 1}
    monkeypatch.setattr(watch, "VERIFIED", True)
    for _ in range(2):
        watch.reconcile(d, DAY, "account", device, lambda: None)
    assert device.client().upload_strength_workout.call_count == 1
    d["sessions"]["o"]["date"] = "2026-12-19"
    device.client().upload_strength_workout.side_effect = TimeoutError()
    for _ in range(2):
        watch.reconcile(d, DAY, "account", device, lambda: None)
    device.delete_workout.assert_called_once_with("1")
    assert device.client().upload_strength_workout.call_count == 2


def test_manual_delivery_only_reconciles_selected_workout(monkeypatch):
    from unittest.mock import Mock

    from app import strength_watch as watch

    monkeypatch.setattr(watch, 'VERIFIED', True)
    d = sample()
    d['exercises']['x']['mapping'] = 'SQUAT:BARBELL_BACK_SQUAT'
    apply(d, 'once', dict(id='other', template='t', date=DAY), DAY)
    device = Mock()
    device.client().upload_strength_workout.return_value = {'workoutId': 1}
    watch.reconcile(d, DAY, 'account', device, lambda: None, revision=next(watch.batches(d, DAY))['revision'])
    device.client().upload_strength_workout.assert_called_once()
    d['sessions']['o']['excluded'] = True
    device.client().upload_strength_workout.return_value = {'workoutId': 2}
    watch.reconcile(d, DAY, 'account', device, lambda: None, revision=next(watch.batches(d, DAY))['revision'])
    device.delete_workout.assert_not_called()
    assert device.client().upload_strength_workout.call_count == 2


def test_import():
    from app import strength_watch as watch

    d = sample()
    o = complete(d)
    for _ in range(2):
        watch.observe(
            d,
            "account",
            dict(date=DAY, avg_hr=145, external_id="garmin:1"),
            {"exerciseSets": [dict(setType="ACTIVE", weight=80000, weightUnit="g", repetitionCount=8)]},
        )
    key = next(iter(d["imports"]))
    assert len(d["imports"][key]["versions"]) == 1
    sid = o["steps"][0]["id"]
    link = dict(index="0", step=sid)
    for prefer in [False, True, True]:
        apply(d, "review", dict(id=key, destination="o", links=[link | dict(prefer_device=prefer)]), DAY)
        assert o["actual"][sid]["weight"] == (80 if prefer else 85)
    assert o["avg_hr"] == 145 and len(o["actual"]) == 3 and o["steps"][0]["weight"] == 85


def test_watch_revision_and_unmatched_sets(monkeypatch):
    from copy import deepcopy

    from app import strength_watch as watch
    from app.strength import match_import

    d = sample()
    monkeypatch.setattr(watch, "VERIFIED", True)
    d["exercises"]["x"]["mapping"] = "SQUAT:BARBELL_BACK_SQUAT"
    expand(d, DAY)
    batch = next(watch.batches(d, DAY))
    o = d["sessions"]["o"]
    d["deliveries"] = {"account": {"revision": batch | dict(remote="7", sent=[deepcopy(o)])}}
    d["exercises"]["x"]["loads"]["shared"]["weight"] = 90
    expand(d, DAY)
    assert o["steps"][0]["weight"] == 90
    raw = dict(
        workoutId=7,
        exerciseSets=[dict(setType="ACTIVE", category="SQUAT", exercise="BARBELL_BACK_SQUAT", workoutStepOrder=1, repetitionCount=8), dict(setType="ACTIVE")],
    )
    for _ in range(2):
        entry = watch.observe(d, "account", dict(date=DAY, external_id="garmin:7"), raw)
        match_import(d, entry, next(iter(d["imports"])), DAY)
    assert o["steps"][0]["weight"] == 85 and o["status"] == "early"
    assert len(o["actual"]) == 1 and len(entry["links"]) == 1
    assert not watch.observe(d, "different", dict(date=DAY, external_id="garmin:7"), raw).get("matches")


def test_replace_deleted_exercise():
    d = sample()
    old = complete(d)
    apply(d, "once", dict(id="next", template="t", date=DAY), DAY)
    apply(d, "exercise", dict(id="y", name="Leg press"), DAY)
    apply(d, "delete", dict(id="x", replacement="y"), DAY)
    assert not old['steps'] and not old['work'] and not report(d, DAY)['rows']
    assert d["sessions"]["next"]["steps"][0]["weight"] is None
    assert d["sessions"]["next"]["steps"][0]["exercise"] == "y"


def test_progression_replay():
    d = sample()
    ex = d["exercises"]["x"]
    ex.update(strategy="weight")
    ex["progression"]["increment"] = 5
    expand(d, DAY)
    first = complete(d, reps=(10,) * 3)
    complete(d, "second", (10,) * 3)
    item = report(d, DAY)["suggestions"][0]
    assert item["wins"] == 2 and item["change"]["saved"] == {"weight": 90}
    apply(d, "decision", dict(id=item["id"], choice="accept"), DAY)
    for i in range(1, 6):
        complete(d, "fail" + str(i))
        item = report(d, DAY)["suggestions"][0]
        assert item["kind"] == ("repeat" if i < 3 else "review" if i < 5 else "deload")
    for n in (8, 10):
        apply(d, "record", dict(id="o", events=[dict(token="edit" + str(n), step=first["steps"][0]["id"], actual=dict(exercise="x", reps=n, weight=85))]), DAY)
        assert report(d, DAY)["rows"][0]["volume"] == 85 * n
        assert ex["loads"]["shared"]["weight"] == 90
    apply(d, "decision", dict(id=item["id"], choice="accept"), DAY)
    assert not report(d, DAY)["suggestions"] and ex["loads"]["shared"]["weight"] == 81


def test_effort_and_strategies():
    d = sample()
    o = complete(d)
    assert not report(d, DAY)["suggestions"]
    x = o["steps"][0] | {"rir": 2}
    a = o["actual"][x["id"]]
    assert outcome(x, a) == "success"
    assert outcome(x, a | dict(rir=1)) == "effort"
    assert outcome(x, a | dict(reps=8, limited=True, rir=2)) == "effort"
    assert outcome(x | dict(target="8+"), a) == "success"
    assert outcome(x | dict(target="8-12"), a) == "range"
    assert outcome(x | dict(right_target="10"), a | dict(right_reps=8)) == "miss"
    assert volume(x | dict(details=x["details"] | dict(independent=True)), a | dict(right_reps=8, right=25)) == 1050
    slot = d["templates"]["t"]["groups"][0]["slots"][0]
    ex = d["exercises"]["x"]
    ex["progression"]["increment"] = 5
    for strategy, target, expected in [("duration", "30s", "31s"), ("reps", "8+", "9+"), ("sets", "8", "8"), ("double", "8-10", "9-10")]:
        for t in slot["sets"]:
            t["target"] = target
        slot["strategy"] = strategy
        result = proposal(slot, ex, [x], "advance" if strategy == "double" else "increase", "token")
        assert result and result["sets"][0]["target"] == expected
        assert len(result["sets"]) == (4 if strategy == "sets" else 3)
    slot["strategy"] = "assistance"
    ex["loading"] = "assistance"
    result = proposal(slot, ex, [x], "increase", "token")
    assert result and result["saved"]["weight"] == 80
    ex["progression"]["ceiling"] = 75
    assert not proposal(slot, ex, [x], "increase", "token")


def test_race_precedence():
    for choice in ("keep", "accept", "custom", "skip"):
        d = sample()
        apply(d, "priorities", dict(ranges=[dict(start=DAY, end=DAY, focus="strength")]), DAY)
        o = d["sessions"]["o"]
        runs = [dict(date="2026-12-19", type="long")]
        races = [dict(date="2026-12-20", priority="A", distance_m=42195)]
        item = prompt(d, o, DAY, races, runs, {})
        assert item and item["reason"] == "race" and item["focus"] == "strength"
        assert len(o["steps"]) == 3 and o["status"] == "planned"
        respond(d, dict(token=item["token"], choice=choice, mode="sets", percent=35), [item])
        expand(d, DAY)
        assert len(d["templates"]["t"]["groups"][0]["slots"][0]["sets"]) == 3
        if choice == "keep":
            assert not prompt(d, o, DAY, races, runs, {}) and "adjustment" not in o
            assert prompt(d, o, DAY, [], runs, {})
        elif choice == "custom":
            assert len(o["steps"]) == 2 and len(o["baseline"]) == 3
        else:
            assert o["status"] == "skipped"


def test_coach_strength_approval():
    from app.ai.coach import run_tool

    engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        view = run_tool(s, "get_strength", {})
        args = dict(action="exercise", revision=view["revision"], payload=dict(id="x", name="Squat"), contract_revision=view["contract_revision"])
        with pytest.raises(ValueError):
            run_tool(s, "change_strength", args | dict(contract_revision="stale"))
        preview = run_tool(s, "change_strength", args)
        assert not workspace(s)["exercises"]
        with pytest.raises(ValueError):
            run_tool(s, "change_strength", args | dict(approval=preview["approval"], payload=dict(id="x", name="Other")))
        run_tool(s, "change_strength", args | dict(approval=preview["approval"]))
        assert run_tool(s, "get_strength", {})["exercises"]["x"]["loads"] == {}
        post(s, "template", sample()["templates"]["t"])
        d = workspace(s)
        post(s, "once", dict(id="scheduled", date=d["today"], template="t"))
        session = run_tool(s, "get_strength", {})["sessions"][0]
        assert session["steps"][0]["weight"] is None
