import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlmodel import Session, SQLModel, create_engine

from app import nutrition, tenancy
from app.db import Athlete, get_session


@pytest.fixture
def client(tmp_path):
    engine = create_engine(f'sqlite:///{tmp_path}/food.db')
    SQLModel.metadata.create_all(engine)

    def session():
        with Session(engine) as s:
            yield s

    with Session(engine) as s:
        s.add(Athlete(age=30, weight_kg=75))
        s.commit()
    app = FastAPI()
    app.include_router(nutrition.router)
    app.dependency_overrides[get_session] = session
    with TestClient(app, base_url='http://testserver/api/nutrition/') as c:
        yield c


def test_edit_and_retire_library_items(client):
    def diary():
        return client.get('?day=2026-04-12').json()

    body = {'name': 'Milk', 'serving': 'cup', 'nutrients': {'calories': 100}}
    milk = client.post('foods', json=body).json()['id']
    url = f'foods/{milk}'
    client.put(f'{url}/favorite?value=true')
    recipe = {'name': 'Shake', 'portions': 2, 'ingredients': [{'food_id': milk, 'quantity': 3}]}
    shake = client.post('recipes', json=recipe).json()['id']
    second = {**recipe, 'name': 'Double', 'ingredients': [{'food_id': shake, 'quantity': 4}]}
    double = client.post('recipes', json=second).json()['id']
    for food_id in (milk, double):
        assert client.post('entries', json={'day': '2026-04-12', 'meal': 'lunch', 'food_id': food_id, 'quantity': 1}).is_success
    with tenancy.as_user(2):
        assert client.put(url, json=body).status_code == 404
        assert client.delete(f'foods/{shake}').status_code == 404
    updated = client.put(url, json={**body, 'name': 'Skim', 'nutrients': {'calories': 80}}).json()
    assert updated['favorite'] and updated['id'] == milk
    assert next(f for f in diary()['foods'] if f['id'] == double)['nutrients']['calories'] == 240
    assert client.put(f'foods/{shake}', json={**recipe, 'portions': 1}).json()['nutrients']['calories'] == 240
    assert client.put(f'foods/{shake}', json={**recipe, 'ingredients': [{'food_id': double, 'quantity': 1}]}).status_code == 422
    for key in (milk, double):
        assert client.delete(f'foods/{key}').is_success
        assert client.delete(f'foods/{key}').status_code == 404
    data = diary()
    assert data['recent'] == [] and not data['entries']
    assert [f['id'] for f in data['foods']] == [shake]
    assert not data['foods'][0]['ingredients'] and data['foods'][0]['fixed']
    assert [e['nutrients']['calories'] for e in data['snapshots']] == [80, 480]
    assert 'Skim' not in str(data) and 'Double' not in str(data)
    assert client.put(f'foods/{shake}', json=recipe).status_code == 404
    assert client.put(f'foods/{shake}', json={**recipe, 'ingredients': []}).json()['nutrients']['calories'] == 120
    assert client.post('entries', json={'day': '2026-04-12', 'meal': 'lunch', 'food_id': milk, 'quantity': 1}).status_code == 404
    usda = client.post('foods', json={**body, 'fdc_id': 123}).json()['id']
    assert client.put(f'foods/{usda}', json=body).status_code == 422
    assert client.delete(f'foods/{usda}').status_code == 422
    assert client.delete(f'foods/{shake}').is_success


def test_recent_foods_follow_log_order_across_days(client):
    def create(name, **fields):
        body = {'name': name, 'serving': '100 g', 'nutrients': {'calories': 50}, **fields}
        return client.post('foods', json=body).json()['id']

    milk = create('Milk', fdc_id=2705386)
    oats = create('My oats')
    create('Unlogged', fdc_id=123)
    for day, food in [('2026-04-11', milk), ('2026-04-12', oats), ('2026-04-12', milk)]:
        assert client.post('entries', json={'day': day, 'meal': 'breakfast', 'quantity': 1, 'food_id': food}).is_success
    assert client.get('?day=2026-04-13').json()['recent'] == [milk, oats]
    with tenancy.as_user(2):
        assert client.get('?day=2026-04-13').json()['recent'] == []


def test_edit_copy_and_move_entry(client):
    food = client.post('foods', json={'name': 'Milk', 'serving': 'cup', 'nutrients': {'calories': 122}}).json()
    original = {'day': '2026-04-12', 'food_id': food['id'], 'meal': 'breakfast', 'quantity': 1}
    assert client.post('entries', json=original).is_success
    source = '?day=2026-04-12'
    entry_id = client.get(source).json()['entries'][0]['id']
    url = f'entries/{entry_id}'
    with tenancy.as_user(2):
        assert client.put(url, json=original).status_code == 404
    edited = {**original, 'quantity': 0.75}
    assert client.put(url, json=edited).is_success
    assert client.get(source).json()['entries'][0]['quantity'] == 0.75
    assert client.post('entries', json={**edited, 'meal': 'lunch'}).is_success
    assert client.put(url, json={**edited, 'day': '2026-04-13', 'meal': 'dinner'}).is_success
    copy, = client.get(source).json()['entries']
    moved, = client.get('?day=2026-04-13').json()['entries']
    assert copy['id'] != entry_id and copy['meal'] == 'lunch'
    assert moved['id'] == entry_id and moved['meal'] == 'dinner'
    assert moved['quantity'] == copy['quantity'] == 0.75


