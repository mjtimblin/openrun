import { useState } from 'react'
import { addDays, api, useApi } from '../api'
import FoodPicker, { PortionForm } from '../components/FoodPicker'
import { NutrientFields, NutrientLabel } from '../components/NutrientFields'
import { locale, t } from '../i18n'
import { meals, nutrients, portion, suggestions, total, type Diary, type Entry, type Food, type Ingredient, type Meal, type Profile } from '../nutrition'
import { useTrainingDay } from '../trainingDay'
import { Banner, Icon, Sheet } from '../ui'
import { LB_KG, unitSystem, weightUnit } from '../units'
import './nutrition.css'

const names = { breakfast: t('nutrition.breakfast'), lunch: t('nutrition.lunch'), dinner: t('nutrition.dinner'), snacks: t('nutrition.snacks') }
const fmt = new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format

function Targets({ initial, save }: { initial: Profile; save: (p: Profile) => void }) {
  const [p, set] = useState(initial)
  const estimates = suggestions(p)
  const imperial = unitSystem() === 'imperial'
  const stats = [
    ['age', t('nutrition.age'), 1, 120, 1],
    ['height', t('nutrition.height', { unit: imperial ? 'in' : 'cm' }), 80, 250, imperial ? 2.54 : 1],
    ['weight', t('nutrition.weight', { unit: weightUnit() }), 20, 500, imperial ? LB_KG : 1],
  ] as const
  return <form className="stack" onSubmit={e => { e.preventDefault(); save(p) }}>
    <div className="pair-grid">
      {stats.map(([key, title, min, max, scale]) => <label className="field" key={key}>{title}
        <input type="number" min={min / scale} max={max / scale} step={key === 'age' ? 1 : 'any'}
          defaultValue={initial[key] == null ? '' : +(initial[key] / scale).toFixed(2)}
          onChange={e => set({ ...p, [key]: e.target.value ? Number(e.target.value) * scale : null })} /></label>)}
      <label className="field">{t('nutrition.sex')}<select value={p.sex ?? ''} onChange={e => set({ ...p, sex: e.target.value as Profile['sex'] })}>
        <option value="" disabled>—</option><option value="male">{t('nutrition.male')}</option><option value="female">{t('nutrition.female')}</option>
      </select></label>
      <label className="field">{t('nutrition.activity')}<select value={p.activity} onChange={e => set({ ...p, activity: e.target.value as Profile['activity'] })}>
        <option value="low">{t('nutrition.low')}</option><option value="light">{t('nutrition.light')}</option>
        <option value="moderate">{t('nutrition.moderate')}</option><option value="high">{t('nutrition.high')}</option>
      </select></label>
      <label className="field">{t('nutrition.goal')}<select value={p.goal} onChange={e => set({ ...p, goal: e.target.value as Profile['goal'] })}>
        <option value="maintain">{t('nutrition.maintain')}</option><option value="lose">{t('nutrition.lose')}</option><option value="gain">{t('nutrition.gain')}</option>
      </select></label>
    </div>
    <p className="muted">{estimates.calories ? t('nutrition.method') : t('nutrition.setup')}</p>
    <NutrientFields values={p.overrides} estimates={estimates} change={overrides => set({ ...p, overrides })} />
    <div className="row spread"><button type="button" className="btn btn-ghost" onClick={() => set({ ...p, overrides: {} })}>{t('nutrition.reset')}</button>
      <button className="btn btn-primary">{t('common.save')}</button></div>
  </form>
}

const actions = { edit: t('nutrition.edit'), copy: t('nutrition.copy'), move: t('nutrition.move') }
type EntryChange = Ingredient & { day: string; meal: Meal }

function EntryEditor({ entry, food, day, save }: {
  entry: Entry; food: Food; day: string; save: (item: EntryChange, copy: boolean) => void
}) {
  const [action, setAction] = useState<keyof typeof actions>('edit')
  const [destination, setDestination] = useState(day)
  const [meal, setMeal] = useState(entry.meal)
  return <div className="stack">
    <div className="muted">{names[entry.meal]} · {day} · {portion(food, entry)}</div>
    <div className="seg">{(['edit', 'copy', 'move'] as const).map(key =>
      <button key={key} aria-pressed={key === action} onClick={() => setAction(key)}>{actions[key]}</button>)}</div>
    {action === 'edit'
      ? <PortionForm food={food} initial={entry} submit={t('common.save')} save={item => save({ ...item, day, meal: entry.meal }, false)} />
      : <form className="stack" onSubmit={e => {
        e.preventDefault()
        save({ food_id: entry.food_id, measure: entry.measure, quantity: entry.quantity, day: destination, meal }, action === 'copy')
      }}>
        <label className="field">{t('nutrition.destinationDate')}
          <input type="date" required value={destination} onChange={e => setDestination(e.target.value)} />
        </label>
        <label className="field">{t('nutrition.destinationMeal')}
          <select value={meal} onChange={e => setMeal(e.target.value as Meal)}>
            {meals.map(key => <option key={key} value={key}>{names[key]}</option>)}
          </select>
        </label>
        <button className="btn btn-primary" disabled={!destination || (destination === day && meal === entry.meal)}>
          {action === 'copy' ? t('nutrition.copyEntry') : t('nutrition.moveEntry')}
        </button>
      </form>}
  </div>
}

