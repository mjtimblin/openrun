"""Auth regressions: real pinned cache/login/writer orchestration, synthetic network only."""
import json
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from garminconnect import (
    GarminConnectAuthenticationError,
    GarminConnectConnectionError,
    GarminConnectTooManyRequestsError,
)
from garminconnect.client import Client, _MFARequired
from requests import HTTPError, Response

CONNECTAPI = Client.connectapi

os.environ.setdefault("OPENRUN_DB", os.path.join(tempfile.mkdtemp(), "garmin-auth.db"))
os.environ["OPENRUN_SCHEDULER"] = "0"

from app.integrations import garmin as module
from app.integrations.garmin import GarminError, GarminService


@pytest.fixture
def network(monkeypatch):
    calls = []

    def credential(client, email, password):
        calls.append(email)
        client.di_token = "synthetic-session"
        client.di_refresh_token = "synthetic-refresh"

    # Any unexpected strategy/network fallback must fail locally, never reach Garmin.
    for method in ("_mobile_login_requests", "_widget_web_login", "_portal_web_login_cffi", "_portal_web_login_requests", "_refresh_di_token"):
        monkeypatch.setattr(Client, method, lambda *a, **kw: pytest.fail("unexpected network fallback"))
    monkeypatch.setattr(Client, "_mobile_login_cffi", credential)
    monkeypatch.setattr(Client, "_verify_token", lambda self: True)
    monkeypatch.setattr(Client, "_token_expires_soon", lambda self: False)
    monkeypatch.setattr(Client, "connectapi", lambda self, url, *a, **kw: (
        {"displayName": "runner", "fullName": "Test Runner"} if "socialProfile" in url
        else {"userData": {"measurementSystem": "metric"}}
    ))
    return calls


def seed(path):
    g = GarminService(path)
    g.login("runner@example.invalid", "synthetic-password")
    return g


def test_login_and_restart(tmp_path, network):
    g = seed(tmp_path)
    assert g.status()["state"] == "connected"
    restored = GarminService(tmp_path)
    assert restored.status()["connected"] is True
    assert network == ["runner@example.invalid"]
    assert tmp_path.stat().st_mode & 0o777 == 0o700
    assert (tmp_path / "garmin_tokens.json").stat().st_mode & 0o777 == 0o600
    assert restored.client().client._tokenstore_path == str(tmp_path)


def test_reconnect_bypasses_rejected_cache_and_environment(tmp_path, network, monkeypatch):
    seed(tmp_path)
    old = (tmp_path / "garmin_tokens.json").read_bytes()
    original = Client.connectapi

    def rejected(client, *a, **kw):
        if not getattr(client, "fresh", False):
            raise GarminConnectAuthenticationError("rejected")
        return original(client, *a, **kw)

    credential = Client._mobile_login_cffi

    def fresh(client, *a):
        credential(client, *a)
        client.fresh = True

    monkeypatch.setattr(Client, "connectapi", rejected)
    monkeypatch.setattr(Client, "_mobile_login_cffi", fresh)
    monkeypatch.setattr("garminconnect.time.sleep", lambda _: None)
    monkeypatch.setenv("GARMINTOKENS", str(tmp_path))
    g = GarminService(tmp_path)
    assert g.status()["state"] == "reconnect_required"
    assert (tmp_path / "garmin_tokens.json").read_bytes() == old
    assert g.login("fresh@example.invalid", "synthetic-password")["connected"]
    assert network[-1] == "fresh@example.invalid"


@pytest.mark.parametrize("error", [PermissionError("denied"), OSError("disk full")])
@pytest.mark.parametrize("existing", [False, True])
def test_persistence_failure_is_not_success(tmp_path, network, monkeypatch, error, existing):
    g = seed(tmp_path) if existing else GarminService(tmp_path)
    old_client = g._client
    token_file = tmp_path / "garmin_tokens.json"
    old = token_file.read_bytes() if existing else None
    monkeypatch.setattr(Client, "dump", lambda *a: (_ for _ in ()).throw(error))
    with pytest.raises(GarminError, match="writable"):
        g.login("fresh@example.invalid", "synthetic-password")
    assert g._client is old_client
    assert (token_file.read_bytes() if token_file.exists() else None) == old
    if not existing:
        assert g.status()["state"] == "disconnected"


