import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { nutrients, portion, servingSummary, servingUnit, type Food, type Ingredient, type Result, type Values } from '../nutrition'
import { Banner, Segmented } from '../ui'
import FoodAction from './FoodAction'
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

function CustomFood({ initial, save }: { initial: Food | null; save: (food: Result) => void }) {
  const [values, change] = useState<Values>(initial?.nutrients ?? {})
  return <form className="stack" onSubmit={e => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    save({ name: String(fields.get('name')), serving: String(fields.get('serving')), nutrients: values })
  }}>
    <label className="field">{t('common.name')}<input required maxLength={300} name="name" defaultValue={initial?.name} /></label>
    <label className="field">{t('nutrition.serving')}<input required maxLength={300} name="serving" defaultValue={initial?.serving} /></label>
    <p className="muted">{t('nutrition.per')}</p>
    <NutrientFields values={values} change={change} />
    <FoodAction type="submit" className="btn-primary food-submit" icon="check" label={t('common.save')} />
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
    <FoodAction type="submit" className="btn-primary food-submit" icon={initial ? 'check' : 'plus'} label={submit} />
  </form>
}

export default function FoodPicker({ foods, recent, run, log }: Props) {
  const [tab, setTab] = useState<'recent' | 'favorites' | 'library' | 'recipes'>('recent')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Result[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [failed, fail] = useState(false)
  const [scan, setScan] = useState(false)
  const [custom, setCustom] = useState(false)
  const [editing, edit] = useState<Food | null>(null)
  const [partIndex, setPartIndex] = useState<number | null>(null)
  const [selected, select] = useState<Food | null>(null)
  const [recipe, setRecipe] = useState(false)
  const [name, setName] = useState('')
  const [portions, setPortions] = useState('1')
  const [parts, setParts] = useState<Ingredient[]>([])
  const byId = new Map(foods.map(f => [f.id, f]))
  const term = query.trim().toLowerCase()
  const excluded = new Set<number>()
  if (recipe && editing) {
    excluded.add(editing.id)
    // A recipe cannot contain itself, even through another recipe.
    let size
    do {
      size = excluded.size
      for (const f of foods) if (f.ingredients.some(i => excluded.has(i.food_id))) excluded.add(f.id)
    } while (excluded.size !== size)
  }
  const matches = foods.filter(f => !f.archived && !excluded.has(f.id) && f.name.toLowerCase().includes(term))
  const items = {
    recent: recent.flatMap(id => {
      const food = byId.get(id)
      return food && matches.includes(food) ? [food] : []
    }),
    favorites: matches.filter(f => f.favorite),
    library: matches.filter(f => !f.fdc_id && !f.ingredients.length),
    recipes: matches.filter(f => f.ingredients.length),
  }[tab]
  function choose(food: Food | null) {
    select(food)
    setPartIndex(null)
    setCustom(false); setScan(false)
  }
  function resetEditor() {
    edit(null); choose(null); setRecipe(false); setParts([]); setName(''); setPortions('1')
  }
  function pencil(food: Food) {
    if (food.fdc_id || recipe) return null
    return <FoodAction icon="pencil" className="btn-ghost" label={`${t('nutrition.edit')}: ${food.name}`} onClick={() => {
      choose(null); edit(food)
      if (!food.ingredients.length) return setCustom(true)
      setRecipe(true); setName(food.name); setPortions(String(food.portions)); setParts(food.ingredients)
      setQuery(''); setResults(null)
    }} />
  }
  const editorHeader = editing && <>
    <div className="row spread"><FoodAction icon="chevronLeft" className="btn-ghost" label={t('common.back')} onClick={resetEditor} />
      <FoodAction icon="trash" className="btn-danger" label={t('nutrition.remove', { name: editing.name })} onClick={() => {
        if (window.confirm(t('nutrition.confirmDelete', { name: editing.name }))) run(async () => {
          await api.del(`/api/nutrition/foods/${editing.id}`); resetEditor()
        })
      }} /></div>
    <small className="muted">{t('nutrition.editImpact')}</small>
  </>
  function update(body: Result | { name: string; portions: number; ingredients: Ingredient[] }) {
    if (!editing) return
    run(async () => {
      await api.put(`/api/nutrition/foods/${editing.id}`, body)
      resetEditor(); setQuery(''); setResults(null)
    })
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
    return <FoodAction icon="heart" className="btn-ghost food-star" label={`${t('nutrition.favorite')}: ${food.name}`} aria-pressed={food.favorite}
      onClick={() => run(async () => {
        const updated = await api.put<Food>(`/api/nutrition/foods/${food.id}/favorite?value=${!food.favorite}`, {})
        if (selected) select(updated)
      })} />
  }
  const back = <FoodAction icon="chevronLeft" className="btn-ghost" label={t('common.back')} onClick={() => choose(null)} />
  if (custom) return <div className="stack">{recipe ? back : editorHeader ?? back}
    <CustomFood initial={recipe ? null : editing} save={editing && !recipe ? update : create} /></div>
  if (selected) return <div className="stack">
    {back}
    <div className="row"><div className="grow"><h3>{selected.name}</h3>{!selected.fdc_id && selected.serving}</div>{pencil(selected)}{!selected.archived && star(selected)}</div>
    {selected.ingredients.map((i, index) => {
      const f = byId.get(i.food_id)
      return f && <div key={index}>{f.name} · {portion(f, i)}</div>
    })}
    <PortionForm food={selected} initial={partIndex == null ? undefined : parts[partIndex]} submit={partIndex != null ? t('common.save') : recipe ? t('nutrition.ingredient') : t('nutrition.add')} save={item => {
      if (!recipe) return log(item)
      setParts(partIndex == null ? [...parts, item] : parts.map((p, i) => i === partIndex ? item : p)); choose(null); setQuery(''); setResults(null)
    }} />
  </div>
  return <div className="stack">
    {recipe && <form className="stack card" onSubmit={e => {
      e.preventDefault()
      const body = { name, portions: Number(portions), ingredients: parts }
      if (editing) return update(body)
      run(async () => {
        const saved = await api.post<Food>('/api/nutrition/recipes', body)
        resetEditor(); choose(saved)
      })
    }}>
      {editorHeader}
      <div className="pair-grid"><label className="field">{t('common.name')}<input required maxLength={300} value={name} onChange={e => setName(e.target.value)} /></label>
        <label className="field">{t('nutrition.yield')}<input type="number" required min="0.001" max="10000" step="any" value={portions} onChange={e => setPortions(e.target.value)} /></label></div>
      {parts.map((item, index) => {
        const f = byId.get(item.food_id)
        return <div className="food-line" key={index}><button type="button" className="food-choice grow" onClick={() => {
          if (f) { choose(f); setPartIndex(index) }
        }}>{f && `${f.name} · ${portion(f, item)}`}</button>
          <FoodAction icon="trash" label={t('nutrition.remove', { name: f?.name ?? '' })} onClick={() => setParts(parts.filter((_, i) => i !== index))} /></div>
      })}
      <div className="row spread">{!editing && <FoodAction icon="x" label={t('common.cancel')} onClick={resetEditor} />}
        <FoodAction type="submit" icon="check" label={t('common.save')} disabled={!parts.length} className="btn-primary" /></div>
      <h3>{t('nutrition.ingredient')}</h3>
    </form>}
    <form className="row" onSubmit={e => { e.preventDefault(); search(query) }}>
      <label className="field grow">{t('nutrition.query')}<input type="search" minLength={2} maxLength={120} required disabled={searching} value={query}
        onChange={e => { setQuery(e.target.value); setResults(null); fail(false) }} /></label>
      <FoodAction type="submit" className="btn-primary" icon={searching ? 'refresh' : 'search'} label={searching ? t('common.loading') : t('nutrition.search')} style={{ alignSelf: 'end' }} disabled={searching || query.trim().length < 2} />
    </form>
    <div className="row"><FoodAction icon={scan ? 'x' : 'barcode'} label={scan ? t('common.cancel') : t('nutrition.scan')} disabled={searching} onClick={() => setScan(!scan)} />
      <FoodAction icon="newFood" label={t('nutrition.custom')} onClick={() => { setScan(false); setCustom(true) }} />
      {!recipe && <FoodAction icon="recipe" label={t('nutrition.recipe')} onClick={() => setRecipe(true)} />}</div>
    {scan && <Scanner read={search} />}
    {failed && <Banner>{t('nutrition.unavailable')}</Banner>}
    {results && !results.length && <p>{t('nutrition.empty')}</p>}
    {results && <div>{results.map(f => <button key={f.fdc_id} className="food-choice" onClick={() => create(f)}>{f.name}<small>{servingSummary(f)}</small></button>)}</div>}
    {!results && !searching && <div className="food-tabs">
      <Segmented value={tab} onChange={setTab} label={t('nutrition.add')} options={[
        ['recent', t('nutrition.recent')], ['favorites', t('nutrition.favorites')],
        ['library', t('nutrition.library')], ['recipes', t('nutrition.recipes')],
      ]} />
      {!items.length && <p className="muted">{term ? t('nutrition.empty') : t('nutrition.emptyTab')}</p>}
      {items.map(f => <div className="food-line" key={f.id}>
        <button className="food-choice grow" onClick={() => choose(f)}>{f.name}<small>{servingSummary(f)}</small></button>{pencil(f)}{star(f)}</div>)}
    </div>}
  </div>
}
