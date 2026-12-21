"""Shared coach/MCP nutrition contract. Writes commit only after coach.run_tool validates the result."""
from datetime import date
from math import floor

from fastapi import HTTPException
from pydantic import ValidationError
from sqlmodel import Session, col, select

from .. import nutrition as N
from ..db import Food, MealEntry, NutritionSettings
from .measurements import Measurements, ToolInputError

ID = {'type': 'integer', 'minimum': 1}
NAME = {'type': 'string', 'minLength': 1, 'maxLength': 300}
QUERY = {'type': 'string', 'minLength': 2, 'maxLength': 120}
DATE = {'type': 'string', 'description': 'YYYY-MM-DD; defaults to the training day for reads and new logs.'}
MEAL = {'type': 'string', 'enum': ['breakfast', 'lunch', 'dinner', 'snacks']}
AMOUNT = {'type': 'number', 'exclusiveMinimum': 0}
PORTION = {'quantity': {**AMOUNT, 'description': 'Grams for USDA, servings for saved custom foods/recipes, or multiples of the selected measure label.'},
           'measure': {'type': 'integer', 'minimum': 0, 'maximum': 49, 'description': 'Optional USDA measure index. Omit for grams.'}}
NUTRIENTS = {key: {'type': 'number', 'minimum': 0, 'maximum': 1e7} for key in N.FDC_IDS}
UNITS = {key: {'calories': 'kcal', 'sodium': 'mg'}.get(key, 'g') for key in N.FDC_IDS}


def schema(properties, *required):
    return {'type': 'object', 'properties': properties, 'required': list(required), 'additionalProperties': False}


def tool(name, description, properties, *required):
    return {'name': name, 'description': description, 'input_schema': schema(properties, *required)}


INGREDIENTS = {'type': 'array', 'minItems': 1, 'maxItems': 100,
               'items': schema({'food_id': ID, **PORTION}, 'food_id', 'quantity')}

TOOLS = [
    tool('get_nutrition', 'Read logged meals, entry IDs, daily totals, missing nutrients and effective targets. Unlogged meals are unknown.',
         {'date': DATE, 'offset': {'type': 'integer', 'minimum': 0}}),
    tool('search_foods', 'List or search saved items by name. Use custom for manually created foods, recipes for recipes. Omit query to list; follow next_offset. Source usda requires a food name or barcode sent to USDA; import before use.',
         {'query': {**QUERY, 'minLength': 1}, 'source': {'type': 'string', 'enum': ['library', 'custom', 'favorites', 'recipes', 'usda']},
          'offset': {'type': 'integer', 'minimum': 0}}),
    tool('get_food', 'Get a saved food or recipe by local food_id, including per-serving nutrients, recipe yield and ingredient quantities for the whole batch.',
         {'food_id': ID}, 'food_id'),
    tool('update_food', 'Edit a custom food. Only supplied fields change; nutrients merge per serving (kcal, sodium mg, others g). Use clear to remove unknown values. Updates logged meals and dependent recipes.',
         {'food_id': ID, 'name': NAME, 'serving': NAME, 'nutrients': schema(NUTRIENTS),
          'clear': {'type': 'array', 'uniqueItems': True, 'items': {'type': 'string', 'enum': [k for k in UNITS if k != 'calories']}}}, 'food_id'),
    tool('update_recipe', 'Edit recipe name, yield or ingredients. Omitted fields stay unchanged. If changing ingredients, first get_food and send the complete replacement list with food_id, quantity and optional measure. Updates logged meals and dependent recipes.',
         {'food_id': ID, 'name': NAME, 'portions': AMOUNT, 'ingredients': INGREDIENTS}, 'food_id'),
    tool('delete_food', 'Permanently delete a custom food or recipe only on explicit request. Existing meals and recipes keep nutrition totals. Use delete_meal_entry for a diary entry.',
         {'food_id': ID}, 'food_id'),
    tool('import_usda_food', 'Save the selected USDA result using the exact search query and fdc_id. Returns a local food_id.',
         {'query': QUERY, 'fdc_id': ID}, 'query', 'fdc_id'),
    tool('create_food', 'Create a custom food from supplied per-serving label values. Calories in kcal, sodium in mg, others in g. Omit unknown nutrients.',
         {'name': NAME, 'serving': NAME, 'nutrients': schema(NUTRIENTS, 'calories')}, 'name', 'serving', 'nutrients'),
    tool('create_recipe', 'Save a recipe from local foods and calculate per-serving nutrients. portions is the recipe yield.',
         {'name': NAME, 'portions': AMOUNT, 'ingredients': INGREDIENTS}, 'name', 'portions', 'ingredients'),
    tool('set_food_favorite', 'Set or clear a favorite in the saved food library.',
         {'food_id': ID, 'favorite': {'type': 'boolean'}}, 'food_id', 'favorite'),
    tool('log_food', 'Log a local food or recipe in a meal. Use the returned food_id, never a USDA fdc_id.',
         {'food_id': ID, 'date': DATE, 'meal': MEAL, **PORTION}, 'food_id', 'meal', 'quantity'),
    tool('update_meal_entry', 'Edit a portion, move to a date/meal, or copy with copy=true. Omitted destination fields stay unchanged. Supply quantity with measure.',
         {'entry_id': ID, 'date': DATE, 'meal': MEAL, 'copy': {'type': 'boolean'}, **PORTION}, 'entry_id'),
    tool('delete_meal_entry', 'Delete one logged entry identified by get_nutrition, only on explicit request.', {'entry_id': ID}, 'entry_id'),
    tool('update_nutrition_targets', 'Set daily overrides (kcal, sodium mg, others g); reset named overrides to automatic. Other settings are preserved.',
         {'overrides': schema(NUTRIENTS), 'reset': {'type': 'array', 'items': {'type': 'string', 'enum': list(UNITS)}, 'uniqueItems': True}}),
]
NAMES = {t['name'] for t in TOOLS}
WRITES = NAMES - {'get_nutrition', 'search_foods', 'get_food'}


