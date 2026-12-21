import { Button, Card, CardHeader, Chip, Field, Inline, Meter, Stack } from '../design'
import { fmtPaceRange } from '../units'
import { distanceUnit, inputKm, canonicalKm, fmtDistance } from '../units'
import { useCallback, useEffect, useState } from 'react'
import {endpoint,type Library,type Session} from '../strength'
import {tabHash} from '../routes'
import { Bar, BarChart, ResponsiveContainer, XAxis, YAxis } from 'recharts'
import ChartTooltip from '../components/ChartTooltip'
import { addDays, api, ApiError, DAY_NAMES, daysBetween, DIST_LABEL, fmtDate, localizeDates, PHASE_LABEL, useApi, workoutLevel, ZONE_LABEL, zoneLevel, zoneVar, type PaceRange, type Plan, type PlanWeek, type Race, type Workout } from '../api'
import WorkoutDetail from '../components/WorkoutDetail'
import { raceDetailHash } from '../routes'
import { DragGhost } from '../components/dnd'
import { useWorkoutDrag } from '../components/useWorkoutDrag'
import { planPrefs } from '../planPrefs'
import { Help, HelpField, Banner, Icon, Sheet, Skeleton } from '../ui'
import ZoneHelp from '../components/ZoneHelp'
import { t } from '../i18n'
import { useTrainingDay } from '../trainingDay'


const GOALS = [['5k', '5K'], ['10k', '10K'], ['half', t('race.distance.halfMarathon')], ['marathon', t('race.distance.marathon')], ['base', t('plan.baseGeneralFitness')]]
const DIST = [['5k', '5K'], ['10k', '10K'], ['half', t('common.half')], ['marathon', t('race.distance.marathon')], ['mile', t('race.distance.mile')], ['3k', '3K']]

const DEFAULT_RUN_DAYS = [1, 3, 5, 6] // Tue, Thu, Sat, Sun
const WEEK_DATE_FORMAT = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } as const

function DayPicker({ value, onChange, max, label }: { value: number[]; onChange: (v: number[]) => void; max?: number; label: string }) {
  const toggle = (d: number) => {
    if (value.includes(d)) onChange(value.filter((x) => x !== d))
    else if (!max || value.length < max) onChange([...value, d].sort((a, b) => a - b))
  }
  return (
    <div className="seg seg-multi d-flex w-100" role="group" aria-label={label}>
      {DAY_NAMES.map((n, i) => (
        <button className="grow" key={n} type="button" aria-pressed={value.includes(i)} onClick={() => toggle(i)}>{n}</button>
      ))}
    </div>
  )
}

// Number fields are kept as text while typing: a numeric state turns an emptied box into "0"
// and drops the decimal comma that Spanish keyboards type.
const dec = (v: string) => v.replace(',', '.').replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1')
const num = (v: unknown): number | undefined => (v === '' || v == null || Number.isNaN(+v) ? undefined : +v)
/** Times as typed on a numeric keypad: "4530" → "45:30", "14500" → "1:45:00". */
const clock = (v: string) => {
  if (/[:.]/.test(v)) return v.replace(/[.]/g, ':').replace(/[^0-9:]/g, '')
  const d = v.replace(/\D/g, '').slice(0, 6)
  return d.length <= 2 ? d : d.length <= 4 ? `${d.slice(0, -2)}:${d.slice(-2)}` : `${d.slice(0, -4)}:${d.slice(-4, -2)}:${d.slice(-2)}`
}

type PlanPreview = { name: string; weekly_km: number[]; longest_km: number; warnings: string[] }

