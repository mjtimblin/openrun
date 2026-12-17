from __future__ import annotations

import datetime as dt
import logging
import math
import os
import re
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import Body, Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from sqlmodel import Session
from starlette.concurrency import run_in_threadpool
from starlette.routing import Match, Route
from starlette.types import Receive, Scope, Send

from . import auth, demo, i18n, mcp_http, nutrition, offsite, scheduler, tenancy
from . import services as S
from .ai import coach
from .db import get_session, init_db
from .i18n import _
from .integrations import orycron, zepp
from .integrations.garmin import auth_error_message, garmin, workout_to_garmin
from .training import load
from .training.plan import StartWeekError
from .training.vdot import RACE_DISTANCES_M, parse_time, race_predictions, training_paces, vdot_from_race


@asynccontextmanager
async def lifespan(app: FastAPI):
    auth.check_config()
    security = mcp_http.transport_settings(os.getenv("OPENRUN_PUBLIC_URL", ""))
    init_db()
    auth.ensure_admin()
    app.state.mcp_security = security
    app.state.mcp_manager = mcp_http.create_manager(security)
    stop = threading.Event()
    try:
        async with app.state.mcp_manager.run():
            if os.getenv("OPENRUN_SCHEDULER", "1") == "1":
                scheduler.start(stop)
            yield
    finally:
        stop.set()


app = FastAPI(title="OpenRun", lifespan=lifespan)
mcp_route = Route(mcp_http.PATH, mcp_http.Endpoint(), name="mcp", include_in_schema=False)
app.router.routes.append(mcp_route)


class WebCORSMiddleware(CORSMiddleware):
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # Keep dev frontend preflight handling out of the exact MCP route.
        if mcp_route.matches(scope)[0] is Match.FULL:
            await self.app(scope, receive, send)
        else:
            await super().__call__(scope, receive, send)


app.add_middleware(WebCORSMiddleware, allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
                   allow_methods=["*"], allow_headers=["*"])
DB = Depends(get_session)
app.include_router(nutrition.router)


# ---------------------------------------------------------------- access control (see app/auth.py)

SECURITY_HEADERS = {"X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", "X-Frame-Options": "DENY"}


@app.middleware("http")
async def access_control(request: Request, call_next):
    path = request.url.path
    is_mcp = mcp_route.matches(request.scope)[0] is Match.FULL
    public = path in ("/api/health", "/api/manifest.webmanifest") or path.startswith("/api/auth")
    lang = i18n.parse_accept_language(request.headers.get("accept-language"))
    ltok = i18n.set_request_lang(lang)
    try:
        if is_mcp:
            uid = await run_in_threadpool(auth.request_personal_token_user, request)
            origins = request.headers.getlist("origin")
            invalid_origin = origins and (len(origins) != 1 or origins[0] not in request.app.state.mcp_security.allowed_origins)
        else:
            uid = auth.request_user(request) if path.startswith("/api/") else None
            invalid_origin = False

        if invalid_origin:
            resp = PlainTextResponse("Invalid Origin header", status_code=403)
        elif (is_mcp or (path.startswith("/api/") and not public)) and uid is None:
            headers = {"WWW-Authenticate": "Bearer"} if is_mcp else None
            resp = JSONResponse({"detail": _("auth.signInRequired")}, status_code=401, headers=headers)
        elif uid is not None and (is_mcp or demo.blocked(request.method, path)) and demo.is_demo(uid):
            resp = JSONResponse({"detail": _("api.notAvailableDemo")}, status_code=403)
        else:
            if uid is not None:
                auth.touch(uid)
            if is_mcp:
                request.state.mcp_user_id = uid
                request.state.mcp_lang = lang
            tok = tenancy.set_user(uid)
            try:
                resp = await call_next(request)
            finally:
                tenancy.reset_user(tok)
    finally:
        i18n.reset_request_lang(ltok)
    if is_mcp:
        resp.headers["Cache-Control"] = "no-store"
    for k, v in SECURITY_HEADERS.items():
        resp.headers.setdefault(k, v)
    if auth.is_https(request):
        resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    return resp