@pytest.mark.parametrize("error,state", [
    (GarminConnectAuthenticationError("rejected"), "reconnect_required"),
    (GarminConnectConnectionError("network"), "unavailable"),
    (GarminConnectTooManyRequestsError("throttled"), "unavailable"),
])
def test_restore_failure_preserves_cache(tmp_path, network, monkeypatch, error, state):
    seed(tmp_path)
    token_file = tmp_path / "garmin_tokens.json"
    old = token_file.read_bytes()
    monkeypatch.setattr(Client, "connectapi", lambda *a, **kw: (_ for _ in ()).throw(error))
    monkeypatch.setattr("garminconnect.time.sleep", lambda _: None)
    status = GarminService(tmp_path).status()
    assert status["state"] == state
    assert not status["connected"]
    assert status["error"]
    assert token_file.read_bytes() == old


def test_failure_kind_ignores_suppressed_context():
    try:
        try:
            raise GarminConnectAuthenticationError("unrelated")
        except GarminConnectAuthenticationError:
            raise GarminConnectConnectionError("network") from None
    except GarminConnectConnectionError as error:
        assert module._failure_kind(error) == "unavailable"


def test_failure_kind_preserves_http_rejection_in_cause():
    response = Response()
    response.status_code = 401
    try:
        try:
            raise HTTPError("rejected", response=response)
        except HTTPError as error:
            raise GarminConnectAuthenticationError("wrapped") from error
    except GarminConnectAuthenticationError as error:
        assert module._failure_kind(error) == "reconnect_required"


@pytest.mark.parametrize("payload", ["not json", "{}"])
def test_malformed_cache_is_unavailable(tmp_path, network, payload):
    (tmp_path / "garmin_tokens.json").write_text(payload)
    assert GarminService(tmp_path).status()["state"] == "unavailable"
    assert (tmp_path / "garmin_tokens.json").read_text() == payload


def test_failed_credentials_and_profile_leave_previous_session(tmp_path, network, monkeypatch):
    g = seed(tmp_path)
    old_client = g._client
    old = (tmp_path / "garmin_tokens.json").read_bytes()
    monkeypatch.setattr(Client, "_mobile_login_cffi", lambda *a: (_ for _ in ()).throw(GarminConnectAuthenticationError("bad")))
    with pytest.raises(GarminConnectAuthenticationError):
        g.login("fresh@example.invalid", "synthetic-password")
    assert g._client is old_client
    assert (tmp_path / "garmin_tokens.json").read_bytes() == old
    monkeypatch.setattr(Client, "_mobile_login_cffi", lambda self, *a: setattr(self, "di_token", "synthetic-new"))
    monkeypatch.setattr(Client, "connectapi", lambda *a, **kw: (_ for _ in ()).throw(GarminConnectAuthenticationError("bad profile")))
    monkeypatch.setattr("garminconnect.time.sleep", lambda _: None)
    with pytest.raises(GarminConnectAuthenticationError):
        g.login("fresh@example.invalid", "synthetic-password")
    assert g._client is old_client
    assert (tmp_path / "garmin_tokens.json").read_bytes() == old


def start_mfa(g, monkeypatch):
    monkeypatch.setattr(Client, "_mobile_login_cffi", lambda *a: (_ for _ in ()).throw(_MFARequired()))
    monkeypatch.setattr(Client, "_mfa_client_state", lambda self: {"synthetic": True})
    assert g.login("runner@example.invalid", "synthetic-password")["needs_mfa"]


