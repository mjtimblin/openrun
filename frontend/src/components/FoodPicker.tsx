import { useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { portion, type Food, type Ingredient, type Result, type Values } from '../nutrition'
import FoodAction from './FoodAction'
import FoodBrowser from './FoodBrowser'
import FoodDialog, { type DialogProps } from './FoodDialog'
import { NutrientFields } from './NutrientFields'
import PortionForm from './PortionForm'

type Props = DialogProps & {
  meal: string; foods: Food[]; recent: number[]
  clearError: () => void
  run: (action: () => Promise<unknown>) => void
  log: (item: Ingredient) => void
}

type Recipe = { original?: Food; name: string; portions: string; parts: Ingredient[] }
type Step = { page: 'browse' } | { page: 'recipe' } | { page: 'custom'; original?: Food }
  | { page: 'portion'; food: Food; index?: number }

function availableFoods(foods: Food[], original?: Food) {
  const excluded = new Set<number>()
  if (original) {
    excluded.add(original.id)
    // A recipe cannot contain itself, even through another recipe.
    let size
    do {
      size = excluded.size
      for (const f of foods) if (f.ingredients.some(i => excluded.has(i.food_id))) excluded.add(f.id)
    } while (excluded.size !== size)
  }
  return foods.filter(f => !f.archived && !excluded.has(f.id))
}

function CustomFood({ original, save }: { original?: Food; save: (food: Result) => void }) {
  const [values, change] = useState<Values>(original?.nutrients ?? {})
  return <form className="food-step" onSubmit={e => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    save({ name: String(fields.get('name')), serving: String(fields.get('serving')), nutrients: values })
  }}>
    <div className="food-content stack">
      <label className="field">{t('common.name')}<input required maxLength={300} name="name" defaultValue={original?.name} /></label>
      <label className="field">{t('nutrition.serving')}<input required maxLength={300} name="serving" defaultValue={original?.serving} /></label>
      <p className="muted">{t('nutrition.required')} {t('nutrition.per')}</p>
      <NutrientFields values={values} change={change} />
    </div>
    <div className="food-footer"><FoodAction text type="submit" className="btn-primary" icon="check" label={t('common.save')} /></div>
  </form>
}