@app.get("/manifest.webmanifest", include_in_schema=False)
@app.get("/api/manifest.webmanifest", include_in_schema=False)
def manifest_webmanifest():
    """PWA install metadata in the reader's language (Chrome fetches this without a session)."""
    return JSONResponse({
        "name": "OpenRun",
        "short_name": "OpenRun",
        "description": _("api.openSourceRunningCoach"),
        "lang": i18n.lang(),
        "start_url": i18n.route("today"),
        "scope": "/",
        "display": "standalone",
        "background_color": "#0B0D10",
        "theme_color": "#0E9F8E",
        "icons": [
            {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png"},
            {"src": "/maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
            {"src": "/icon.svg", "sizes": "any", "type": "image/svg+xml"},
        ],
        "shortcuts": [
            {"name": _("navigation.today"), "url": i18n.route("today")},
            {"name": _("navigation.coach"), "url": i18n.route("coach")},
        ],
    }, media_type="application/manifest+json", headers={"Cache-Control": "private, no-cache", "Vary": "Accept-Language"})


@app.get("/api/health")
def health(deep: bool = False):
    """Liveness for Docker/Coolify. deep=1 (uptime monitor) also checks the database and that the
    background scheduler is still ticking; any problem answers 503."""
    if not deep:
        return {"ok": True}
    from sqlalchemy import text

    from .db import engine

    problems = []
    try:
        with engine.connect() as c:
            c.execute(text("SELECT 1"))
    except Exception as e:  # noqa: BLE001
        problems.append(f"db: {e}")
    st = scheduler.STATE
    if st["running"]:
        ref = st["last_tick"] or st.get("started")
        age = (dt.datetime.now() - dt.datetime.fromisoformat(ref)).total_seconds() if ref else 0
        if age > max(600, 10 * st.get("interval_s", 60)):
            problems.append(f"scheduler stalled ({int(age)} s without running)")
    if st.get("backup_error"):
        problems.append(f"backup: {st['backup_error']}")
    body = {"ok": not problems, "problems": problems, "scheduler": {k: st.get(k) for k in ("running", "last_tick", "last_backup")}}
    return body if not problems else JSONResponse(body, status_code=503)


def _me(uid: int | None) -> dict | None:
    u = auth.get_user(uid) if uid else None
    return {"id": u.id, "username": u.username, "name": u.name, "is_admin": u.is_admin, "lang": u.lang, "is_demo": bool(u.is_demo)} if u else None


class LoginIn(BaseModel):
    username: str = ""
    password: str = ""
    pin: str = ""  # old clients


def _with_session(user, request: Request, body: dict) -> JSONResponse:
    resp = JSONResponse(body)
    resp.set_cookie(auth.COOKIE, auth.make_session(user), max_age=auth.SESSION_DAYS * 86400, httponly=True,
                    samesite="lax", secure=auth.is_https(request))
    return resp


@app.get("/api/auth")
def auth_status(request: Request):
    uid = auth.request_user(request)
    return {"authed": uid is not None, "local": auth.is_local(request), "user": _me(uid), "open_signup": auth.OPEN_SIGNUP,
            "demo": demo.enabled()}


@app.post("/api/auth/demo")
def auth_demo(request: Request):
    """Sign in to the shared demo account (only when OPENRUN_DEMO=1)."""
    if not demo.enabled():
        raise HTTPException(404)
    user = demo.demo_user()
    return _with_session(user, request, {"authed": True, "user": _me(user.id)})


@app.post("/api/auth")
def auth_login(body: LoginIn, request: Request):
    user, err = auth.login(request, body.username, body.password or body.pin)
    if not user:
        raise HTTPException(429 if err == auth.too_many_attempts() else 401, err)
    return _with_session(user, request, {"authed": True, "user": _me(user.id)})


@app.post("/api/auth/logout")
def auth_logout():
    resp = JSONResponse({"authed": False})
    resp.delete_cookie(auth.COOKIE)
    return resp


class RegisterIn(BaseModel):
    code: str = ""
    username: str
    name: str = ""
    password: str
    privacy: bool = False  # accepted the privacy notice


class ResetIn(BaseModel):
    code: str
    password: str


USERNAME_RE = re.compile(r"^[a-z0-9._-]{3,30}$")


@app.get("/api/auth/invite/{code}")
def invite_check(code: str, request: Request):
    inv, err = auth.check_invite(request, code)
    if not inv:
        raise HTTPException(404, err)
    return {"ok": True, "note": inv.note}


@app.post("/api/auth/register")
def auth_register(body: RegisterIn, request: Request):
    from sqlmodel import Session as _S

    from .db import Invite, User, engine

    inv = None
    if not body.privacy:
        raise HTTPException(400, _("api.pleaseAcceptPrivacyNotice"))
    if not auth.OPEN_SIGNUP or body.code:
        inv, err = auth.check_invite(request, body.code)
        if not inv:
            raise HTTPException(403, err)
    username = body.username.strip().lower()
    if not USERNAME_RE.match(username):
        raise HTTPException(400, _("api.usernameThreeThirtyCharacters"))
    if problem := auth.password_problem(body.password):
        raise HTTPException(400, problem)
    if auth.find_user(username):
        raise HTTPException(409, _("api.usernameAlreadyExists"))
    with _S(engine) as s:
        user = User(username=username, name=body.name.strip() or username, password_hash=auth.hash_password(body.password),
                    created_at=dt.datetime.now().isoformat(timespec="seconds"), lang=i18n.request_lang(),
                    privacy_accepted_at=dt.datetime.now().isoformat(timespec="seconds"))
        s.add(user)
        s.commit()
        s.refresh(user)
        i18n.forget_user(user.id)
        if inv:
            inv = s.get(Invite, inv.code)
            inv.used_by = user.id
            s.add(inv)
            s.commit()
        return _with_session(user, request, {"authed": True, "user": _me(user.id)})


@app.get("/api/auth/reset/{code}")
def reset_check(code: str, request: Request):
    inv, err = auth.check_invite(request, code, kind="reset")
    if not inv:
        raise HTTPException(404, err)
    u = auth.get_user(inv.reset_user)
    if not u:
        raise HTTPException(404, _("common.invalidExpiredLink"))
    return {"ok": True, "username": u.username, "name": u.name}


@app.post("/api/auth/reset")
def reset_password(body: ResetIn, request: Request):
    """Set a new password with a one-time link created by an administrator (no email needed)."""
    from sqlmodel import Session as _S

    from .db import Invite, User, engine

    inv, err = auth.check_invite(request, body.code, kind="reset")
    if not inv:
        raise HTTPException(403, err)
    if problem := auth.password_problem(body.password):
        raise HTTPException(400, problem)
    with _S(engine) as s:
        u = s.get(User, inv.reset_user)
        if not u:
            raise HTTPException(404, _("common.invalidExpiredLink"))
        u.password_hash = auth.hash_password(body.password)
        s.add(u)
        row = s.get(Invite, inv.code)
        row.used_by = u.id
        s.add(row)
        s.commit()
        s.refresh(u)
        return _with_session(u, request, {"authed": True, "user": _me(u.id)})


# ---------------------------------------------------------------- account & users (admin)


def _require_admin() -> None:
    u = auth.get_user(tenancy.current_user_id())
    if not u or not u.is_admin:
        raise HTTPException(403, _("api.administratorsOnly"))


class AccountIn(BaseModel):
    name: str | None = None
    lang: str | None = None
    current_password: str | None = None
    new_password: str | None = None


@app.get("/api/account")
def account_get(s: Session = DB):
    from .db import User
    has_token = bool(s.get(User, tenancy.current_user_id()).api_token_hash)
    return {**_me(tenancy.current_user_id()), "ai": S.ai_usage(s), "has_token": has_token}


@app.post("/api/account/token")
def account_token_new():
    """Personal API token for the MCP server (Claude Desktop, Gemini CLI…). Shown once."""
    return {"token": auth.new_personal_token(tenancy.current_user_id())}


@app.delete("/api/account/token")
def account_token_revoke():
    auth.revoke_personal_token(tenancy.current_user_id())
    return {"ok": True}


@app.put("/api/account")
def account_put(body: AccountIn, request: Request):
    from sqlmodel import Session as _S

    from .db import User, engine

    uid = tenancy.current_user_id()
    with _S(engine) as s:
        u = s.get(User, uid)
        if u.is_demo and (body.name is not None or body.new_password):
            raise HTTPException(403, _("api.notAvailableDemo"))
        if body.name is not None:
            u.name = body.name.strip()[:60] or u.username
        if body.lang is not None:
            if body.lang not in i18n.LANGS:
                raise HTTPException(400, _("api.unsupportedLanguage"))
            u.lang = body.lang
            i18n.forget_user(uid)
        if body.new_password:
            if u.password_hash and not auth.verify_password(body.current_password or "", u.password_hash):
                raise HTTPException(400, _("api.currentPasswordNotCorrect"))
            if problem := auth.password_problem(body.new_password):
                raise HTTPException(400, problem)
            u.password_hash = auth.hash_password(body.new_password)
        s.add(u)
        s.commit()
        s.refresh(u)
        # a new password invalidates old sessions: hand this device a fresh one
        return _with_session(u, request, _me(uid)) if body.new_password else _me(uid)


@app.get("/api/account/export")
def account_export(s: Session = DB):
    import json

    from fastapi.responses import Response

    data = S.export_user(s, tenancy.current_user_id())
    name = f"openrun-{data['account']['username']}-{dt.date.today().isoformat()}.json"
    return Response(json.dumps(data, ensure_ascii=False, indent=1, default=str), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


class DeleteAccountIn(BaseModel):
    password: str = ""


@app.post("/api/account/delete")
def account_delete(body: DeleteAccountIn):
    """Delete my account and all my data. Administrators can't (they own the server)."""
    uid = tenancy.current_user_id()
    u = auth.get_user(uid)
    if u.is_admin or u.is_demo:
        raise HTTPException(403, _("api.accountTDeletedHere"))
    if not auth.verify_password(body.password, u.password_hash):
        raise HTTPException(400, _("api.currentPasswordNotCorrect"))
    S.delete_user(uid)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.COOKIE)
    return resp


@app.get("/api/users")
def users_list():
    from sqlmodel import Session as _S
    from sqlmodel import select

    from .db import Activity, Invite, Meta, User, engine

    _require_admin()
    with _S(engine) as s:
        users = s.exec(select(User).order_by(User.id)).all()
        counts: dict[int, int] = {}
        for a in s.exec(select(Activity).execution_options(all_users=True)).all():
            counts[a.user_id] = counts.get(a.user_id, 0) + 1
        now = dt.datetime.now().isoformat(timespec="seconds")
        invites = [i.model_dump() for i in s.exec(select(Invite).order_by(Invite.created_at.desc())).all()
                   if not i.used_by and i.expires_at > now and i.reset_user is None]
        syncs = {m.user_id: m.value.get("synced_at") for m in
                 s.exec(select(Meta).where(Meta.key == "garmin_metrics").execution_options(all_users=True)).all()}
        today = dt.date.today().isoformat()
        used = {m.user_id: m.value.get("count", 0) for m in s.exec(select(Meta).where(Meta.key == "ai_usage").execution_options(all_users=True)).all()
                if m.value.get("date") == today}
        return {"users": [{**_me(u.id), "created_at": u.created_at, "activities": counts.get(u.id, 0),
                           "last_seen_at": u.last_seen_at, "garmin": (garmin.for_user(u.id).token_dir / "garmin_tokens.json").exists(),
                           "garmin_synced_at": syncs.get(u.id),
                           "ai_today": used.get(u.id, 0), "ai_limit": S.ai_limit(u.id), "ai_limit_custom": u.ai_daily_limit is not None}
                          for u in users],
                "invites": invites, "ai_default_limit": S.AI_DEFAULT_LIMIT,
                "backup": {"last": scheduler.STATE.get("last_backup"), "offsite": offsite.enabled(),
                           "last_offsite": scheduler.STATE.get("last_offsite"), "error": scheduler.STATE.get("backup_error")}}


class UserLimitIn(BaseModel):
    ai_daily_limit: int | None = None  # None = default


@app.put("/api/users/{uid}/limits")
def user_limits(uid: int, body: UserLimitIn):
    from sqlmodel import Session as _S

    from .db import User, engine

    _require_admin()
    with _S(engine) as s:
        u = s.get(User, uid)
        if not u:
            raise HTTPException(404, _("api.userDoesNotExist"))
        u.ai_daily_limit = None if body.ai_daily_limit is None else max(0, min(body.ai_daily_limit, 1000))
        s.add(u)
        s.commit()
    return {"ok": True, "ai_limit": S.ai_limit(uid)}


class InviteIn(BaseModel):
    note: str | None = None
    days: int = 14


@app.post("/api/users/invites")
def invite_create(body: InviteIn):
    import secrets

    from sqlmodel import Session as _S

    from .db import Invite, engine

    _require_admin()
    now = dt.datetime.now()
    inv = Invite(code=secrets.token_urlsafe(12), created_by=tenancy.current_user_id(), note=(body.note or "")[:80] or None,
                 created_at=now.isoformat(timespec="seconds"),
                 expires_at=(now + dt.timedelta(days=max(1, min(body.days, 60)))).isoformat(timespec="seconds"))
    with _S(engine) as s:
        s.add(inv)
        s.commit()
        s.refresh(inv)
        return inv.model_dump()


@app.post("/api/users/{uid}/reset-link")
def user_reset_link(uid: int):
    """One-time link (valid 3 days) to set a new password; the admin sends it to the user."""
    import secrets

    from sqlmodel import Session as _S
    from sqlmodel import select

    from .db import Invite, User, engine

    _require_admin()
    now = dt.datetime.now()
    with _S(engine) as s:
        u = s.get(User, uid)
        if not u or u.is_demo:
            raise HTTPException(404, _("api.userDoesNotExist"))
        for old in s.exec(select(Invite).where(Invite.reset_user == uid, Invite.used_by.is_(None))).all():
            s.delete(old)
        inv = Invite(code=secrets.token_urlsafe(16), created_by=tenancy.current_user_id(), reset_user=uid,
                     created_at=now.isoformat(timespec="seconds"),
                     expires_at=(now + dt.timedelta(days=3)).isoformat(timespec="seconds"))
        s.add(inv)
        s.commit()
        s.refresh(inv)
        return inv.model_dump()


@app.delete("/api/users/invites/{code}")
def invite_delete(code: str):
    from sqlmodel import Session as _S

    from .db import Invite, engine

    _require_admin()
    with _S(engine) as s:
        inv = s.get(Invite, code)
        if inv:
            s.delete(inv)
            s.commit()
    return {"ok": True}


@app.delete("/api/users/{uid}")
def user_delete(uid: int):
    _require_admin()
    if uid == tenancy.current_user_id():
        raise HTTPException(400, _("api.tDeleteOwnAccount"))
    S.delete_user(uid)
    return {"ok": True}


@app.get("/api/network")
def network_info(request: Request):
    """LAN URLs to open OpenRun from the phone (only meaningful when bound to 0.0.0.0)."""
    import socket

    ips = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 80))  # TEST-NET, nothing is sent
            ips.add(sock.getsockname()[0])
    except OSError:
        pass
    host = os.getenv("OPENRUN_HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "8000"))
    public_url = os.getenv("OPENRUN_PUBLIC_URL", "")
    return {"lan_enabled": host not in ("127.0.0.1", "localhost") and not public_url, "pin_enabled": bool(auth.PASSWORD),
            "urls": [public_url] if public_url else [f"http://{ip}:{port}" for ip in sorted(ips)],
            "public": bool(public_url), "local": auth.is_local(request)}


# ---------------------------------------------------------------- settings, daily routine, analysis, heat


class SettingsIn(BaseModel):
    unit_system: Literal["metric", "imperial"] = "metric"
    timezone: str | None = None
    auto_sync: bool | None = None
    sync_time: str | None = None
    auto_adapt: bool | None = None
    auto_push: bool | None = None
    auto_share_garmin: bool | None = None
    garmin_workout_retention_days: int = Field(default=7, strict=True, gt=0)
    auto_pace: bool | None = None
    run_hour: int | None = None
    lat: float | None = None
    lon: float | None = None
    notify_morning: bool | None = None
    notify_analysis: bool | None = None
    notify_weekly: bool | None = None
    tour_seen: bool | None = None


@app.get("/api/settings")
def settings_get(s: Session = DB):
    return S.get_settings(s)


@app.get("/api/training-day")
def training_day(s: Session = DB):
    timezone = S.get_settings(s)["timezone"]
    today = S.clock.local_date(timezone)
    attempts = [row["last_attempt"] for row in S.meta_get(s, "sync_coverage").values() if row.get("last_attempt")]
    runs = S.meta_get(s, "daily_log").get("items", [])
    if runs:
        attempts.append(runs[-1]["at"])
    return {"date": today.isoformat(), "next_day_at": S.clock.day_bounds(today, timezone)[1].isoformat(),
            "updated_at": max(attempts, default=None)}


@app.put("/api/settings")
def settings_put(body: SettingsIn, s: Session = DB):
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    d = body.model_dump(exclude_unset=True)
    if d.get("timezone") is not None:
        try:
            ZoneInfo(d["timezone"])
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise HTTPException(400, _("api.invalidTrainingTimezone")) from exc
    if "sync_time" in d and not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", d["sync_time"] or ""):
        raise HTTPException(400, _("api.invalidTimeHhMm"))
    if "run_hour" in d and not 0 <= (d["run_hour"] or 0) <= 23:
        raise HTTPException(400, _("api.invalidTime"))
    return S.update_settings(s, **d)


@app.post("/api/daily/run")
def daily_run(s: Session = DB):
    return S.daily_routine(s, force=True)


@app.get("/api/daily/log")
def daily_log(s: Session = DB):
    return S.meta_get(s, "daily_log")


# ---------------------------------------------------------------- push notifications


@app.get("/api/push")
def push_info():
    from . import push
    try:
        key = push.public_key()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(500, _("api.notificationsUnavailable", e=e)) from e
    return {"public_key": key, "devices": push.count(tenancy.current_user_id())}


class PushSubIn(BaseModel):
    endpoint: str
    keys: dict[str, str] = {}


@app.post("/api/push/subscribe")
def push_subscribe(body: PushSubIn):
    from . import push
    try:
        push.subscribe(tenancy.current_user_id(), body.model_dump())
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True, "devices": push.count(tenancy.current_user_id())}


