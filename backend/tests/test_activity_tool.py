"""Individual activity contract across services, coach, authenticated HTTP and MCP."""
import asyncio
import copy
import datetime as dt
import json
import os
import tempfile
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy.pool import StaticPool
from sqlmodel import Session, SQLModel, create_engine, select

os.environ.setdefault("OPENRUN_DB", os.path.join(tempfile.mkdtemp(), "activity-tool.db"))
os.environ["OPENRUN_SCHEDULER"] = "0"

from app import auth, db, i18n, main, mcp_server
from app import services as S
from app.ai import coach
from app.db import Activity, Athlete, PlannedWorkout, User
from app.tenancy import as_user
from app.training import analysis as AN
from app.units import distance, pace, pace_range

PLAN = {"title": "My 2 km session", "type": "intervals", "sport": "running", "distance_km": 5.4321, "duration_min": 30,
        "steps": [{"kind": "warmup", "zone": "easy", "pace_fast": 330, "pace_slow": 360},
                  {"kind": "repeat", "repeat": 2, "steps": [
                      {"kind": "repeat", "repeat": 2, "steps": [
                          {"kind": "run", "zone": "threshold", "pace_fast": 270, "pace_slow": 280},
                          {"kind": "recovery", "zone": "recovery", "pace_fast": 360, "pace_slow": 390}]}]},
                  {"kind": "cooldown", "zone": "easy", "pace_fast": 330, "pace_slow": 360}]}
FEEDBACK = {"source": "garmin", "rpe": 1, "feeling": "very_weak"}


def recorded_laps():
    return [{"lapIndex": i + 1, "wktStepIndex": st, "distance": dist, "duration": dist / 1000 * p,
             "intensityType": "ACTIVE", "averageHR": hr, "maxHR": 180, "directWorkoutComplianceScore": 95}
            for i, (st, dist, p, hr) in enumerate([
                (0, 1000, 300, 130), (3, 1000, 260, 165), (4, 200, 370, None),
                (3, 1000, 300, 175), (4, 0, 370, None), (5, 1000, 340, 130),
                (3, 49, 260, None), (3, 100, 260, None)])] + [{"lapIndex": 9}]