export function PlanForm({ onCreated, onCancel, initial, replacing }: { onCreated: (plan: Plan) => void; onCancel?: () => void; initial?: Record<string, unknown>; replacing?: boolean }) {
  const [preview, setPreview] = useState<PlanPreview | null>(null)
  const [f, setF] = useState(() => ({
    goal: 'half', race_date: '', weeks: '', run_days: DEFAULT_RUN_DAYS, long_run_day: 6, current_weekly_km: '25' as number | string,
    longest_recent_run_km: '12' as number | string, level: 'intermediate', recent_race_distance: '10k', recent_race_time: '', goal_time: '',
    max_weekly_km: '' as number | string, hills: true, ...initial,
  }))
  const [distanceEdits, setDistanceEdits] = useState<Record<string, string>>({})
  const shownDistance = (key: 'current_weekly_km' | 'longest_recent_run_km' | 'max_weekly_km') => distanceEdits[key] ?? (f[key] === '' ? '' : String(+inputKm(+f[key]).toFixed(2)))
  const savedDistance = (key: 'current_weekly_km' | 'longest_recent_run_km' | 'max_weekly_km') => key in distanceEdits ? (num(distanceEdits[key]) === undefined ? undefined : canonicalKm(num(distanceEdits[key])!)) : num(f[key])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [startDay, setStartDay] = useState('')
  const [startWeekError, setStartWeekError] = useState<string | null>(null)
  const today = useTrainingDay()
  const startWeek = startDay.length === 10 ? addDays(startDay, -((new Date(startDay).getUTCDay() + 6) % 7)) : ''
  const changeStartDay = (day: string) => {
    setStartDay(day)
    setStartWeekError(null)
  }
  const set = (k: string, v: unknown) => {
    setF((p) => ({ ...p, [k]: v }))
    if (k === 'goal' || k === 'race_date') setStartWeekError(null)
  }
  const runDays = f.run_days as number[]
  const longDay = runDays.includes(f.long_run_day as number) ? f.long_run_day as number : runDays[runDays.length - 1]

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!runDays.length) { setErr(t('plan.pickLeastOneDay')); return }
    if (f.race_date && f.race_date <= today) { setErr(t('plan.raceDateMustFuture')); return }
    const km = savedDistance('current_weekly_km'), longest = savedDistance('longest_recent_run_km')
    if (km === undefined || longest === undefined) { setErr(t('plan.fillCurrentWeeklyDistance')); return }
    setBusy(true)
    setErr(null)
    setStartWeekError(null)
    const body: Record<string, unknown> = { ...f, start_date: startWeek || undefined, long_run_day: longDay, weeks: f.race_date ? undefined : num(f.weeks),
      max_weekly_km: savedDistance('max_weekly_km') || undefined, current_weekly_km: km, longest_recent_run_km: longest }
    for (const k of ['race_date', 'recent_race_time', 'goal_time']) if (!body[k]) delete body[k]
    if (!f.recent_race_time) delete body.recent_race_distance
    if (f.goal === 'base') delete body.goal_time
    try {
      if (replacing && !preview) {
        setPreview(await api.post<PlanPreview>('/api/plan?preview=true', body))
        return
      }
      onCreated(await api.post<Plan>('/api/plan', body))
    } catch (e) {
      setPreview(null)
      if (e instanceof ApiError && e.detail && typeof e.detail === 'object' && 'field' in e.detail && e.detail.field === 'start_date') {
        setStartWeekError(e.message)
      } else {
        setErr((e as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  if (preview) return (
    <Card as="form" className="plan-form vstack" onSubmit={submit}>
      <h2 tabIndex={-1} ref={el => el?.focus()}>{preview.name}</h2>
      <b>{t('plan.weeks', { n: preview.weekly_km.length })} · {t('plan.longest')}: {fmtDistance(preview.longest_km * 1000)}</b>
      <div className="preview-weeks num">{preview.weekly_km.map((km, i) => <span key={i}>{t('plan.w')}{i + 1} · {fmtDistance(km * 1000, 1)}</span>)}</div>
      {preview.warnings.map(w => <Banner key={w} tone="warn">{localizeDates(w)}</Banner>)}
      <p>{t('plan.replaceNotice')}</p>
      <div className="actions">
        <Button type="button" disabled={busy} onClick={() => setPreview(null)}>{t('common.back')}</Button>
        <Button variant="primary" type="submit" disabled={busy}>{t('plan.replace')}</Button>
      </div>
    </Card>
  )
  return (
    <Card as="form" className="plan-form" onSubmit={submit}>
      <CardHeader><h2>{t('plan.newPlan')}</h2></CardHeader>
      <p className="muted small">{t('plan.periodisationBaseBuildPeak')}</p>
      <div className="form-grid">
        <Field>{t('common.goal')}
          <select value={f.goal} disabled={busy} onChange={(e) => set('goal', e.target.value)}>{GOALS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </Field>
        <div className="field">
          <label htmlFor="pf-race-date">{t('plan.raceDate')}</label>
          <div className="input-clear">
            <input id="pf-race-date" type="date" min={addDays(today, 1)} value={f.race_date} disabled={busy} onChange={(e) => set('race_date', e.target.value)} />
            {f.race_date && <Button type="button" iconOnly disabled={busy} onClick={() => set('race_date', '')} aria-label={t('plan.clearRaceDate')}><Icon name="x" /></Button>}
          </div>
        </div>
        <HelpField label={t('plan.numberWeeks')} help={t('help.weeks')}>
          <input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={2} value={f.race_date ? '' : f.weeks} disabled={!!f.race_date}
            placeholder={f.race_date ? t('plan.setRaceDate') : 'auto'} onChange={(e) => set('weeks', e.target.value.replace(/\D/g, ''))} />
        </HelpField>
        <HelpField label={t('plan.goalTimeOptional')} help={t('help.goal')}>
          <input placeholder="1:45:00" inputMode="numeric" autoComplete="off" value={f.goal_time} onChange={(e) => set('goal_time', clock(e.target.value))} />
        </HelpField>
        <div className="field full-span">
          <label htmlFor="pf-start-week">{t('plan.startWeek')}</label>
          <div className="input-clear">
            <input id="pf-start-week" type="date" max="9999-12-31" value={startDay} disabled={busy} onChange={(e) => changeStartDay(e.target.value)}
              aria-invalid={!!startWeekError} aria-describedby={startWeekError ? 'pf-start-week-hint pf-start-week-error' : 'pf-start-week-hint'} />
            {startDay && <Button type="button" iconOnly disabled={busy} onClick={() => changeStartDay('')} aria-label={t('plan.clearStartWeek')}><Icon name="x" /></Button>}
          </div>
          <span id="pf-start-week-hint" className="small muted">
            {startWeek && <>{fmtDate(startWeek, WEEK_DATE_FORMAT)} – {fmtDate(addDays(startWeek, 6), WEEK_DATE_FORMAT)}<br /></>}
            {t('plan.pickAnyDayWeek')}
          </span>
          {startWeekError && <span id="pf-start-week-error" className="err small" role="alert">{localizeDates(startWeekError)}</span>}
        </div>
        <div className="field full-span">
          <span>{t('plan.runningDays')} <span className="muted">· {t('plan.perWeek', { n: runDays.length })}</span></span>
          <DayPicker value={runDays} onChange={(v) => set('run_days', v)} label={t('plan.runningDays')} />
          {runDays.length <= 2 && runDays.length > 0 && (
            <span className="small muted">{t('plan.twelveDaysPlanBuilt')}</span>
          )}
        </div>
        <HelpField label={t('plan.longRunDay')} help={t('help.longDay')}>
          <select value={longDay} onChange={(e) => set('long_run_day', +e.target.value)} disabled={!runDays.length}>
            {runDays.map((i) => <option key={i} value={i}>{DAY_NAMES[i]}</option>)}
          </select>
        </HelpField>
        <HelpField label={t('plan.maximumDistancePerWeek', { unit: distanceUnit() })} help={t('help.cap')}>
          <input type="text" inputMode="decimal" maxLength={8} placeholder={t('plan.noLimit')} value={shownDistance('max_weekly_km')}
            onChange={(e) => setDistanceEdits((p) => ({ ...p, max_weekly_km: dec(e.target.value) }))} />
        </HelpField>
        <HelpField label={t('plan.currentDistanceWeek', { unit: distanceUnit() })} help={t('help.weekly')}>
          <input type="text" inputMode="decimal" maxLength={8} value={shownDistance('current_weekly_km')} onChange={(e) => setDistanceEdits((p) => ({ ...p, current_weekly_km: dec(e.target.value) }))} />
        </HelpField>
        <HelpField label={t('plan.longestRecentRun', { unit: distanceUnit() })} help={t('help.longest')}>
          <input type="text" inputMode="decimal" maxLength={8} value={shownDistance('longest_recent_run_km')} onChange={(e) => setDistanceEdits((p) => ({ ...p, longest_recent_run_km: dec(e.target.value) }))} />
        </HelpField>
        <HelpField label={t('plan.level')} help={t('help.level')}>
          <select value={f.level} onChange={(e) => set('level', e.target.value)}>
            <option value="beginner">{t('plan.beginner')}</option><option value="intermediate">{t('plan.intermediate')}</option><option value="advanced">{t('plan.advanced')}</option>
          </select>
        </HelpField>
        <Field>{t('plan.hillsNearby')}
          <select value={f.hills ? '1' : '0'} onChange={(e) => set('hills', e.target.value === '1')}>
            <option value="1">{t('plan.yes')}</option><option value="0">{t('plan.noSwapHillSessions')}</option>
          </select>
        </Field>
        <HelpField label={t('plan.recentRaceDistance')} help={t('help.vdot')}>
          <select value={f.recent_race_distance} onChange={(e) => set('recent_race_distance', e.target.value)}>{DIST.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </HelpField>
        <HelpField label={t('plan.recentRaceTime')} help={t('help.raceTime')}>
          <input placeholder="45:30" inputMode="numeric" autoComplete="off" value={f.recent_race_time} onChange={(e) => set('recent_race_time', clock(e.target.value))} />
        </HelpField>
      </div>
      {err && <p className="err mt-3" role="alert">{localizeDates(err)}</p>}
      <div className="form-actions mt-3">
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>}
        <Button variant="primary" type="submit" disabled={busy || !runDays.length}>{busy ? t('plan.generating') : replacing ? t('plan.preview') : t('plan.generatePlan')}</Button>
      </div>
    </Card>
  )
}


const PHASE_COLOR: Record<string, string> = { base: 'var(--phase-base)', build: 'var(--phase-build)', peak: 'var(--phase-peak)', taper: 'var(--phase-taper)' }

function PhaseTimeline({ plan, races }: { plan: Plan; races: Race[] }) {
  const n = plan.weeks.length
  const segs: { phase: string; count: number }[] = []
  for (const w of plan.weeks) {
    const last = segs[segs.length - 1]
    if (last && last.phase === w.phase) last.count++
    else segs.push({ phase: w.phase, count: 1 })
  }
  const start = plan.weeks[0]?.start ?? plan.start_date
  const total = n * 7
  const pct = (d: string) => (daysBetween(start, d) / total) * 100
  const today = useTrainingDay()
  const inRange = (d: string) => d >= start && daysBetween(start, d) < total
  return (
    <div>
      {races.some(r => inRange(r.date)) && <div className="phase-flags">
        {races.filter(r => inRange(r.date)).map(r => (
          <a key={r.id} href={raceDetailHash(r.id)} className="phase-flag" style={{ left: `${pct(r.date)}%` }} title={`${r.name} (${r.priority})`} aria-label={`${r.name} (${r.priority})`}>
            <span className={`prio-sm prio prio-${r.priority}`}>{r.priority}</span>
          </a>
        ))}
      </div>}
      <div className="phasebar" role="img" aria-label={segs.map((s) => `${PHASE_LABEL[s.phase] ?? s.phase} ${t('plan.weeks', { n: s.count })}`).join(', ')}>
        {segs.map((s, i) => (
          <div key={i} style={{ flex: s.count, background: `color-mix(in srgb, ${PHASE_COLOR[s.phase] ?? 'var(--z0)'} 30%, var(--surface))` }}>
            {PHASE_LABEL[s.phase] ?? s.phase}
          </div>
        ))}
        {inRange(today) && <div className="phase-marker" style={{ left: `${pct(today)}%` }} title={t('navigation.today')} />}
      </div>
      <Inline className="spread small muted mt-2">
        <span>{fmtDate(start, { day: 'numeric', month: 'short' })}</span>
        <span>{t('plan.phases')}<Help label={t('plan.phases')} text={t('help.phase')} /></span>
        <span>{fmtDate(plan.weeks[n - 1]?.end ?? start, { day: 'numeric', month: 'short' })}</span>
      </Inline>
    </div>
  )
}

function useTokens() {
  const read = () => {
    const cs = getComputedStyle(document.documentElement)
    const g = (k: string) => cs.getPropertyValue(k).trim()
    return { accent: g('--accent'), track: g('--surface-3'), muted: g('--muted'), border: g('--border') }
  }
  const [t, setT] = useState(read)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const on = () => setT(read())
    mq.addEventListener('change', on)
    const mo = new MutationObserver(on)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => { mq.removeEventListener('change', on); mo.disconnect() }
  }, [])
  return t
}

function VolumeChart({ plan, onPick }: { plan: Plan; onPick: (i: number) => void }) {
  const c = useTokens()
  const data = plan.weeks.map((w) => ({ name: `${t('plan.w')}${w.index}`, index: w.index, plan: +inputKm(w.planned_km).toFixed(2), done: +inputKm(w.done_km).toFixed(2), low: w.low_intensity_pct }))
  return (
    <ResponsiveContainer width="100%" height={150}>
      <BarChart data={data} margin={{ top: 8, right: 4, left: -12, bottom: 0 }} barGap={-14}
        onClick={(e) => {
          // Recharts 3 reports the bar's index (activeTooltipIndex); 2.x passed the payload
          const ev = e as { activeTooltipIndex?: number | string | null; activePayload?: { payload: { index: number } }[] } | null
          const i = ev?.activePayload?.[0]?.payload.index ?? (ev?.activeTooltipIndex != null ? data[+ev.activeTooltipIndex]?.index : undefined)
          if (i) onPick(i)
        }}>
        <XAxis dataKey="name" stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} />
        <YAxis stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} width={40} unit={` ${distanceUnit()}`} />
        <ChartTooltip cursor={{ fill: c.border, opacity: 0.4 }}
          formatter={(v, n) => [`${v} ${distanceUnit()}`, n === 'plan' ? t('common.planned') : t('common.done')]}
          labelFormatter={(l, p) => `${l} · ${t('plan.lowIntensity', { pct: p?.[0]?.payload?.low ?? '' })}`} />
        <Bar dataKey="plan" fill={c.track} radius={[4, 4, 0, 0]} barSize={14} />
        <Bar dataKey="done" fill={c.accent} radius={[4, 4, 0, 0]} barSize={14} />
      </BarChart>
    </ResponsiveContainer>
  )
}