@app.post("/api/push/unsubscribe")
def push_unsubscribe(body: PushSubIn):
    from . import push
    push.unsubscribe(tenancy.current_user_id(), body.endpoint)
    return {"ok": True, "devices": push.count(tenancy.current_user_id())}


@app.post("/api/push/test")
def push_test(s: Session = DB):
    msg = S.today_message(s) or ("OpenRun", _("api.notificationsWorkILl"))
    n = S.notify(s, None, msg[0], msg[1], i18n.route("today"), "test")
    if not n:
        raise HTTPException(400, _("api.noDeviceSubscribedNotification"))
    return {"sent": n}


@app.get("/api/weekly-review")
def weekly_review_get(week: str | None = None, s: Session = DB):
    return S.weekly_review(s, week)


@app.post("/api/weekly-review")
def weekly_review_regen(week: str | None = None, s: Session = DB):
    return S.weekly_review(s, week, regenerate=True)


@app.get("/api/weekly-reviews")
def weekly_reviews(s: Session = DB):
    return S.list_reviews(s)


@app.get("/api/routines")
def routines():
    from .training import strength
    return {"warmup": strength.localized(strength.WARMUP), "mobility": strength.localized(strength.MOBILITY)}


@app.get("/api/activities/{aid}/share.png")
def activity_share_image(aid: int, s: Session = DB):
    try:
        image = S.activity_share_image(s, aid)
    except S.ActivityNotFound as e:
        raise HTTPException(404) from e
    return Response(image, media_type="image/png", headers={"Cache-Control": "private, no-store"})


