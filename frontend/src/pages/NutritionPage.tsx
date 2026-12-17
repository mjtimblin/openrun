import { useRef, useState } from 'react'
import { DndContext, DragOverlay, MouseSensor, TouchSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core'
import FoodAction from '../components/FoodAction'
import FoodDialog from '../components/FoodDialog'
import { addDays, api, useApi } from '../api'
import FoodPicker from '../components/FoodPicker'
import PortionForm from '../components/PortionForm'
import { NutrientFields, NutrientLabel } from '../components/NutrientFields'
import { locale, t } from '../i18n'
import { meals, nutrients, portion, suggestions, total, type Diary, type Entry, type Food, type Ingredient, type Meal, type Profile } from '../nutrition'
import { useTrainingDay } from '../trainingDay'
import { Banner, Segmented } from '../ui'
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
  return <form className="food-step" onSubmit={e => { e.preventDefault(); save(p) }}>
    <div className="food-content stack">
    <details><summary>{t('nutrition.estimate')}</summary>
    <div className="pair-grid">
      {stats.map(([key, title, min, max, scale]) => <label className="field" key={key}>{title}
        <input type="number" min={min / scale} max={max / scale} step={key === 'age' ? 1 : 'any'}
          defaultValue={initial[key] == null ? '' : +(initial[key] / scale).toFixed(2)}
          onChange={e => set({ ...p, [key]: e.target.value ? Number(e.target.value) * scale : null })} /></label>)}
      <label className="field">{t('nutrition.sex')}<select value={p.sex ?? ''} onChange={e => set({ ...p, sex: (e.target.value || null) as Profile['sex'] })}>
        <option value="">—</option><option value="male">{t('nutrition.male')}</option><option value="female">{t('nutrition.female')}</option>
      </select></label>
      <label className="field">{t('nutrition.activity')}<select value={p.activity} onChange={e => set({ ...p, activity: e.target.value as Profile['activity'] })}>
        <option value="low">{t('nutrition.low')}</option><option value="light">{t('nutrition.light')}</option>
        <option value="moderate">{t('nutrition.moderate')}</option><option value="high">{t('nutrition.high')}</option>
      </select></label>
      <label className="field">{t('nutrition.goal')}<select value={p.goal} onChange={e => set({ ...p, goal: e.target.value as Profile['goal'] })}>
        <option value="maintain">{t('nutrition.maintain')}</option><option value="lose">{t('nutrition.lose')}</option><option value="gain">{t('nutrition.gain')}</option>
      </select></label>
    </div>
    </details>
    <p className="muted">{estimates.calories ? t('nutrition.method') : t('nutrition.setup')}</p>
    <NutrientFields values={p.overrides} estimates={estimates} change={overrides => set({ ...p, overrides })} />
    <FoodAction text className="btn-ghost" icon="refresh" disabled={!Object.keys(p.overrides).length} label={t('nutrition.reset')} onClick={() => set({ ...p, overrides: {} })} />
    </div>
    <div className="food-footer"><FoodAction text type="submit" className="btn-primary" icon="check" label={t('common.save')} /></div>
  </form>
}

const actions = { edit: t('nutrition.edit'), copy: t('nutrition.copy'), move: t('nutrition.move') }
type EntryChange = Ingredient & { day: string; meal: Meal }

function EntryEditor({ entry, food, day, save, remove }: {
  remove: () => void
  entry: Entry; food: Food; day: string; save: (item: EntryChange, copy: boolean) => void
}) {
  const [action, setAction] = useState<keyof typeof actions>('edit')
  const [destination, setDestination] = useState(day)
  const [meal, setMeal] = useState(entry.meal)
  return <div className="food-step">
    <div className="food-tabs"><Segmented value={action} label={t('nutrition.actions')} onChange={setAction}
      options={[['edit', actions.edit], ['copy', actions.copy], ['move', actions.move]]} /></div>
    {action === 'edit'
      ? <PortionForm food={food} initial={entry} remove={remove} submit={t('common.save')} save={item => save({ ...item, day, meal: entry.meal }, false)} />
      : <form className="food-step" onSubmit={e => {
        e.preventDefault()
        save({ food_id: entry.food_id, measure: entry.measure, quantity: entry.quantity, day: destination, meal }, action === 'copy')
      }}>
        <div className="food-content stack">
          <div className="muted">{names[entry.meal]} · {day} · {portion(food, entry)}</div>
          <label className="field">{t('nutrition.destinationDate')}
            <input type="date" required value={destination} onChange={e => setDestination(e.target.value)} />
          </label>
          <label className="field">{t('nutrition.destinationMeal')}
            <select value={meal} onChange={e => setMeal(e.target.value as Meal)}>
              {meals.map(key => <option key={key} value={key}>{names[key]}</option>)}
            </select>
          </label>
        </div>
        <div className="food-footer"><FoodAction text type="submit" className="btn-primary" icon="check" disabled={!destination || (destination === day && meal === entry.meal)}
          label={action === 'copy' ? t('nutrition.copyEntry') : t('nutrition.moveEntry')} /></div>
      </form>}
  </div>
}