def test_recipe_diary_and_isolation(client):
    day = '2026-04-12'
    diary = lambda: client.get(f'?day={day}').json()
    assert diary()['profile']['weight'] == 75
    profile = {**diary()['profile'], 'height': 174, 'goal': 'gain', 'overrides': {'protein': 100}}
    assert client.put('profile', json=profile).is_success
    ids = [client.post('foods', json={'name': name, 'serving': 'cup', 'nutrients': {'calories': kcal, 'protein': p}}).json()['id']
           for name, kcal, p in [('Oats', 300, 10), ('Milk', 100, 8)]]
    ingredients = [{'food_id': ids[0], 'quantity': 0.5}, {'food_id': ids[1], 'quantity': 2}]
    recipe = {'name': 'Porridge', 'portions': 2, 'ingredients': ingredients}
    food = client.post('recipes', json=recipe).json()
    assert food['nutrients'] == {'calories': 175, 'protein': 10.5}
    fav = f"foods/{ids[0]}/favorite?value=true"
    assert client.put(fav).is_success
    entry = {'day': day, 'food_id': food['id'], 'meal': 'breakfast', 'quantity': 1.5}
    assert client.post('entries', json=entry).is_success
    assert client.post('entries', json={**entry, 'quantity': 0}).status_code == 422
    assert client.post('recipes', json={**recipe, 'portions': 0}).status_code == 422
    assert client.get('?day=2026-04-13').json()['entries'] == []
    data = diary()
    assert data['foods'][0]['favorite'] and data['profile'] == profile
    assert data['entries'][0]['quantity'] == 1.5
    delete = f"entries/{data['entries'][0]['id']}"
    with tenancy.as_user(2):
        other = diary()
        assert not other['foods'] and not other['entries'] and not other['profile']['overrides']
        assert client.post('recipes', json=recipe).status_code == 404
        assert client.post('entries', json=entry).status_code == 404
        assert client.put(fav).status_code == 404
        assert client.delete(delete).status_code == 404
    assert client.delete(delete).is_success
    assert not diary()['entries']


def test_milk_household_measures(client):
    milk = nutrition.normalize({'fdcId': 2705386, 'description': 'Milk, reduced fat (2%)',
                                'foodNutrients': [{'nutrientId': 1008, 'value': 50}],
                                'foodMeasures': [
                                    {'rank': 2, 'disseminationText': '1 fl oz', 'gramWeight': 30.5},
                                    {'rank': 1, 'disseminationText': '1 cup', 'gramWeight': 244},
                                    {'rank': 3, 'disseminationText': 'Quantity not specified', 'gramWeight': 244},
                                ]})
    assert milk
    original = client.post('foods', json=milk.model_dump(exclude={'measures'})).json()
    updated = client.post('foods', json=milk.model_dump()).json()
    assert updated['id'] == original['id']
    assert updated['measures'] == [{'label': '1 cup', 'grams': 244}, {'label': '1 fl oz', 'grams': 30.5}]
    cup = {'food_id': updated['id'], 'quantity': 2.44, 'measure': 0}
    recipe = client.post('recipes', json={'name': 'Milk for two', 'ingredients': [cup], 'portions': 2}).json()
    assert recipe['nutrients']['calories'] == 61
    assert recipe['ingredients'] == [cup]


def test_search_prioritizes_plain_foods_without_hiding_brands(monkeypatch):
    def post(url, json, **kwargs):
        foods = [{'description': 'Tomatoes', 'dataType': 'Branded', 'brandOwner': f'Farm {i}'} for i in range(32)]
        foods.extend([{'description': 'Guacamole with tomatoes'}, {'description': 'Tomatoes, canned'},
                      {'description': 'Tomatoes, raw', 'dataType': 'Survey (FNDDS)'}])
        items = [{**food, 'fdcId': i, 'foodNutrients': [{'nutrientId': 1008, 'value': 18}]}
                 for i, food in enumerate(foods[:json['pageSize']], 1)]
        return httpx.Response(200, json={'foods': items}, request=httpx.Request('POST', url))

    monkeypatch.setattr(httpx, 'post', post)
    results = nutrition.search('Tomatoes')
    assert len(results) == 30
    assert [f.name for f in results[:3]] == ['Tomatoes, raw', 'Tomatoes, canned', 'Tomatoes · Farm 0']


def test_barcode_exact_match_and_nutrients(monkeypatch):
    item = {'fdcId': 12, 'description': 'Oats', 'gtinUpc': '012345678901', 'servingSize': 40,
            'servingSizeUnit': 'g', 'householdServingFullText': '1/2 cup',
            'foodNutrients': [{'nutrientId': k, 'value': v} for k, v in [(1008, 380), (1093, 5), (2000, 21), (1235, 10)]]}

    def post(url, json, **kwargs):
        foods = [{**item, 'gtinUpc': '012345678902'}]
        if json['query'] == item['gtinUpc']:
            foods.append(item)
        return httpx.Response(200, json={'foods': foods}, request=httpx.Request('POST', url))

    monkeypatch.setattr(httpx, 'post', post)
    result, = nutrition.search('0012345678901')
    assert result.serving == '100 g'
    assert result.measures[0].label == '1/2 cup' and result.measures[0].grams == 40
    assert not nutrition.household_measures({**item, 'servingSizeUnit': 'ml'})
    assert result.nutrients == {'calories': 380, 'sodium': 5, 'addedSugar': 10}