type DnD = ReturnType<typeof useWorkoutDrag>

function WChip({ w, onPick, dnd }: { w: Workout; onPick: (w: Workout) => void; dnd: DnD }) {
  const today = useTrainingDay()
  const movable = w.status !== 'done' && w.date >= today
  const dragging = dnd.drag?.w.id === w.id
  return (
    <button className={`wchip ${w.status} ${w.date === today ? 'today' : ''} ${movable ? 'movable' : ''} ${dragging ? 'is-dragging' : ''}`}
      style={{ ['--zc' as string]: zoneVar(workoutLevel(w)) }}
      title={movable ? t('plan.dragAnotherDay') : undefined}
      onPointerDown={movable ? (e) => dnd.start(w, e) : undefined}
      onContextMenu={movable ? (e) => e.preventDefault() : undefined}
      onClick={() => { if (!dnd.suppressClick.current) onPick(w) }}>
      <span className="t">{w.race_id ? '🏁 ' : ''}{w.title.replace(/^🏁\s*/, '')}</span>
      <Inline as="span" className="m">
        {w.sport === 'running' ? fmtDistance(w.distance_km * 1000, 2) : t('common.strength')}
        {w.garmin_workout_id && <Icon name="watch" size="sm" label={t('common.garminLabel')} />}
        {w.extra && <span>· {t('plan.optional')}</span>}
        {w.status === 'modified' && <span>· {t('plan.adjusted')}</span>}
      </Inline>
    </button>
  )
}