@app.get("/api/activities/{aid}/detail")
def activity_detail(aid: int, refresh: bool = False, s: Session = DB, refresh_feedback: bool = False):
    try:
        return S.activity_detail(s, aid, refresh, refresh_feedback)
    except ValueError as e:
        raise HTTPException(404, str(e)) from e
    except Exception as e:  # noqa: BLE001 - Garmin down / not connected: say so
        raise HTTPException(502, _("api.couldNotDownloadGarmin", e=e)) from e


@app.get("/api/activities/{aid}/analysis")
def activity_analysis(aid: int, refresh: bool = False, s: Session = DB):
    try:
        return S.load_activity_analysis(s, aid, refresh)
    except S.ActivityNotFound as e:
        raise HTTPException(404) from e
    except S.ActivityAnalysisUnavailable as e:
        raise HTTPException(400, _("api.lapAnalysisOnlyAvailable")) from e
    except S.ActivityLapProviderError as e:
        raise HTTPException(502, _("api.couldNotReadGarmin", e=e.__cause__)) from e


@app.get("/api/activities/{aid}/match")
def activity_match(aid: int, date: dt.date | None = None, s: Session = DB):
    try:
        return S.activity_match_review(s, aid, date)
    except S.ActivityNotFound as e:
        raise HTTPException(404) from e