def test_mfa_failure_success_and_refresh_target(tmp_path, network, monkeypatch):
    g = seed(tmp_path)
    old = (tmp_path / "garmin_tokens.json").read_bytes()
    start_mfa(g, monkeypatch)
    monkeypatch.setattr(Client, "_complete_mfa", lambda *a: (_ for _ in ()).throw(GarminConnectAuthenticationError("bad code")))
    with pytest.raises(GarminConnectAuthenticationError):
        g.submit_mfa("synthetic-code")
    assert (tmp_path / "garmin_tokens.json").read_bytes() == old
    monkeypatch.setattr(Client, "_complete_mfa", lambda self, code: setattr(self, "di_token", "synthetic-mfa"))
    assert g.submit_mfa("synthetic-code")["connected"]
    assert g._pending_mfa is None
    assert g.client().client._tokenstore_path == str(tmp_path)
    g.client().client.di_token = "synthetic-refreshed"
    g.client().client._persist_tokens()
    assert json.loads((tmp_path / "garmin_tokens.json").read_text())["di_token"] == "synthetic-refreshed"
    assert GarminService(tmp_path).status()["connected"]


def test_new_login_and_logout_invalidate_mfa(tmp_path, network, monkeypatch):
    g = GarminService(tmp_path)
    start_mfa(g, monkeypatch)
    monkeypatch.setattr(Client, "_mobile_login_cffi", lambda self, *a: setattr(self, "di_token", "synthetic-new"))
    assert g.login("fresh@example.invalid", "synthetic-password")["connected"]
    with pytest.raises(GarminError):
        g.submit_mfa("obsolete")
    start_mfa(g, monkeypatch)
    g.logout()
    assert g._pending_mfa is None
    assert g._client is None
    assert not (tmp_path / "garmin_tokens.json").exists()
    with pytest.raises(GarminError):
        g.submit_mfa("obsolete")


def test_logout_deletion_failure_visible(tmp_path, network, monkeypatch):
    g = seed(tmp_path)
    start_mfa(g, monkeypatch)
    monkeypatch.setattr(type(tmp_path), "unlink", lambda *a, **kw: (_ for _ in ()).throw(PermissionError("denied")))
    with pytest.raises(GarminError, match="writable"):
        g.logout()
    assert g._client is None
    assert g._pending_mfa is None
    assert (tmp_path / "garmin_tokens.json").exists()


def test_per_user_isolation_and_environment_logout(tmp_path, network, monkeypatch):
    monkeypatch.setattr(module, "TOKEN_DIR", tmp_path)
    users = module._PerUser()
    a, b = users.for_user(1), users.for_user(2)
    assert a.token_dir == tmp_path
    assert b.token_dir == tmp_path / "users" / "2"
    seed(a.token_dir)
    b.login("other@example.invalid", "synthetic-password")
    monkeypatch.setenv("GARMINTOKENS", str(b.token_dir))
    a.logout()
    assert not (a.token_dir / "garmin_tokens.json").exists()
    assert (b.token_dir / "garmin_tokens.json").exists()
    assert b.token_dir.stat().st_mode & 0o777 == 0o700


def test_logout_serializes_with_inflight_login(tmp_path, network, monkeypatch):
    g = GarminService(tmp_path)
    entered, release = Event(), Event()
    credential = Client._mobile_login_cffi

    def blocked(*a):
        entered.set()
        assert release.wait(5)
        credential(*a)

    monkeypatch.setattr(Client, "_mobile_login_cffi", blocked)
    with ThreadPoolExecutor(2) as pool:
        login = pool.submit(g.login, "runner@example.invalid", "synthetic-password")
        assert entered.wait(5)
        logout = pool.submit(g.logout)
        release.set()
        login.result()
        logout.result()
    assert g.status()["state"] == "disconnected"


