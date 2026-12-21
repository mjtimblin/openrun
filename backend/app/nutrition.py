"""Private food libraries, recipes and daily meal logs."""
import os
import re
from datetime import date
from graphlib import CycleError, TopologicalSorter
from typing import Annotated, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, StringConstraints
from sqlmodel import Session, col, func, select

from .db import Athlete, Food, MealEntry, NutritionSettings, get_session

router = APIRouter(prefix='/api/nutrition')
DB = Depends(get_session)
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
Amount = Annotated[float, Field(ge=0, le=1e7)]
Quantity = Annotated[float, Field(ge=0.001, le=10000)]
Nutrient = Literal['calories', 'protein', 'fat', 'carbs', 'fiber', 'addedSugar', 'saturatedFat', 'sodium']
FDC_IDS = {'calories': (1008, 2048, 2047), 'protein': (1003,), 'fat': (1004,), 'carbs': (1005,),
           'fiber': (1079,), 'addedSugar': (1235,), 'saturatedFat': (1258,), 'sodium': (1093,)}


class Measure(BaseModel):
    label: Name
    grams: Quantity


class FoodIn(BaseModel):
    name: Name
    serving: Name
    nutrients: dict[Nutrient, Amount]
    fdc_id: int | None = Field(None, gt=0, le=2147483647)
    measures: list[Measure] = Field(default_factory=list, max_length=50)


class Ingredient(BaseModel):
    food_id: int
    # Quantity always uses the food's nutrient basis; measure remembers the display unit.
    quantity: Quantity
    measure: int | None = Field(default=None, ge=0, le=49)


class Recipe(BaseModel):
    name: Name
    portions: Quantity
    ingredients: list[Ingredient] = Field(max_length=100)


class Entry(Ingredient):
    day: date
    meal: Literal['breakfast', 'lunch', 'dinner', 'snacks']


class Profile(BaseModel):
    age: int | None = Field(default=None, ge=1, le=120)
    sex: Literal['male', 'female'] | None = None
    weight: float | None = Field(default=None, ge=20, le=500)
    height: float | None = Field(default=None, ge=80, le=250)
    activity: Literal['low', 'light', 'moderate', 'high'] = 'moderate'
    goal: Literal['lose', 'maintain', 'gain'] = 'maintain'
    overrides: dict[Nutrient, Amount] = Field(default_factory=dict)


def household_measures(item: dict) -> list[Measure]:
    measures = []
    seen = set()

    def add(label, grams):
        try:
            measure = Measure(label=label, grams=grams)
        except ValueError:
            return
        key = measure.label.lower()
        if key in seen or key.startswith(('guideline amount', 'quantity not specified', 'undetermined')):
            return
        seen.add(key)
        measures.append(measure)

    # Do not treat a package volume in mL as a weight in grams.
    if str(item.get('servingSizeUnit')).lower() in ('g', 'grm', 'grams'):
        size = item.get('servingSize')
        add(item.get('householdServingFullText') or f'{size} g', size)
    for row in sorted(item.get('foodMeasures') or [], key=lambda m: m.get('rank') or 999):
        add(row.get('disseminationText'), row.get('gramWeight'))
    return measures[:50]


def normalize(item: dict) -> FoodIn | None:
    # FDC search amounts are per 100 g, not per branded package serving.
    values = {n['nutrientId']: float(n['value']) for n in item['foodNutrients'] if n.get('value') is not None}
    nutrients = {}
    for key, ids in FDC_IDS.items():
        for nid in ids:
            if nid in values:
                nutrients[key] = values[nid]
                break
    if 'calories' not in nutrients:
        return None
    name = ' · '.join(filter(None, [item['description'], item.get('brandName') or item.get('brandOwner')]))
    return FoodIn(name=name[:300], serving='100 g', nutrients=nutrients, fdc_id=item['fdcId'], measures=household_measures(item))


def generic_rank(item: dict, query: str) -> int:
    if item.get('dataType') == 'Branded' or item.get('brandName') or item.get('brandOwner'):
        return 3
    description = item['description'].casefold()
    if description in (query, f'{query}, raw', f'{query}, whole', f'{query}, plain'):
        return 0
    if description.startswith(f'{query},'):
        return 1
    # USDA often reverses the words, e.g. "Milk, reduced fat".
    words = set(re.findall(r'\w+', query))
    if len(words) > 1 and words <= set(re.findall(r'\w+', description)):
        return 2
    return 3