class ActivityMatchIn(BaseModel):
    action: Literal["link", "unlink", "keep", "enable"]
    expected: str
    workout_id: int | None = None
    workout_token: str | None = None


@app.post("/api/activities/{aid}/match")
def activity_match_change(aid: int, body: ActivityMatchIn, s: Session = DB):
    try:
        return S.change_activity_match(s, aid, **body.model_dump())
    except S.ActivityNotFound as e:
        raise HTTPException(404) from e
    except S.MatchConflict as e:
        return JSONResponse({"detail": {"match_review": e.choices}}, status_code=409)


@app.get("/api/workouts/{wid}/activity-match")
def workout_activity_match(wid: int, date: dt.date | None = None, s: Session = DB):
    try:
        return S.workout_match_review(s, wid, date)
    except S.ActivityNotFound as e:
        raise HTTPException(404) from e


@app.get("/api/pace-insights")
def pace_insights_get(s: Session = DB):
    return {**S.pace_insights(s, apply=False), "auto": S.get_settings(s)["auto_pace"]}


@app.post("/api/pace-insights/apply")
def pace_insights_apply(token: str = Body(embed=True), s: Session = DB):
    return S.pace_insights(s, apply=True, proposal=token)


@app.get("/api/pace-insights/{revision}/undo")
def pace_insights_undo_preview(revision: int, s: Session = DB):
    return S.undo_pace_change(s, revision, preview=True)


@app.post("/api/pace-insights/{revision}/undo")
def pace_insights_undo(revision: int, s: Session = DB):
    return S.undo_pace_change(s, revision)


@app.get("/api/weather")
def weather(date: str | None = None, s: Session = DB):
    try:
        return S.weather_for(s, date or S.training_today(s).isoformat()) or {"available": False}
    except Exception as e:  # noqa: BLE001
        return {"available": False, "error": str(e)}


# ---------------------------------------------------------------- athlete


class AthleteIn(BaseModel):
    weight_kg: float | None = None
    name: str | None = None
    sex: str | None = None
    age: int | None = None
    max_hr: int | None = None
    rest_hr: int | None = None
    lthr: int | None = None
    weekly_km: float | None = None


@app.get("/api/athlete")
def get_athlete(s: Session = DB):
    return S.athlete_profile(s)


@app.put("/api/athlete")
def put_athlete(body: AthleteIn, s: Session = DB):
    return S.update_athlete(s, **body.model_dump())


class RaceIn(BaseModel):
    distance: str
    time: str
    recalibrate: bool = True


@app.post("/api/athlete/race-result")
def race_result(body: RaceIn, s: Session = DB):
    if body.distance not in RACE_DISTANCES_M:
        raise HTTPException(400, _("api.invalidDistance"))
    v = vdot_from_race(RACE_DISTANCES_M[body.distance], parse_time(body.time))
    if body.recalibrate:
        return S.recalibrate_paces(s, v, f"race {body.distance} {body.time}")
    return S.set_race_result(s, body.distance, body.time)


@app.get("/api/vdot")
def calc_vdot(distance: str, time: str):
    v = vdot_from_race(RACE_DISTANCES_M[distance], parse_time(time))
    return {"vdot": round(v, 1), "paces": training_paces(v).as_dict(), "predictions": race_predictions(v)}


@app.get("/api/fitness-estimate")
def fitness_estimate(s: Session = DB):
    return S.fitness_estimate(s)


# ---------------------------------------------------------------- plan


class PlanIn(BaseModel):
    goal: str
    start_date: str | None = None
    race_date: str | None = None
    weeks: int | None = None
    days_per_week: int = Field(4, ge=1, le=7)
    run_days: list[int] | None = Field(None, min_length=1, max_length=7)
    long_run_day: int = Field(6, ge=0, le=6)
    max_weekly_km: float | None = Field(None, gt=0, le=300)
    hills: bool = True
    strength_days: list[int] | None = Field(None, max_length=3)
    current_weekly_km: float = 20
    longest_recent_run_km: float = 10
    level: str = "intermediate"
    recent_race_distance: str | None = None
    recent_race_time: str | None = None
    goal_time: str | None = None
    include_strength: bool = False
    name: str | None = None

    @field_validator("run_days", "strength_days")
    @classmethod
    def _weekdays(cls, v: list[int] | None) -> list[int] | None:
        if v is not None and any(d < 0 or d > 6 for d in v):
            raise ValueError(_("api.weekdayOutOfRange"))
        return sorted(set(v)) if v is not None else None


@app.post("/api/plan")
def create_plan(body: PlanIn, s: Session = DB, preview: bool = False):
    try:
        return S.create_plan(s, body.model_dump(exclude_none=True), preview=preview)
    except StartWeekError as e:
        detail = {"field": "start_date", "message": str(e)}
        if e.earliest_start_date is not None:
            detail["earliest_start_date"] = e.earliest_start_date.isoformat()
        raise HTTPException(400, detail) from e
    except (ValueError, KeyError) as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/plan")
def get_plan(s: Session = DB):
    return S.plan_overview(s)


@app.get("/api/workouts")
def workouts(start: str, end: str, s: Session = DB):
    return S.list_workouts(s, start, end)


@app.get("/api/workouts/{wid}/garmin-json")
def workout_garmin_json(wid: int, s: Session = DB):
    from .db import PlannedWorkout
    pw = s.get(PlannedWorkout, wid)
    if not pw:
        raise HTTPException(404)
    return workout_to_garmin({**pw.data, "date": pw.date})


class ExtraIn(BaseModel):
    date: str
    km: float | None = None


@app.post("/api/workouts/extra")
def add_extra(body: ExtraIn, s: Session = DB):
    return S.add_extra_run(s, body.date, body.km)


class MoveIn(BaseModel):
    date: str
    swap: bool = False


@app.post("/api/workouts/{wid}/move")
def move(wid: int, body: MoveIn, s: Session = DB):
    try:
        return S.move_workout(s, wid, body.date, body.swap)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/workouts/{wid}/alternatives")