def test_initial_login_refresh_target_and_active_status_no_network(tmp_path, network, monkeypatch):
    g = seed(tmp_path)
    monkeypatch.setattr(Client, "connectapi", lambda *a: pytest.fail("active status must not validate remotely"))
    assert g.status()["connected"]
    assert g.client().client._tokenstore_path == str(tmp_path)
    g.client().client.di_token = "synthetic-refreshed"
    g.client().client._persist_tokens()
    assert json.loads((tmp_path / "garmin_tokens.json").read_text())["di_token"] == "synthetic-refreshed"


@pytest.mark.parametrize("existing", [False, True])
def test_mfa_persistence_failure(tmp_path, network, monkeypatch, existing):
    g = seed(tmp_path) if existing else GarminService(tmp_path)
    old_client = g._client
    path = tmp_path / "garmin_tokens.json"
    old = path.read_bytes() if existing else None
    start_mfa(g, monkeypatch)
    monkeypatch.setattr(Client, "_complete_mfa", lambda self, code: setattr(self, "di_token", "synthetic-mfa"))
    monkeypatch.setattr(Client, "dump", lambda *a: (_ for _ in ()).throw(OSError("full")))
    with pytest.raises(GarminError, match="writable"):
        g.submit_mfa("synthetic-code")
    assert g._client is old_client
    assert g._pending_mfa is None
    assert (path.read_bytes() if path.exists() else None) == old


def test_atomic_writer_failure_keeps_old_file(tmp_path, network, monkeypatch):
    g = seed(tmp_path)
    old = (tmp_path / "garmin_tokens.json").read_bytes()
    monkeypatch.setattr(type(tmp_path), "replace", lambda *a: (_ for _ in ()).throw(OSError("replace failed")))
    with pytest.raises(GarminError, match="writable"):
        g.login("fresh@example.invalid", "synthetic-password")
    assert (tmp_path / "garmin_tokens.json").read_bytes() == old
    assert list(tmp_path.glob("*.tmp")) == []


def test_unreadable_cache_is_unavailable(tmp_path, network, monkeypatch):
    seed(tmp_path)
    old = (tmp_path / "garmin_tokens.json").read_bytes()
    monkeypatch.setattr(Client, "load", lambda *a: (_ for _ in ()).throw(PermissionError("denied")))
    assert GarminService(tmp_path).status()["state"] == "unavailable"
    assert (tmp_path / "garmin_tokens.json").read_bytes() == old


def test_retired_client_cannot_rewrite_new_session(tmp_path, network):
    g = seed(tmp_path)
    old = g.client().client
    g.login("fresh@example.invalid", "synthetic-password")
    saved = (tmp_path / "garmin_tokens.json").read_bytes()
    old.di_token = "synthetic-obsolete"
    old._persist_tokens()
    assert (tmp_path / "garmin_tokens.json").read_bytes() == saved
    assert old._tokenstore_path is None


def test_refresh_during_restore_is_saved_only_after_validation(tmp_path, network, monkeypatch):
    seed(tmp_path)
    old = (tmp_path / "garmin_tokens.json").read_bytes()
    monkeypatch.setattr(Client, "_token_expires_soon", lambda self: True)

    def refresh(client):
        assert client._tokenstore_path is None
        client.di_token = "synthetic-restored-refresh"
        client._persist_tokens()
        assert (tmp_path / "garmin_tokens.json").read_bytes() == old

    monkeypatch.setattr(Client, "_refresh_session", refresh)
    assert GarminService(tmp_path).status()["connected"]
    assert json.loads((tmp_path / "garmin_tokens.json").read_text())["di_token"] == "synthetic-restored-refresh"


@pytest.fixture
def api_client(tmp_path, network, monkeypatch):
    from fastapi.testclient import TestClient

    from app import main

    g = GarminService(tmp_path)
    monkeypatch.setattr(main, "garmin", g)
    monkeypatch.setattr(main.auth, "request_user", lambda request: 1)
    monkeypatch.setattr(main.auth, "touch", lambda uid: None)
    monkeypatch.setattr(main.demo, "is_demo", lambda uid: False)
    monkeypatch.setattr(main.S, "meta_get", lambda *a: {"synced_at": "2026-11-01"})
    return TestClient(main.app), g