def targets(profile: dict) -> dict:
    # Match frontend/src/nutrition.ts suggestions, including JS rounding and calorie overrides.
    p = N.Profile.model_validate(profile)
    suggested = {}
    if p.age and p.age >= 18 and p.weight and p.height and p.sex:
        resting = 10 * p.weight + 6.25 * p.height - 5 * p.age + (5 if p.sex == 'male' else -161)
        factor = {'low': 1.2, 'light': 1.375, 'moderate': 1.55, 'high': 1.725}[p.activity]
        calories = floor(max(resting, resting * factor + {'lose': -250, 'maintain': 0, 'gain': 250}[p.goal]) + .5)
        if calories > 0:
            energy = p.overrides.get('calories', calories)
            suggested = dict(calories=calories, protein=floor(energy / 20 + .5), carbs=floor(energy / 8 + .5),
                             fat=floor(energy / 30 + .5), fiber=floor(energy * .014 + .5), addedSugar=floor(energy / 40),
                             saturatedFat=floor(energy / 90), sodium=2300)
    return {'targets': suggested | p.overrides, 'overrides': p.overrides, 'goal': p.goal}


def portion(food: Food, quantity: float, measure: int | None = None, **_) -> N.Ingredient:
    assert food.id is not None
    if measure is not None:
        if not food.fdc_id or measure >= len(food.measures or []):
            raise ToolInputError('Choose a measure index returned for this food.')
        quantity *= (food.measures or [])[measure]['grams']
    return N.Ingredient(food_id=food.id, measure=measure, quantity=quantity / 100 if food.fdc_id else quantity)


def portion_view(entry: MealEntry | N.Ingredient, food: Food) -> dict:
    quantity = entry.quantity * 100 if food.fdc_id else entry.quantity
    unit = 'g' if food.fdc_id else food.serving
    if entry.measure is not None and entry.measure < len(food.measures or []):
        measure = (food.measures or [])[entry.measure]
        quantity /= measure['grams']
        unit = measure['label']
    return {'food_id': food.id, 'name': food.name, 'quantity': round(quantity, 8), 'unit': unit, 'measure': entry.measure}


def entry_view(entry: MealEntry, food: Food) -> dict:
    return {'entry_id': entry.id, 'date': entry.day, 'meal': entry.meal, **portion_view(entry, food),
            'nutrients': {k: v * entry.quantity for k, v in food.nutrients.items() if k in UNITS}}