export default function FoodPicker({ foods, recent, run, log, meal, clearError, ...dialog }: Props) {
  const [step, setStep] = useState<Step>({ page: 'browse' })
  const [recipe, setRecipe] = useState<Recipe>()
  const byId = new Map(foods.map(f => [f.id, f]))
  const editing = step.page === 'custom' ? step.original : step.page === 'recipe' ? recipe?.original : undefined
  const title = editing ? `${t('nutrition.edit')}: ${editing.name}`
    : step.page === 'custom' ? t('nutrition.custom') : step.page === 'recipe' ? t('nutrition.recipe')
    : step.page === 'portion' ? step.food.name : recipe ? t('nutrition.ingredient') : `${t('nutrition.add')} · ${meal}`

  function go(next: Step) {
    clearError()
    setStep(next)
  }
  function browse() { go({ page: 'browse' }) }
  function back() {
    if (step.page === 'browse' || (step.page === 'portion' && step.index != null)) return go({ page: 'recipe' })
    if (step.page === 'recipe') setRecipe(undefined)
    browse()
  }
  function startRecipe(original?: Food) {
    setRecipe({ original, name: original?.name ?? '', portions: String(original?.portions ?? 1), parts: original?.ingredients ?? [] })
    go({ page: 'recipe' })
  }
  function choose(food: Food) { go({ page: 'portion', food }) }
  function save(body: Result | { name: string; portions: number; ingredients: Ingredient[] }) {
    run(async () => {
      if (editing) {
        await api.put(`/api/nutrition/foods/${editing.id}`, body)
        back()
      } else {
        const path = 'ingredients' in body ? 'recipes' : 'foods'
        const food = await api.post<Food>(`/api/nutrition/${path}`, body)
        if (path === 'recipes') setRecipe(undefined)
        choose(food)
      }
    })
  }
  function actions(food: Food) {
    return <>
      {!food.fdc_id && !recipe && <FoodAction icon="pencil" className="btn-ghost" label={`${t('nutrition.edit')}: ${food.name}`}
        onClick={() => food.ingredients.length ? startRecipe(food) : go({ page: 'custom', original: food })} />}
      <FoodAction icon="heart" className="btn-ghost food-star" label={`${t('nutrition.favorite')}: ${food.name}`} aria-pressed={food.favorite}
        onClick={() => run(() => api.put(`/api/nutrition/foods/${food.id}/favorite?value=${!food.favorite}`, {}))} />
    </>
  }
  return <FoodDialog {...dialog} title={title} back={step.page === 'browse' && !recipe ? undefined : back}>
    <FoodBrowser key={recipe ? `ingredient-${recipe.parts.length}` : 'meal'} hidden={step.page !== 'browse'} foods={availableFoods(foods, recipe?.original)}
      recent={recent} choose={choose} actions={actions} create={save} custom={() => go({ page: 'custom' })}
      recipe={recipe ? undefined : () => startRecipe()} />
    {editing && <div className="food-line"><small className="muted grow">{t('nutrition.editImpact')}</small>
      <FoodAction icon="trash" className="btn-danger" label={t('nutrition.remove', { name: editing.name })} onClick={() => {
        if (window.confirm(t('nutrition.confirmDelete', { name: editing.name }))) run(async () => {
          await api.del(`/api/nutrition/foods/${editing.id}`); back()
        })
      }} /></div>}
    {step.page === 'custom' && <CustomFood original={step.original} save={save} />}
    {step.page === 'portion' && <PortionForm food={step.food} initial={step.index == null ? undefined : recipe?.parts[step.index]}
      submit={step.index != null ? t('common.save') : recipe ? t('nutrition.ingredient') : t('nutrition.add')} save={item => {
        if (!recipe) return log(item)
        const parts = step.index == null ? [...recipe.parts, item] : recipe.parts.map((p, i) => i === step.index ? item : p)
        setRecipe({ ...recipe, parts }); go({ page: 'recipe' })
      }}>
      {!!step.food.ingredients.length && <details><summary>{t('nutrition.ingredients')}</summary>
        {step.food.ingredients.map((i, index) => {
          const f = byId.get(i.food_id)
          return f && <div key={index}>{f.name} · {portion(f, i)}</div>
        })}
      </details>}
      {!step.food.archived && <div className="row">{actions(byId.get(step.food.id) ?? step.food)}</div>}
    </PortionForm>}
    {step.page === 'recipe' && recipe && <form className="food-step" onSubmit={e => {
      e.preventDefault()
      save({ name: recipe.name, portions: Number(recipe.portions), ingredients: recipe.parts })
    }}>
      <div className="food-content stack">
        <label className="field">{t('common.name')}<input required maxLength={300} value={recipe.name} onChange={e => setRecipe({ ...recipe, name: e.target.value })} /></label>
        <label className="field">{t('nutrition.yield')}<input type="number" inputMode="decimal" required min="0.001" max="10000" step="any" value={recipe.portions} onChange={e => setRecipe({ ...recipe, portions: e.target.value })} /></label>
        <div><h3>{t('nutrition.ingredients')}</h3>
          {recipe.parts.map((item, index) => {
            const f = byId.get(item.food_id)
            return <div className="food-line" key={index}>
              <button type="button" className="food-choice grow" onClick={() => f && go({ page: 'portion', food: f, index })}>
                {f && <>{f.name}<small>{portion(f, item)}</small></>}</button>
              <FoodAction icon="trash" className="btn-ghost" label={t('nutrition.remove', { name: f?.name ?? '' })}
                onClick={() => setRecipe({ ...recipe, parts: recipe.parts.filter((_, i) => i !== index) })} />
            </div>
          })}
        </div>
        <FoodAction text icon="plus" label={t('nutrition.ingredient')} onClick={browse} />
      </div>
      <div className="food-footer"><FoodAction text type="submit" icon="check" label={t('common.save')} disabled={!recipe.parts.length} className="btn-primary" /></div>
    </form>}
  </FoodDialog>
}
