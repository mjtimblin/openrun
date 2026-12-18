import datetime as dt
import json
import random
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import anthropic
import httpx
import openai
import pytest
from sqlmodel import Session, SQLModel, create_engine, select

from app import demo, i18n, nutrition
from app import services as S
from app.ai import coach
from app.ai.measurements import Measurements, ToolInputError
from app.db import Activity, PlannedWorkout, User
from app.integrations import orycron
from app.integrations.garmin import workout_to_garmin
from app.tenancy import as_user
from app.units import METRIC_POLICY, MILE_M


@pytest.fixture
def database(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'measurements.db'}")
    monkeypatch.setattr(i18n, "user_lang", lambda _: None)
    SQLModel.metadata.create_all(engine)
    with Session(engine) as s:
        s.add_all([User(id=1, username="one"), User(id=2, username="two")])
        s.commit()
    yield engine
    engine.dispose()


def test_nutrition_targets_keep_profile_and_recalculate_macros(database):
    with as_user(1), Session(database) as s:
        profile = nutrition.Profile(age=30, weight=70, height=180, sex='male', activity='low', goal='gain')
        nutrition.save_profile(profile, s)
        original = coach.run_tool(s, 'get_nutrition', {})
        assert original['targets']['calories'] == 2266
        updated = coach.run_tool(s, 'update_nutrition_targets', {'overrides': {'calories': 2000}})
        assert updated['targets']['protein'] == 100 and updated['targets']['fiber'] == 28
        reset = coach.run_tool(s, 'update_nutrition_targets', {'reset': ['calories']})
        assert reset['targets'] == original['targets']
        assert nutrition.nutrition_profile(s) == profile.model_dump()