export default function NutritionPage() {
  const today = useTrainingDay()
  const [date, setDate] = useState('')
  const day = date || today
  const { data, error, reload } = useApi<Diary>(`/api/nutrition?day=${day}`)
  const [panel, open] = useState<Meal | 'targets' | Entry | null>(null)
  const [failure, fail] = useState('')
  const [busy, setBusy] = useState(false)
  async function run(action: () => Promise<unknown>, close = false) {
    setBusy(true); fail('')
    try {
      await action()
      if (close) open(null)
      reload()
    } catch (e) { fail((e as Error).message) }
    finally { setBusy(false) }
  }
  if (error) return <Banner tone="bad">{error} <button className="linkbtn" onClick={reload}>{t('common.retry')}</button></Banner>
  if (!data || data.day !== day) return <p>{t('common.loading')}</p>
  const foods = new Map(data.foods.map(f => [f.id, f]))
  const targets = { ...suggestions(data.profile), ...data.profile.overrides }
  const calories = Math.round(total(data.entries, foods, 'calories'))
  const left = Math.round((targets.calories ?? 0) - calories)
  return <div className="stack nutrition">
    <div className="row spread">
      <div className="row">
        <button className="btn btn-icon" aria-label={t('nutrition.previous')} onClick={() => setDate(addDays(day, -1))}>‹</button>
        <input type="date" aria-label={t('nutrition.date')} value={day} onChange={e => setDate(e.target.value)} />
        <button className="btn btn-icon" aria-label={t('nutrition.next')} onClick={() => setDate(addDays(day, 1))}>›</button>
        {day !== today && <button className="linkbtn" onClick={() => setDate('')}>{t('navigation.today')}</button>}
      </div>
      <button className="btn" onClick={() => open('targets')}>{t('nutrition.targets')}</button>
    </div>
    {!panel && failure && <Banner tone="bad">{failure}</Banner>}
    <div className="food-layout">
      <section className="card stack">
        <div className="food-energy">
          <svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="55" /><circle cx="60" cy="60" r="55" pathLength="100"
            strokeDasharray={`${targets.calories ? Math.min(100, calories * 100 / targets.calories) : 0} 100`} /></svg>
          <div><div className="micro">{t('nutrition.consumed')}</div><strong>{fmt(calories)}</strong> kcal
            {targets.calories != null && <div className="muted">/ {fmt(targets.calories)}</div>}</div>
        </div>
        <div className="food-caption">{targets.calories == null ? <button className="linkbtn" onClick={() => open('targets')}>{t('nutrition.setup')}</button>
          : left < 0 ? t('nutrition.over', { n: fmt(-left) }) : t('nutrition.left', { n: fmt(left) })}</div>
        {nutrients.slice(1).map(k => {
          const value = total(data.entries, foods, k), target = targets[k]
          const unknown = data.entries.length > 0 && data.entries.every(e => foods.get(e.food_id)?.nutrients[k] == null)
          return <div key={k}><div className="row spread"><NutrientLabel name={k} /><span><b>{unknown ? '—' : fmt(value)}</b> / {target ?? '—'}</span></div>
            <div className="progress"><span style={{ width: `${target ? Math.min(100, value * 100 / target) : 0}%` }} /></div></div>
        })}
        {!!data.entries.length && <small className="muted">{t('nutrition.missing')}</small>}
      </section>
      <div className="stack">{meals.map(meal => {
        const entries = data.entries.filter(e => e.meal === meal)
        return <section className="card" key={meal}>
          <div className="row spread"><div><h2>{names[meal]}</h2><span className="muted">{fmt(total(entries, foods, 'calories'))} kcal</span></div>
            <button className="btn" onClick={() => open(meal)}><Icon name="plus" size={16} />{t('nutrition.add')}</button></div>
          {entries.map(e => {
            const f = foods.get(e.food_id)!
            return <div className="food-line" key={e.id}>
              <button className="food-entry grow" disabled={busy} onClick={() => open(e)}>
                <span className="grow">{f.name}<small className="muted">{portion(f, e)}</small></span>
                <b>{fmt(e.quantity * (f.nutrients.calories ?? 0))} kcal</b>
                <Icon name="more" label={t('nutrition.actions')} />
              </button>
              <button className="btn btn-ghost btn-icon" disabled={busy} aria-label={t('nutrition.remove', { name: f.name })}
                onClick={() => run(() => api.del(`/api/nutrition/entries/${e.id}`))}><Icon name="trash" size={17} /></button></div>
          })}
        </section>
      })}</div>
    </div>
    {panel && <Sheet title={typeof panel === 'object' ? foods.get(panel.food_id)?.name : panel === 'targets' ? t('nutrition.targets') : names[panel]} onClose={() => { if (!busy) { open(null); fail('') } }}>
      {failure && <Banner tone="bad">{failure}</Banner>}
      <fieldset className="food-fields" disabled={busy}>
        {typeof panel === 'object' ? <EntryEditor entry={panel} food={foods.get(panel.food_id)!} day={day} save={(item, copy) => run(async () => {
          if (copy) await api.post('/api/nutrition/entries', item)
          else await api.put(`/api/nutrition/entries/${panel.id}`, item)
          if (item.day !== day) setDate(item.day === today ? '' : item.day)
        }, true)} />
          : panel === 'targets' ? <Targets initial={data.profile} save={p => run(() => api.put('/api/nutrition/profile', p), true)} />
          : <FoodPicker foods={data.foods} recent={data.recent} run={run} log={item => run(() => api.post('/api/nutrition/entries', { ...item, day, meal: panel }), true)} />}
      </fieldset>
    </Sheet>}
  </div>
}
