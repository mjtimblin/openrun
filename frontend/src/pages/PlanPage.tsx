import { fmtPaceRange } from '../units'
import { distanceUnit, inputKm, canonicalKm, fmtDistance } from '../units'
import { useCallback, useEffect, useState } from 'react'
import { Bar, BarChart, ResponsiveContainer, XAxis, YAxis } from 'recharts'
import ChartTooltip from '../components/ChartTooltip'
import { addDays, api, ApiError, DAY_NAMES, daysBetween, DIST_LABEL, fmtDate, iso, PHASE_LABEL, useApi, workoutLevel, ZONE_LABEL, zoneLevel, zoneVar, type PaceRange, type Plan, type PlanWeek, type Race, type Workout } from '../api'
import WorkoutDetail from '../components/WorkoutDetail'
import { DragGhost, useWorkoutDrag } from '../components/dnd'
import { Banner, Icon, Sheet, Skeleton } from '../ui'
import { t } from '../i18n'


const GOALS = [['5k', '5K'], ['10k', '10K'], ['half', t('Half marathon')], ['marathon', t('Marathon')], ['base', t('Base / general fitness')]]
const DIST = [['5k', '5K'], ['10k', '10K'], ['half', t('Half')], ['marathon', t('Marathon')], ['mile', t('Mile')], ['3k', '3K']]

const DEFAULT_RUN_DAYS = [1, 3, 5, 6] // Tue, Thu, Sat, Sun
const WEEK_DATE_FORMAT = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } as const