def workout_alternatives(wid: int, s: Session = DB):
    try:
        return S.workout_alternatives(s, wid)
    except ValueError as e:
        raise HTTPException(404, str(e)) from e


class SwapIn(BaseModel):
    key: str


@app.post("/api/workouts/{wid}/swap")
def workout_swap(wid: int, body: SwapIn, s: Session = DB):
    try:
        return S.swap_workout(s, wid, body.key)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/workouts/{wid}/change-history")
def workout_change_history(wid: int, s: Session = DB):
    history = S.workout_change_history(s, wid)
    if history is None:
        raise HTTPException(404, _("service.workoutHistoryUnavailable"))
    return history


class RestoreWorkoutIn(BaseModel):
    activity_id: int | None
    status: str


@app.post("/api/workouts/{wid}/change-history/restore")
def restore_workout_change(wid: int, body: RestoreWorkoutIn, s: Session = DB):
    try:
        workout = S.restore_workout_change(s, wid, body.activity_id, body.status)
    except ValueError as e:
        raise HTTPException(409, str(e)) from e
    if workout is None:
        raise HTTPException(404, _("service.workoutHistoryUnavailable"))
    return workout


@app.post("/api/workouts/{wid}/done")
def mark_done(wid: int, s: Session = DB):
    """Manual completion (strength / mobility sessions have no GPS activity to match)."""
    return _change_workout_status(wid, s, skip=False)


@app.post("/api/workouts/{wid}/skip")
def skip(wid: int, s: Session = DB):
    return _change_workout_status(wid, s, skip=True)


def _change_workout_status(wid: int, s: Session, *, skip: bool):
    try:
        workout = S.change_workout_status(s, wid, skip=skip)
    except ValueError as e:
        raise HTTPException(409, str(e)) from e
    if workout is None:
        raise HTTPException(404)
    return workout


@app.delete("/api/workouts/{wid}")
def delete(wid: int, s: Session = DB):
    S.delete_workout(s, wid)
    return {"ok": True}


class FeelIn(BaseModel):
    days: int = 3
    mode: str = "reduce"


@app.post("/api/not-feeling-100")
def not_feeling(body: FeelIn, s: Session = DB):
    return S.not_feeling_well(s, body.days, body.mode)


@app.post("/api/adapt-today")
def adapt_today(s: Session = DB):
    return S.adapt_today(s)


@app.get("/api/onboarding")
def onboarding(s: Session = DB):
    return S.onboarding_state(s)


@app.post("/api/onboarding/done")
def onboarding_done(s: Session = DB):
    return S.onboarding_done(s)


@app.get("/api/replan")
def replan_check(s: Session = DB):
    return S.replan_check(s)


class ReplanIn(BaseModel):
    workout_id: int
    accept: bool


@app.post("/api/replan")
def replan_apply(body: ReplanIn, s: Session = DB):
    try:
        return S.replan_apply(s, body.workout_id, body.accept)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


class BreakIn(BaseModel):
    days: int = Field(ge=1, le=120)
    reason: str = "other"  # illness | injury | travel | other


@app.post("/api/replan/break")
def replan_break(body: BreakIn, s: Session = DB):
    return S.report_break(s, body.days, body.reason)


@app.get("/api/readiness")
def readiness_view(explain: bool = False, s: Session = DB):
    return S.readiness_view(s, explain)


class CheckinIn(BaseModel):
    feel: int | None = Field(None, ge=1, le=5)
    legs: int | None = Field(None, ge=1, le=5)
    sick: bool = False
    note: str | None = None


@app.post("/api/readiness/checkin")
def readiness_checkin(body: CheckinIn, s: Session = DB):
    return S.save_checkin(s, body.feel, body.legs, body.sick, body.note)


class AcceptIn(BaseModel):
    accept: bool


@app.post("/api/readiness/proposal")
def readiness_proposal(body: AcceptIn, s: Session = DB):
    return S.apply_readiness(s, body.accept)


# ---------------------------------------------------------------- garmin


class GarminLogin(BaseModel):
    email: str
    password: str


class MfaIn(BaseModel):
    code: str


@app.get("/api/garmin/status")
def garmin_status(s: Session = DB):
    return {**garmin.status(), "last_sync": S.meta_get(s, "garmin_metrics").get("synced_at")}


@app.get("/api/garmin/coverage")
def garmin_coverage(s: Session = DB):
    return S.sync_status(s)


@app.post("/api/garmin/login")
def garmin_login(body: GarminLogin, s: Session = DB):
    try:
        result = garmin.login(body.email, body.password)
        if result.get("connected"):
            S.meta_set(s, "garmin_connection", {"configured": True})
        return result
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, auth_error_message(e)) from e


@app.post("/api/garmin/mfa")
def garmin_mfa(body: MfaIn, s: Session = DB):
    try:
        result = garmin.submit_mfa(body.code)
        if result.get("connected"):
            S.meta_set(s, "garmin_connection", {"configured": True})
        return result
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, auth_error_message(e)) from e


@app.post("/api/garmin/logout")
def garmin_logout(s: Session = DB):
    try:
        garmin.logout()
        S.meta_set(s, "garmin_connection", {"configured": False})
        S.meta_set(s, "sync_coverage", {})
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, auth_error_message(e)) from e
    return {"ok": True}


@app.post("/api/garmin/sync")
def garmin_sync(days: int = 14, full: bool = False, s: Session = DB):
    try:
        result = S.sync_garmin(s, days, full)
        S.resume_training_decisions(s, {"activities", "laps", "hrv", "sleep", "stats"})
        S.retry_watch_deliveries(s, manual=True)
        return result
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, _("api.syncFailed", e=e)) from e


class PushIn(BaseModel):
    ids: list[int] | None = None
    days: int = 7


@app.post("/api/garmin/push")
def garmin_push(body: PushIn, s: Session = DB):
    return S.push_to_garmin(s, body.ids) if body.ids else S.push_upcoming(s, body.days)


# ---------------------------------------------------------------- wellness / helio strap


@app.post("/api/wellness/import")
async def wellness_import(file: UploadFile = File(...), s: Session = DB):
    rows = zepp.parse_upload(file.filename or "", await file.read())
    for r in rows:
        S.upsert_wellness(s, r)
    return {"imported_days": len(rows), "sample": rows[-3:]}


