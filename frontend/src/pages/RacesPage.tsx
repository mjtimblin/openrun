import { distanceUnit, distanceMeters, distanceValue, fmtDistance, fmtDistanceValue, type DistanceUnit } from '../units'
import { useEffect, useState } from 'react'
import { api, fmtDate, fmtKm, fmtTime, iso, useApi, type Plan, type Race } from '../api'
import { Banner, Empty, Icon, Segmented, Sheet, Skeleton } from '../ui'
import { PlanForm, planPrefs } from './PlanPage'
import RaceStrategy from '../components/RaceStrategy'
import { t } from '../i18n'
import { raceStrategyHash, raceStrategyId, tabSlug } from '../routes'

type CalItem = { external_id: string; name: string; date: string | null; status: string; url: string; running: boolean }
type CalEvent = { external_id: string; url: string; date: string | null; time: string | null; location: string | null; price: string | null; route: string | null; distances_km: number[] }
type AddResult = Race & { changes: string[]; recovery_days?: number; suggestion?: string | null }
type Prio = 'A' | 'B' | 'C'
type RaceDistance = { value: string; unit: DistanceUnit; preset?: boolean }

const prioHelp = (): Record<Prio, string> => ({
  A: t('Main goal: the plan is periodised and tapered towards it.'),
  B: t('Tune-up: 3-day mini-taper and recovery (~1 easy day per {distance}).', { distance: fmtDistance(3000) }),
  C: t('Training race: no taper, counts as a quality session; only the next day easy.'),
})
const goalFor = (m?: number | null) => (!m ? '10k' : m < 7500 ? '5k' : m < 15000 ? '10k' : m < 30000 ? 'half' : 'marathon')

function DateBox({ d }: { d: string }) {
  return (
    <div className="datebox" aria-hidden>
      <b>{+d.slice(8)}</b>
      <span>{fmtDate(d, { month: 'short' }).replace('.', '')}</span>
    </div>
  )
}