def food_view(food: Food | N.FoodIn) -> dict:
    measures = [N.Measure.model_validate(item) for item in food.measures or []]
    out = {'name': food.name, 'fdc_id': food.fdc_id, 'serving': food.serving,
           'nutrients': {k: v for k, v in food.nutrients.items() if k in UNITS},
           'measures': [{'index': i, **m.model_dump()} for i, m in enumerate(measures)]}
    if isinstance(food, Food):
        out.update(food_id=food.id, favorite=food.favorite, recipe=bool(food.ingredients))
    return out


def read_day(s, day, offset):
    data = N.diary(day, s)
    foods = {f.id: f for f in s.exec(select(Food))}
    entries = [entry_view(e, foods[e.food_id]) for e in data['entries']]
    entries.extend(dict(entry_id=e['id'], date=day.isoformat(), meal=e['meal'], nutrients=e['nutrients']) for e in data['snapshots'])
    entries.sort(key=lambda e: e['entry_id'])
    # A recipe may have protein from one ingredient but no reported value for another.
    pending = [e.food_id for e in data['entries']]
    seen = set()
    incomplete = {k for e in data['snapshots'] for k in UNITS if k not in e['nutrients']}
    while pending:
        food_id = pending.pop()
        if food_id in seen:
            continue
        seen.add(food_id)
        food = foods[food_id]
        incomplete.update(UNITS.keys() - food.nutrients.keys())
        pending.extend(i['food_id'] for i in food.ingredients if i['food_id'] in foods)
    totals = {key: sum(e['nutrients'].get(key, 0) for e in entries) for key in UNITS
              if any(key in e['nutrients'] for e in entries)}
    return {'date': day.isoformat(), **targets(data['profile']), 'totals': totals,
            'incomplete': sorted(incomplete),
            'entry_count': len(entries), 'entries': entries[offset:offset + 30],
            'next_offset': offset + 30 if len(entries) > offset + 30 else None}


def search(s, source='library', query='', offset=0):
    if source == 'usda':
        if len(query.strip()) < 2:
            raise ToolInputError('Provide a food name or barcode for USDA search.')
        foods = N.search(query)
    else:
        statement = select(Food).where(col(Food.archived).is_not(True)).order_by(col(Food.favorite).desc(), col(Food.id).desc())
        if source == 'favorites':
            statement = statement.where(Food.favorite)
        term = query.strip().casefold()
        foods = [f for f in s.exec(statement) if (source != 'recipes' or f.ingredients)
                 and (source != 'custom' or not (f.fdc_id or f.ingredients)) and term in f.name.casefold()]
    return {'foods': [food_view(f) for f in foods[offset:offset + 5]], 'next_offset': offset + 5 if len(foods) > offset + 5 else None}


def food_details(s: Session, food: Food) -> dict:
    result = food_view(food)
    if food.ingredients:
        parts = [N.Ingredient.model_validate(item) for item in food.ingredients]
        foods = {f.id: f for f in s.exec(select(Food).where(col(Food.id).in_([p.food_id for p in parts])))}
        result.update(portions=food.portions, ingredients=[portion_view(p, foods[p.food_id]) for p in parts if not foods[p.food_id].archived])
        if len(result['ingredients']) != len(parts):
            result['fixed_nutrition'] = True
    return {'food': result}


def update_library(s: Session, name: str, a: dict) -> dict:
    food = N.editable_food(s, a['food_id'])
    if bool(food.ingredients) != (name == 'update_recipe'):
        raise ToolInputError('Use update_recipe for recipes and update_food for custom foods.')
    if not any(a.get(key) for key in ('name', 'serving', 'nutrients', 'clear', 'portions', 'ingredients')):
        raise ToolInputError('Specify at least one change.')
    title = a.get('name', food.name)
    if food.ingredients:
        parts = N.public_food(food, N.deleted_food_ids(s))['ingredients']
        if 'ingredients' in a:
            parts = [portion(N.get_food(s, p['food_id']), **p)
                     for p in a['ingredients']]
        body = N.Recipe(name=title, portions=a.get('portions', food.portions), ingredients=parts)
    else:
        clear, changes = set(a.get('clear', [])), a.get('nutrients', {})
        if clear.intersection(changes):
            raise ToolInputError('Do not clear and set the same nutrient.')
        values = {k: v for k, v in food.nutrients.items() if k not in clear}
        body = N.FoodIn(name=title, serving=a.get('serving', food.serving), nutrients=values | changes, fdc_id=None)
    N.apply_food_edit(s, food, body)
    return food_details(s, food)


