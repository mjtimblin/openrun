import { Button, ButtonLink, Card, CardHeader, Chip, Field, Inline, Stack } from '../design'
import { distanceUnit, distanceMeters, distanceValue, fmtDistance, fmtDistanceValue, type DistanceUnit } from '../units'
import { useEffect, useState } from 'react'
import { api, fmtDate, fmtKm, fmtTime, fmtTimeText, localizeDates, useApi, type Plan, type Race } from '../api'
import { useTrainingDay } from '../trainingDay'
import { Help, HelpField, Banner, Empty, Icon, Segmented, Sheet, Skeleton } from '../ui'
import { PlanForm } from './PlanPage'
import { planPrefs } from '../planPrefs'
import RaceStrategy from '../components/RaceStrategy'
import { t } from '../i18n'
import { progressHash, raceDetailId, raceStrategyHash, raceStrategyId, tabHash, tabSlug } from '../routes'

type CalItem = { external_id: string; name: string; date: string | null; status: string; url: string; running: boolean }
type CalEvent = { external_id: string; url: string; date: string | null; time: string | null; location: string | null; price: string | null; route: string | null; distances_km: number[] }
type AddResult = Race & { changes: string[]; recovery_days?: number; suggestion?: string | null }
type Prio = 'A' | 'B' | 'C'
type RaceDistance = { value: string; unit: DistanceUnit; preset?: boolean }

const prioHelp = (): Record<Prio, string> => ({
  A: t('races.mainGoalPlanPeriodised'),
  B: t('races.tuneUpThreeDay', { distance: fmtDistance(3000) }),
  C: t('races.trainingRaceNoTaper'),
})
const goalFor = (m?: number | null) => (!m ? '10k' : m < 7500 ? '5k' : m < 15000 ? '10k' : m < 30000 ? 'half' : 'marathon')

function DateBox({ d }: { d: string }) {
  return (
    <div className="datebox" aria-hidden>
      <b>{fmtDate(d, { day: 'numeric' })}</b>
      <span>{fmtDate(d, { month: 'short' }).replace('.', '')}</span>
    </div>
  )
}