@router.get('/search')
def search(q: str = Query(min_length=2, max_length=120)):
    q = q.strip()
    barcode = q.isascii() and q.isdigit() and len(q) in (8, 12, 13, 14)
    payload = {'query': q, 'pageSize': 30 if barcode else 60}
    if barcode:
        payload['dataType'] = ['Branded']
    try:
        # UPC-A may be scanned as EAN-13 with a leading zero.
        for code in dict.fromkeys([q, q.lstrip('0').zfill(12), q.zfill(14)] if barcode else [q]):
            response = httpx.post('https://api.nal.usda.gov/fdc/v1/foods/search',
                                  headers={'X-Api-Key': os.getenv('OPENRUN_USDA_API_KEY') or 'DEMO_KEY'},
                                  json={**payload, 'query': code}, timeout=8)
            response.raise_for_status()
            results = []
            for item in response.json()['foods']:
                if barcode and str(item.get('gtinUpc') or '').lstrip('0') != q.lstrip('0'):
                    continue
                try:
                    food = normalize(item)
                except (KeyError, ValueError, TypeError):
                    continue
                if food:
                    results.append((3 if barcode else generic_rank(item, q.casefold()), food))
            if results:
                # Promote a few close generic matches, preserving USDA relevance for the rest.
                promoted = sorted((i for i, (rank, _) in enumerate(results) if rank < 3),
                                  key=lambda i: results[i][0])[:5]
                ordered = promoted + [i for i in range(len(results)) if i not in promoted]
                return [results[i][1] for i in ordered[:30]]
        return []
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
        raise HTTPException(502, 'USDA') from None


def nutrition_profile(s: Session) -> dict:
    settings = s.exec(select(NutritionSettings)).first()
    athlete = s.exec(select(Athlete)).first()
    profile = settings.profile if settings else Profile().model_dump()
    if athlete:
        profile = {**profile, 'age': profile['age'] or athlete.age, 'weight': profile['weight'] or athlete.weight_kg,
                   'sex': profile['sex'] or athlete.sex}
    return profile


@router.get('')
def diary(day: date, s: Session = DB):
    recent = (select(MealEntry.food_id).join(Food).where(col(Food.archived).is_not(True)).group_by(col(MealEntry.food_id))
              .order_by(func.max(MealEntry.id).desc()).limit(6))
    entries = s.exec(select(MealEntry).where(MealEntry.day == day.isoformat()).order_by(col(MealEntry.id))).all()
    foods = s.exec(select(Food).order_by(col(Food.favorite).desc(), col(Food.id).desc())).all()
    deleted = {f.id: f for f in foods if f.archived}
    snapshots = [dict(id=e.id, meal=e.meal, nutrients={k: v * e.quantity for k, v in deleted[e.food_id].nutrients.items()})
                 for e in entries if e.food_id in deleted]
    return {'day': day, 'profile': nutrition_profile(s), 'recent': s.exec(recent).all(),
            'foods': [public_food(f, deleted) for f in foods if not f.archived],
            'entries': [e for e in entries if e.food_id not in deleted], 'snapshots': snapshots}


def deleted_food_ids(s: Session):
    return set(s.exec(select(Food.id).where(col(Food.archived).is_(True))))


def public_food(food: Food, deleted) -> dict:
    parts = [p for p in food.ingredients if p['food_id'] not in deleted]
    return food.model_dump(exclude={'archived', 'ingredients'}) | dict(ingredients=parts, fixed=len(parts) != len(food.ingredients))


@router.put('/profile')
def save_profile(body: Profile, s: Session = DB):
    settings = s.exec(select(NutritionSettings)).first() or NutritionSettings(profile={})
    settings.profile = body.model_dump()
    s.add(settings)
    s.commit()
    return True


def save_food(s: Session, food: Food):
    s.add(food)
    s.commit()
    s.refresh(food)
    return public_food(food, deleted_food_ids(s) if food.ingredients else set())


@router.post('/foods')
def create_food(body: FoodIn, s: Session = DB):
    return save_food(s, resolve_food(s, body))


def resolve_food(s: Session, body: FoodIn) -> Food:
    if 'calories' not in body.nutrients:
        raise HTTPException(422, 'calories')
    if body.fdc_id:
        existing = s.exec(select(Food).where(Food.fdc_id == body.fdc_id, col(Food.archived).is_not(True))).first()
        if existing:
            if not existing.measures and body.measures:
                existing.measures = [m.model_dump() for m in body.measures]
            return existing
    return Food(**body.model_dump())


def get_food(s: Session, food_id: int):
    food = s.exec(select(Food).where(Food.id == food_id)).first()
    if not food or food.archived:
        raise HTTPException(404)
    return food