@pytest.fixture
def env(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    SQLModel.metadata.create_all(engine)
    for module in (db, S, mcp_server):
        monkeypatch.setattr(module, "engine", engine)
    monkeypatch.setattr(mcp_server, "REMOTE_URL", "")
    monkeypatch.setenv("OPENRUN_USER_ID", "1")
    monkeypatch.setattr(auth, "TRUST_LOCAL", False)
    monkeypatch.setattr(auth, "API_TOKEN", "")
    with Session(engine) as s:
        for uid in (1, 2):
            s.add(User(id=uid, username=f"user{uid}", api_token_hash=auth.token_hash(f"or_test_{uid}")))
        s.commit()
    for module, names in ((S, ("push_to_garmin", "sync_garmin", "update_athlete", "pace_insights", "adapt_today", "notify")),
                          (S.garmin, ("fetch_streams", "fetch_self_evaluation", "upload_workout", "schedule_workout", "delete_workout", "fetch_activities"))):
        for name in names:
            monkeypatch.setattr(module, name, lambda *a, **kw: pytest.fail("activity lookup must not sync, adapt, upload or fetch streams"))
    calls = []

    def fetch(external_id):
        calls.append(external_id)
        return recorded_laps()

    monkeypatch.setattr(S.garmin, "fetch_laps", fetch)
    with as_user(1), Session(engine) as s:
        s.add(Athlete(lthr=172, vdot=45))
        act = Activity(external_id="garmin:123", date=dt.date.today().isoformat(), data={
            "name": "My measured 2 km run", "distance_m": 5432.1, "duration_s": 1800,
            "avg_hr": 150, "max_hr": 180, "training_effect": 3.1, "start_lat": 42, "raw": {"secret": 1},
            "self_evaluation": FEEDBACK, S.FEEDBACK_STATE: {"checks": 1}})
        s.add(act)
        s.commit()
        s.refresh(act)
        pw = PlannedWorkout(date=act.date, activity_id=act.id, data=copy.deepcopy(PLAN))
        s.add(pw)
        s.commit()
        s.refresh(pw)
        aid, pid = act.id, pw.id
    with as_user(2), Session(engine) as s:
        S.update_settings(s, unit_system="imperial")

    def sessions():
        with Session(engine) as s:
            yield s

    main.app.dependency_overrides[db.get_session] = sessions
    yield SimpleNamespace(engine=engine, aid=aid, pid=pid, calls=calls,
                          headers={uid: {"Authorization": f"Bearer or_test_{uid}"} for uid in (1, 2)})
    main.app.dependency_overrides.pop(db.get_session, None)
    engine.dispose()


def test_comparison_allowlist_and_side_effects(env):
    with Session(env.engine) as s:
        out = S.get_activity(s, env.aid)
        web = main.activity_analysis(env.aid, False, s)
        expected = AN.analyze(AN.normalize_laps(recorded_laps()), PLAN, 172)
        for key in ("verdict", "n_work", "on_target_pct", "avg_dev_pct", "work_hr"):
            assert out["analysis"][key] == web[key] == expected[key]
        assert out["analysis"]["notes"] == web["notes"] == [*expected["notes"], AN.perceived_effort_note(FEEDBACK, "intervals")]
        assert out["analysis"]["status"] == "available"
        assert out["planned_workout"]["id"] == env.pid
        assert out["planned_workout"]["distance_m"] == 5432.1
        for actual, reference in zip(out["laps"], web["laps"], strict=True):
            for key in ("kind", "zone", "status", "dev_pct", "avg_hr", "compliance"):
                assert actual[key] == reference[key]
        assert out["laps"][1]["dev_pct"] > 0 and out["laps"][3]["dev_pct"] < 0
        assert out["laps"][6]["pace_s_km"] is None
        assert out["laps"][7]["pace_s_km"] is not None and out["laps"][7]["status"] is None
        assert out["laps"][-1]["distance_m"] is None and out["laps"][4]["distance_m"] == 0
        assert len(env.calls) == 1
        assert "start_lat" not in json.dumps(out) and "secret" not in json.dumps(out)
        assert "laps" not in S.recent_activities(s)[0]["analysis"]
        assert s.exec(select(Athlete)).first().vdot == 45
        assert s.get(PlannedWorkout, env.pid).data == PLAN


@pytest.mark.parametrize("units", ["metric", "imperial"])
def test_units_and_cached_switch(env, units, monkeypatch):
    with Session(env.engine) as s:
        pw = s.get(PlannedWorkout, env.pid)
        pw.data = {**pw.data, "title_measurements": {"template": "Intervals {rep}", "values": {}, "meters": {"rep": 1000}}}
        s.add(pw)
        s.commit()
        S.get_activity(s, env.aid)
        before = copy.deepcopy(s.get(Activity, env.aid).data)
        monkeypatch.setattr(S.garmin, "fetch_laps", lambda *_: pytest.fail("cache must work offline"))
        S.update_settings(s, unit_system=units)
        out = S.get_activity(s, env.aid)
        assert out["unit_system"] == units
        assert out["display"]["distance"] == distance(5432.1, units)
        assert out["laps"][1]["display"]["pace"] == pace(260, units)
        assert out["laps"][1]["display"]["target_pace_range"] == pace_range(270, 280, units)
        assert out["laps"][1]["target_pace_fast_s_km"] == 270 and out["laps"][1]["target_pace_slow_s_km"] == 280
        assert out["planned_workout"]["title"] == "Intervals " + distance(1000, units)
        assert out["activity"]["name"] == "My measured 2 km run"
        assert out["activity"]["self_evaluation"] == FEEDBACK
        assert s.get(Activity, env.aid).data == before
        assert main.activity_analysis(env.aid, False, s)["planned_title"] == out["planned_workout"]["title"]


def test_link_and_step_changes_recompare_cached_laps(env, monkeypatch):
    with Session(env.engine) as s:
        S.get_activity(s, env.aid)
        monkeypatch.setattr(S.garmin, "fetch_laps", lambda *_: pytest.fail("cached laps must be reused"))
        pw = s.get(PlannedWorkout, env.pid)
        data = copy.deepcopy(pw.data)
        data["steps"][1]["steps"][0]["steps"][0]["pace_fast"] = 250
        pw.data = data
        s.add(pw)
        s.commit()
        assert S.get_activity(s, env.aid)["laps"][1]["target_pace_fast_s_km"] == 250
        s.delete(pw)
        s.commit()
        unlinked = S.get_activity(s, env.aid)
        assert unlinked["planned_workout"] is None and unlinked["analysis"]["verdict"] is None
        assert unlinked["analysis"]["reason"] == "no_linked_workout"
        assert all(row["target_pace_fast_s_km"] is None for row in unlinked["laps"])
        new = PlannedWorkout(date="2027-01-01", activity_id=env.aid, data=copy.deepcopy(PLAN))
        s.add(new)
        s.commit()
        assert S.get_activity(s, env.aid)["laps"][1]["target_pace_fast_s_km"] == 270
        act = s.get(Activity, env.aid)
        cached = copy.deepcopy(act.data)
        cached["analysis"].pop("comparison_key")
        act.data = cached
        s.add(act)
        s.commit()
        assert S.get_activity(s, env.aid)["analysis"]["verdict"] is not None


@pytest.mark.parametrize("change, reason", [("unsupported", "unsupported_source_or_sport"), ("sport", "unsupported_source_or_sport"),
                                          ("empty", "no_recorded_laps"), ("failure", "provider_error"), ("easy", "no_scored_quality_laps")])
def test_partial_availability(env, monkeypatch, change, reason):
    with Session(env.engine) as s:
        act = s.get(Activity, env.aid)
        if change == "unsupported":
            act.external_id = "upload:123"
        elif change == "sport":
            act.sport = "cycling"
        elif change == "empty":
            monkeypatch.setattr(S.garmin, "fetch_laps", lambda *_: [])
        elif change == "failure":
            def fail(*_):
                raise RuntimeError("private provider credentials")
            monkeypatch.setattr(S.garmin, "fetch_laps", fail)
        elif change == "easy":
            pw = s.get(PlannedWorkout, env.pid)
            pw.data = {**pw.data, "steps": []}
            s.add(pw)
        s.add(act)
        s.commit()
        out = S.get_activity(s, env.aid)
        assert out["activity"]["id"] == env.aid and out["planned_workout"]["id"] == env.pid
        assert out["analysis"]["reason"] == reason and out["analysis"]["verdict"] is None
        if change != "easy":
            assert out["laps"] == []
        if change in ("unsupported", "sport"):
            assert not env.calls
        if change == "failure":
            assert out["analysis"]["warning"] and "credentials" not in json.dumps(out)
        if change in ("unsupported", "sport", "failure"):
            with pytest.raises(HTTPException) as err:
                main.activity_analysis(env.aid, False, s)
            assert err.value.status_code == (502 if change == "failure" else 400)


@pytest.mark.parametrize("args", [{}, {"activity_id": 0}, {"activity_id": -1}, {"activity_id": True}, {"activity_id": "1"},
                                  {"activity_id": 1.0}, {"activity_id": 1, "lap_offset": -1}, {"activity_id": 1, "lap_limit": 0},
                                  {"activity_id": 1, "lap_limit": 101}, {"activity_id": 1, "lap_limit": False}, {"activity_id": 1, "refresh": True}])
def test_dispatch_validation(env, args):
    with Session(env.engine) as s, pytest.raises(ValueError):
        coach.run_tool(s, "get_activity", args)
    assert not env.calls


def test_tenant_isolation_including_identity_map_and_foreign_link(env):
    with Session(env.engine) as s:
        first = S.get_activity(s, env.aid)
        calls = len(env.calls)
        with as_user(2):
            for aid in (env.aid, 999999):
                with pytest.raises(S.ActivityNotFound, match="^Activity not found$"):
                    S.get_activity(s, aid)
            assert len(env.calls) == calls
            act = Activity(external_id="garmin:456", date="2026-11-30", data={"distance_m": 1000})
            s.add(act)
            s.commit()
            s.refresh(act)
            foreign_aid = act.id
            assert S.get_activity(s, foreign_aid)["unit_system"] == "imperial"
        pw = s.get(PlannedWorkout, env.pid)
        pw.activity_id = foreign_aid
        s.add(pw)
        s.commit()
        with as_user(2):
            result = S.get_activity(s, foreign_aid)
            assert result["planned_workout"] is None
            assert all(row["target_pace_fast_s_km"] is None for row in result["laps"])
        assert first["unit_system"] == "metric"


def test_pagination_byte_guard_and_aggregates(env, monkeypatch):
    raw = recorded_laps() * 250
    monkeypatch.setattr(S.garmin, "fetch_laps", lambda *_: raw)
    with Session(env.engine) as s:
        act = s.get(Activity, env.aid)
        act.data = {**act.data, "name": "走" * 10000}  # UTF-8 bytes, not just character count
        s.add(act)
        s.commit()
        reference = S.get_activity(s, env.aid, lap_limit=1)["analysis"]
        gathered, offset, truncated = [], 0, False
        while offset is not None:
            page = S.get_activity(s, env.aid, lap_offset=offset)
            serialized = json.dumps(page, ensure_ascii=False)
            assert len(serialized.encode()) < 55_000
            assert json.loads(serialized)["analysis"] == reference
            assert page["pagination"]["returned"] == len(page["laps"]) > 0
            gathered.extend(page["laps"])
            offset = page["pagination"]["next_offset"]
            truncated |= page["pagination"]["truncated"]
        assert truncated and len(gathered) == len(raw)
        assert [r["lap_index"] for r in gathered] == [r.get("lapIndex") for r in raw]
        beyond = S.get_activity(s, env.aid, lap_offset=len(raw) + 5)
        assert beyond["laps"] == [] and beyond["pagination"]["next_offset"] is None


def test_discovery_http_and_both_mcp_transports(env, monkeypatch):
    tool = next(t for t in asyncio.run(mcp_server.list_tools(None, None)).tools if t.name == "get_activity")
    assert tool.model_dump(by_alias=True)["inputSchema"]["properties"]["lap_limit"]["maximum"] == 100
    args = {"activity_id": env.aid}
    with Session(env.engine) as s:
        direct = coach.run_tool(s, "get_activity", args)
    assert direct["activity"]["self_evaluation"] == FEEDBACK
    assert S.FEEDBACK_STATE not in json.dumps(direct)
    local = mcp_server.call("get_activity", args)
    assert not local.is_error and json.loads(local.content[0].text) == direct
    client = TestClient(main.app)
    path = "/api/tools/v1/get_activity"
    assert client.post(path, json={"args": args}).status_code == 401
    assert client.post(path, json={"args": args}, headers=env.headers[1]).json() == {"ok": True, "result": direct, "contract_version": 1}
    forbidden = client.post(path, json={"args": args}, headers=env.headers[2]).json()
    missing = client.post(path, json={"args": {"activity_id": 99999}}, headers=env.headers[2]).json()
    assert forbidden == missing and forbidden["ok"] is False
    assert client.post(path, json={"args": {"activity_id": 0}}, headers=env.headers[1]).json()["ok"] is False
    assert client.get(f"/api/activities/{env.aid}/analysis", headers=env.headers[1]).json()["laps"]
    assert client.get(f"/api/activities/{env.aid}/analysis", headers=env.headers[2]).status_code == 404
    def offline(_):
        raise OSError("synthetic outage")

    monkeypatch.setattr(S.garmin, "fetch_streams", offline)
    detail = client.get(f"/api/activities/{env.aid}/detail", headers=env.headers[1]).json()
    assert detail["streams_unavailable"] and detail["activity"]["self_evaluation"] == FEEDBACK
    assert S.FEEDBACK_STATE not in json.dumps(detail)
    monkeypatch.setattr(mcp_server, "REMOTE_URL", "https://run.example")
    monkeypatch.setattr(mcp_server, "REMOTE_TOKEN", "or_test_1")
    monkeypatch.setattr(httpx, "post", lambda url, json, timeout, headers: client.post(url.replace("https://run.example", ""), json=json, headers=headers))
    remote = mcp_server.call("get_activity", args)
    assert not remote.is_error and json.loads(remote.content[0].text) == direct


def test_website_refresh(env):
    with Session(env.engine) as s:
        S.get_activity(s, env.aid)
        main.activity_analysis(env.aid, False, s)
        assert len(env.calls) == 1
        main.activity_analysis(env.aid, True, s)
        assert len(env.calls) == 2


@pytest.mark.parametrize("provider", ["anthropic", "gemini"])
@pytest.mark.parametrize("units", ["metric", "imperial"])
@pytest.mark.parametrize("language", ["en", "es"])
def test_coach_delivers_activity_result(env, monkeypatch, provider, units, language):
    requests = []

    class Block(SimpleNamespace):
        def model_dump(self, exclude_none=True):
            return vars(self)

    def create(**kwargs):
        requests.append(copy.deepcopy(kwargs))
        if provider == "anthropic":
            content = [Block(type="tool_use", id="t1", name="get_activity", input={"activity_id": env.aid})] if len(requests) == 1 else [Block(type="text", text="Reviewed.")]
            return SimpleNamespace(stop_reason="tool_use" if len(requests) == 1 else "end_turn", content=content)
        tool_calls = [Block(id="t1", type="function", function=Block(name="get_activity", arguments=json.dumps({"activity_id": env.aid})))] if len(requests) == 1 else None
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="Reviewed." if not tool_calls else None, tool_calls=tool_calls))])

    fake = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=create)), chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    monkeypatch.setenv("OPENRUN_PROVIDER", provider)
    monkeypatch.setattr(i18n, "user_lang", lambda _: language)
    monkeypatch.setattr(coach, "_client", lambda: fake)
    monkeypatch.setattr(coach, "_openai_client", lambda: fake)
    with Session(env.engine) as s:
        S.update_settings(s, unit_system=units)
        out = coach.chat(s, "Review this activity")
        assert out["tools"] == [{"tool": "get_activity", "ok": True}]
        messages = requests[-1]["messages"]
        text = messages[-1]["content"][0]["content"] if provider == "anthropic" else messages[-1]["content"]
        projected = json.loads(text)
        assert projected == coach.run_tool(s, "get_activity", {"activity_id": env.aid})
        assert projected["activity"]["self_evaluation"] == FEEDBACK
        assert projected["laps"][4]["distance"] == 0 and projected["laps"][-1]["distance"] is None
        assert projected["laps"][1]["target_pace"] == pace_range(270, 280, units)
        system = requests[0]["system"][0]["text"] if provider == "anthropic" else requests[0]["messages"][0]["content"]
        snapshot = json.loads(system.split(coach.SNAPSHOT_INTRO)[-1])
        assert snapshot["units"] == projected["units"]
        assert snapshot["activities_14d"][0]["distance"] == projected["activity"]["distance"]
        assert '"distance_m"' not in system and '"weekly_km"' not in json.dumps(requests[0]["tools"])
        assert f"Always answer in {'English' if language == 'en' else 'Spanish'}" in system