function WeekRow({ w, open, current, toggle, onPick, onAdd, dnd, strength }: {
  strength: Session[]
  w: PlanWeek; open: boolean; current: boolean; toggle: () => void; onPick: (w: Workout) => void; onAdd: (week: PlanWeek, date?: string) => void; dnd: DnD
}) {
  const today = useTrainingDay()
  const days = Array.from({ length: 7 }, (_, i) => addDays(w.start, i))
  const byDay = days.map((d) => w.workouts.filter((x) => x.date === d))
  const lifting=(day:string)=>strength.filter(s=>s.date===day).map(s=><a className="chip" key={s.id} href={`${tabHash('strength')}/${s.id}`}>{s.name}</a>)
  const pct = w.planned_km ? Math.min(100, (w.done_km / w.planned_km) * 100) : 0
  const id = `week-${w.index}`
  const dropCls = (d: string) => (dnd.drag ? (dnd.drag.over === d ? 'drop-over' : d >= today ? 'drop-ok' : '') : '')
  return (
    <section className="weekrow" id={id}>
      <button className={`weekhead ${current ? 'current' : ''}`} aria-expanded={open} aria-controls={`${id}-body`} onClick={toggle}>
        <div className="min-w-0">
          <div className="fw-bold">
            {current && `${t('today.weekLabel2')} · `}{t('plan.w')}{w.index} · {PHASE_LABEL[w.phase] ?? w.phase}{w.is_recovery ? ` · ${t('common.recoveryWeek')}` : ''}
            <span className="muted fw-medium"> · {fmtDate(w.start, { day: 'numeric', month: 'short' })}–{fmtDate(w.end, { day: 'numeric', month: 'short' })}</span>
          </div>
          <Inline className="small muted mt-2 flex-nowrap">
            <Meter className="grow medium-field" percent={pct} />
            <span className="num">{+inputKm(w.done_km).toFixed(1)}/{fmtDistance(w.planned_km * 1000, 1)}</span>
            <span className="num text-nowrap">· {t('plan.easy', { pct: w.low_intensity_pct })}</span>
          </Inline>
        </div>
        <Icon name="chevronDown" className="muted" />
      </button>
      {open && (
        <div id={`${id}-body`} className="week-calendar">
          <div className="days7">
            {days.map((d, i) => (
              <div className={`daycol ${dropCls(d)}`} key={d} data-drop-date={d >= today ? d : undefined}>
                <div className="dayhead" aria-current={d === today ? 'date' : undefined}>{fmtDate(d, { weekday: 'short', day: 'numeric' })}</div>
                {byDay[i].map((x) => <WChip key={x.id} w={x} onPick={onPick} dnd={dnd} />)}
                {lifting(d)}
                {byDay[i].length === 0 && d >= today && <button className="addrun" onClick={() => onAdd(w, d)} aria-label={t('plan.addRun', { date: fmtDate(d) })}>+ {t('plan.run')}</button>}
              </div>
            ))}
          </div>
          <div className="weeklist">
            {days.map((d, i) => (
              <div key={d} className={`dayslot ${dropCls(d)}`} data-drop-date={d >= today ? d : undefined}>
                <div className="small muted fw-semibold mb-2">{fmtDate(d, { weekday: 'long', day: 'numeric' })}</div>
                <Stack className="gap-2">
                  {byDay[i].map((x) => <WChip key={x.id} w={x} onPick={onPick} dnd={dnd} />)}
                  {lifting(d)}
                  {byDay[i].length === 0 && (dnd.drag && d >= today ? <div className="dropzone">{t('plan.restDropHere')}</div> : <Inline className="spread muted small">{t('common.restLabel')}{d >= today && <Button size="sm" onClick={() => onAdd(w, d)}>+ {t('plan.run')}</Button>}</Inline>)}
                </Stack>
              </div>
            ))}
            {w.end >= today && <Button className="w-100" onClick={() => onAdd(w)}><Icon name="plus" />{t('plan.addRunLabel')}</Button>}
          </div>
        </div>
      )}
    </section>
  )
}