@router.put('/foods/{food_id}/favorite')
def favorite(food_id: int, value: bool, s: Session = DB):
    food = get_food(s, food_id)
    food.favorite = value
    return save_food(s, food)


@router.post('/recipes')
def recipe(body: Recipe, s: Session = DB):
    return save_food(s, build_recipe(s, body))


def build_recipe(s: Session, body: Recipe) -> Food:
    if not body.ingredients:
        raise HTTPException(422)
    foods = {f.id: f for f in s.exec(select(Food).where(col(Food.id).in_([i.food_id for i in body.ingredients])))}
    if any(i.food_id not in foods or foods[i.food_id].archived for i in body.ingredients):
        raise HTTPException(404)
    return calculated_recipe(body, foods)


def calculated_recipe(body: Recipe, foods: dict) -> Food:
    totals = {}
    for i in body.ingredients:
        for key, amount in foods[i.food_id].nutrients.items():
            totals[key] = totals.get(key, 0) + amount * i.quantity / body.portions
    if max(totals.values()) > 1e7:
        raise HTTPException(422)
    return Food(**body.model_dump(), serving=f'1/{body.portions:g}', nutrients=totals)


def editable_food(s: Session, food_id: int) -> Food:
    food = get_food(s, food_id)
    if food.fdc_id:
        raise HTTPException(422, 'USDA')
    return food


@router.put('/foods/{food_id}')
def edit_food(food_id: int, body: FoodIn | Recipe, s: Session = DB):
    food = editable_food(s, food_id)
    apply_food_edit(s, food, body)
    return save_food(s, food)


def apply_food_edit(s: Session, food: Food, body: FoodIn | Recipe) -> None:
    food_id = food.id
    assert food_id is not None
    foods = {f.id: f for f in s.exec(select(Food)) if f.id is not None}
    if isinstance(body, Recipe):
        fixed = [i for i in food.ingredients if foods[i['food_id']].archived]
        if not food.ingredients or not (body.ingredients or fixed) or len(body.ingredients) + len(fixed) > 100:
            raise HTTPException(422)
        if any(i.food_id not in foods or foods[i.food_id].archived for i in body.ingredients):
            raise HTTPException(404)
        food.ingredients = fixed + [i.model_dump() for i in body.ingredients]
        food.portions = body.portions
        food.serving = f'1/{body.portions:g}'
    else:
        if food.ingredients or body.fdc_id or body.measures or 'calories' not in body.nutrients:
            raise HTTPException(422)
        food.serving, food.nutrients = body.serving, body.nutrients
    food.name = body.name
    # Recalculate dependent recipes once, ingredients first, including nested recipes.
    graph = {key: {i['food_id'] for i in f.ingredients} for key, f in foods.items() if not f.archived}
    try:
        order = list(TopologicalSorter(graph).static_order())
    except CycleError:
        raise HTTPException(422, 'cycle') from None
    changed = {food_id}
    for key in order:
        deps = graph.get(key)
        if deps and (key == food_id or deps & changed):
            row = foods[key]
            row.nutrients = calculated_recipe(Recipe.model_validate(row, from_attributes=True), foods).nutrients
            changed.add(key)


@router.delete('/foods/{food_id}')
def delete_food(food_id: int, s: Session = DB):
    retire_food(s, food_id)
    s.commit()
    return True


def retire_food(s: Session, food_id: int) -> None:
    food = editable_food(s, food_id)
    logged = s.exec(select(MealEntry).where(MealEntry.food_id == food_id)).first()
    if logged or any(i['food_id'] == food_id for f in s.exec(select(Food)) for i in f.ingredients):
        food.archived, food.favorite = True, False
    else:
        s.delete(food)


@router.post('/entries')
def log(body: Entry, s: Session = DB):
    get_food(s, body.food_id)
    s.add(MealEntry(**body.model_dump(mode='json')))
    s.commit()
    return True


def get_entry(s: Session, entry_id: int) -> MealEntry:
    entry = s.exec(select(MealEntry).where(MealEntry.id == entry_id)).first()
    if not entry:
        raise HTTPException(404)
    return entry


@router.put('/entries/{entry_id}')
def update_entry(entry_id: int, body: Entry, s: Session = DB):
    entry = get_entry(s, entry_id)
    get_food(s, entry.food_id)
    get_food(s, body.food_id)
    entry.sqlmodel_update(body.model_dump(mode='json'))
    s.commit()
    return True


@router.delete('/entries/{entry_id}')
def remove(entry_id: int, s: Session = DB):
    s.delete(get_entry(s, entry_id))
    s.commit()
    return True
