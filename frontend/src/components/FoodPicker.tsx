import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { nutrients, portion, servingSummary, servingUnit, type Food, type Ingredient, type Result, type Values } from '../nutrition'
import { Banner, Icon } from '../ui'
import { NutrientFields, NutrientLabel } from './NutrientFields'

function Scanner({ read }: { read: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [failed, fail] = useState(false)
  const found = useEffectEvent(read)
  useEffect(() => {
    let live = true
    let controls: { stop: () => void } | undefined
    async function start() {
      const { BrowserMultiFormatOneDReader } = await import('@zxing/browser')
      if (!live || !video.current) return
      controls = await new BrowserMultiFormatOneDReader().decodeFromConstraints(
        { video: { facingMode: { ideal: 'environment' } } }, video.current, (result, _, scanner) => {
          if (!live || !result || !/^(?:\d{8}|\d{12,14})$/.test(result.getText())) return
          live = false
          scanner.stop()
          found(result.getText())
        })
      if (!live) controls.stop()
    }
    start().catch(() => { if (live) fail(true) })
    return () => { live = false; controls?.stop() }
  }, [])
  return failed ? <Banner>{t('nutrition.camera')}</Banner> : <video ref={video} playsInline muted width="100%" />
}

function CustomFood({ save }: { save: (food: Result) => void }) {
  const [values, change] = useState<Values>({})
  return <form className="stack" onSubmit={e => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    save({ name: String(fields.get('name')), serving: String(fields.get('serving')), nutrients: values })
  }}>
    <label className="field">{t('common.name')}<input required maxLength={300} name="name" /></label>
    <label className="field">{t('nutrition.serving')}<input required maxLength={300} name="serving" /></label>
    <p className="muted">{t('nutrition.per')}</p>
    <NutrientFields values={values} change={change} />
    <button className="btn btn-primary">{t('common.save')}</button>
  </form>
}

type Props = {
  foods: Food[]
  recent: number[]
  run: (action: () => Promise<unknown>) => void
  log: (item: Ingredient) => void
}

type PortionProps = { food: Food; initial?: Ingredient; submit: string; save: (item: Ingredient) => void }

export function PortionForm({ food, initial, submit, save }: PortionProps) {
  const units = food.measures?.map(m => ({ ...servingUnit(m.label), grams: m.grams })) ?? []
  const [measure, setMeasure] = useState<number | null>(initial ? initial.measure ?? null : units.length ? 0 : null)
  const unit = measure == null ? null : units[measure]
  const scale = unit ? unit.grams / (100 * unit.count) : food.fdc_id ? .01 : 1
  const [quantity, setQuantity] = useState(() => initial
    ? String(+(initial.quantity / scale).toPrecision(12))
    : String(unit?.count ?? (food.fdc_id ? 100 : 1)))
  const amount = Number(quantity) * scale
  const item = { food_id: food.id, quantity: amount, measure }
  return <form className="stack" onSubmit={e => { e.preventDefault(); save(item) }}>
    <div className="food-portion">
      <label className="field">{t('nutrition.unit')}
        <select value={measure ?? ''} disabled={!units.length} onChange={e => {
          const index = e.target.value === '' ? null : Number(e.target.value)
          setMeasure(index)
          setQuantity(index == null ? '100' : String(units[index].count))
        }}>
          {units.map((m, index) => <option key={index} value={index}>{m.label} ({+(m.grams / m.count).toFixed(3)} g)</option>)}
          {(measure == null || !units.some(m => /^g(rams?)?$/i.test(m.label) && m.count === m.grams)) &&
            <option value="">{food.fdc_id ? t('nutrition.grams') : food.serving}</option>}
        </select>
      </label>
      <label className="field">{t('nutrition.quantity')}
        <input type="number" inputMode="decimal" required min={.001 / scale} max={10000 / scale} step="any" value={quantity} onChange={e => setQuantity(e.target.value)} />
      </label>
    </div>
    {unit && quantity && <div className="muted">{portion(food, item)} · {+(amount * 100).toFixed(3)} g</div>}
    <div className="pair-grid">{nutrients.map(k => <div key={k}><div className="muted"><NutrientLabel name={k} /></div>
      <b>{food.nutrients[k] == null ? '—' : Number((food.nutrients[k] * amount).toFixed(2))}</b></div>)}</div>
    <button className="btn btn-primary">{submit}</button>
  </form>
}