function AddRunSheet({ week, date, onClose, onDone }: { week: PlanWeek; date?: string; onClose: () => void; onDone: (msg: string, warn: boolean) => void }) {
  const today = useTrainingDay()
  const free = Array.from({ length: 7 }, (_, i) => addDays(week.start, i)).filter((d) => d >= today && !week.workouts.some((w) => w.date === d && w.sport === 'running' && w.status !== 'skipped'))
  const [d, setD] = useState(date ?? free[0] ?? '')
  const [km, setKm] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  return (
    <Sheet title={t('plan.addEasyRun')} onClose={onClose} labelledBy="addrun-title">
      <p className="small text-2">{t('plan.optionalRunEasyPace')}</p>
      {free.length === 0 ? <Banner tone="info">{t('plan.noFreeDaysLeft')}</Banner> : (
        <div className="form-grid">
          <Field>{t('plan.day')}
            <select value={d} onChange={(e) => setD(e.target.value)}>
              {free.map((x) => <option key={x} value={x}>{fmtDate(x, { weekday: 'long', day: 'numeric', month: 'short' })}</option>)}
            </select>
          </Field>
          <Field>{t('plan.distanceOptional', { unit: distanceUnit() })}
            <input type="number" min={inputKm(2)} max={inputKm(25)} step="any" inputMode="decimal" value={km} onChange={(e) => setKm(e.target.value)} placeholder={t('plan.automaticDistance')} />
          </Field>
        </div>
      )}
      {+km > 0 && <p className="num small">{t('today.weekLabel2')}: {fmtDistance(week.planned_km * 1000)} → {fmtDistance((week.planned_km + canonicalKm(+km)) * 1000)}</p>}
      {err && <div className="mt-3"><Banner tone="bad">{err}</Banner></div>}
      <Inline className="mt-3 justify-content-end">
        <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={busy || !d} onClick={async () => {
          setBusy(true)
          try {
            const r = await api.post<{ title: string; week_km: number; warnings: string[] }>('/api/workouts/extra', { date: d, km: km ? canonicalKm(+km) : undefined })
            onDone([t('plan.addedWeek', { title: r.title, distance: fmtDistance(r.week_km * 1000, 2) }), ...r.warnings].join(' · '), r.warnings.length > 0)
          } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
        }}><Icon name="plus" />{t('plan.add')}</Button>
      </Inline>
    </Sheet>
  )
}