function EntryLine({ entry, food, busy, edit }: { entry: Entry; food: Food; busy: boolean; edit: () => void }) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: entry.id, disabled: busy })
  return <button ref={setNodeRef} {...listeners} className="food-entry" disabled={busy} data-dragging={isDragging}
    title={t('nutrition.actions')} onClick={edit}>
    <span className="grow">{food.name}<small className="muted">{portion(food, entry)}</small></span>
    <b>{fmt(entry.quantity * (food.nutrients.calories ?? 0))} kcal</b>
  </button>
}

type MealProps = { entries: Entry[]; foods: Map<number, Food>; busy: boolean; open: (panel: Entry | Meal) => void }

function MealCard({ meal, entries, foods, busy, open }: MealProps & { meal: Meal }) {
  const { setNodeRef, isOver } = useDroppable({ id: meal })
  return <section ref={setNodeRef} className="card food-meal" data-meal={meal} data-over={isOver}>
    <div className="row spread"><div><h2>{names[meal]}</h2><span className="muted">{fmt(total(entries, foods, 'calories'))} kcal</span></div>
      <FoodAction text className="btn-ghost" icon="plus" label={t('nutrition.add')} aria-label={`${t('nutrition.add')}: ${names[meal]}`} disabled={busy} onClick={() => open(meal)} /></div>
    {entries.map(e => <EntryLine key={e.id} entry={e} food={foods.get(e.food_id)!} busy={busy} edit={() => open(e)} />)}
  </section>
}

function MealList({ entries, move, ...props }: MealProps & { move: (entry: Entry, meal: Meal) => void }) {
  const [dragged, setDragged] = useState<Entry>()
  const releasedOver = useRef<string | undefined>(undefined)
  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }))
  return <DndContext sensors={sensors} collisionDetection={pointerWithin}
    onDragStart={({ active }) => {
      releasedOver.current = undefined
      setDragged(entries.find(e => e.id === active.id))
    }}
    onDragCancel={() => setDragged(undefined)} onDragEnd={({ active, over, activatorEvent }) => {
      setDragged(undefined)
      // A quick mouse drag can finish before the last collision update renders.
      const target = activatorEvent.type === 'mousedown' ? releasedOver.current : over?.id
      const meal = meals.find(m => m === target)
      const entry = entries.find(e => e.id === active.id)
      if (entry && meal && meal !== entry.meal) move(entry, meal)
    }}>
    <div className="stack" onMouseUpCapture={e => {
      releasedOver.current = (e.target as Element).closest<HTMLElement>('[data-meal]')?.dataset.meal
    }}>
      {meals.map(meal => <MealCard key={meal} meal={meal} entries={entries.filter(e => e.meal === meal)} {...props} />)}
    </div>
    <DragOverlay style={{ pointerEvents: 'none' }} dropAnimation={null}>
      {dragged && <div className="card food-drag">{props.foods.get(dragged.food_id)?.name}</div>}
    </DragOverlay>
  </DndContext>
}