@pytest.mark.parametrize("units,language", [("metric", "en"), ("imperial", "es")])
def test_all_tools_with_training_data(database, monkeypatch, units, language):
    today = dt.date.today()
    tomorrow = (today + dt.timedelta(days=1)).isoformat()
    yesterday = (today - dt.timedelta(days=1)).isoformat()
    token = i18n.set_request_lang(language)
    monkeypatch.setattr(S, "race_weather", lambda *_, **__: {"temp": 20, "dew": 10, "wind_kmh": 16.09344,
                                                            "rain_pct": 0, "hadley_f": 123, "slowdown_pct": 0})
    monkeypatch.setattr(orycron, "_get", lambda _: "<p>Recorrido:</p><p>Media maratón; 9,123456 km</p>")
    monkeypatch.setattr(S.garmin, "workout_account_id", lambda: "fixture")
    monkeypatch.setattr(S.garmin, "upload_workout", lambda row: "123")
    monkeypatch.setattr(S.garmin, "schedule_workout", lambda *_: None)
    monkeypatch.setattr(S.garmin, "delete_workout", lambda *_: None)
    try:
        with as_user(1), Session(database) as s:
            S.update_settings(s, unit_system=units)
            demo._seed(s, today, random.Random(1312))
            s.add(Activity(date=today.isoformat(), external_id="test:run", data={"name": "Old 5 km run",
                           "distance_m": 5000, "duration_s": 1500, "raw": {"private_field": 42}}))
            s.commit()
            context = Measurements.resolve(s)
            seen = set()

            def tool(name, /, **args):
                result = coach.run_tool(s, name, args)
                seen.add(name)
                assert result["units"] == context.legend and result["contract_revision"] == context.revision
                wire = json.dumps(result, ensure_ascii=False, allow_nan=False)
                assert context.accepts(wire)
                for private in ('"distance_m"', '"weekly_km"', '"pace_s_km"', '"private_field"', '"hadley_f"',
                                '"splits"', '"title_measurements"', '"prescription_policy"', '"raw"'):
                    assert private not in wire
                return result

            revision = {"contract_revision": context.revision}
            strength = tool('get_strength')
            exercise = {'id': 'squat', 'name': 'Squat', 'loads': {'shared': {'weight': 85}}}
            edit = dict(action='exercise', payload=exercise, revision=strength['revision'], **revision)
            preview = tool('change_strength', **edit)
            assert tool('change_strength', **edit, approval=preview['approval'])['ok']
            assert tool('get_strength')['exercises']['squat']['loads']['shared']['weight'] == pytest.approx(85)
            milk = nutrition.FoodIn(name='Milk', fdc_id=123, serving='100 g', nutrients={'calories': 50, 'protein': 3},
                                    measures=[nutrition.Measure(label='1 cup', grams=244)])
            monkeypatch.setattr(nutrition, 'search', lambda q: [milk] if q == 'milk' else [])
            result = tool('search_foods', source='usda', query='milk')['foods'][0]
            assert 'food_id' not in result and result['measures'][0]['grams'] == 244
            food_id = tool('import_usda_food', query='milk', fdc_id=result['fdc_id'])['food']['food_id']
            assert tool('set_food_favorite', food_id=food_id, favorite=True)['food']['favorite']
            assert tool('search_foods', source='favorites')['foods'][0]['food_id'] == food_id
            oats = tool('create_food', name='Oats', serving='bowl', nutrients={'calories': 300})['food']
            parts = [{'food_id': food_id, 'measure': 0, 'quantity': 1}, {'food_id': oats['food_id'], 'quantity': 1}]
            recipe = tool('create_recipe', name='Porridge', ingredients=parts, portions=2)['food']
            assert recipe['nutrients']['calories'] == 211
            logged = tool('log_food', date=tomorrow, meal='snacks', food_id=recipe['food_id'], quantity=1)['entry']
            assert 'protein' in tool('get_nutrition', date=tomorrow)['incomplete']
            moved = tool('update_meal_entry', entry_id=logged['entry_id'], date=today.isoformat(), meal='dinner')['entry']
            assert moved['entry_id'] == logged['entry_id'] and moved['nutrients']['calories'] == 211
            assert not tool('get_nutrition', date=tomorrow)['entries']
            entry = tool('log_food', date=yesterday, meal='breakfast', **parts[0])['entry']
            assert entry['nutrients']['calories'] == 122
            copy = tool('update_meal_entry', entry_id=entry['entry_id'], copy=True, meal='lunch', quantity=50)['entry']
            assert copy['unit'] == 'g' and copy['entry_id'] != entry['entry_id']
            tool('update_nutrition_targets', overrides={'calories': 2100, 'protein': 100})
            day = tool('get_nutrition', date=yesterday)
            assert day['totals']['calories'] == 147 and day['targets']['calories'] == 2100
            assert 'sodium' in day['incomplete'] and 'sodium' not in day['totals']
            assert tool('update_nutrition_targets', reset=['protein'])['overrides'] == {'calories': 2100}
            assert tool('delete_meal_entry', entry_id=copy['entry_id'])['ok']
            assert tool('search_foods', source='custom')['foods'] == [oats]
            assert tool('search_foods', source='recipes', query='PORR')['foods'] == [recipe]
            rid = recipe['food_id']
            detail = tool('get_food', food_id=rid)['food']
            assert detail['portions'] == 2 and detail['ingredients'][0]['unit'] == '1 cup'
            assert detail['ingredients'][0]['quantity'] == 1 and detail['ingredients'][0]['measure'] == 0
            updated = tool('update_food', food_id=oats['food_id'], nutrients={'protein': 10})['food']
            assert updated['nutrients'] == {'calories': 300, 'protein': 10}
            assert tool('get_food', food_id=rid)['food']['nutrients']['protein'] == pytest.approx(8.66)
            changed = tool('update_recipe', food_id=rid, portions=1, ingredients=[{**parts[0], 'quantity': .5}, parts[1]])['food']
            assert changed['nutrients']['calories'] == 361 and changed['name'] == 'Porridge'
            assert tool('delete_food', food_id=rid)['ok']
            assert tool('search_foods', source='recipes')['foods'] == []
            assert tool('get_nutrition', date=today.isoformat())['entries'][0]['nutrients']['calories'] == 361
            profile = tool("get_athlete_profile")
            assert profile["hr_zones"] and profile["paces"]["easy"]
            assert profile["events"]["half"]["distance"] == 21097.5 / context.scale
            assert tool("update_athlete_profile", weekly_distance=32000 / context.scale, **revision)["weekly_distance"] == pytest.approx(32000 / context.scale)
            assert tool("get_plan_overview")["plan"]["weeks"]
            assert tool("get_workouts", start=yesterday, end=tomorrow)["workouts"]
            runs = tool("get_recent_activities")["activities"]
            activity = next(row for row in runs if row["duration_s"] == 1500 and row["distance"] == 5000 / context.scale)
            assert activity["name"] == "Activity"
            assert activity["pace"] == ("8:03/mi" if context.imperial else "5:00/km")
            assert tool("get_activity", activity_id=activity["id"])["analysis"]
            readiness = tool("get_readiness")
            assert readiness["last_14_days"] and tool("get_training_load")["series"]
            assert readiness["readiness"]["as_of"] == S.training_today(s).isoformat()
            assert readiness["decision"]["status"] == S.readiness_view(s)["decision"]["status"]
            assert tool("calculate_vdot", event="half", time="1:42:00", save=True, **revision)["predictions"]["half"]
            assert tool("get_personal_records")["records"]["all"]
            assert tool("get_race_predictions")["consensus"]
            race = next(row for row in tool("list_races")["races"] if row["priority"] == "A")
            strategy = tool("get_race_strategy", id=race["id"])
            partial = strategy["segments"][-1]
            assert 0 < partial["distance"] < 1 and partial["to"] == strategy["course"]["distance"]
            assert strategy["weather"]["temperature"] == (68 if context.imperial else 20)
            assert strategy["weather"]["wind_speed"] == pytest.approx(10 if context.imperial else 16.09344)
            assert strategy["fuel"]["breakfast_carbs_g"] and strategy["fuel"]["gel_distances"]
            courses = tool("search_race_calendar", external_id="orycron:42")["events"][0]["courses"]
            assert courses[0]["distance"] == pytest.approx(9123.456 / context.scale)
            assert courses[1]["distance"] == 21097.5 / context.scale
            race = tool("add_race", name="Catalog race", date=tomorrow, priority="C", external_id="orycron:42",
                        course_option=1, **revision)["race"]
            assert race["distance"] == courses[0]["distance"]
            assert tool("delete_race", id=race["id"])["ok"]
            missing = S.save_custom_workout(s, yesterday, "Missed session", "threshold",
                                            [{"kind": "run", "duration_type": "time", "duration_value": 600}], "", "high")
            tool("get_missed_sessions")
            tool("reschedule_missed", id=missing["id"], accept=False)
            assert s.get(PlannedWorkout, missing["id"]).status == "skipped"
            tool("adapt_today_to_readiness")
            tool("not_feeling_100", days=2)
            assert tool("report_break", days=8, reason="travel")["easy_days"] > 0
            created = tool("create_workout", date=tomorrow, title="Easy run", type="easy", description="Easy effort",
                           intensity="low", steps=[{"kind": "run", "duration_type": "distance", "duration_value": .125,
                                                   "zone": "easy"}], **revision)
            assert created["steps"][0]["duration_value"] == .125
            assert tool("move_workout", id=created["id"], date=(today + dt.timedelta(days=2)).isoformat())["moved"]
            assert tool("push_to_garmin", ids=[created["id"]])["uploads"] == [{"id": created["id"], "ok": True}]
            assert tool("delete_workout", id=created["id"])["ok"]
            assert tool("add_extra_run", date=tomorrow, distance=5000 / context.scale, **revision)["distance"] == pytest.approx(5000 / context.scale)
            assert tool("generate_plan", goal="short_road", days_per_week=3, level="intermediate",
                        current_weekly_distance=32000 / context.scale, **revision)["plan"]["goal"] == "short_road"
            assert seen == {definition["name"] for definition in coach.TOOLS}
    finally:
        i18n.reset_request_lang(token)