function DayPicker({ value, onChange, max, label }: { value: number[]; onChange: (v: number[]) => void; max?: number; label: string }) {
  const toggle = (d: number) => {
    if (value.includes(d)) onChange(value.filter((x) => x !== d))
    else if (!max || value.length < max) onChange([...value, d].sort((a, b) => a - b))
  }
  return (
    <div className="seg seg-multi" role="group" aria-label={label} style={{ display: 'flex', width: '100%' }}>
      {DAY_NAMES.map((n, i) => (
        <button key={n} type="button" aria-pressed={value.includes(i)} style={{ flex: 1, minWidth: 0 }} onClick={() => toggle(i)}>{n}</button>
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

/** The athlete's preferences from the active plan, to pre-fill a new one. */
export function planPrefs(plan?: Plan | null): Record<string, unknown> | undefined {
  if (!plan) return undefined
  const base = {
    goal: plan.goal, ...(plan.level ? { level: plan.level } : {}), goal_time: plan.goal_time ?? '',
    race_date: plan.race_date && plan.race_date > iso(new Date()) ? plan.race_date : '',  // a past race is not a target any more
  }
  if (!plan.run_days) return base
  return {
    ...base, run_days: plan.run_days, long_run_day: plan.long_run_day ?? 6, max_weekly_km: plan.max_weekly_km ?? '',
    include_strength: !!plan.strength_days?.length, strength_days: plan.strength_days ?? [], hills: plan.hills ?? true,
  }
}

export function PlanForm({ onCreated, onCancel, initial }: { onCreated: () => void; onCancel?: () => void; initial?: Record<string, unknown> }) {
  const [f, setF] = useState(() => ({
    goal: 'half', race_date: '', weeks: '', run_days: DEFAULT_RUN_DAYS, long_run_day: 6, current_weekly_km: '25' as number | string,
    longest_recent_run_km: '12' as number | string, level: 'intermediate', recent_race_distance: '10k', recent_race_time: '', goal_time: '',
    max_weekly_km: '' as number | string, hills: true, include_strength: false, strength_days: [] as number[], ...initial,
  }))
  const [distanceEdits, setDistanceEdits] = useState<Record<string, string>>({})
  const shownDistance = (key: 'current_weekly_km' | 'longest_recent_run_km' | 'max_weekly_km') => distanceEdits[key] ?? (f[key] === '' ? '' : String(+inputKm(+f[key]).toFixed(2)))
  const savedDistance = (key: 'current_weekly_km' | 'longest_recent_run_km' | 'max_weekly_km') => key in distanceEdits ? (num(distanceEdits[key]) === undefined ? undefined : canonicalKm(num(distanceEdits[key])!)) : num(f[key])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [startDay, setStartDay] = useState('')
  const [startWeekError, setStartWeekError] = useState<string | null>(null)
  const startWeek = startDay.length === 10 ? addDays(startDay, -((new Date(startDay + 'T12:00').getDay() + 6) % 7)) : ''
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
  const strengthDays = f.strength_days as number[]
  const beforeKey = f.include_strength && strengthDays.some((d) => (d + 1) % 7 === longDay)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!runDays.length) { setErr(t('Pick at least one day to run.')); return }
    if (f.race_date && f.race_date <= iso(new Date())) { setErr(t('The race date must be in the future.')); return }
    const km = savedDistance('current_weekly_km'), longest = savedDistance('longest_recent_run_km')
    if (km === undefined || longest === undefined) { setErr(t('Fill in your current weekly distance and your longest recent run.')); return }
    setBusy(true)
    setErr(null)
    setStartWeekError(null)
    const body: Record<string, unknown> = { ...f, start_date: startWeek || undefined, long_run_day: longDay, weeks: f.race_date ? undefined : num(f.weeks),
      max_weekly_km: savedDistance('max_weekly_km') || undefined, current_weekly_km: km, longest_recent_run_km: longest }
    for (const k of ['race_date', 'recent_race_time', 'goal_time']) if (!body[k]) delete body[k]
    if (!f.recent_race_time) delete body.recent_race_distance
    if (f.goal === 'base') delete body.goal_time
    if (!f.include_strength || !strengthDays.length) delete body.strength_days
    try {
      await api.post('/api/plan', body)
      onCreated()
    } catch (e) {
      if (e instanceof ApiError && e.detail && typeof e.detail === 'object' && 'field' in e.detail && e.detail.field === 'start_date') {
        setStartWeekError(e.message)
      } else {
        setErr((e as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <div className="card-head"><h2>{t('New plan')}</h2></div>
      <p className="muted small">{t('Periodisation base → build → peak → taper, ~80/20 intensity, VDOT paces (Daniels) and ≤10%/week progression with recovery weeks.')}</p>
      <div className="form-grid">
        <label className="field">{t('Goal')}
          <select value={f.goal} disabled={busy} onChange={(e) => set('goal', e.target.value)}>{GOALS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </label>
        <div className="field">
          <label htmlFor="pf-race-date">{t('Race date')}</label>
          <div className="input-clear">
            <input id="pf-race-date" type="date" min={addDays(iso(new Date()), 1)} value={f.race_date} disabled={busy} onChange={(e) => set('race_date', e.target.value)} />
            {f.race_date && <button type="button" className="btn btn-icon" disabled={busy} onClick={() => set('race_date', '')} aria-label={t('Clear the race date')}><Icon name="x" /></button>}
          </div>
        </div>
        <label className="field">{t('…or number of weeks')}
          <input type="text" inputMode="numeric" pattern="[0-9]*" maxLength={2} value={f.race_date ? '' : f.weeks} disabled={!!f.race_date}
            placeholder={f.race_date ? t('Set by the race date') : 'auto'} onChange={(e) => set('weeks', e.target.value.replace(/\D/g, ''))} />
        </label>
        <label className="field">{t('Goal time (optional)')}
          <input placeholder="1:45:00" inputMode="numeric" autoComplete="off" value={f.goal_time} onChange={(e) => set('goal_time', clock(e.target.value))} />
        </label>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label htmlFor="pf-start-week">{t('Start week')}</label>
          <div className="input-clear">
            <input id="pf-start-week" type="date" max="9999-12-31" value={startDay} disabled={busy} onChange={(e) => changeStartDay(e.target.value)}
              aria-invalid={!!startWeekError} aria-describedby={startWeekError ? 'pf-start-week-hint pf-start-week-error' : 'pf-start-week-hint'} />
            {startDay && <button type="button" className="btn btn-icon" disabled={busy} onClick={() => changeStartDay('')} aria-label={t('Clear the start week')}><Icon name="x" /></button>}
          </div>
          <span id="pf-start-week-hint" className="small muted">
            {startWeek && <>{fmtDate(startWeek, WEEK_DATE_FORMAT)} – {fmtDate(addDays(startWeek, 6), WEEK_DATE_FORMAT)}<br /></>}
            {t('Pick any day in the week, or leave it blank to let OpenRun choose automatically.')}
          </span>
          {startWeekError && <span id="pf-start-week-error" className="err small" role="alert">{startWeekError}</span>}
        </div>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <span>{t('Running days')} <span className="muted">· {t('{n} per week', { n: runDays.length })}</span></span>
          <DayPicker value={runDays} onChange={(v) => set('run_days', v)} label={t('Running days')} />
          {runDays.length <= 2 && runDays.length > 0 && (
            <span className="small muted">{t('With 1–2 days the plan is built around a long run (and one quality session with 2 days). It works, but progress is slower.')}</span>
          )}
        </div>
        <label className="field">{t('Long run day')}
          <select value={longDay} onChange={(e) => set('long_run_day', +e.target.value)} disabled={!runDays.length}>
            {runDays.map((i) => <option key={i} value={i}>{DAY_NAMES[i]}</option>)}
          </select>
        </label>
        <label className="field">{t('Maximum distance per week ({unit}, optional)', { unit: distanceUnit() })}
          <input type="text" inputMode="decimal" maxLength={8} placeholder={t('No limit')} value={shownDistance('max_weekly_km')}
            onChange={(e) => setDistanceEdits((p) => ({ ...p, max_weekly_km: dec(e.target.value) }))} />
        </label>
        <label className="field">{t('Current distance/week ({unit})', { unit: distanceUnit() })}
          <input type="text" inputMode="decimal" maxLength={8} value={shownDistance('current_weekly_km')} onChange={(e) => setDistanceEdits((p) => ({ ...p, current_weekly_km: dec(e.target.value) }))} />
        </label>
        <label className="field">{t('Longest recent run ({unit})', { unit: distanceUnit() })}
          <input type="text" inputMode="decimal" maxLength={8} value={shownDistance('longest_recent_run_km')} onChange={(e) => setDistanceEdits((p) => ({ ...p, longest_recent_run_km: dec(e.target.value) }))} />
        </label>
        <label className="field">{t('Level')}
          <select value={f.level} onChange={(e) => set('level', e.target.value)}>
            <option value="beginner">{t('Beginner')}</option><option value="intermediate">{t('Intermediate')}</option><option value="advanced">{t('Advanced')}</option>
          </select>
        </label>
        <label className="field">{t('Hills nearby?')}
          <select value={f.hills ? '1' : '0'} onChange={(e) => set('hills', e.target.value === '1')}>
            <option value="1">{t('Yes')}</option><option value="0">{t('No (swap hill sessions for fartlek)')}</option>
          </select>
        </label>
        <label className="field">{t('Recent race: distance')}
          <select value={f.recent_race_distance} onChange={(e) => set('recent_race_distance', e.target.value)}>{DIST.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </label>
        <label className="field">{t('Recent race: time')}
          <input placeholder="45:30" inputMode="numeric" autoComplete="off" value={f.recent_race_time} onChange={(e) => set('recent_race_time', clock(e.target.value))} />
        </label>
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label className="row" style={{ gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={!!f.include_strength} onChange={(e) => set('include_strength', e.target.checked)} />
            <span>{t('Add strength training')}</span>
          </label>
          {f.include_strength && (
            <>
              <DayPicker value={strengthDays} onChange={(v) => set('strength_days', v)} max={3} label={t('Strength days')} />
              <span className="small muted">
                {strengthDays.length ? t('Strength days: {n} per week (max 3).', { n: strengthDays.length }) : t('No days picked: it goes on your quality days, after running.')}
                {' '}{t('Best on a hard running day, after the run. The day before a key session it is lighter.')}
              </span>
              {beforeKey && <span className="small" style={{ color: 'var(--warn)' }}>{t('One strength day is the day before your long run: that session will be lighter.')}</span>}
            </>
          )}
        </div>
      </div>
      {err && <p className="err" role="alert" style={{ marginTop: 16 }}>{err}</p>}
      <div className="form-actions" style={{ marginTop: 16 }}>
        {onCancel && <button type="button" className="btn btn-ghost" onClick={onCancel}>{t('Cancel')}</button>}
        <button className="btn btn-primary" disabled={busy || !runDays.length}>{busy ? t('Generating…') : t('Generate plan')}</button>
      </div>
    </form>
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
  const today = iso(new Date())
  const inRange = (d: string) => d >= start && daysBetween(start, d) < total
  return (
    <div style={{ paddingTop: races.some((r) => inRange(r.date)) ? 22 : 0 }}>
      <div className="phasebar" role="img" aria-label={segs.map((s) => `${PHASE_LABEL[s.phase] ?? s.phase} ${t('{n} weeks', { n: s.count })}`).join(', ')}>
        {segs.map((s, i) => (
          <div key={i} style={{ flex: s.count, background: `color-mix(in srgb, ${PHASE_COLOR[s.phase] ?? 'var(--z0)'} 30%, var(--surface))` }}>
            {PHASE_LABEL[s.phase] ?? s.phase}
          </div>
        ))}
        {inRange(today) && <div className="phase-marker" style={{ left: `${pct(today)}%` }} title={t('Today')} />}
        {races.filter((r) => inRange(r.date)).map((r) => (
          <span key={r.id} className="phase-flag" style={{ left: `${pct(r.date)}%` }} title={`${r.name} (${r.priority})`}>
            <span className={`prio prio-${r.priority}`} style={{ width: 18, height: 18, fontSize: 10 }}>{r.priority}</span>
          </span>
        ))}
      </div>
      <div className="row spread small muted" style={{ marginTop: 6 }}>
        <span>{fmtDate(start, { day: 'numeric', month: 'short' })}</span>
        <span>{fmtDate(plan.weeks[n - 1]?.end ?? start, { day: 'numeric', month: 'short' })}</span>
      </div>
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
  const data = plan.weeks.map((w) => ({ name: `${t('W')}${w.index}`, index: w.index, plan: +inputKm(w.planned_km).toFixed(2), done: +inputKm(w.done_km).toFixed(2), low: w.low_intensity_pct }))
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
          formatter={(v, n) => [`${v} ${distanceUnit()}`, n === 'plan' ? t('Planned') : t('Done')]}
          labelFormatter={(l, p) => `${l} · ${t('{pct}% low intensity', { pct: p?.[0]?.payload?.low ?? '' })}`} />
        <Bar dataKey="plan" fill={c.track} radius={[4, 4, 0, 0]} barSize={14} />
        <Bar dataKey="done" fill={c.accent} radius={[4, 4, 0, 0]} barSize={14} />
      </BarChart>
    </ResponsiveContainer>
  )
}

type DnD = ReturnType<typeof useWorkoutDrag>

function WChip({ w, onPick, dnd }: { w: Workout; onPick: (w: Workout) => void; dnd: DnD }) {
  const today = iso(new Date())
  const movable = w.status !== 'done' && w.date >= today
  const dragging = dnd.drag?.w.id === w.id
  return (
    <button className={`wchip ${w.status} ${w.date === today ? 'today' : ''} ${movable ? 'movable' : ''} ${dragging ? 'is-dragging' : ''}`}
      style={{ ['--zc' as string]: zoneVar(workoutLevel(w)) }}
      title={movable ? t('Drag to another day') : undefined}
      onPointerDown={movable ? (e) => dnd.start(w, e) : undefined}
      onContextMenu={movable ? (e) => e.preventDefault() : undefined}
      onClick={() => { if (!dnd.suppressClick.current) onPick(w) }}>
      <span className="t">{w.race_id ? '🏁 ' : ''}{w.title.replace(/^🏁\s*/, '')}</span>
      <span className="m row" style={{ gap: 6 }}>
        {w.sport === 'running' ? fmtDistance(w.distance_km * 1000, 2) : t('Strength')}
        {w.garmin_workout_id && <Icon name="watch" size={13} label={t('On Garmin')} />}
        {w.extra && <span>· {t('optional')}</span>}
        {w.status === 'modified' && <span>· {t('adjusted')}</span>}
      </span>
    </button>
  )
}

function WeekRow({ w, open, current, toggle, onPick, onAdd, dnd }: {
  w: PlanWeek; open: boolean; current: boolean; toggle: () => void; onPick: (w: Workout) => void; onAdd: (week: PlanWeek, date?: string) => void; dnd: DnD
}) {
  const today = iso(new Date())
  const days = Array.from({ length: 7 }, (_, i) => addDays(w.start, i))
  const byDay = days.map((d) => w.workouts.filter((x) => x.date === d))
  const pct = w.planned_km ? Math.min(100, (w.done_km / w.planned_km) * 100) : 0
  const id = `week-${w.index}`
  const dropCls = (d: string) => (dnd.drag ? (dnd.drag.over === d ? 'drop-over' : d >= today ? 'drop-ok' : '') : '')
  return (
    <section className="weekrow" id={id}>
      <button className={`weekhead ${current ? 'current' : ''}`} aria-expanded={open} aria-controls={`${id}-body`} onClick={toggle}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700 }}>
            {t('W')}{w.index} · {PHASE_LABEL[w.phase] ?? w.phase}{w.is_recovery ? ` · ${t('recovery week')}` : ''}
            <span className="muted" style={{ fontWeight: 500 }}> · {fmtDate(w.start, { day: 'numeric', month: 'short' })}–{fmtDate(w.end, { day: 'numeric', month: 'short' })}</span>
          </div>
          <div className="row small muted" style={{ marginTop: 6, flexWrap: 'nowrap' }}>
            <div className="progress grow" style={{ maxWidth: 220 }}><span style={{ width: `${pct}%` }} /></div>
            <span className="num">{+inputKm(w.done_km).toFixed(1)}/{fmtDistance(w.planned_km * 1000, 1)}</span>
            <span className="num" style={{ whiteSpace: 'nowrap' }}>· {t('{pct}% easy', { pct: w.low_intensity_pct })}</span>
          </div>
        </div>
        <Icon name="chevronDown" size={20} className="muted" />
      </button>
      {open && (
        <div id={`${id}-body`} className="week-calendar">
          <div className="days7">
            {days.map((d, i) => (
              <div className={`daycol ${dropCls(d)}`} key={d} data-drop-date={d >= today ? d : undefined}>
                <div className="dayhead" style={d === today ? { color: 'var(--accent-text)' } : undefined}>{DAY_NAMES[i]} {+d.slice(8)}</div>
                {byDay[i].map((x) => <WChip key={x.id} w={x} onPick={onPick} dnd={dnd} />)}
                {byDay[i].length === 0 && d >= today && <button className="addrun" onClick={() => onAdd(w, d)} aria-label={t('Add a run on {date}', { date: fmtDate(d) })}>+ {t('run')}</button>}
              </div>
            ))}
          </div>
          <div className="weeklist">
            {days.map((d, i) => (byDay[i].length > 0 || (dnd.drag && d >= today)) ? (
              <div key={d} className={`dayslot ${dropCls(d)}`} data-drop-date={d >= today ? d : undefined}>
                <div className="small muted" style={{ fontWeight: 600, marginBottom: 6 }}>{fmtDate(d, { weekday: 'long', day: 'numeric' })}</div>
                <div className="stack" style={{ gap: 6 }}>
                  {byDay[i].map((x) => <WChip key={x.id} w={x} onPick={onPick} dnd={dnd} />)}
                  {byDay[i].length === 0 && <div className="dropzone">{t('Rest · drop here')}</div>}
                </div>
              </div>
            ) : null)}
            {w.end >= today && <button className="btn btn-block" onClick={() => onAdd(w)}><Icon name="plus" />{t('Add run')}</button>}
          </div>
        </div>
      )}
    </section>
  )
}

function AddRunSheet({ week, date, onClose, onDone }: { week: PlanWeek; date?: string; onClose: () => void; onDone: (msg: string, warn: boolean) => void }) {
  const today = iso(new Date())
  const free = Array.from({ length: 7 }, (_, i) => addDays(week.start, i)).filter((d) => d >= today && !week.workouts.some((w) => w.date === d && w.sport === 'running' && w.status !== 'skipped'))
  const [d, setD] = useState(date ?? free[0] ?? '')
  const [km, setKm] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  return (
    <Sheet title={t('Add an easy run')} onClose={onClose} labelledBy="addrun-title">
      <p className="small text-2">{t('Optional run at easy pace: adds aerobic volume without breaking 80/20. You\'ll be warned if the week grows more than 10% or tomorrow is a key session.')}</p>
      {free.length === 0 ? <Banner tone="info">{t('No free days left this week.')}</Banner> : (
        <div className="form-grid">
          <label className="field">{t('Day')}
            <select value={d} onChange={(e) => setD(e.target.value)}>
              {free.map((x) => <option key={x} value={x}>{fmtDate(x, { weekday: 'long', day: 'numeric', month: 'short' })}</option>)}
            </select>
          </label>
          <label className="field">{t('Distance ({unit}, optional)', { unit: distanceUnit() })}
            <input type="number" min={inputKm(2)} max={inputKm(25)} step="any" inputMode="decimal" value={km} onChange={(e) => setKm(e.target.value)} placeholder="auto" />
          </label>
        </div>
      )}
      {err && <div style={{ marginTop: 12 }}><Banner tone="bad">{err}</Banner></div>}
      <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
        <button className="btn btn-ghost" onClick={onClose}>{t('Cancel')}</button>
        <button className="btn btn-primary" disabled={busy || !d} onClick={async () => {
          setBusy(true)
          try {
            const r = await api.post<{ title: string; week_km: number; warnings: string[] }>('/api/workouts/extra', { date: d, km: km ? canonicalKm(+km) : undefined })
            onDone([t('{title} added · week {distance}', { title: r.title, distance: fmtDistance(r.week_km * 1000, 2) }), ...r.warnings].join(' · '), r.warnings.length > 0)
          } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
        }}><Icon name="plus" />{t('Add')}</button>
      </div>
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
  const today = iso(new Date())
  const current = plan?.weeks.find((w) => w.start <= today && today <= w.end)?.index ?? plan?.weeks.find((w) => w.start > today)?.index ?? 1
  const [openW, setOpenW] = useState<Set<number>>(() => new Set([current]))
  const [toast, setToast] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const onDrop = useCallback(async (w: Workout, date: string) => {
    setToast({ tone: 'info', text: t('Moving “{title}”…', { title: w.title }) })
    try {
      const r = await api.post<{ moved: { id: number; title: string; date: string }[]; warnings: string[]; watch: { ok: number; failed: number } }>(`/api/workouts/${w.id}/move`, { date, swap: true })
      const swapped = r.moved.filter((x) => x.id !== w.id)
      const text = [`“${w.title}” → ${fmtDate(date, { weekday: 'long', day: 'numeric' })}`,
        ...swapped.map((x) => t('“{title}” moves to {date}', { title: x.title, date: fmtDate(x.date, { weekday: 'long', day: 'numeric' }) })),
        r.watch.failed ? t('Could not update the watch (reconnect Garmin in Settings)') : r.watch.ok ? t('Watch updated') : '', ...r.warnings].filter(Boolean).join(' · ')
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

  if (plan === undefined) return <div className="stack"><Skeleton h={120} /><Skeleton h={160} /><Skeleton h={64} /><Skeleton h={64} /></div>
  if (!plan || creating) return <PlanForm initial={planPrefs(plan)} onCreated={() => { setCreating(false); reload() }} onCancel={plan ? () => setCreating(false) : undefined} />

  const firstUpcoming = plan.weeks.find((w) => w.end >= today)
  const pushWeek = async (week: PlanWeek) => {
    setBusy(true)
    setMsg({ tone: 'info', text: t('Sending…') })
    try {
      const ids = week.workouts.filter((w) => w.sport === 'running' && w.status !== 'skipped' && w.status !== 'done' && w.date >= today).map((w) => w.id)
      const r = await api.post<{ ok: boolean; error?: string }[]>('/api/garmin/push', { ids })
      const ok = r.filter((x) => x.ok).length
      setMsg({ tone: ok === r.length ? 'ok' : 'bad', text: `${t('W')}${week.index}: ${t('{ok}/{n} workouts in Garmin Connect', { ok, n: r.length })}${r.some((x) => !x.ok) ? ` · ${r.find((x) => !x.ok)?.error}` : `. ${t('Sync your watch.')}`}` })
      reload()
    } catch (e) {
      setMsg({ tone: 'bad', text: (e as Error).message })
    } finally { setBusy(false) }
  }
  const scrollTo = (i: number) => {
    setOpenW((s) => new Set(s).add(i))
    setTimeout(() => document.getElementById(`week-${i}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
  }
  const paces = Object.entries(plan.paces_start).filter(([k]) => k !== 'vdot') as [string, PaceRange][]

  return (
    <div className="stack">
      <div className="card">
        <div className="row spread">
          <div style={{ minWidth: 0 }}>
            <h2>{plan.name}</h2>
            <div className="row small muted" style={{ marginTop: 6 }}>
              <span className="chip">{Object.fromEntries(GOALS)[plan.goal] ?? plan.goal}</span>
              <span>{fmtDate(plan.start_date, { day: 'numeric', month: 'short' })} → {plan.race_date ? fmtDate(plan.race_date, { day: 'numeric', month: 'short' }) : fmtDate(plan.weeks[plan.weeks.length - 1].end, { day: 'numeric', month: 'short' })}</span>
              {plan.predictions_start?.[plan.goal] && plan.predictions_end?.[plan.goal]
                ? <span className="num" title={`VDOT ${plan.vdot_start}${plan.vdot_goal ? ` → ${plan.vdot_goal}` : ''}`}>{t('Estimated time')} {plan.predictions_start[plan.goal].time} → <b>{plan.predictions_end[plan.goal].time}</b></span>
                : <span className="num">{t('Starting VDOT')} {plan.vdot_start}{plan.vdot_goal ? ` → ${plan.vdot_goal}` : ''}</span>}
            </div>
          </div>
          <div className="row">
            {firstUpcoming && <button className="btn btn-primary" disabled={busy} onClick={() => pushWeek(firstUpcoming)}><Icon name="watch" />{firstUpcoming.index >= 1 ? t('Send week {n} to watch', { n: firstUpcoming.index }) : t('Send this week to watch')}</button>}
            <button className="btn" onClick={() => setCreating(true)}>{t('New plan')}</button>
          </div>
        </div>
        {msg && <div style={{ marginTop: 12 }}><Banner tone={msg.tone}>{msg.text}</Banner></div>}
        {plan.warnings.map((w) => <div key={w} style={{ marginTop: 10 }}><Banner>{w}</Banner></div>)}
        <div style={{ marginTop: 18 }}><PhaseTimeline plan={plan} races={races.data ?? []} /></div>
        <div style={{ marginTop: 14 }}><VolumeChart plan={plan} onPick={scrollTo} /></div>
        <details style={{ marginTop: 8 }}>
          <summary className="small">{t('Training paces and predictions')}</summary>
          <div className="table-wrap"><table style={{ marginTop: 8 }}>
            <tbody>
              {paces.map(([k, p]) => (
                <tr key={k}><td><span className="row"><span className="zbar" style={{ ['--zc' as string]: zoneVar(zoneLevel(k)) }} />{ZONE_LABEL[k] ?? k}</span></td><td className="n">{fmtPaceRange(p.slow, p.fast)}</td></tr>
              ))}
              {Object.entries(plan.predictions_start).map(([k, p]) => (
                <tr key={k}><td>{t('Prediction')} {DIST_LABEL[k] ?? k}</td><td className="n">{p.time} → {plan.predictions_end[k]?.time}</td></tr>
              ))}
            </tbody>
          </table></div>
        </details>
      </div>
      <div>
        {plan.weeks.map((w) => (
          <WeekRow key={w.index} w={w} current={w.index === current} open={openW.has(w.index)} onPick={setPick} onAdd={(week, date) => setAdd({ week, date })} dnd={dnd}
            toggle={() => setOpenW((s) => { const n = new Set(s); if (n.has(w.index)) n.delete(w.index); else n.add(w.index); return n })} />
        ))}
      </div>
      <DragGhost drag={dnd.drag} />
      {toast && <div className="toast" role="status"><Banner tone={toast.tone}>{toast.text}</Banner></div>}
      {pick && <WorkoutDetail w={pick} onClose={() => setPick(null)} onChange={reload} />}
      {add && <AddRunSheet week={add.week} date={add.date} onClose={() => setAdd(null)}
        onDone={(text, warn) => { setAdd(null); setMsg({ tone: warn ? 'info' : 'ok', text }); reload() }} />}
    </div>
  )
}