def test_activity_byte_budget_applies_to_projected_result(env, monkeypatch):
    laps = recorded_laps() * 15
    monkeypatch.setattr(S.garmin, "fetch_laps", lambda _: laps)
    with Session(env.engine) as s:
        act = s.get(Activity, env.aid)
        act.data = {**act.data, "name": "走" * 15000}
        s.commit()
        args = {"activity_id": env.aid}
        first = coach.run_tool(s, "get_activity", args)
        assert first["pagination"]["truncated"] and first["pagination"]["total"] == len(laps)
        offset = 0
        while offset is not None:
            page = coach.run_tool(s, "get_activity", args | {"lap_offset": offset})
            assert len(json.dumps(page, ensure_ascii=False).encode()) < 55_000
            assert page["analysis"] == first["analysis"]
            assert page["laps"]
            offset = page["pagination"]["next_offset"]


@pytest.mark.parametrize("provider", ["anthropic", "gemini"])
@pytest.mark.parametrize("units", ["metric", "imperial"])
@pytest.mark.parametrize("language", ["en", "es"])
def test_background_provider_requests_and_generation(env, monkeypatch, provider, units, language):
    requests = []
    reply = "Good work." if language == "en" else "Buen trabajo."

    def create(**kwargs):
        requests.append(copy.deepcopy(kwargs))
        return SimpleNamespace(content=[SimpleNamespace(type="text", text=reply)],
                               choices=[SimpleNamespace(message=SimpleNamespace(content=reply))])

    api = SimpleNamespace(create=create)
    fake = SimpleNamespace(messages=api, chat=SimpleNamespace(completions=api))
    monkeypatch.setenv("OPENRUN_PROVIDER", provider)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    monkeypatch.setenv("GEMINI_API_KEY", "test")
    monkeypatch.setattr(coach, "_client", lambda: fake)
    monkeypatch.setattr(coach, "_openai_client", lambda: fake)
    monkeypatch.setattr(S, "ai_allowed", lambda *_: True)
    monkeypatch.setattr(i18n, "user_lang", lambda _: language)
    today = dt.date.today().isoformat()
    with Session(env.engine) as s:
        S.update_settings(s, unit_system=units)
        assert S.readiness_view(s, explain=True)["explanation"] == reply
        assert S.weekly_review(s, today)["comment"] == reply
        assert S.weekly_review(s, today)["comment"] == reply
        assert len(requests) == 2
        for request in requests:
            system = request.get("system") or request["messages"][0]["content"]
            assert coach.UNIT_INSTRUCTIONS in system
            assert ("English" if language == "en" else "Spanish") in system
            assert '"distance_m"' not in request["messages"][-1]["content"]
        weekly = json.loads(requests[-1]["messages"][-1]["content"])
        scale = 1609.344 if units == "imperial" else 1000
        assert weekly["distance"] == pytest.approx(5432.1 / scale)
        assert weekly["runs"][0]["name"] == "Activity"
        S.update_settings(s, unit_system="imperial" if units == "metric" else "metric")
        S.update_settings(s, unit_system=units)
        reply = "3 miles" if units == "metric" else "5 km"
        assert S.readiness_view(s, explain=True)["explanation"] != reply
        assert S.weekly_review(s, today)["ai"] is False
        assert len(requests) == 4