def test_nested_writes_have_identical_canonical_values(database):
    stored = []
    for uid, units, rep in ((1, "metric", .125 * MILE_M / 1000), (2, "imperial", .125)):
        with as_user(uid), Session(database) as s:
            S.update_athlete(s, vdot=45)
            S.create_plan(s, {"goal": "base", "days_per_week": 3, "current_weekly_km": 24})
            S.update_settings(s, unit_system=units)
            revision = Measurements.resolve(s).revision
            args = {"contract_revision": revision, "title": "Short repeats", "type": "intervals", "intensity": "high",
                    "description": "Tall posture", "date": dt.date.today().isoformat(), "steps": [
                        {"kind": "repeat", "repeat": 3, "steps": [
                            {"kind": "repeat", "repeat": 2, "steps": [
                                {"kind": "run", "duration_type": "distance", "duration_value": rep, "zone": "interval"},
                                {"kind": "recovery", "duration_type": "time", "duration_value": 37}]}]}]}
            created = coach.run_tool(s, "create_workout", args)
            args.update(replace_id=created["id"], steps=created["steps"])
            first, second = args["steps"][0]["steps"][0]["steps"]
            assert first["duration_value"] == rep and second["duration_value"] == 37
            with pytest.raises(ToolInputError):
                coach.run_tool(s, "create_workout", args)  # read-only target pace is not a write field
            first.pop("target_pace")
            replaced = coach.run_tool(s, "create_workout", args)
            assert replaced["id"] == created["id"]
            row = s.exec(select(PlannedWorkout).where(PlannedWorkout.id == created["id"])).one()
            assert row.data["prescription_policy"] == METRIC_POLICY
            garmin_steps = workout_to_garmin(row.data)["workoutSegments"][0]["workoutSteps"]
            stored.append((row.data["steps"], garmin_steps))
    assert stored[0] == stored[1]


