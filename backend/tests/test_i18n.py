import os
import tempfile

os.environ.setdefault("OPENRUN_DB", os.path.join(tempfile.mkdtemp(), "i18n.db"))
os.environ["OPENRUN_SCHEDULER"] = "0"

import re  # noqa: E402
from string import Formatter  # noqa: E402

from sqlmodel import Session  # noqa: E402

from app import i18n  # noqa: E402
from app.db import User, engine, init_db  # noqa: E402
from app.i18n import _  # noqa: E402
from app.locales.en import EN  # noqa: E402
from app.locales.es import ES  # noqa: E402
from app.locales.legacy import LEGACY_MESSAGES  # noqa: E402
from app.tenancy import as_user  # noqa: E402
from app.training import strength  # noqa: E402
from app.training import workouts as W  # noqa: E402
from app.training.vdot import training_paces  # noqa: E402


def _user(lang):
    init_db()
    with Session(engine) as s:
        u = User(username=f"u-{lang}", lang=lang)
        s.add(u)
        s.commit()
        s.refresh(u)
        return u.id


def test_english_by_default_and_spanish_per_user():
    init_db()
    paces = training_paces(45)
    assert W.easy_run(paces, 8).title == "Easy run 8 km"
    with as_user(_user("es")):
        assert W.easy_run(paces, 8).title == "Rodaje suave 8 km"
        assert strength.session("base")["exercises"][0]["name"] == "Sentadilla goblet"
    with as_user(_user("en")):
        assert strength.session("base")["title"] == "General strength"


def test_request_language_when_no_user():
    tok = i18n.set_request_lang(i18n.parse_accept_language("es-ES,es;q=0.9,en;q=0.8"))
    try:
        assert _("auth.signInRequired") == "Inicia sesión"
    finally:
        i18n.reset_request_lang(tok)
    assert i18n.parse_accept_language("fr-FR, de") is None
    assert i18n.parse_accept_language("es;q=0.2, en-GB;q=0.8") == "en"
    assert i18n.parse_accept_language("es;q=0, english") is None


def _message_fields(message):
    def placeholders(text):
        return {field for _, field, _, _ in Formatter().parse(text) if field is not None}

    if isinstance(message, str):
        return placeholders(message)
    assert message.keys() == {"one", "other"}
    fields = placeholders(message["other"])
    assert "n" in fields
    assert placeholders(message["one"]) == fields
    return fields


def test_catalogs_share_ids_and_placeholders():
    assert EN.keys() == ES.keys()
    assert set(LEGACY_MESSAGES.values()) <= EN.keys()
    assert all(re.fullmatch(r"[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+", key) for key in EN)
    for key in EN:
        assert type(EN[key]) is type(ES[key]), key
        assert _message_fields(EN[key]) == _message_fields(ES[key]), key


def test_server_message_ids_match_catalogs():
    """Check literal IDs, including deferred and measurement-aware messages."""
    import ast
    from pathlib import Path

    app = Path(__file__).resolve().parents[1] / "app"
    used = set()
    for f in app.rglob("*.py"):
        if "locales" in f.parts:
            continue
        for n in ast.walk(ast.parse(f.read_text())):
            if not isinstance(n, ast.Call) or not n.args:
                continue
            name = n.func.id if isinstance(n.func, ast.Name) else getattr(n.func, "attr", None)
            if (name in ("_", "N_", "all_langs", "measurement_title")
                    and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str)):
                key = n.args[0].value
                used.add(key)
                if key not in EN or name == "N_" or any(arg.arg is None for arg in n.keywords):
                    continue
                supplied = {kw.arg for kw in n.keywords}
                if name == "measurement_title":
                    meters = n.args[1]
                    if not isinstance(meters, ast.Dict) or not all(isinstance(k, ast.Constant) for k in meters.keys):
                        continue
                    supplied.update(k.value for k in meters.keys if isinstance(k, ast.Constant))
                assert supplied == _message_fields(EN[key]), f"{f}:{n.lineno}: {key}"
    assert not (used - EN.keys()), sorted(used - EN.keys())
    assert not (EN.keys() - used), sorted(EN.keys() - used)


def test_server_plural_messages_use_the_count_in_both_languages():
    assert i18n.all_langs("service.ranRuns", distance="5 km", n=1) == {
        "You ran 5 km in 1 run.", "Corriste 5 km en 1 salida.",
    }
    assert i18n.all_langs("service.ranRuns", distance="5 km", n=2) == {
        "You ran 5 km in 2 runs.", "Corriste 5 km en 2 salidas.",
    }


def test_old_and_new_workout_titles_can_be_localized():
    workout = W.easy_run(training_paces(45), 8).to_dict()
    old_workout = {**workout, "title_measurements": {
        **workout["title_measurements"], "template": "Easy run {km}",
    }}
    old_workout["title_measurements"].pop("message_id")
    assert workout["title_measurements"]["message_id"] == "workout.title.easyRun"
    token = i18n.set_request_lang("es")
    try:
        for saved in (workout, old_workout):
            assert W.present_workout(saved)["title"] == "Rodaje suave 8 km"
    finally:
        i18n.reset_request_lang(token)


def test_hash_routes_follow_language():
    with as_user(None):
        for language, today, settings in (("es", "hoy", "ajustes"), ("en", "today", "settings")):
            tok = i18n.set_request_lang(language)
            try:
                assert i18n.route("today") == f"/#{today}"
                assert i18n.route("settings") == f"/#{settings}"
            finally:
                i18n.reset_request_lang(tok)


def test_sign_in_message_follows_browser_language():
    from fastapi.testclient import TestClient

    from app import main, tenancy

    # conftest's training owner is not an authenticated HTTP account. In isolation,
    # the first test may create that owner with Spanish, otherwise leaking into this test.
    token = tenancy.set_user(None)
    try:
        c = TestClient(main.app, client=("203.0.113.5", 5000))
        assert c.get("/api/athlete", headers={"Accept-Language": "es-ES"}).json()["detail"] == "Inicia sesión"
        assert c.get("/api/athlete", headers={"Accept-Language": "en"}).json()["detail"] == "Please sign in"
    finally:
        tenancy.reset_user(token)


def test_manifest_urls_use_localized_metadata():
    from fastapi.testclient import TestClient

    from app.main import app

    client = TestClient(app)
    for path in ("/manifest.webmanifest", "/api/manifest.webmanifest"):
        response = client.get(path, headers={"Accept-Language": "es-ES"})
        assert response.status_code == 200
        assert response.json()["lang"] == "es"
        assert response.json()["description"] == ES["api.openSourceRunningCoach"]
        assert response.json()["shortcuts"][0]["name"] == ES["navigation.today"]