export default function PlanPage({ plan, reload }: { plan: Plan | null | undefined; reload: () => void }) {
  const [creating, setCreating] = useState(false)
  const [pick, setPick] = useState<Workout | null>(null)
  const [add, setAdd] = useState<{ week: PlanWeek; date?: string } | null>(null)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const races = useApi<Race[]>('/api/races')
  const today = useTrainingDay()
  const current = plan?.weeks.find((w) => w.start <= today && today <= w.end)?.index ?? plan?.weeks.find((w) => w.start > today)?.index ?? 1
  const [expanded, setOpenW] = useState<Set<number> | null>(null)
  const openW = expanded ?? new Set([current])
  const [toast, setToast] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const onDrop = useCallback(async (w: Workout, date: string) => {
    setToast({ tone: 'info', text: t('plan.moving', { title: w.title }) })
    try {
      const r = await api.post<{ moved: { id: number; title: string; date: string }[]; warnings: string[]; watch: { ok: number; failed: number } }>(`/api/workouts/${w.id}/move`, { date, swap: true })
      const swapped = r.moved.filter((x) => x.id !== w.id)
      const text = [`“${w.title}” → ${fmtDate(date, { weekday: 'long', day: 'numeric' })}`,
        ...swapped.map((x) => t('plan.moves', { title: x.title, date: fmtDate(x.date, { weekday: 'long', day: 'numeric' }) })),
        r.watch.failed ? t('common.couldNotUpdateWatch') : r.watch.ok ? t('common.watchUpdated') : '', ...r.warnings].filter(Boolean).join(' · ')
      setToast({ tone: r.watch.failed ? 'bad' : r.warnings.length ? 'info' : 'ok', text })
      reload()
    } catch (e) { setToast({ tone: 'bad', text: (e as Error).message }) }
  }, [reload])
  const canDrop = useCallback((d: string) => d >= today, [today])
  const dnd = useWorkoutDrag(onDrop, canDrop)
  useEffect(() => {
    if (!toast || toast.text.endsWith('…')) return
    const id = window.setTimeout(() => setToast(null), toast.tone === 'ok' ? 4000 : 9000)
    return () => window.clearTimeout(id)
  }, [toast])

  const {data:library}=useApi<Library>(endpoint)
  const strength=Object.values(library?.sessions??{}).filter(x=>!['paused','replaced'].includes(x.status))
  if (plan === undefined) return <Stack><Skeleton h={120} /><Skeleton h={160} /><Skeleton h={64} /></Stack>
  if (!plan || creating) return <Stack>{strength.filter(s=>s.date>=today).map(s=><a key={s.id} href={`${tabHash('strength')}/${s.id}`}>{fmtDate(s.date)} · {s.name}</a>)}<PlanForm replacing={!!plan} initial={planPrefs(plan, today)} onCreated={() => { setCreating(false); reload() }} onCancel={plan ? () => setCreating(false) : undefined} /></Stack>

  const firstUpcoming = plan.weeks.find((w) => w.end >= today)
  const pushWeek = async (week: PlanWeek) => {
    setBusy(true)
    setMsg({ tone: 'info', text: t('common.sending') })
    try {
      const ids = week.workouts.filter((w) => w.sport === 'running' && w.status !== 'skipped' && w.status !== 'done' && w.date >= today).map((w) => w.id)
      const r = await api.post<{ ok: boolean; error?: string }[]>('/api/garmin/push', { ids })
      const ok = r.filter((x) => x.ok).length
      setMsg({ tone: ok === r.length ? 'ok' : 'bad', text: `${t('plan.w')}${week.index}: ${t('plan.workoutsGarminConnect', { ok, n: r.length })}${r.some((x) => !x.ok) ? ` · ${r.find((x) => !x.ok)?.error}` : `. ${t('plan.syncWatch')}`}` })
      reload()
    } catch (e) {
      setMsg({ tone: 'bad', text: (e as Error).message })
    } finally { setBusy(false) }
  }
  const scrollTo = (i: number) => {
    setOpenW(new Set(openW).add(i))
    requestAnimationFrame(() => document.getElementById(`week-${i}`)?.querySelector('button')?.focus())
  }
  const paces = Object.entries(plan.paces_start).filter(([k]) => k !== 'vdot') as [string, PaceRange][]

  return (
    <Stack>
      <Card>
        <Inline className="spread">
          <div className="min-w-0">
            <h2>{plan.name}</h2>
            <Inline className="small muted mt-2">
              <Chip>{Object.fromEntries(GOALS)[plan.goal] ?? plan.goal}</Chip>
              <span>{fmtDate(plan.start_date, { day: 'numeric', month: 'short' })} → {plan.race_date ? fmtDate(plan.race_date, { day: 'numeric', month: 'short' }) : fmtDate(plan.weeks[plan.weeks.length - 1].end, { day: 'numeric', month: 'short' })}</span>
              {plan.predictions_start?.[plan.goal] && plan.predictions_end?.[plan.goal]
                ? <span className="num" title={`VDOT ${plan.vdot_start}${plan.vdot_goal ? ` → ${plan.vdot_goal}` : ''}`}>{t('plan.estimatedTime')} {plan.predictions_start[plan.goal].time} → <b>{plan.predictions_end[plan.goal].time}</b></span>
                : <span className="num">{t('plan.startingVdot')} {plan.vdot_start}{plan.vdot_goal ? ` → ${plan.vdot_goal}` : ''}<Help label="VDOT" text={t('help.vdot')} /></span>}
            </Inline>
          </div>
          <Inline>
            {firstUpcoming && <Button variant="primary" disabled={busy} onClick={() => pushWeek(firstUpcoming)}><Icon name="watch" />{firstUpcoming.index >= 1 ? t('plan.sendWeekWatch', { n: firstUpcoming.index }) : t('plan.sendWeekWatchLabel')}</Button>}
            <Button onClick={() => setCreating(true)}>{t('plan.newPlan')}</Button>
          </Inline>
        </Inline>
        {msg && <div className="mt-3"><Banner tone={msg.tone}>{localizeDates(msg.text)}</Banner></div>}
        {plan.warnings.map((w) => <div className="mt-2" key={w}><Banner>{localizeDates(w)}</Banner></div>)}
        <div className="mt-3"><PhaseTimeline plan={plan} races={races.data ?? []} /></div>
        <div className="mt-3"><VolumeChart plan={plan} onPick={scrollTo} /></div>
        <details className="mt-2">
          <summary className="small">{t('plan.trainingPacesPredictions')}</summary>
          <div className="table-wrap"><table className="mt-2">
            <tbody>
              {paces.map(([k, p]) => (
                <tr key={k}><td><Inline as="span"><span className="zbar" style={{ ['--zc' as string]: zoneVar(zoneLevel(k)) }} />{ZONE_LABEL[k] ?? k}<ZoneHelp zone={k} /></Inline></td><td className="n">{fmtPaceRange(p.slow, p.fast)}</td></tr>
              ))}
              {Object.entries(plan.predictions_start).map(([k, p]) => (
                <tr key={k}><td>{t('plan.prediction')} {DIST_LABEL[k] ?? k}</td><td className="n">{p.time} → {plan.predictions_end[k]?.time}</td></tr>
              ))}
            </tbody>
          </table></div>
        </details>
      </Card>
      <div>
        {firstUpcoming && <Button variant="ghost" onClick={() => scrollTo(firstUpcoming.index)}>{t('plan.jump')} ↓</Button>}
        {plan.weeks.map((w) => (
          <WeekRow strength={strength} key={w.index} w={w} current={w.start <= today && today <= w.end} open={openW.has(w.index)} onPick={setPick} onAdd={(week, date) => setAdd({ week, date })} dnd={dnd}
            toggle={() => { const n = new Set(openW); if (n.has(w.index)) n.delete(w.index); else n.add(w.index); setOpenW(n) }} />
        ))}
      </div>
      <DragGhost drag={dnd.drag} />
      {toast && <div className="toast" role="status"><Banner tone={toast.tone}>{localizeDates(toast.text)}</Banner></div>}
      {pick && <WorkoutDetail w={pick} onClose={() => setPick(null)} onChange={reload} />}
      {add && <AddRunSheet week={add.week} date={add.date} onClose={() => setAdd(null)}
        onDone={(text, warn) => { setAdd(null); setMsg({ tone: warn ? 'info' : 'ok', text }); reload() }} />}
    </Stack>
  )
}