@pytest.mark.parametrize("units,fast,slow,foreign", [
    ("metric", "5:00/km", "6:00/km", "70 degrees F"),
    ("imperial", "8:03/mi", "9:39/mi", "20 grados C"),
])
def test_reply_paces_and_weather_use_the_contract(units, fast, slow, foreign):
    context = Measurements(units, "revision")
    assert context.accepts_reply(f"{fast}–{slow}")
    assert not context.accepts_reply(f"{slow}–{fast}")
    assert not context.accepts_reply(foreign)


@pytest.mark.parametrize("provider", ["gemini", "anthropic"])
def test_committed_tool_history_survives_provider_failure(database, monkeypatch, provider):
    monkeypatch.setenv("OPENRUN_PROVIDER", provider)
    monkeypatch.setattr(coach, "system_prompt", lambda *_: "Test system prompt")
    request = httpx.Request("POST", "https://example.invalid")
    date = dt.date.today().isoformat()

    with as_user(1), Session(database) as s:
        context = Measurements.resolve(s)
        args = {"date": date, "distance": 3, "contract_revision": context.revision}
        if provider == "anthropic":
            block = {"type": "tool_use", "id": "t1", "name": "add_extra_run", "input": args}
            tool = SimpleNamespace(**block, model_dump=lambda **_: block.copy())
            first = SimpleNamespace(stop_reason="tool_use", content=[tool])
            client_name, family = "_client", "anthropic_turn"
            error = anthropic.APIConnectionError(request=request)
        else:
            tool = SimpleNamespace(id="t1", function=SimpleNamespace(name="add_extra_run", arguments=json.dumps(args)))
            first = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[tool]))])
            client_name, family = "_openai_client", "oa_turn"
            error = openai.APIConnectionError(request=request)
        replies = iter([first, error])
        requests = []

        def create(**kwargs):
            requests.append(kwargs)
            result = next(replies)
            if isinstance(result, Exception):
                raise result
            return result

        monkeypatch.setattr(coach, client_name, lambda: SimpleNamespace(
            beta=SimpleNamespace(messages=SimpleNamespace(create=create)),
            chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
        ))
        assert coach.chat(s, "Add an extra run")['tools'] == [{"tool": "add_extra_run", "ok": True}]
        assert len(requests) == 2
        with Session(database) as fresh:
            assert fresh.exec(select(PlannedWorkout).where(PlannedWorkout.date == date)).one()
            history = coach.visible_history(fresh)
            assert history[0]["text"] == "Add an extra run"
            assert history[1]["tools"] == ["add_extra_run"]
            assert not coach._history(fresh, context, family)