function AddRaceSheet({ onClose, onAdded }: { onClose: () => void; onAdded: (r: AddResult) => void }) {
  const today = useTrainingDay()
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
    <Sheet title={t('races.addRace')} onClose={onClose} labelledBy="addrace-title">
      {!sel && <Segmented label={t('races.source')} value={mode} onChange={setMode} options={[['search', t('races.searchCalendar')], ['manual', t('common.manual')]]} />}
      {mode === 'search' && !sel && (
        <Stack className="mt-3">
          <Field>{t('races.search')}
            <input type="search" placeholder={t('races.raceName')} value={q} onChange={(e) => setQ(e.target.value)} />
          </Field>
          <div className="small muted my-2">{t('races.source')}: <a href="https://www.orycronsport.com/competiciones/?proximas=1" target="_blank" rel="noreferrer">Orycron Sport</a> · {t('races.salamancaSpainAreaRunning')}</div>
          {cal.loading ? <><Skeleton h={56} /><Skeleton className="mt-2" h={56} /></> : cal.error ? <Banner tone="bad">{cal.error}</Banner> : (
            <div className="list">
              {list.map((it) => (
                <button key={it.external_id} className="list-row" onClick={() => choose(it)}>
                  {it.date && <DateBox d={it.date} />}
                  <div className="grow"><div className="title">{it.name}</div><div className="meta">{it.status}</div></div>
                  <Icon name="plus" />
                </button>
              ))}
              {list.length === 0 && <Empty icon="search" title={t('races.noResults')} />}
            </div>
          )}
        </Stack>
      )}
      {showForm && (
        <Stack as="form" className="mt-3" onSubmit={(e) => {
          e.preventDefault()
          if (!busy && form.name.trim() && form.date) return save()
        }}>
          {sel && (
            <Inline className="spread mb-3">
              <Button type="button" variant="ghost" size="sm" onClick={() => { setSel(null); setEv(null) }}><Icon name="chevronLeft" />{t('common.back')}</Button>
              <a className="small" href={sel.url} target="_blank" rel="noreferrer">{t('races.viewOrycron')} <Icon name="external" size="sm" /></a>
            </Inline>
          )}
          {sel && !ev && <Skeleton h={18} w="60%" />}
          {ev && <div className="small text-2 mb-3">{[ev.location, ev.time && fmtTimeText(ev.time), ev.route && `${t('common.course')}: ${ev.route}`, ev.price].filter(Boolean).join(' · ')}</div>}
          <div className="form-grid">
            <Field>{t('common.name')}<input value={form.name} required onChange={(e) => set('name', e.target.value)} /></Field>
            <Field>{t('races.date')}<input type="date" value={form.date} min={today} required onChange={(e) => set('date', e.target.value)} /></Field>
            <div className="field-action">
              <Field>{t('common.distance')}
                <input type="number" step="any" inputMode="decimal" value={shownDistance()} onChange={(e) => setDistance(e.target.value ? { value: e.target.value, unit } : null)} />
              </Field>
              <Field>{t('common.units')}
                <select value={unit} onChange={(e) => setUnit(e.target.value as DistanceUnit)}>
                  <option value="mi">mi</option>
                  <option value="km">km</option>
                  <option value="m">m</option>
                </select>
              </Field>
            </div>
            <HelpField label={t('races.goalOptional')} help={t('help.goal')}><input placeholder="45:00" value={form.goal_time} onChange={(e) => set('goal_time', e.target.value)} /></HelpField>
          </div>
          {ev && ev.distances_km.length > 1 && (
            <Inline className="mt-2">
              <span className="small muted">{t('races.distances')}:</span>
              {ev.distances_km.map((k) => (
                <Button type="button" key={k} size="sm" variant={distance?.preset && +distance.value === k ? 'primary' : 'secondary'} onClick={() => selectDistance(k)}>
                  {fmtDistanceValue(distanceValue(distanceMeters(k, 'km'), unit))} {unit}
                </Button>
              ))}
            </Inline>
          )}
          <div>
            <div className="field mb-2"><span>{t('races.priority')}<Help label={t('races.priority')} text={t('help.priority')} /></span></div>
            <Segmented label={t('races.priority')} value={form.priority} onChange={(v) => set('priority', v)} options={[['A', t('races.goal')], ['B', t('races.bTuneUp')], ['C', t('races.cTraining')]]} />
            <p className="small muted mt-2 mb-0">{prioHelp()[form.priority]}</p>
          </div>
          {err && <Banner tone="bad">{err}</Banner>}
          <div className="form-actions">
            <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" variant="primary" disabled={busy || !form.name.trim() || !form.date}><Icon name="flag" />{t('races.addRace')}</Button>
          </div>
        </Stack>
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
      setMsg({ tone: 'ok', text: x.changes.length ? `${t('races.planAdjusted')}:\n${x.changes.map(localizeDates).join('\n')}` : t('common.saved') })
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
      <Inline className="small mb-3">
        <Chip>{fmtDate(r.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</Chip>
        {r.distance_m && <Chip>{fmtKm(r.distance_m)}</Chip>}
        {r.location && <Chip>{r.location}</Chip>}
        {!past && <Chip className="chip-accent">{r.days_to_go === 0 ? t('races.today') : t('race.countdown.daysToGo', { n: r.days_to_go })}</Chip>}
        {r.goal_time_s && <Chip>{t('common.goal')} {fmtTime(r.goal_time_s)}</Chip>}
        {r.result_time_s && <Chip className="chip-good">{t('races.result')} {fmtTime(r.result_time_s)}</Chip>}
      </Inline>
      {!past && (
        <>
          <Button variant="primary" className="w-100 mb-3" onClick={() => onStrategy(r)}><Icon name="zap" />{t('races.raceStrategyPacePer')}</Button>
          <div className="mb-3"><a href={progressHash('pred')}>{t('progress.predictions')} <Icon name="chevronRight" size="sm" /></a></div>
          <div className="field mb-2"><span>{t('races.priority')}<Help label={t('races.priority')} text={t('help.priority')} /></span></div>
          <Segmented label={t('races.priority')} value={r.priority} disabled={busy} onChange={(v) => { if (v !== r.priority) update({ priority: v }) }} options={[['A', t('races.goal')], ['B', t('races.bTuneUp')], ['C', t('races.cTraining')]]} />
          <p className="small muted mt-2">{prioHelp()[r.priority]}</p>
          {r.priority === 'A' && <Button disabled={busy} onClick={() => onPlan(r)}><Icon name="calendar" />{t('races.createPlanRace')}</Button>}
        </>
      )}
      {past && (
        <form className="field-action" onSubmit={(e) => { e.preventDefault(); if (!busy && result.trim()) update({ result_time: result }) }}>
          <HelpField label={t('races.time')} help={t('help.raceTime')}><input placeholder="h:mm:ss" value={result} required disabled={busy} onChange={(e) => setResult(e.target.value)} /></HelpField>
          <Button variant="primary" type="submit" disabled={busy || !result.trim()}>{t('races.saveResult')}</Button>
        </form>
      )}
      {r.url && <p className="small mt-3"><a href={r.url} target="_blank" rel="noreferrer">{t('races.infoRegistration')} <Icon name="external" size="sm" /></a></p>}
      {msg && <div className="mt-3 preserve-lines"><Banner tone={msg.tone}>{localizeDates(msg.text)}</Banner></div>}
      <hr />
      {!confirm ? <Button variant="danger" onClick={() => setConfirm(true)}><Icon name="trash" />{t('races.removeRace')}</Button> : (
        <Inline>
          <span className="small">{t('races.planAdjustmentsUndoneRemove')}</span>
          <Button variant="danger" disabled={busy} onClick={remove}>{t('races.yesRemove')}</Button>
          <Button variant="ghost" onClick={() => setConfirm(false)}>{t('common.cancel')}</Button>
        </Inline>
      )}
    </Sheet>
  )
}

export default function RacesPage({ plan, reload }: { plan: Plan | null; reload: () => void }) {
  const today = useTrainingDay()
  const { data, loading, reload: reloadRaces, setData } = useApi<Race[]>('/api/races')
  const [adding, setAdding] = useState(false)
  const [openId, setOpenId] = useState<number | null>(raceDetailId)
  const setOpen = (id: number | null) => {
    if (id === null && raceDetailId()) history.replaceState(null, '', tabHash('races'))
    setOpenId(id)
  }
  const open = data?.find((race) => race.id === openId)
  const [planFor, setPlanFor] = useState<Race | null>(null)
  const [last, setLast] = useState<AddResult | null>(null)
  const [strategyId, setStrategyId] = useState<number | null>(raceStrategyId)
  useEffect(() => {
    const onHash = () => { setStrategyId(raceStrategyId()); setOpenId(raceDetailId()) }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const changed = (race?: Race) => {
    if (race) setData((current) => current?.map((entry) => entry.id === race.id ? race : entry) ?? null)
    reloadRaces()
    reload()
  }
  const upcoming = (data ?? []).filter((r) => r.days_to_go >= 0)
  const goal = upcoming.find(r => r.priority === 'A') ?? upcoming[0]
  const past = (data ?? []).filter((r) => r.days_to_go < 0).reverse()
  const planWeek = (d: string) => plan?.weeks.find((w) => w.start <= d && d <= w.end)?.index

  if (strategyId) return <RaceStrategy key={strategyId} race={{ id: strategyId } as Race} onBack={() => { window.location.hash = tabSlug('races') }} />
  return (
    <Stack>
      <Inline className="spread">
        {goal ? <h2>{t('races.upcoming')}</h2> : <p className="text-2 m-0 reading-width">{t('races.saveUpcomingRacesHere')}</p>}
        <Button variant="primary" onClick={() => setAdding(true)}><Icon name="search" />{t('races.findRace')}</Button>
      </Inline>
      {goal && <Card as="section" className="race-goal spread hstack">
        <Stack><div className="micro">{t('races.priority')} {goal.priority} · {t('race.countdown.days', { n: goal.days_to_go })}</div>
          <h2>{goal.name}</h2><div>{[fmtDate(goal.date, { day: 'numeric', month: 'long', year: 'numeric' }), goal.location, fmtKm(goal.distance_m)].filter(Boolean).join(' · ')}</div>
          <p className="small text-2">{prioHelp()[goal.priority]}</p>
        </Stack>
        <Inline><ButtonLink variant="primary" href={raceStrategyHash(goal.id)}>{t('today.strategy')}<Icon name="chevronRight" /></ButtonLink><Button onClick={() => setOpen(goal.id)}>{t('today.viewDetails')}</Button></Inline>
      </Card>}
      {last && (
        <Banner tone="ok">
          <strong>{last.name}</strong> {t('races.added')} ({last.priority}).
          {last.changes.length > 0 && <ul className="mt-2 mb-0 ps-3">{last.changes.map((c) => <li key={c}>{localizeDates(c)}</li>)}</ul>}
          {last.suggestion && <div className="mt-2">{localizeDates(last.suggestion)}</div>}
        </Banner>
      )}
      <div className={past.length > 0 ? 'pair-grid' : undefined}>
        <Card>
          <CardHeader><span className="micro">{t('races.upcoming')}</span></CardHeader>
          {loading && !data ? <Skeleton h={56} /> : upcoming.length === 0 ? (
            <Empty icon="flag" title={t('races.noRacesYet')}>{t('races.searchRaceCalendarAdd')}</Empty>
          ) : (
            <div className="list">
              {upcoming.map((r) => (
                <button key={r.id} className="list-row" onClick={() => setOpen(r.id)}>
                  <DateBox d={r.date} />
                  <div className="grow">
                    <div className="title">{r.name}</div>
                    <div className="meta">
                      {[fmtKm(r.distance_m), r.location, planWeek(r.date) ? t('races.planWeek', { n: planWeek(r.date) ?? '' }) : null].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <div className="right">
                    <span className={`prio prio-${r.priority}`} aria-label={`${t('races.priority')} ${r.priority}`}>{r.priority}</span>
                    <div className="small muted num mt-1">{r.days_to_go} d</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </Card>
        {past.length > 0 && (
          <Card>
            <CardHeader><span className="micro">{t('races.past')}</span></CardHeader>
            <div className="list">
              {past.map((r) => (
                <button key={r.id} className="list-row" onClick={() => setOpen(r.id)}>
                  <DateBox d={r.date} />
                  <div className="grow"><div className="title">{r.name}</div><div className="meta">{fmtKm(r.distance_m)}</div></div>
                  <div className="right big-time">{fmtTime(r.result_time_s)}</div>
                </button>
              ))}
            </div>
          </Card>
        )}
      </div>
      {adding && <AddRaceSheet onClose={() => setAdding(false)} onAdded={(r) => { setAdding(false); setLast(r); changed() }} />}
      {open && <RaceDetail r={open} onClose={() => setOpen(null)} onChange={changed} onPlan={(r) => { setOpen(null); setPlanFor(r) }} onStrategy={(r) => { setOpen(null); setStrategyId(r.id); window.location.hash = raceStrategyHash(r.id); window.scrollTo(0, 0) }} />}
      {planFor && (
        <Sheet title={t('races.plan', { name: planFor.name })} onClose={() => setPlanFor(null)} labelledBy="pf-title">
          <Banner tone="info">{t('races.replacesActivePlan')}{plan ? ` (“${plan.name}”)` : ''}.</Banner>
          <div className="mt-3">
            <PlanForm replacing={!!plan} initial={{ ...planPrefs(plan, today), goal: goalFor(planFor.distance_m), race_date: planFor.date }} onCreated={() => { setPlanFor(null); changed() }} onCancel={() => setPlanFor(null)} />
          </div>
        </Sheet>
      )}
    </Stack>
  )
}