function AddRaceSheet({ onClose, onAdded }: { onClose: () => void; onAdded: (r: AddResult) => void }) {
  const [mode, setMode] = useState<'search' | 'manual'>('search')
  const [q, setQ] = useState('')
  const cal = useApi<CalItem[]>('/api/race-calendar')
  const [sel, setSel] = useState<CalItem | null>(null)
  const [ev, setEv] = useState<CalEvent | null>(null)
  const [form, setForm] = useState({ name: '', date: '', priority: 'B' as Prio, location: '', goal_time: '' })
  const [unit, setUnit] = useState<DistanceUnit>(distanceUnit)
  const [distance, setDistance] = useState<RaceDistance | null>(null)
  const selectDistance = (km: number) => setDistance({ value: String(km), unit: 'km', preset: true })
  // Keep the original entry so switching units never rounds the saved distance.
  const meters = distance ? distanceMeters(+distance.value, distance.unit) : undefined
  const shownDistance = () => {
    if (!distance || meters === undefined) return ''
    if (distance.preset) return fmtDistanceValue(distanceValue(meters, unit))
    if (distance.unit === unit) return distance.value
    return String(+distanceValue(meters, unit).toPrecision(12))
  }
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }))

  const choose = async (it: CalItem) => {
    setDistance(null)
    setSel(it)
    setEv(null)
    setForm((f) => ({ ...f, name: it.name, date: it.date ?? '' }))
    try {
      const e = await api.get<CalEvent>(`/api/race-calendar/${it.external_id.split(':')[1]}`)
      setEv(e)
      if (e.distances_km[0]) selectDistance(e.distances_km[0])
      setForm((f) => ({ ...f, location: e.location ?? '' }))
    } catch (e) { setErr((e as Error).message) }
  }
  const save = async () => {
    setBusy(true)
    setErr(null)
    try {
      const r = await api.post<AddResult>('/api/races', {
        name: form.name, date: form.date, distance_m: meters, priority: form.priority,
        location: form.location || undefined, goal_time: form.goal_time || undefined,
        ...(sel ? { url: sel.url, source: 'orycron', external_id: sel.external_id } : { source: 'manual' }),
      })
      onAdded(r)
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  const list = (cal.data ?? []).filter((i) => !q || i.name.toLowerCase().includes(q.toLowerCase()))
  const showForm = mode === 'manual' || sel

  return (
    <Sheet title={t('Add race')} onClose={onClose} labelledBy="addrace-title">
      {!sel && <Segmented label={t('Source')} value={mode} onChange={setMode} options={[['search', t('Search the calendar')], ['manual', t('Manual')]]} />}
      {mode === 'search' && !sel && (
        <div className="stack" style={{ marginTop: 14 }}>
          <label className="field">{t('Search')}
            <input type="search" placeholder={t('Race name…')} value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <div className="small muted" style={{ margin: '8px 0' }}>{t('Source')}: <a href="https://www.orycronsport.com/competiciones/?proximas=1" target="_blank" rel="noreferrer">Orycron Sport</a> · {t('Salamanca (Spain) area · running races only')}</div>
          {cal.loading ? <><Skeleton h={56} /><Skeleton h={56} style={{ marginTop: 8 }} /></> : cal.error ? <Banner tone="bad">{cal.error}</Banner> : (
            <div className="list">
              {list.map((it) => (
                <button key={it.external_id} className="list-row" onClick={() => choose(it)}>
                  {it.date && <DateBox d={it.date} />}
                  <div className="grow"><div className="title">{it.name}</div><div className="meta">{it.status}</div></div>
                  <Icon name="plus" />
                </button>
              ))}
              {list.length === 0 && <Empty icon="search" title={t('No results')} />}
            </div>
          )}
        </div>
      )}
      {showForm && (
        <form className="stack" style={{ marginTop: 14 }} onSubmit={(e) => {
          e.preventDefault()
          if (!busy && form.name.trim() && form.date) return save()
        }}>
          {sel && (
            <div className="row spread" style={{ marginBottom: 12 }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setSel(null); setEv(null) }}>← {t('Back')}</button>
              <a className="small" href={sel.url} target="_blank" rel="noreferrer">{t('View on Orycron')} <Icon name="external" size={13} /></a>
            </div>
          )}
          {sel && !ev && <Skeleton h={18} w="60%" />}
          {ev && <div className="small text-2" style={{ marginBottom: 12 }}>{[ev.location, ev.time, ev.route && `${t('Course')}: ${ev.route}`, ev.price].filter(Boolean).join(' · ')}</div>}
          <div className="form-grid">
            <label className="field">{t('Name')}<input value={form.name} required onChange={(e) => set('name', e.target.value)} /></label>
            <label className="field">{t('Date')}<input type="date" value={form.date} min={iso(new Date())} required onChange={(e) => set('date', e.target.value)} /></label>
            <div className="field-action">
              <label className="field">{t('Distance')}
                <input type="number" step="any" inputMode="decimal" value={shownDistance()} onChange={(e) => setDistance(e.target.value ? { value: e.target.value, unit } : null)} />
              </label>
              <label className="field">{t('Units')}
                <select value={unit} onChange={(e) => setUnit(e.target.value as DistanceUnit)}>
                  <option value="mi">mi</option>
                  <option value="km">km</option>
                  <option value="m">m</option>
                </select>
              </label>
            </div>
            <label className="field">{t('Goal (optional)')}<input placeholder="45:00" value={form.goal_time} onChange={(e) => set('goal_time', e.target.value)} /></label>
          </div>
          {ev && ev.distances_km.length > 1 && (
            <div className="row" style={{ marginTop: 10 }}>
              <span className="small muted">{t('Distances')}:</span>
              {ev.distances_km.map((k) => (
                <button type="button" key={k} className={`btn btn-sm ${distance?.preset && +distance.value === k ? 'btn-primary' : ''}`} onClick={() => selectDistance(k)}>
                  {fmtDistanceValue(distanceValue(distanceMeters(k, 'km'), unit))} {unit}
                </button>
              ))}
            </div>
          )}
          <div>
            <div className="field" style={{ marginBottom: 6 }}>{t('Priority')}</div>
            <Segmented label={t('Priority')} value={form.priority} onChange={(v) => set('priority', v)} options={[['A', t('A · Goal')], ['B', t('B · Tune-up')], ['C', t('C · Training')]]} />
            <p className="small muted" style={{ margin: '6px 0 0' }}>{prioHelp()[form.priority]}</p>
          </div>
          {err && <Banner tone="bad">{err}</Banner>}
          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>{t('Cancel')}</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !form.name.trim() || !form.date}><Icon name="flag" />{t('Add race')}</button>
          </div>
        </form>
      )}
    </Sheet>
  )
}