export default function NutritionPage() {
  const today = useTrainingDay()
  const [date, setDate] = useState('')
  const day = date || today
  const { data, error, reload } = useApi<Diary>(`/api/nutrition?day=${day}`)
  const [panel, setPanel] = useState<Meal | 'targets' | Entry | null>(null)
  const [failure, fail] = useState('')
  const [busy, setBusy] = useState(false)
  function open(next: typeof panel) {
    fail('')
    setPanel(next)
  }
  async function run(action: () => Promise<unknown>, close = false) {
    setBusy(true); fail('')
    try {
      await action()
      if (close) open(null)
      reload()
    } catch (e) { fail((e as Error).message) }
    finally { setBusy(false) }
  }
  if (error) return <Banner tone="bad">{error} <FoodAction icon="refresh" label={t('common.retry')} onClick={reload} /></Banner>
  if (!data) return <p>{t('common.loading')}</p>
  const pending = data.day !== day
  const dialog = { busy, failure, close: () => { if (!busy) open(null) } }
  const foods = new Map(data.foods.map(f => [f.id, f]))
  const targets = { ...suggestions(data.profile), ...data.profile.overrides }
  const calories = Math.round(total(data.entries, foods, 'calories'))
  const left = Math.round((targets.calories ?? 0) - calories)
  return <div className="stack nutrition">
    <div className="food-toolbar">
      <div className="food-date">
        <FoodAction icon="chevronLeft" label={t('nutrition.previous')} onClick={() => setDate(addDays(day, -1))} />
        <input type="date" aria-label={t('nutrition.date')} value={day} onChange={e => setDate(e.target.value)} />
        <FoodAction icon="chevronRight" label={t('nutrition.next')} onClick={() => setDate(addDays(day, 1))} />
      </div>
      <button className="btn btn-ghost food-action" disabled={day === today} onClick={() => setDate('')}>{t('navigation.today')}</button>
      <FoodAction text icon="target" label={t('nutrition.targets')} onClick={() => open('targets')} />
    </div>
    {!panel && failure && <Banner tone="bad">{failure}</Banner>}
    <div className="food-layout" inert={pending} aria-busy={pending}>
      <section className="card stack">
        <div className="food-overview">
        <div className="food-energy">
          <svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="55" /><circle cx="60" cy="60" r="55" pathLength="100"
            strokeDasharray={`${targets.calories ? Math.min(100, calories * 100 / targets.calories) : 0} 100`} /></svg>
          <div><div className="micro">{t('nutrition.consumed')}</div><strong>{fmt(calories)}</strong> kcal
            {targets.calories != null && <div className="muted">/ {fmt(targets.calories)}</div>}</div>
        </div>
        {targets.calories != null && <strong className="food-caption">{left < 0 ? t('nutrition.over', { n: fmt(-left) }) : t('nutrition.left', { n: fmt(left) })}</strong>}
        </div>
        <div className="food-nutrients">{nutrients.slice(1).map(k => {
          const value = total(data.entries, foods, k), target = targets[k]
          const unknown = data.entries.length > 0 && data.entries.every(e => foods.get(e.food_id)?.nutrients[k] == null)
          return <div key={k}><div className="row spread"><NutrientLabel name={k} /><span><b>{unknown ? '—' : fmt(value)}</b>{target != null && ` / ${fmt(target)}`}</span></div>
            {target != null && <div className="progress"><span style={{ width: `${target ? Math.min(100, value * 100 / target) : 0}%` }} /></div>}</div>
        })}</div>
        {data.entries.some(e => nutrients.some(k => foods.get(e.food_id)?.nutrients[k] == null)) && <small className="muted">{t('nutrition.missing')}</small>}
      </section>
      <MealList entries={data.entries} foods={foods} busy={busy} open={open} move={({ id, food_id, measure, quantity }, meal) =>
        run(() => api.put(`/api/nutrition/entries/${id}`, { food_id, measure, quantity, day, meal }))} />
    </div>
    {panel && (typeof panel === 'string' && panel !== 'targets'
      ? <FoodPicker {...dialog} meal={names[panel]} foods={data.foods} recent={data.recent} run={run} clearError={() => fail('')}
          log={item => run(() => api.post('/api/nutrition/entries', { ...item, day, meal: panel }), true)} />
      : <FoodDialog {...dialog} title={typeof panel === 'object' ? foods.get(panel.food_id)!.name : t('nutrition.targets')}>
        {typeof panel === 'object' ? <EntryEditor entry={panel} food={foods.get(panel.food_id)!} day={day}
          remove={() => run(() => api.del(`/api/nutrition/entries/${panel.id}`), true)} save={(item, copy) => run(async () => {
          if (copy) await api.post('/api/nutrition/entries', item)
          else await api.put(`/api/nutrition/entries/${panel.id}`, item)
          if (item.day !== day) setDate(item.day === today ? '' : item.day)
        }, true)} />
          : <Targets initial={data.profile} save={p => run(() => api.put('/api/nutrition/profile', p), true)} />}
    </FoodDialog>)}
  </div>
}