def test_initial_unlinked_activity_keeps_recorded_compliance(env):
    with Session(env.engine) as s:
        s.delete(s.get(PlannedWorkout, env.pid))
        s.commit()
        out = S.get_activity(s, env.aid)
        assert out["planned_workout"] is None and out["analysis"]["reason"] == "no_linked_workout"
        assert len(out["laps"]) == len(recorded_laps())
        assert out["laps"][0]["compliance"] == 95
        assert out["analysis"]["n_work"] == 0 and out["analysis"]["verdict"] is None
        assert all(row["target_pace_fast_s_km"] is None for row in out["laps"])


def test_null_hr_and_incomplete_targets_are_not_invented(env, monkeypatch):
    raw = recorded_laps()
    for row in raw:
        row["averageHR"] = row["maxHR"] = None
    monkeypatch.setattr(S.garmin, "fetch_laps", lambda *_: raw)
    with Session(env.engine) as s:
        out = S.get_activity(s, env.aid)
        assert out["analysis"]["work_hr"] is None
        assert out["analysis"]["n_work"] == 2
        assert all(row["avg_hr"] is None and row["max_hr"] is None for row in out["laps"])
        pw = s.get(PlannedWorkout, env.pid)
        data = copy.deepcopy(pw.data)
        data["steps"][1]["steps"][0]["steps"][0].pop("pace_fast")
        pw.data = data
        s.add(pw)
        s.commit()
        out = S.get_activity(s, env.aid)
        assert out["analysis"]["reason"] == "no_scored_quality_laps"
        assert out["laps"][1]["target_pace_fast_s_km"] is None
        assert out["laps"][1]["display"]["target_pace_range"] is None


def test_oversized_summary_fails_without_invalid_json(env):
    with Session(env.engine) as s:
        act = s.get(Activity, env.aid)
        act.data = {**act.data, "name": "x" * 60000}
        s.add(act)
        s.commit()
        with pytest.raises(ValueError, match="summary exceeds"):
            S.get_activity(s, env.aid)