class HrvReading(BaseModel):
    rr_ms: list[float]
    date: str | None = None
    avg_hr: float | None = None


@app.post("/api/wellness/hrv-reading")
def hrv_reading(body: HrvReading, s: Session = DB):
    """Morning HRV check from the Helio Strap's RR intervals (Web Bluetooth)."""
    value = load.rmssd(body.rr_ms)
    if value is None:
        raise HTTPException(400, _("api.readingTooShortNoisy"))
    row: dict[str, Any] = {"date": body.date or S.training_today(s).isoformat(), "source": "ble", "hrv_rmssd": round(value, 1)}
    if body.avg_hr:
        row["rest_hr"] = round(body.avg_hr)
    S.upsert_wellness(s, row)
    return {"rmssd": round(value, 1), "ln_rmssd": round(__import__("math").log(value), 2), "readiness": S.readiness_today(s)}


@app.get("/api/wellness")
def wellness(days: int = 60, s: Session = DB):
    return {"rows": S.wellness_rows(s, days), "readiness": S.readiness_today(s)}


@app.get("/api/load")
def training_load(days: int = 90, s: Session = DB):
    return S.training_load(s, days)


@app.get("/api/activities")
def activities(days: int = 28, s: Session = DB, all_history: bool = False):
    return S.recent_activities(s, None if all_history else days)


# ---------------------------------------------------------------- AI coach


class ChatIn(BaseModel):
    message: str


@app.post("/api/chat")
def chat(body: ChatIn, s: Session = DB):
    if not S.ai_allowed(s, "chat"):
        return {"reply": S.ai_limit_message(s), "tools": [], "error": True}
    return coach.chat(s, body.message)


@app.post("/api/chat/stream")
def chat_stream(body: ChatIn):
    """Server-sent events: text deltas, tool calls and a final 'done' (the coach answers live)."""
    import json as _json

    from fastapi.responses import StreamingResponse

    from .db import engine

    def events():
        with Session(engine) as s:
            try:
                if not S.ai_allowed(s, "chat"):
                    gen = iter([{"type": "done", "reply": S.ai_limit_message(s), "tools": [], "error": True, "code": "quota"}])
                else:
                    gen = coach.chat_events(s, body.message)
                for ev in gen:
                    yield f"data: {_json.dumps(ev, ensure_ascii=False, default=str)}\n\n"
            except Exception:  # noqa: BLE001 - report failure to the client without exposing diagnostics
                logging.getLogger(__name__).exception("Coach stream failed")
                yield 'data: {"type":"done","tools":[],"error":true}\n\n'

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/chat")
def chat_history(s: Session = DB):
    return coach.visible_history(s)


@app.delete("/api/chat")
def chat_reset(s: Session = DB):
    coach.reset(s)
    return {"ok": True}


# ---------------------------------------------------------------- static frontend (production build)

# ---------------------------------------------------------------- records, predictions, races


@app.get("/api/coach/info")
def coach_info():
    import sys
    backend = Path(__file__).resolve().parents[1]
    public_url = os.getenv("OPENRUN_PUBLIC_URL", "")
    # Keep the bridge's base URL separate from the exact direct MCP endpoint.
    mcp = ({"remote": True, "url": public_url, "image": os.getenv("OPENRUN_IMAGE", "ghcr.io/mandel2000/openrun:latest")} if public_url
           else {"remote": False, "command": sys.executable, "args": ["-m", "app.mcp_server"], "cwd": str(backend)})
    if public_url:
        mcp["http_url"] = public_url.rstrip("/") + mcp_http.PATH
    return {**coach.provider_info(), "mcp": mcp, "demo": demo.is_demo(tenancy.current_user_id())}


class ToolIn(BaseModel):
    args: dict[str, Any] = {}


@app.post("/api/tools/{name}")
def legacy_tool(name: str):
    raise HTTPException(409, "Update the OpenRun MCP bridge and refresh its tools.")


@app.post("/api/tools/v{version}/{name}")
def run_tool(version: int, name: str, body: ToolIn, s: Session = DB):
    """Coach tools over HTTP (used by the local MCP server when OpenRun runs on a server)."""
    from .ai.measurements import CONTRACT_VERSION, tool_error

    if version != CONTRACT_VERSION:
        raise HTTPException(409, "OpenRun tool contract mismatch.")
    if name not in {t["name"] for t in coach.TOOLS}:
        raise HTTPException(404, _("api.unknownTool"))
    try:
        return {"ok": True, "result": coach.run_tool(s, name, body.args), "contract_version": CONTRACT_VERSION}
    except Exception as e:  # noqa: BLE001 - report to the model like the in-app coach does
        return {"ok": False, "error": tool_error(e), "contract_version": CONTRACT_VERSION}


class RecalIn(BaseModel):
    vdot: float
    source: str


@app.post("/api/athlete/recalibrate")
def recalibrate(body: RecalIn, s: Session = DB):
    if not 20 <= body.vdot <= 85:
        raise HTTPException(400, _("api.vdotOutRange"))
    return S.recalibrate_paces(s, body.vdot, body.source)


@app.post("/api/import/history")
async def import_history(files: list[UploadFile] = File(...)):
    """Strava bulk export (.zip), Garmin export (.zip) or loose .fit/.gpx/.tcx(.gz) files.
    Uploads are spooled to temp files (exports can be GBs) and processed in the background."""
    import shutil
    import tempfile

    saved: list[tuple[str, str]] = []
    for f in files:
        name = f.filename or "upload"
        if not re.search(r"\.(zip|fit|gpx|tcx)(\.gz)?$", name, re.I):
            raise HTTPException(400, _("api.unsupportedFormat", name=name))
        fd, path = tempfile.mkstemp(prefix="openrun-import-", suffix="-" + Path(name).name)
        with open(fd, "wb") as out:
            shutil.copyfileobj(f.file, out, 1024 * 1024)
        saved.append((name, path))
    return {"job": S.start_import_job(saved, [p for _, p in saved])}


@app.get("/api/import/history/{job_id}")
def import_status(job_id: str):
    job = S.IMPORT_JOBS.get(job_id)
    if not job or job.get("user_id") != tenancy.current_user_id():
        raise HTTPException(404, _("api.importNotFound"))
    return job


@app.get("/api/records")
def records(s: Session = DB):
    return S.personal_records(s)


@app.get("/api/predictions")
def predictions(s: Session = DB):
    return S.race_time_predictions(s)


