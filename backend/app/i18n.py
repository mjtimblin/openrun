"""Translate server messages by ID: workouts, notifications, analysis and errors.

The language is the current user's (User.lang, chosen in Settings), else the request's
  Accept-Language (login screen), else OPENRUN_LANG, else English. Stored message IDs can be
  translated on display; user-written text stays as entered.
"""

from __future__ import annotations

import os
from contextvars import ContextVar

from .locales.en import EN
from .locales.es import ES
from .locales.legacy import LEGACY_MESSAGES

LANGS = ("en", "es")
CATALOGS = {"en": EN, "es": ES}
DEFAULT = os.environ.get("OPENRUN_LANG", "en") if os.environ.get("OPENRUN_LANG") in LANGS else "en"
_request_lang: ContextVar[str | None] = ContextVar("openrun_lang", default=None)
_user_lang: dict[int, str | None] = {}  # cache: user id -> lang


def parse_accept_language(header: str | None) -> str | None:
    best_lang = None
    best_quality = 0.0
    for part in (header or "").split(","):
        tag, _, parameter = part.partition(";")
        base = tag.strip().lower().split("-", 1)[0]
        if base not in LANGS:
            continue
        quality = 1.0
        if parameter:
            key, _, value = parameter.partition("=")
            if key.strip().lower() != "q":
                continue
            try:
                quality = float(value)
            except ValueError:
                continue
        if best_quality < quality <= 1.0:
            best_lang, best_quality = base, quality
    return best_lang


def set_request_lang(lang: str | None):
    return _request_lang.set(lang)


def reset_request_lang(token) -> None:
    _request_lang.reset(token)


def request_lang() -> str | None:
    """The browser's language for this request (Accept-Language), if supported."""
    return _request_lang.get()


def user_lang(uid: int) -> str | None:
    if uid not in _user_lang:
        from sqlmodel import Session

        from .db import User, engine

        try:
            with Session(engine) as s:
                u = s.get(User, uid)
        except Exception:  # noqa: BLE001 - no database yet (startup, tests): fall back
            return None
        if not u:
            return None
        _user_lang[uid] = u.lang
    return _user_lang[uid]


def forget_user(uid: int) -> None:
    _user_lang.pop(uid, None)


def lang() -> str:
    from .tenancy import _current

    uid = _current.get()
    return (user_lang(uid) if uid else None) or _request_lang.get() or DEFAULT


def _render(message: str | dict[str, str], **kw) -> str:
    if isinstance(message, dict):
        # For integer counts, English and Spanish use CLDR's `one` at 1.
        # Other categories with identical wording (such as Spanish `many`) use `other`.
        message = message["one"] if abs(kw["n"]) == 1 else message["other"]
    return message.format(**kw) if kw else message


def _(message_id: str, **kw) -> str:
    """Translate a message ID, falling back to the English catalog."""
    return _render(CATALOGS.get(lang(), EN).get(message_id, EN[message_id]), **kw)


class _DeferredMessage(str):
    pass


def N_(message_id: str) -> str:
    """Mark an ID for deferred translation (for example, in a module-level constant)."""
    return _DeferredMessage(message_id)


def translate_deferred(value: str) -> str:
    """Translate a marked ID in a structure that also holds literal values."""
    return _(value) if isinstance(value, _DeferredMessage) else value


def translate_saved_message(value: str, **kw) -> str:
    """Read a stored ID or old English template; preserve literal text without an ID."""
    message_id = LEGACY_MESSAGES.get(value, value)
    if message_id in EN:
        return _(message_id, **kw)
    return value.format(**kw) if kw else value


def language_name() -> str:
    return {"es": "Spanish", "en": "English"}[lang()]


def all_langs(message_id: str, **kw) -> set[str]:
    """The text in every language: for matching notes stored before a language switch."""
    return {_render(catalog.get(message_id, EN[message_id]), **kw) for catalog in CATALOGS.values()}


# Hash routes are part of the UI, so they follow the language too (frontend/src/routes.ts).
ROUTES: dict[str, dict[str, str]] = {
    "today": {"en": "today", "es": "hoy"},
    "plan": {"en": "plan", "es": "plan"},
    "activities": {"en": "activities", "es": "actividades"},
    "races": {"en": "races", "es": "carreras"},
    "progress": {"en": "progress", "es": "progreso"},
    "coach": {"en": "coach", "es": "coach"},
    "settings": {"en": "settings", "es": "ajustes"},
}


def route(name: str) -> str:
    """Front-end hash path for a tab, in the current language."""
    return "/#" + ROUTES[name].get(lang(), ROUTES[name]["en"])