def dispatch(s: Session, name: str, args: dict, today: date) -> dict:
    try:
        return _dispatch(s, name, args, today)
    except HTTPException as e:
        if e.detail == 'cycle':
            raise ToolInputError('A recipe cannot contain itself, even through another recipe.') from None
        if e.detail == 'USDA' and e.status_code == 422:
            raise ToolInputError('Only custom foods and recipes can be edited or deleted.') from None
        if e.status_code == 502:
            raise ToolInputError('USDA search is unavailable. Try again later.') from None
        raise ToolInputError('Food or meal entry not found.' if e.status_code == 404 else 'Invalid nutrition values.') from None
    except ValidationError:
        raise ToolInputError('Check serving sizes, nutrient values and required nutrition fields.') from None


def _dispatch(s: Session, name: str, a: dict, today: date) -> dict:
    day = date.fromisoformat(a['date']) if 'date' in a else today
    if name == 'get_nutrition':
        return read_day(s, day, a.get('offset', 0))
    if name == 'search_foods':
        return search(s, **a)
    if name == 'get_food':
        return food_details(s, N.get_food(s, a['food_id']))
    if name in ('update_food', 'update_recipe'):
        return update_library(s, name, a)
    if name == 'delete_food':
        N.retire_food(s, a['food_id'])
        return {'ok': True, 'food_id': a['food_id']}
    if name == 'update_nutrition_targets':
        reset, updates = set(a.get('reset', [])), a.get('overrides', {})
        if not (reset or updates) or reset.intersection(updates):
            raise ToolInputError('Specify distinct nutrient overrides or resets.')
        settings = s.exec(select(NutritionSettings)).first() or NutritionSettings(profile=N.Profile().model_dump())
        overrides = {k: v for k, v in settings.profile['overrides'].items() if k not in reset}
        settings.profile = {**settings.profile, 'overrides': overrides | updates}
        s.add(settings)
        return targets(N.nutrition_profile(s))
    if name == 'delete_meal_entry':
        s.delete(N.get_entry(s, a['entry_id']))
        return {'ok': True}
    if name in ('log_food', 'update_meal_entry'):
        old = N.get_entry(s, a['entry_id']) if name == 'update_meal_entry' else None
        food = N.get_food(s, old.food_id if old else a['food_id'])
        if 'measure' in a and 'quantity' not in a:
            raise ToolInputError('Provide quantity with a new measure.')
        if old and 'quantity' not in a:
            item = N.Ingredient(**old.model_dump())
        else:
            item = portion(food, **a)
        body = N.Entry(**item.model_dump(), day=a.get('date', old.day if old else day), meal=a.get('meal', old.meal if old else None))
        values = body.model_dump(mode='json')
        entry = old if old and not a.get('copy') else MealEntry(**values)
        if entry is old:
            entry.sqlmodel_update(values)
        s.add(entry)
        s.flush()
        return {'entry': entry_view(entry, food)}
    if name == 'create_food':
        food = N.resolve_food(s, N.FoodIn(**a))
    elif name == 'import_usda_food':
        match = next((f for f in N.search(a['query']) if f.fdc_id == a['fdc_id']), None)
        if not match:
            raise ToolInputError('No matching USDA result. Search again before importing.')
        food = N.resolve_food(s, match)
    elif name == 'set_food_favorite':
        food = N.get_food(s, a['food_id'])
        food.favorite = a['favorite']
    elif name == 'create_recipe':
        parts = [portion(N.get_food(s, part['food_id']), **part) for part in a['ingredients']]
        food = N.build_recipe(s, N.Recipe(name=a['name'], portions=a['portions'], ingredients=parts))
    else:
        raise ToolInputError('Unknown nutrition tool.')
    s.add(food)
    s.flush()
    return {'food': food_view(food)}


def project(units: Measurements, result: dict) -> dict:
    # Only the explicit food/entry views above cross the model boundary.
    def clean(value):
        if isinstance(value, list):
            return [clean(v) for v in value]
        if isinstance(value, dict):
            return {k: clean(v) for k, v in value.items()}
        return units.context_text(value) if isinstance(value, str) else value

    return {'nutrient_units': UNITS, **{key: clean(value) for key, value in result.items()}}