@pytest.mark.parametrize("provider", ["gemini", "anthropic"])
@pytest.mark.parametrize("units,message", [
    ("imperial", "Add a five-kilometre run"), ("imperial", "Corre veintidós kilómetros"),
    ("metric", "Add a mile tomorrow"), ("metric", "Corre tres millas"),
])
def test_spelled_out_foreign_input_never_reaches_provider(database, monkeypatch, provider, units, message):
    monkeypatch.setenv("OPENRUN_PROVIDER", provider)

    def unexpected_client():
        pytest.fail("Explicit foreign measurement reached the provider")

    monkeypatch.setattr(coach, "_client", unexpected_client)
    monkeypatch.setattr(coach, "_openai_client", unexpected_client)
    with as_user(1), Session(database) as s:
        S.update_settings(s, unit_system=units)
        context = Measurements.resolve(s)
        assert coach.chat(s, message)["reply"] == context.clarification()
        assert not context.accepts_reply(message)
        assert context.context_text(message) is None


@pytest.mark.parametrize("use_ai", [False, True])
def test_coaching_fallbacks_hide_foreign_titles(database, monkeypatch, use_ai):
    today = dt.date.today()
    monkeypatch.setattr(S, "readiness_today", lambda _: {"status": "green", "score": 90})
    monkeypatch.setattr(S, "ai_allowed", lambda *_: use_ai)
    monkeypatch.setattr(coach, "complete", lambda *args: "Try five kilometres.")
    with as_user(1), Session(database) as s:
        S.update_settings(s, unit_system="imperial")
        context = Measurements.resolve(s)
        title = "Tempo 6 km"
        S.save_custom_workout(s, today.isoformat(), title, "threshold",
                              [{"kind": "run", "duration_type": "time", "duration_value": 600}], "", "high")
        readiness = S.readiness_view(s, explain=True)
        last_week = today - dt.timedelta(days=today.weekday() + 7)
        review = S.weekly_review(s, last_week.isoformat(), ai=use_ai)
        assert readiness["workout"]["title"] == title
        assert any(title in item for item in review["facts"]["proxima_semana"]["clave"])
        for prose in (readiness["explanation"], review["comment"]):
            assert prose and title not in prose and context.accepts_reply(prose)
        assert S.meta_get(s, "readiness_explain")["text"] == readiness["explanation"]
        assert S.meta_get(s, "weekly_reviews")[last_week.isoformat()]["comment"] == review["comment"]


def test_unit_update_waits_through_internal_tool_commits(database, monkeypatch):
    reached_commit, updating, continue_tool, updated = Event(), Event(), Event(), Event()
    original = S.get_athlete

    def pause_after_first_commit(*args, **kwargs):
        if not reached_commit.is_set():
            reached_commit.set()
            assert continue_tool.wait(5)
        return original(*args, **kwargs)

    monkeypatch.setattr(S, "get_athlete", pause_after_first_commit)

    def run_tool():
        with as_user(1), Session(database) as s:
            return coach.run_tool(s, "report_break", {"days": 8, "reason": "travel"})

    def change_units():
        with as_user(1), Session(database) as s:
            updating.set()
            S.update_settings(s, unit_system="imperial")
            updated.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        tool = pool.submit(run_tool)
        assert reached_commit.wait(5)
        settings = pool.submit(change_units)
        try:
            assert updating.wait(5)
            assert not updated.wait(.2)
        finally:
            continue_tool.set()
        assert tool.result(timeout=5)["units"]["distance"] == "km"
        settings.result(timeout=5)
    with as_user(1), Session(database) as s:
        assert Measurements.resolve(s).units == "imperial"
        assert S.meta_get(s, "breaks")["items"][-1]["days"] == 8
