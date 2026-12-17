"""Streamable HTTP requests against the real OpenRun ASGI application."""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient
from mcp.types import TextContent
from mcp_types import CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY
from sqlmodel import Session, col, create_engine, select

from app import auth, db, demo, i18n, main, mcp_http, mcp_server
from app import services as S
from app.ai import coach
from app.db import Activity, Athlete, User
from app.tenancy import as_user

PUBLIC_URL = "https://run.example.test"
LEGACY = "2025-11-25"
MODERN = "2026-07-28"
CLIENT_INFO = {"name": "openrun-test", "version": "1.0"}


@pytest.fixture
def engine(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENRUN_PUBLIC_URL", PUBLIC_URL + "/")
    monkeypatch.setenv("OPENRUN_SCHEDULER", "0")
    monkeypatch.setenv("OPENRUN_USER_ID", "1")
    monkeypatch.setattr(auth, "TRUST_LOCAL", True)
    monkeypatch.setattr(auth, "API_TOKEN", "or_example_server_wide_token_for_tests")
    monkeypatch.setattr(auth, "_seen", {})
    monkeypatch.setattr(demo, "_ids", set())
    monkeypatch.setattr(i18n, "_user_lang", {})
    monkeypatch.setattr(mcp_server, "REMOTE_URL", "")
    local_engine = create_engine(f"sqlite:///{tmp_path / 'openrun.db'}", connect_args={"check_same_thread": False})
    for module in (db, demo, mcp_http, mcp_server):
        monkeypatch.setattr(module, "engine", local_engine)
    db.init_db()
    with Session(local_engine) as s:
        s.add_all([
            User(id=1, username="first", password_hash="test-password-hash", api_token_hash=auth.token_hash("or_first")),
            User(id=2, username="second", api_token_hash=auth.token_hash("or_second")),
            User(id=3, username="demo", is_demo=True, api_token_hash=auth.token_hash("or_demo")),
        ])
        s.commit()
    for uid, units in ((1, "metric"), (2, "imperial")):
        with as_user(uid), Session(local_engine) as s:
            athlete = Athlete(name=f"Runner {uid}", age=30 + uid)
            s.add(athlete)
            if uid == 1:
                s.add(Activity(id=42, external_id="local:42", date="2026-12-01"))
            S.update_settings(s, unit_system=units)
    yield local_engine
    local_engine.dispose()


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def rpc(client, method, *, token="or_first", version: str | None = LEGACY, params=None, notification=False, headers=None):
    body = {"jsonrpc": "2.0", "method": method}
    if not notification:
        body["id"] = 1
    headers = {"Accept": "application/json, text/event-stream", **bearer(token), **(headers or {})}
    if version:
        headers["MCP-Protocol-Version"] = version
    if version == MODERN:
        params = {**(params or {}), "_meta": {
            PROTOCOL_VERSION_META_KEY: MODERN,
            CLIENT_CAPABILITIES_META_KEY: {},
            CLIENT_INFO_META_KEY: CLIENT_INFO,
        }}
        headers["Mcp-Method"] = method
        if method == "tools/call":
            headers["Mcp-Name"] = params["name"]
    if params is not None:
        body["params"] = params
    return client.post("/api/mcp", json=body, headers=headers)


def result(response):
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/json")
    assert "mcp-session-id" not in response.headers
    return response.json()["result"]


def call_tool(client, name, args=None, **kw):
    return result(rpc(client, "tools/call", params={"name": name, "arguments": args or {}}, **kw))


def tool_data(tool_result):
    assert not tool_result.get("isError"), tool_result
    return json.loads(tool_result["content"][0]["text"])


def test_nutrition_tools_over_mcp(engine):
    with TestClient(main.app, base_url=PUBLIC_URL) as client:
        food = tool_data(call_tool(client, 'create_food', {'name': 'Toast', 'serving': 'slice', 'nutrients': {'calories': 90}}))['food']
        args = {'meal': 'breakfast', 'food_id': food['food_id'], 'quantity': 2}
        entry = tool_data(call_tool(client, 'log_food', args))['entry']
        diary = tool_data(call_tool(client, 'get_nutrition'))
        assert diary['totals'] == {'calories': 180} and diary['entries'] == [entry]
        assert 'user_id' not in entry and 'user_id' not in food
        assert call_tool(client, 'log_food', {**args, 'quantity': -1})['isError']
        assert call_tool(client, 'log_food', {**args, 'measure': 0})['isError']
        assert call_tool(client, 'delete_meal_entry', {'entry_id': entry['entry_id']}, token='or_second')['isError']
        assert tool_data(call_tool(client, 'get_nutrition', token='or_second'))['entries'] == []
        assert tool_data(call_tool(client, 'get_nutrition'))['entry_count'] == 1
        ref = {'food_id': food['food_id']}
        for name, params in [('get_food', ref), ('update_food', {**ref, 'name': 'Other'}), ('delete_food', ref)]:
            assert call_tool(client, name, params, token='or_second')['isError']
        assert tool_data(call_tool(client, 'get_food', ref))['food'] == food
        recipe = tool_data(call_tool(client, 'create_recipe', {'name': 'Double toast', 'portions': 1,
                           'ingredients': [{**ref, 'quantity': 2}]}))['food']
        rid = {'food_id': recipe['food_id']}
        assert call_tool(client, 'update_recipe', {**rid, 'ingredients': [{**rid, 'quantity': 1}]})['isError']
        assert tool_data(call_tool(client, 'get_food', rid))['food']['ingredients'][0]['food_id'] == food['food_id']
        assert tool_data(call_tool(client, 'update_food', {**ref, 'nutrients': {'calories': 100}}))['food']['name'] == 'Toast'
        assert tool_data(call_tool(client, 'delete_food', ref))['ok']
        assert call_tool(client, 'get_food', ref)['isError']
        assert tool_data(call_tool(client, 'update_recipe', {**rid, 'portions': 2}))['food']['nutrients']['calories'] == 100


def test_protocols_and_lifespan(engine, monkeypatch):
    stops = []
    monkeypatch.setenv("OPENRUN_SCHEDULER", "1")
    monkeypatch.setattr(main.scheduler, "start", stops.append)
    old_manager = None
    for _ in range(2):
        with TestClient(main.app, base_url=PUBLIC_URL, client=("127.0.0.1", 50000)) as client:
            manager = main.app.state.mcp_manager
            assert manager is not old_manager
            old_manager = manager
            assert not stops[-1].is_set()
            init = rpc(client, "initialize", version=None, params={"protocolVersion": LEGACY, "capabilities": {}, "clientInfo": CLIENT_INFO})
            assert result(init)["protocolVersion"] == LEGACY
            assert "the athlete's preferred language" in result(init)["instructions"]
            notification = rpc(client, "notifications/initialized", notification=True)
            assert notification.status_code == 202 and notification.content == b""
            for version in (LEGACY, MODERN):
                tools = result(rpc(client, "tools/list", version=version))["tools"]
                assert {tool["name"] for tool in tools} == {tool["name"] for tool in coach.TOOLS}
                profile = tool_data(call_tool(client, "get_athlete_profile", version=version))
                assert (profile["name"], profile["units"]["distance"]) == ("Runner 1", "km")
            for method in ("GET", "DELETE", "HEAD", "PUT", "OPTIONS"):
                response = client.request(method, "/api/mcp", headers=bearer("or_first"), follow_redirects=False)
                assert response.status_code == 405 and response.headers["allow"] == "POST"
                assert response.headers["cache-control"] == "no-store"
                assert "text/html" not in response.headers.get("content-type", "")
            preflight = client.options("/api/mcp", headers={**bearer("or_first"), "Origin": PUBLIC_URL,
                                                            "Access-Control-Request-Method": "POST"})
            assert preflight.status_code == 405 and preflight.headers["allow"] == "POST"
            assert client.get("/api/health").json() == {"ok": True}
            info = client.get("/api/coach/info", headers={**bearer("or_first"), "X-Forwarded-Host": "spoof.test"}).json()["mcp"]
            assert info["url"] == PUBLIC_URL + "/" and info["http_url"] == PUBLIC_URL + "/api/mcp"
        assert stops[-1].is_set()

    monkeypatch.delenv("OPENRUN_PUBLIC_URL")
    with TestClient(main.app, base_url="http://127.0.0.1:8000") as client:
        result(rpc(client, "tools/list"))
        assert rpc(client, "tools/list", headers={"Host": "run.example.test"}).status_code == 421
        assert rpc(client, "tools/list", headers={"Origin": "http://127.0.0.1:8000"}).status_code == 403
        info = client.get("/api/coach/info", headers=bearer("or_first")).json()["mcp"]
        assert not info["remote"] and "http_url" not in info


@pytest.mark.parametrize(("scheme", "port"), [("https", 443), ("http", 80)])
@pytest.mark.parametrize("configure_port", [False, True])
def test_public_default_port(engine, monkeypatch, scheme, port, configure_port):
    host = "run.example.test"
    authorities = [host, f"{host}:{port}"]
    public_url = f"{scheme}://{host}" + (f":{port}" if configure_port else "")
    monkeypatch.setenv("OPENRUN_PUBLIC_URL", public_url)
    with TestClient(main.app, base_url=public_url) as client:
        for version in (LEGACY, MODERN):
            result(rpc(client, "tools/list", version=version))
            for authority in authorities:
                result(rpc(client, "tools/list", version=version, headers={
                    "Host": authority, "Origin": f"{scheme}://{authority}",
                }))
            other_port = f"{host}:8443"
            assert rpc(client, "tools/list", version=version, headers={"Host": other_port}).status_code == 421
            assert rpc(client, "tools/list", version=version, headers={"Origin": f"{scheme}://{other_port}"}).status_code == 403
        info = client.get("/api/coach/info", headers=bearer("or_first")).json()["mcp"]
        assert info["url"] == public_url and info["http_url"] == public_url + "/api/mcp"


def test_public_nondefault_port(engine, monkeypatch):
    public_url = PUBLIC_URL + ":8443"
    monkeypatch.setenv("OPENRUN_PUBLIC_URL", public_url)
    with TestClient(main.app, base_url=public_url) as client:
        result(rpc(client, "tools/list", headers={"Origin": public_url}))
        assert rpc(client, "tools/list", headers={"Host": "run.example.test"}).status_code == 421
        assert rpc(client, "tools/list", headers={"Origin": PUBLIC_URL}).status_code == 403


@pytest.mark.parametrize("public_url", ["run.example.test", "https://", "https://run.example.test:invalid",
                                        "https://user@run.example.test", "https://run.example.test?query=1",
                                        "https://run.example.test/#fragment", "https://[::1]junk"])
def test_malformed_public_url_fails_startup(engine, monkeypatch, public_url):
    monkeypatch.setenv("OPENRUN_PUBLIC_URL", public_url)
    with pytest.raises(RuntimeError, match="OPENRUN_PUBLIC_URL must be an absolute"), TestClient(main.app):
        pytest.fail("Application started with an invalid public URL")


def test_personal_authentication_and_ingress(engine):
    with Session(engine) as s:
        user = s.get(User, 1)
        assert user is not None
        cookie = {auth.COOKIE: auth.make_session(user)}
    with TestClient(main.app, base_url=PUBLIC_URL, client=("127.0.0.1", 50000), cookies=cookie) as client:
        assert client.get("/api/athlete").json()["name"] == "Runner 1"
        assert client.get("/api/mcp").status_code == 401
        client.cookies.clear()
        assert client.get("/api/athlete").status_code == 200  # trusted localhost still works for REST
        for headers in ({}, bearer("or_invalid"), bearer(auth.API_TOKEN)):
            for method in ("GET", "POST", "DELETE"):
                response = client.request(method, "/api/mcp", headers=headers)
                assert response.status_code == 401
                assert response.headers["www-authenticate"] == "Bearer"
                assert response.headers["x-content-type-options"] == "nosniff"
        assert client.get("/api/mcp", headers=bearer("or_demo")).status_code == 403
        assert rpc(client, "tools/list", token="or_demo").status_code == 403
        for method in ("GET", "POST", "DELETE"):
            for origin in ("https://elsewhere.test", "null", ""):
                response = client.request(method, "/api/mcp", headers={"Origin": origin, **bearer("or_first")})
                assert response.status_code == 403
        for version in (LEGACY, MODERN):
            assert rpc(client, "tools/list", version=version, headers={"Origin": PUBLIC_URL}).status_code == 200
            assert rpc(client, "tools/list", version=version, headers={"Origin": "https://elsewhere.test"}).status_code == 403
            assert rpc(client, "tools/list", version=version, headers={"Host": "elsewhere.test"}).status_code == 421
        assert client.get("/api/mcp", headers={"Host": "elsewhere.test", **bearer("or_first")}).status_code == 421

        # A server token is still rejected even if its value matches a stored personal-token hash.
        with Session(engine) as s:
            user = s.get(User, 1)
            assert user is not None
            user.api_token_hash = auth.token_hash(auth.API_TOKEN)
            s.commit()
        assert rpc(client, "tools/list", token=auth.API_TOKEN).status_code == 401
        rotated = auth.new_personal_token(1)
        assert rpc(client, "tools/list").status_code == 401
        assert rpc(client, "tools/list", token=rotated).status_code == 200
        auth.revoke_personal_token(1)
        assert rpc(client, "tools/list", token=rotated).status_code == 401


def test_concurrent_tenants_and_adapter_parity(engine, monkeypatch):
    both_calls_started = Barrier(2, timeout=5)
    run_tool = coach.run_tool

    def overlapping_profile_tools(s, name, args):
        both_calls_started.wait()
        return run_tool(s, name, args)

    with TestClient(main.app, base_url=PUBLIC_URL) as client, ThreadPoolExecutor(max_workers=2) as pool:
        revisions = [tool_data(call_tool(client, "get_athlete_profile", token=token, version=version))["contract_revision"]
                     for token, version in (("or_first", LEGACY), ("or_second", MODERN))]
        with monkeypatch.context() as patch:
            patch.setattr(coach, "run_tool", overlapping_profile_tools)
            for name, expected in (("update_athlete_profile", (41, 52)), ("get_athlete_profile", (41, 52))):
                futures = [pool.submit(call_tool, client, name, {"age": age, "contract_revision": rev} if name.startswith("update") else {},
                                       token=token, version=version)
                           for age, token, version, rev in zip(expected, ("or_first", "or_second"), (LEGACY, MODERN), revisions, strict=True)]
                profiles = [tool_data(f.result()) for f in futures]
                assert [p["age"] for p in profiles] == list(expected)
                assert [p["name"] for p in profiles] == ["Runner 1", "Runner 2"]
            assert [p["units"]["distance"] for p in profiles] == ["km", "mi"]
        with Session(engine) as s:
            rows = s.exec(select(Athlete).order_by(col(Athlete.user_id)).execution_options(all_users=True)).all()
            assert [(row.user_id, row.age) for row in rows] == [(1, 41), (2, 52)]

        inaccessible = call_tool(client, "get_activity", {"activity_id": 42}, token="or_second", version=MODERN)
        missing = call_tool(client, "get_activity", {"activity_id": 999}, token="or_second", version=MODERN)
        assert inaccessible == missing and inaccessible["isError"]
        assert call_tool(client, "get_activity", {"activity_id": 0})["isError"]
        assert call_tool(client, "update_athlete_profile", {"user_id": 3})["isError"]
        assert call_tool(client, "not_a_tool", headers={"Accept-Language": "es"})["content"][0]["text"] == (
            "Error: " + i18n.CATALOGS["es"]["api.unknownTool"])

        profile = tool_data(call_tool(client, "get_athlete_profile"))
        assert profile == client.post("/api/tools/v1/get_athlete_profile", json={}, headers=bearer("or_first")).json()["result"]
        stdio_content = mcp_server.call("get_athlete_profile", {}).content[0]
        assert isinstance(stdio_content, TextContent)
        assert profile == json.loads(stdio_content.text)