export default function FoodPicker({ foods, recent, run, log }: Props) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Result[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [failed, fail] = useState(false)
  const [scan, setScan] = useState(false)
  const [custom, setCustom] = useState(false)
  const [selected, select] = useState<Food | null>(null)
  const [recipe, setRecipe] = useState(false)
  const [name, setName] = useState('')
  const [portions, setPortions] = useState('1')
  const [parts, setParts] = useState<Ingredient[]>([])
  const byId = new Map(foods.map(f => [f.id, f]))
  const term = query.trim().toLowerCase()
  const matches = foods.filter(f => f.name.toLowerCase().includes(term))
  function section(title: string, items: Food[]) {
    if (!items.length) return null
    return <div><h3>{title}</h3>{items.map(f => <div className="food-line" key={f.id}>
      <button className="food-choice grow" onClick={() => choose(f)}>{f.name}<small>{servingSummary(f)}</small></button>{star(f)}</div>)}</div>
  }
  function choose(food: Food | null) {
    select(food)
    setCustom(false); setScan(false)
  }
  function create(food: Result) {
    run(async () => choose(await api.post<Food>('/api/nutrition/foods', food)))
  }
  async function search(code: string) {
    setScan(false); setQuery(code); setSearching(true); fail(false); setResults(null)
    try { setResults(await api.get<Result[]>(`/api/nutrition/search?q=${encodeURIComponent(code.trim())}`)) }
    catch { fail(true) }
    finally { setSearching(false) }
  }
  function star(food: Food) {
    return <button type="button" className="btn btn-icon btn-ghost food-star" aria-label={`${t('nutrition.favorite')}: ${food.name}`} aria-pressed={food.favorite}
      onClick={() => run(async () => {
        const updated = await api.put<Food>(`/api/nutrition/foods/${food.id}/favorite?value=${!food.favorite}`, {})
        if (selected) select(updated)
      })}>{food.favorite ? '★' : '☆'}</button>
  }
  const back = <button className="btn btn-ghost" type="button" onClick={() => choose(null)}>‹ {t('common.back')}</button>
  if (custom) return <div className="stack">{back}<CustomFood save={create} /></div>
  if (selected) return <div className="stack">
    {back}
    <div className="row"><div className="grow"><h3>{selected.name}</h3>{!selected.fdc_id && selected.serving}</div>{star(selected)}</div>
    {selected.ingredients.map((i, index) => {
      const f = byId.get(i.food_id)
      return f && <div key={index}>{f.name} · {portion(f, i)}</div>
    })}
    <PortionForm food={selected} submit={recipe ? t('nutrition.ingredient') : t('nutrition.add')} save={item => {
      if (!recipe) return log(item)
      setParts([...parts, item]); choose(null); setQuery(''); setResults(null)
    }} />
  </div>
  return <div className="stack">
    {recipe && <form className="stack card" onSubmit={e => {
      e.preventDefault()
      run(async () => {
        choose(await api.post<Food>('/api/nutrition/recipes', { name, portions: Number(portions), ingredients: parts }))
        setRecipe(false); setParts([]); setName(''); setPortions('1')
      })
    }}>
      <div className="pair-grid"><label className="field">{t('common.name')}<input required maxLength={300} value={name} onChange={e => setName(e.target.value)} /></label>
        <label className="field">{t('nutrition.yield')}<input type="number" required min="0.001" max="10000" step="any" value={portions} onChange={e => setPortions(e.target.value)} /></label></div>
      {parts.map((item, index) => {
        const f = byId.get(item.food_id)
        return <div className="food-line" key={index}><div className="grow">{f && `${f.name} · ${portion(f, item)}`}</div>
          <button type="button" className="btn btn-icon" aria-label={t('nutrition.remove', { name: f?.name ?? '' })} onClick={() => setParts(parts.filter((_, i) => i !== index))}><Icon name="trash" /></button></div>
      })}
      <div className="row"><button type="button" className="btn" onClick={() => setRecipe(false)}>{t('common.cancel')}</button>
        <button disabled={!parts.length} className="btn btn-primary">{t('common.save')}</button></div>
      <h3>{t('nutrition.ingredient')}</h3>
    </form>}
    <form className="row" onSubmit={e => { e.preventDefault(); search(query) }}>
      <label className="field grow">{t('nutrition.query')}<input type="search" minLength={2} maxLength={120} required disabled={searching} value={query}
        onChange={e => { setQuery(e.target.value); setResults(null); fail(false) }} /></label>
      <button className="btn btn-primary" style={{ alignSelf: 'end' }} disabled={searching || query.trim().length < 2}>{searching ? t('common.loading') : t('nutrition.search')}</button>
    </form>
    <div className="row"><button className="btn" disabled={searching} onClick={() => setScan(!scan)}>{scan ? t('common.cancel') : t('nutrition.scan')}</button>
      <button className="btn" onClick={() => { setScan(false); setCustom(true) }}>{t('nutrition.custom')}</button>
      {!recipe && <button className="btn" onClick={() => setRecipe(true)}>{t('nutrition.recipe')}</button>}</div>
    {scan && <Scanner read={search} />}
    {failed && <Banner>{t('nutrition.unavailable')}</Banner>}
    {results && !results.length && <p>{t('nutrition.empty')}</p>}
    {results && <div>{results.map(f => <button key={f.fdc_id} className="food-choice" onClick={() => create(f)}>{f.name}<small>{servingSummary(f)}</small></button>)}</div>}
    {!results && !searching && section(t('nutrition.recent'), recent.flatMap(id => {
      const food = byId.get(id)
      return food && food.name.toLowerCase().includes(term) ? [food] : []
    }))}
    {section(t('nutrition.favorites'), matches.filter(f => f.favorite))}
    {section(t('nutrition.library'), matches.filter(f => !f.fdc_id && !f.ingredients.length))}
    {section(t('nutrition.recipes'), matches.filter(f => f.ingredients.length))}
  </div>
}
