import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { api } from '../api'
import { t } from '../i18n'
import { servingSummary, type Food, type Result } from '../nutrition'
import { Banner, Segmented } from '../ui'
import FoodAction from './FoodAction'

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

type Props = {
  hidden: boolean; foods: Food[]; recent: number[]; choose: (f: Food) => void
  create: (f: Result) => void; custom: () => void; recipe?: () => void
  actions: (f: Food) => ReactNode
}

export default function FoodBrowser({ hidden, foods, recent, choose, create, custom, recipe, actions }: Props) {
  const [tab, setTab] = useState<'recent' | 'favorites' | 'library' | 'recipes'>('recent')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Result[] | 'loading' | 'error' | null>(null)
  const [scan, setScan] = useState(false)
  const term = query.trim().toLowerCase()
  const byId = new Map(foods.map(f => [f.id, f]))
  const items = term ? foods.filter(f => f.name.toLowerCase().includes(term)) : {
    recent: recent.map(id => byId.get(id)).filter(f => f !== undefined),
    favorites: foods.filter(f => f.favorite),
    library: foods.filter(f => !f.ingredients.length),
    recipes: foods.filter(f => f.ingredients.length),
  }[tab]

  async function search(code: string) {
    setScan(false); setQuery(code); setResults('loading')
    try { setResults(await api.get<Result[]>(`/api/nutrition/search?q=${encodeURIComponent(code.trim())}`)) }
    catch { setResults('error') }
  }

  return <div className="food-step" hidden={hidden}>
    <form className="food-search" onSubmit={e => { e.preventDefault(); search(query) }}>
      <input type="search" aria-label={t('nutrition.query')} placeholder={t('nutrition.query')} minLength={2} maxLength={120} required
        disabled={results === 'loading'} value={query} onChange={e => { setQuery(e.target.value); setResults(null); setScan(false) }} />
      <FoodAction icon={scan ? 'x' : 'barcode'} label={scan ? t('common.cancel') : t('nutrition.scan')} disabled={results === 'loading'}
        onClick={() => { setScan(!scan); setResults(null) }} />
      {term && <FoodAction text type="submit" className="btn-primary" icon="search" label={results === 'loading' ? t('common.loading') : t('nutrition.search')}
        disabled={results === 'loading' || term.length < 2} />}
    </form>
    {scan ? <div className="food-content"><Scanner read={search} /></div> : <>
      {!term && <div className="food-tabs"><Segmented value={tab} onChange={setTab} label={t('nutrition.add')} options={[
        ['recent', t('nutrition.recent')], ['favorites', t('nutrition.favorites')],
        ['library', t('nutrition.library')], ['recipes', t('nutrition.recipes')],
      ]} /></div>}
      <div className="food-content" key={`${term}:${tab}:${Array.isArray(results)}`}>
        {results === 'error' && <Banner>{t('nutrition.unavailable')}</Banner>}
        {Array.isArray(results) && !results.length && <p>{t('nutrition.empty')}</p>}
        {Array.isArray(results) && results.map(f => <button key={f.fdc_id} className="food-choice" onClick={() => create(f)}>
          {f.name}<small>{servingSummary(f)}</small></button>)}
        {term && !!items.length && <h3>{t('nutrition.saved')}</h3>}
        {!items.length && !results && <p className="food-empty muted">{term ? t('nutrition.noSaved')
          : tab === 'recent' && recipe ? t('nutrition.start') : t('nutrition.emptyTab')}</p>}
        {items.map(f => <div className="food-line" key={f.id}>
          <button className="food-choice grow" onClick={() => choose(f)}>{f.name}<small>{servingSummary(f)}</small></button>{actions(f)}
        </div>)}
      </div>
      <div className="food-footer">
        <FoodAction text icon="newFood" label={t('nutrition.custom')} onClick={custom} />
        {recipe && <FoodAction text icon="recipe" label={t('nutrition.recipe')} onClick={recipe} />}
      </div>
    </>}
  </div>
}