def test_api_restart_and_status_contract(api_client, network, monkeypatch):
    from app import main

    client, service = api_client
    assert client.get("/api/garmin/status").json() == {
        "connected": False, "state": "disconnected", "last_sync": "2026-11-01",
    }
    assert client.post("/api/garmin/login", json={"email": "runner@example.invalid", "password": "synthetic-password"}).json()["connected"]
    monkeypatch.setattr(main, "garmin", GarminService(service.token_dir))
    status = client.get("/api/garmin/status").json()
    assert status["connected"] and status["state"] == "connected"
    assert status["last_sync"] == "2026-11-01"
    assert network == ["runner@example.invalid"]


def test_api_errors_are_safe_and_logout_failure_is_visible(api_client, network, monkeypatch):
    from app import i18n

    client, g = api_client
    # Isolate request-language behavior from the test suite's user-language cache.
    monkeypatch.setattr(i18n, "user_lang", lambda uid: None)
    seed(g.token_dir)
    monkeypatch.setattr(Client, "dump", lambda *a: (_ for _ in ()).throw(OSError("sensitive-diagnostic")))
    result = client.post("/api/garmin/login", json={"email": "runner@example.invalid", "password": "synthetic-password"})
    assert result.status_code == 400
    assert "writable" in result.json()["detail"]
    assert "sensitive-diagnostic" not in result.text
    result = client.post("/api/garmin/login", json={"email": "runner@example.invalid", "password": "synthetic-password"}, headers={"Accept-Language": "es"})
    assert "permiso de escritura" in result.json()["detail"]
    monkeypatch.setattr(type(g.token_dir), "unlink", lambda *a, **kw: (_ for _ in ()).throw(PermissionError("sensitive-diagnostic")))
    result = client.post("/api/garmin/logout")
    assert result.status_code == 400
    assert "writable" in result.json()["detail"]
    assert "sensitive-diagnostic" not in result.text


def test_api_mfa_contract_and_failure_message(api_client, monkeypatch):
    client, g = api_client
    from app import i18n

    monkeypatch.setattr(i18n, "user_lang", lambda uid: None)
    start_mfa(g, monkeypatch)
    response = client.post("/api/garmin/login", json={"email": "runner@example.invalid", "password": "synthetic-password"})
    assert response.json() == {"connected": False, "needs_mfa": True}
    monkeypatch.setattr(Client, "_complete_mfa", lambda *a: (_ for _ in ()).throw(GarminConnectAuthenticationError("sensitive-diagnostic")))
    response = client.post("/api/garmin/mfa", json={"code": "synthetic-code"})
    assert response.status_code == 400
    assert "sensitive-diagnostic" not in response.text
    monkeypatch.setattr(Client, "_complete_mfa", lambda self, code: setattr(self, "di_token", "synthetic-mfa"))
    assert client.post("/api/garmin/mfa", json={"code": "synthetic-code"}).json()["connected"]


def test_api_recovery_states_and_reset(api_client, monkeypatch):
    client, g = api_client
    seed(g.token_dir)
    monkeypatch.setattr(Client, "connectapi", lambda *a, **kw: (_ for _ in ()).throw(GarminConnectConnectionError("sensitive-diagnostic")))
    monkeypatch.setattr("garminconnect.time.sleep", lambda _: None)
    response = client.get("/api/garmin/status")
    assert response.json()["state"] == "unavailable"
    assert "sensitive-diagnostic" not in response.text
    monkeypatch.setattr(Client, "connectapi", lambda *a, **kw: (_ for _ in ()).throw(GarminConnectAuthenticationError("sensitive-diagnostic")))
    assert client.get("/api/garmin/status").json()["state"] == "reconnect_required"
    assert client.post("/api/garmin/logout").status_code == 200
    assert client.get("/api/garmin/status").json()["state"] == "disconnected"