function RaceDetail({ r, onClose, onChange, onPlan, onStrategy }: { r: Race; onClose: () => void; onChange: (race?: Race) => void; onPlan: (r: Race) => void; onStrategy: (r: Race) => void }) {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const [result, setResult] = useState('')
  const [confirm, setConfirm] = useState(false)
  const past = r.days_to_go < 0
  const update = async (body: Record<string, unknown>) => {
    setBusy(true)
    setMsg(null)
    try {
      const x = await api.put<AddResult>(`/api/races/${r.id}`, body)
      setMsg({ tone: 'ok', text: x.changes.length ? `${t('Plan adjusted')}:\n${x.changes.join('\n')}` : t('Saved') })
      onChange(x)
      if ('result_time' in body) setResult('')
    } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) } finally { setBusy(false) }
  }
  const remove = async () => {
    setBusy(true)
    setMsg(null)
    try { await api.del(`/api/races/${r.id}`); onChange(); onClose() }
    catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) }
    finally { setBusy(false) }
  }
  return (
    <Sheet title={r.name} onClose={onClose} labelledBy="race-title">
      <div className="row small" style={{ marginBottom: 12 }}>
        <span className="chip">{fmtDate(r.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</span>
        {r.distance_m && <span className="chip">{fmtKm(r.distance_m)}</span>}
        {r.location && <span className="chip">{r.location}</span>}
        {!past && <span className="chip chip-accent">{r.days_to_go === 0 ? t('Today!') : t('{n} days to go', { n: r.days_to_go })}</span>}
        {r.goal_time_s && <span className="chip">{t('Goal')} {fmtTime(r.goal_time_s)}</span>}
        {r.result_time_s && <span className="chip chip-good">{t('Result')} {fmtTime(r.result_time_s)}</span>}
      </div>
      {!past && (
        <>
          <button className="btn btn-primary btn-block" style={{ marginBottom: 14 }} onClick={() => onStrategy(r)}><Icon name="zap" />{t('Race strategy: pace per segment')}</button>
          <div className="field" style={{ marginBottom: 6 }}>{t('Priority')}</div>
          <Segmented label={t('Priority')} value={r.priority} disabled={busy} onChange={(v) => { if (v !== r.priority) update({ priority: v }) }} options={[['A', t('A · Goal')], ['B', t('B · Tune-up')], ['C', t('C · Training')]]} />
          <p className="small muted" style={{ marginTop: 6 }}>{prioHelp()[r.priority]}</p>
          {r.priority === 'A' && <button className="btn" disabled={busy} onClick={() => onPlan(r)}><Icon name="calendar" />{t('Create a plan for this race')}</button>}
        </>
      )}
      {past && (
        <form className="field-action" onSubmit={(e) => { e.preventDefault(); if (!busy && result.trim()) update({ result_time: result }) }}>
          <label className="field">{t('Your time')}<input placeholder="h:mm:ss" value={result} required disabled={busy} onChange={(e) => setResult(e.target.value)} /></label>
          <button className="btn btn-primary" disabled={busy || !result.trim()}>{t('Save result')}</button>
        </form>
      )}
      {r.url && <p className="small" style={{ marginTop: 12 }}><a href={r.url} target="_blank" rel="noreferrer">{t('Info and registration')} <Icon name="external" size={13} /></a></p>}
      {msg && <div style={{ marginTop: 12, whiteSpace: 'pre-wrap' }}><Banner tone={msg.tone}>{msg.text}</Banner></div>}
      <hr />
      {!confirm ? <button className="btn btn-danger" onClick={() => setConfirm(true)}><Icon name="trash" />{t('Remove race')}</button> : (
        <div className="row">
          <span className="small">{t('The plan adjustments are undone. Remove it?')}</span>
          <button className="btn btn-danger" disabled={busy} onClick={remove}>{t('Yes, remove')}</button>
          <button className="btn btn-ghost" onClick={() => setConfirm(false)}>{t('Cancel')}</button>
        </div>
      )}
    </Sheet>
  )
}

export default function RacesPage({ plan, reload }: { plan: Plan | null; reload: () => void }) {
  const { data, loading, reload: reloadRaces, setData } = useApi<Race[]>('/api/races')
  const [adding, setAdding] = useState(false)
  const [openId, setOpen] = useState<number | null>(null)
  const open = data?.find((race) => race.id === openId)
  const [planFor, setPlanFor] = useState<Race | null>(null)
  const [last, setLast] = useState<AddResult | null>(null)
  const [strategyId, setStrategyId] = useState<number | null>(raceStrategyId)
  useEffect(() => {
    const onHash = () => setStrategyId(raceStrategyId())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const changed = (race?: Race) => {
    if (race) setData((current) => current?.map((entry) => entry.id === race.id ? race : entry) ?? null)
    reloadRaces()
    reload()
  }
  const upcoming = (data ?? []).filter((r) => r.days_to_go >= 0)
  const past = (data ?? []).filter((r) => r.days_to_go < 0).reverse()
  const planWeek = (d: string) => plan?.weeks.find((w) => w.start <= d && d <= w.end)?.index

  if (strategyId) return <RaceStrategy key={strategyId} race={{ id: strategyId } as Race} onBack={() => { window.location.hash = tabSlug('races') }} />
  return (
    <div className="stack">
      <div className="toolbar spread">
        <p className="text-2" style={{ margin: 0, maxWidth: 560 }}>{t('Save upcoming races here, even for next season. Only races within your active plan’s dates adjust your workouts.')}</p>
        <button className="btn btn-primary" onClick={() => setAdding(true)}><Icon name="search" />{t('Find a race')}</button>
      </div>
      {last && (
        <Banner tone="ok">
          <strong>{last.name}</strong> {t('added')} ({last.priority}).
          {last.changes.length > 0 && <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{last.changes.map((c) => <li key={c}>{c}</li>)}</ul>}
          {last.suggestion && <div style={{ marginTop: 6 }}>{last.suggestion}</div>}
        </Banner>
      )}
      <div className={past.length > 0 ? 'pair-grid' : undefined}>
        <div className="card">
          <div className="card-head"><span className="micro">{t('Upcoming')}</span></div>
          {loading && !data ? <Skeleton h={56} /> : upcoming.length === 0 ? (
            <Empty icon="flag" title={t('No races yet')}>{t('Search the race calendar or add one by hand.')}</Empty>
          ) : (
            <div className="list">
              {upcoming.map((r) => (
                <button key={r.id} className="list-row" onClick={() => setOpen(r.id)}>
                  <DateBox d={r.date} />
                  <div className="grow">
                    <div className="title">{r.name}</div>
                    <div className="meta">
                      {[fmtKm(r.distance_m), r.location, planWeek(r.date) ? t('plan week {n}', { n: planWeek(r.date) ?? '' }) : null].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <div className="right">
                    <span className={`prio prio-${r.priority}`} aria-label={`${t('Priority')} ${r.priority}`}>{r.priority}</span>
                    <div className="small muted num" style={{ marginTop: 4 }}>{r.days_to_go} d</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
        {past.length > 0 && (
          <div className="card">
            <div className="card-head"><span className="micro">{t('Past')}</span></div>
            <div className="list">
              {past.map((r) => (
                <button key={r.id} className="list-row" onClick={() => setOpen(r.id)}>
                  <DateBox d={r.date} />
                  <div className="grow"><div className="title">{r.name}</div><div className="meta">{fmtKm(r.distance_m)}</div></div>
                  <div className="right big-time">{fmtTime(r.result_time_s)}</div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {adding && <AddRaceSheet onClose={() => setAdding(false)} onAdded={(r) => { setAdding(false); setLast(r); changed() }} />}
      {open && <RaceDetail r={open} onClose={() => setOpen(null)} onChange={changed} onPlan={(r) => { setOpen(null); setPlanFor(r) }} onStrategy={(r) => { setOpen(null); setStrategyId(r.id); window.location.hash = raceStrategyHash(r.id); window.scrollTo(0, 0) }} />}
      {planFor && (
        <Sheet title={t('Plan for {name}', { name: planFor.name })} onClose={() => setPlanFor(null)} labelledBy="pf-title">
          <Banner tone="info">{t('This replaces your active plan')}{plan ? ` (“${plan.name}”)` : ''}.</Banner>
          <div style={{ marginTop: 12 }}>
            <PlanForm initial={{ ...planPrefs(plan), goal: goalFor(planFor.distance_m), race_date: planFor.date }} onCreated={() => { setPlanFor(null); changed() }} onCancel={() => setPlanFor(null)} />
          </div>
        </Sheet>
      )}
    </div>
  )
}