class RaceEntryIn(BaseModel):
    name: str | None = None
    date: str | None = None
    distance_m: float | None = None
    priority: str | None = None
    location: str | None = None
    url: str | None = None
    source: str | None = None
    external_id: str | None = None
    goal_time: str | None = None
    result_time: str | None = None
    notes: str | None = None


def _race_fields(body: RaceEntryIn) -> dict:
    d = body.model_dump(exclude_none=True)
    for field in ("goal_time", "result_time"):
        if field not in d:
            continue
        try:
            seconds = parse_time(d.pop(field))
            if not math.isfinite(seconds) or seconds <= 0:
                raise ValueError
        except ValueError as e:
            raise HTTPException(400, _("api.enterValidRaceTime")) from e
        d[field + "_s"] = seconds
    return d


@app.get("/api/races")
def races(s: Session = DB):
    return S.list_races(s)


@app.post("/api/races")
def race_add(body: RaceEntryIn, s: Session = DB):
    d = _race_fields(body)
    if not d.get("name") or not d.get("date"):
        raise HTTPException(400, _("api.nameDateRequired"))
    try:
        return S.add_race(s, d.pop("name"), d.pop("date"), d.pop("distance_m", None), d.pop("priority", "B"), **d)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.put("/api/races/{rid}")
def race_update(rid: int, body: RaceEntryIn, s: Session = DB):
    try:
        return S.update_race(s, rid, **_race_fields(body))
    except ValueError as e:
        raise HTTPException(404, str(e)) from e


@app.delete("/api/races/{rid}")
def race_delete(rid: int, s: Session = DB):
    S.delete_race(s, rid)
    return {"ok": True}


class StrategyIn(BaseModel):
    mode: str | None = None
    target: str | None = None  # "1:32:00"
    start_time: str | None = None  # "10:30"


def _val(fn):
    try:
        return fn()
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/races/{rid}/strategy")
def race_strategy(rid: int, mode: str | None = None, s: Session = DB):
    return _val(lambda: S.race_strategy(s, rid, mode))


@app.put("/api/races/{rid}/strategy")
def race_strategy_save(rid: int, body: StrategyIn, s: Session = DB):
    if body.start_time and not re.match(r"^\d{1,2}:\d{2}$", body.start_time):
        raise HTTPException(400, _("api.startTimeHhMm"))
    return _val(lambda: S.save_race_strategy(s, rid, body.mode, parse_time(body.target) if body.target else None,
                                             body.start_time.zfill(5) if body.start_time else None))


@app.post("/api/races/{rid}/course")
async def race_course_upload(rid: int, file: UploadFile = File(...), s: Session = DB):
    content = await file.read(8_000_001)
    if len(content) > 8_000_000:
        raise HTTPException(413, _("api.fileTooLargeMax"))
    return _val(lambda: S.set_race_course(s, rid, file.filename or "recorrido.gpx", _unzip_track(content)))


class CourseUrlIn(BaseModel):
    url: str


def _unzip_track(content: bytes) -> bytes:
    if content[:2] == b"PK":  # organisers often ship the GPX zipped
        import io
        import zipfile
        with zipfile.ZipFile(io.BytesIO(content)) as z:
            name = next((n for n in z.namelist() if n.lower().endswith((".gpx", ".tcx", ".kml"))), None)
            if not name:
                raise HTTPException(400, _("api.zipHasNoGpx"))
            return z.read(name)
    return content


def _public_https(url: str) -> None:
    """Only fetch https URLs on public addresses (no SSRF into the server's network)."""
    import ipaddress
    import socket
    from urllib.parse import urlparse

    u = urlparse(url)
    if u.scheme != "https" or not u.hostname:
        raise HTTPException(400, _("api.urlMustStartHttps"))
    try:
        addrs = {ai[4][0] for ai in socket.getaddrinfo(u.hostname, 443)}
    except OSError as e:
        raise HTTPException(400, _("api.cannotFind", host=u.hostname)) from e
    if any(not ipaddress.ip_address(a.split("%")[0]).is_global for a in addrs):
        raise HTTPException(400, _("api.addressNotAllowed"))


@app.post("/api/races/{rid}/course/url")
def race_course_url(rid: int, body: CourseUrlIn, s: Session = DB):
    import httpx

    _public_https(body.url)
    try:
        with httpx.stream("GET", body.url, timeout=20, follow_redirects=False) as resp:
            resp.raise_for_status()
            content = b""
            for chunk in resp.iter_bytes():
                content += chunk
                if len(content) > 8_000_000:
                    raise HTTPException(413, _("api.fileTooLargeMax"))
    except httpx.HTTPError as e:
        raise HTTPException(400, _("api.couldNotDownload", e=e)) from e
    name = body.url.rsplit("/", 1)[-1].split("?")[0] or "recorrido.gpx"
    return _val(lambda: S.set_race_course(s, rid, name, _unzip_track(content)))


@app.delete("/api/races/{rid}/course")
def race_course_delete(rid: int, s: Session = DB):
    return _val(lambda: S.clear_race_course(s, rid))


@app.post("/api/races/{rid}/strategy/push")
def race_strategy_push(rid: int, s: Session = DB):
    return _val(lambda: S.push_race_strategy(s, rid))


@app.get("/api/race-calendar")
def race_calendar(q: str = "", all: bool = False):
    try:
        items = orycron.upcoming(include_non_running=all)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, _("api.couldNotReadRace", e=e)) from e
    ql = q.lower().strip()
    return [i for i in items if not ql or ql in i["name"].lower()]


@app.get("/api/race-calendar/{eid}")
def race_calendar_event(eid: str):
    try:
        return orycron.event(eid)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, _("api.couldNotReadRaceLabel", e=e)) from e


DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/{path:path}")
    def spa(path: str):
        f = DIST / path
        if path and f.is_file() and f.resolve().is_relative_to(DIST.resolve()):
            if path == "sw.js":  # must always be revalidated so new builds roll out
                return FileResponse(f, headers={"Cache-Control": "no-cache"}, media_type="text/javascript")
            if path.endswith(".webmanifest"):
                return FileResponse(f, media_type="application/manifest+json")
            return FileResponse(f)
        # index.html must not be cached: it points to the hashed bundle of the current build
        return FileResponse(DIST / "index.html", headers={"Cache-Control": "no-cache"})