@pytest.mark.parametrize("http_status,state,message", [
    (401, "reconnect_required", "rejected"),
    (403, "reconnect_required", "rejected"),
    (429, "unavailable", "limiting requests"),
    (503, "unavailable", "temporarily unavailable"),
])
def test_restore_classifies_real_transport_responses(tmp_path, network, monkeypatch, http_status, state, message):
    seed(tmp_path)
    saved = (tmp_path / "garmin_tokens.json").read_bytes()
    response = Response()
    response.status_code = http_status
    response._content = b'{"message": "sensitive-diagnostic"}'
    monkeypatch.setattr(Client, "connectapi", CONNECTAPI)
    monkeypatch.setattr("requests.Session.request", lambda *a, **kw: response)
    monkeypatch.setattr(Client, "_refresh_session", lambda self: None)
    monkeypatch.setattr("garminconnect.time.sleep", lambda _: None)
    status = GarminService(tmp_path).status()
    assert status["state"] == state
    assert message in status["error"]
    assert "sensitive-diagnostic" not in status["error"]
    assert (tmp_path / "garmin_tokens.json").read_bytes() == saved


@pytest.mark.parametrize("previous", ["none", "saved", "active"])
def test_status_preserves_pending_mfa(tmp_path, network, monkeypatch, previous):
    g = seed(tmp_path) if previous != "none" else GarminService(tmp_path)
    if previous == "saved":
        g = GarminService(tmp_path)
    start_mfa(g, monkeypatch)
    pending = g._pending_mfa
    monkeypatch.setattr(Client, "connectapi", lambda *a, **kw: pytest.fail("MFA status must not restore old tokens"))
    assert g.status() == {"connected": False, "needs_mfa": True}
    assert g._pending_mfa is pending


def test_lazy_data_restore_does_not_cancel_pending_mfa(tmp_path, network, monkeypatch):
    seed(tmp_path)
    g = GarminService(tmp_path)
    start_mfa(g, monkeypatch)
    pending = g._pending_mfa
    assert g.client().client.di_token == "synthetic-session"
    assert g._pending_mfa is pending
    assert g.status()["needs_mfa"]
    monkeypatch.setattr(Client, "_complete_mfa", lambda self, code: setattr(self, "di_token", "synthetic-mfa"))
    assert g.submit_mfa("synthetic-code")["connected"]
    assert g._pending_mfa is None
    assert g.client().client.di_token == "synthetic-mfa"


@pytest.mark.parametrize("failure", ["code", "profile", "persistence"])
def test_api_status_reports_whether_mfa_is_retryable(api_client, monkeypatch, failure):
    client, g = api_client
    start_mfa(g, monkeypatch)
    if failure == "code":
        monkeypatch.setattr(Client, "_complete_mfa", lambda *a: (_ for _ in ()).throw(GarminConnectAuthenticationError("bad code")))
    else:
        monkeypatch.setattr(Client, "_complete_mfa", lambda self, code: setattr(self, "di_token", "synthetic-mfa"))
        if failure == "profile":
            monkeypatch.setattr(Client, "connectapi", lambda *a, **kw: (_ for _ in ()).throw(GarminConnectAuthenticationError("bad profile")))
            monkeypatch.setattr("garminconnect.time.sleep", lambda _: None)
        else:
            monkeypatch.setattr(Client, "dump", lambda *a: (_ for _ in ()).throw(OSError("full")))
    assert client.post("/api/garmin/mfa", json={"code": "synthetic-code"}).status_code == 400
    status = client.get("/api/garmin/status").json()
    assert bool(status.get("needs_mfa")) == (failure == "code")
    assert not status["connected"]
    if failure != "code":
        assert status["state"] == "disconnected"
