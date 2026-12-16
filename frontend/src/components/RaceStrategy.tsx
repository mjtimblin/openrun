import { fmtDistanceValue, distanceUnit, paceUnit, distanceValue, fmtElevation, fmtSpeed, fmtDistance, distanceMeters, fmtTemperature } from '../units'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Area, AreaChart, Bar, BarChart, Cell, ResponsiveContainer, XAxis, YAxis } from 'recharts'
import ChartTooltip from './ChartTooltip'
import { api, fmtDate, fmtPace, fmtTime, fmtTimeOfDay, type Race } from '../api'
import { Banner, Icon, Skeleton } from '../ui'
import type { Mark } from './RouteMap'
import { t } from '../i18n'

const RouteMap = lazy(() => import('./RouteMap'))

type Km = { km: number; segment: number; distance_m: number; pace_s: number; split_s: number; cum_s: number; gain_m: number; loss_m: number
  grade_pct: number; max_grade_pct: number; terrain: 'subida' | 'bajada' | 'llano'; note: string | null }
export type Strategy = {
  race: Race; mode: string; start_time: string; target_s: number; total_s: number; avg_pace_s: number; flat_pace_s: number; half_s: number | null
  course: { name: string; approx: boolean; flat: boolean; builtin: boolean; distance_m: number; gain_m: number; loss_m: number
    profile: [number, number][]; coords: [number, number][] | null; factor: number }
  prediction: { vdot: number | null; flat_s: number | null; course_s: number | null; modes: Record<string, number>; goal_s: number | null }
  weather: { temp: number; dew: number; rain_pct: number | null; wind_kmh: number | null; hour: number; days_ahead: number; slowdown_pct?: number } | null
  heat_pct: number; kms: Km[]; segments: Km[]; fuel: string[]; tips: string[]
}

const MODE_LABEL: Record<string, string> = { conservative: t('race.strategy.safe'), realistic: t('race.strategy.realistic'), ambitious: t('race.strategy.ambitious'), custom: t('race.strategy.myTime') }
const TERRAIN_COLOR: Record<string, string> = { subida: 'var(--z4)', bajada: 'var(--z1)', llano: 'var(--z2)' }
// terrain ids come from the API in Spanish; labels are translated here
const TERRAIN_LABEL: Record<string, string> = { subida: t('race.strategy.uphill'), bajada: t('race.strategy.downhill'), llano: t('race.strategy.flat') }

function useTokens() {
  const read = () => {
    const cs = getComputedStyle(document.documentElement)
    const g = (k: string) => cs.getPropertyValue(k).trim()
    return { accent: g('--accent'), muted: g('--muted'), border: g('--border'), up: g('--z4'), down: g('--z1'), flat: g('--z2'), soft: g('--accent-soft') }
  }
  const [t, setT] = useState(read)
  useEffect(() => {
    const on = () => setT(read())
    const mo = new MutationObserver(on)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', on)
    return () => { mo.disconnect(); mq.removeEventListener('change', on) }
  }, [])
  return t
}


function CourseCard({ st, onCourse, busy, disabled, setBusy }: {
  st: Strategy; onCourse: (s: Strategy) => void; busy: boolean; disabled: boolean; setBusy: (busy: boolean) => void
}) {
  const [url, setUrl] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const run = async (fn: () => Promise<Strategy>) => {
    if (busy || disabled) return
    setBusy(true)
    setErr(null)
    try { onCourse(await fn()) } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <section className="card strategy-card">
      <div className="row">
        <h3 className="grow">{t('common.course')}</h3>
        {st.course.approx && <span className="chip chip-wrap chip-warn">{t('race.strategy.approximate')}</span>}
        {st.course.flat && <span className="chip chip-wrap chip-warn">{t('race.strategy.noProfile')}</span>}
      </div>
      <div className="small text-2 strategy-course-copy">
        {!st.course.flat && <b>{st.course.name}</b>}
        <p>
          {st.course.flat ? t('race.strategy.flatProfileFallback') + ' ' : st.course.approx ? t('race.strategy.profileRebuiltOfficialKm') + ' ' : ''}
          {t('race.strategy.uploadOfficialGpxTcx')}
        </p>
      </div>
      <div className="row">
        <input ref={file} type="file" accept=".gpx,.tcx,.kml,.zip" hidden disabled={busy || disabled} onChange={(e) => {
          const f = e.target.files?.[0]
          if (!f) return
          const fd = new FormData()
          fd.append('file', f)
          run(() => api.post<Strategy>(`/api/races/${st.race.id}/course`, fd))
          e.target.value = ''
        }} />
        <button className="btn" disabled={busy || disabled} onClick={() => file.current?.click()}><Icon name="upload" size={16} />{t('race.strategy.uploadGpx')}</button>
        {st.race.has_course && <button className="btn btn-danger" disabled={busy || disabled} onClick={() => run(() => api.del<Strategy>(`/api/races/${st.race.id}/course`))}>{t('race.strategy.removeGpx')}</button>}
      </div>
      <form className="field-action" onSubmit={(e) => {
        e.preventDefault()
        if (!url.trim().startsWith('https://')) return
        run(async () => {
          const next = await api.post<Strategy>(`/api/races/${st.race.id}/course/url`, { url: url.trim() })
          setUrl('')
          return next
        })
      }}>
        <label className="field">{t('race.strategy.pasteGpxLink')}<input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/course.gpx" disabled={busy || disabled} required /></label>
        <button className="btn" disabled={busy || disabled || !url.trim().startsWith('https://')}>{t('race.strategy.import')}</button>
      </form>
      {busy && <Banner tone="info">{t('race.strategy.processingCourse')}</Banner>}
      {err && <Banner tone="bad">{err}</Banner>}
    </section>
  )
}

export default function RaceStrategy({ race, onBack }: { race: Race; onBack: () => void }) {
  const [st, setSt] = useState<Strategy | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [custom, setCustom] = useState('')
  const [draftMode, setDraftMode] = useState<string | null>(null)
  const [draftStart, setDraftStart] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [courseBusy, setCourseBusy] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const [push, setPush] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const c = useTokens()
  useEffect(() => {
    api.get<Strategy>(`/api/races/${race.id}/strategy`).then(setSt).catch((e) => setErr((e as Error).message))
  }, [race.id])
  const save = async (body: Record<string, unknown>) => {
    setSaving(true)
    setErr(null)
    try {
      setSt(await api.put<Strategy>(`/api/races/${race.id}/strategy`, body))
      setDraftMode(null)
      setDraftStart(null)
      setCustom('')
      setPush(null)
    } catch (e) { setErr((e as Error).message) } finally { setSaving(false) }
  }
  const coords = st?.course.coords ?? null
  // km markers along the route: coords are evenly sampled along distance
  const marks = useMemo<Mark[]>(() => {
    if (!coords || !st) return []
    const n = coords.length - 1
    const total = st.course.distance_m
    const ms: Mark[] = [{ at: coords[0], label: t('common.startPoint'), kind: 'start' }, { at: coords[n], label: t('common.finish'), kind: 'finish' }]
    for (let k = 5000; k < total; k += 5000) ms.push({ at: coords[Math.round((k / total) * n)], label: `${k / 1000}`, kind: 'km' })
    return ms
  }, [coords, st])

  if (err && !st) return <div className="stack"><button className="btn btn-ghost btn-sm" onClick={onBack}>← {t('navigation.races')}</button><Banner tone="bad">{err}</Banner></div>
  if (!st) return <div className="stack"><Skeleton h={120} /><Skeleton h={220} /><Skeleton h={300} /></div>

  const profile = st.course.profile.map(([d, e]) => ({ km: distanceValue(d), ele: e }))
  const paceData = st.segments.map((k) => ({ ...k, label: `${k.segment}`, fast: Math.max(...st.segments.map((x) => x.pace_s)) + 12 - k.pace_s }))
  const paces = st.segments.map((k) => k.pace_s)
  const lo = Math.min(...paces), hi = Math.max(...paces)
  const modes = Object.entries(st.prediction.modes)
  const mode = draftMode ?? st.mode
  const start = draftStart ?? st.start_time
  const target = mode === 'custom' ? custom.trim() : ''
  const pushing = push?.tone === 'info'
  const busy = saving || courseBusy || pushing
  const dirty = mode !== st.mode || start !== st.start_time || !!target
  const canSave = dirty && !busy && !!start && (mode !== 'custom' || st.mode === 'custom' || !!target)
  const w = st.weather

  return (
    <div className="stack race-strategy">
      <div><button className="btn btn-ghost btn-sm" onClick={onBack}>← {t('navigation.races')}</button></div>
      <div className="card hero" style={{ ['--hero-zone' as string]: 'var(--accent)' }}>
        <div className="micro">{t('race.strategy.raceStrategy')} · {fmtDate(st.race.date, { weekday: 'long', day: 'numeric', month: 'long' })} · {fmtTimeOfDay(st.start_time)}</div>
        <h2 style={{ marginTop: 6 }}>{st.race.name}</h2>
        <div className="mini-stats strategy-summary">
          <div><span className="micro">{t('common.goal')}</span><b>{fmtTime(st.target_s)}</b></div>
          <div><span className="micro">{t('race.strategy.average')}</span><b>{fmtPace(st.avg_pace_s)}{paceUnit()}</b></div>
          <div><span className="micro">{t('race.strategy.halfway')}</span><b>{fmtTime(st.half_s)}</b></div>
          <div><span className="micro">{t('common.elevationGain')}</span><b>+{fmtElevation(st.course.gain_m)}</b></div>
        </div>
        <div className="row small">
          {st.prediction.flat_s && <span className="chip chip-wrap">{t('race.strategy.flatWouldRun', { time: fmtTime(st.prediction.flat_s) })} (VDOT {st.prediction.vdot})</span>}
          {st.course.factor > 1.005 && <span className="chip">{t('race.strategy.courseVsFlat', { pct: ((st.course.factor - 1) * 100).toFixed(1) })}</span>}
          {w ? <span className={`chip chip-wrap ${st.heat_pct > 0 ? 'chip-warn' : ''}`}>{fmtTemperature(w.temp)} · {t('race.strategy.dewPoint')} {fmtTemperature(w.dew)}{w.rain_pct != null ? ` · ${t('race.strategy.rain')} ${w.rain_pct} %` : ''}{w.wind_kmh != null ? ` · ${t('race.strategy.wind')} ${fmtSpeed(w.wind_kmh)}` : ''}{st.heat_pct > 0 ? ` · ${t('race.strategy.heat', { pct: st.heat_pct })}` : ''}</span>
            : <span className="chip chip-wrap">{t('race.strategy.weatherForecastAvailable16')}</span>}
        </div>
      </div>

      <div className="pair-grid">
        <form className="card strategy-card" onSubmit={(e) => {
          e.preventDefault()
          if (canSave) save({
            ...(mode !== st.mode ? { mode } : {}),
            ...(target ? { target } : {}),
            ...(start !== st.start_time ? { start_time: start } : {}),
          })
        }}>
          <h3>{t('race.strategy.goalTime')}</h3>
          <div className="form-grid">
            <label className="field">{t('common.goal')}
              <select value={mode} disabled={busy} onChange={(e) => setDraftMode(e.target.value)}>
                {modes.map(([key, time]) => <option key={key} value={key}>{MODE_LABEL[key]} · {fmtTime(time)}</option>)}
                {st.mode === 'goal' && <option value="goal">{t('common.goal')} · {fmtTime(st.target_s)}</option>}
                <option value="custom">{MODE_LABEL.custom}</option>
              </select>
            </label>
            {mode === 'custom' && <label className="field">{t('race.strategy.myTime')}
              <input placeholder={st.mode === 'custom' ? fmtTime(st.race.strategy_target_s) : 'h:mm:ss'}
                value={custom} disabled={busy} required={st.mode !== 'custom'} onChange={(e) => setCustom(e.target.value)} />
            </label>}
            <label className="field">{t('race.strategy.startTime')}<input type="time" value={start} disabled={busy} required onChange={(e) => setDraftStart(e.target.value)} /></label>
          </div>
          <p className="small muted" style={{ marginBottom: 0 }}>
            {modes.length > 0 && <>{t('race.strategy.safeRealisticAmbitiousCome')}{st.heat_pct > 0 ? ` ${t('race.strategy.forecastHeat')}` : ''}. </>}
            {t('race.strategy.myTimeGoalSet')}
          </p>
          {err && <Banner tone="bad">{err}</Banner>}
          <span className="small text-2" role="status">{saving ? t('race.strategy.saving') : dirty ? t('race.strategy.unsaved') : t('common.saved')}</span>
          <div className="form-actions"><button className="btn btn-primary" disabled={!canSave}>{saving ? t('race.strategy.saving') : t('common.save')}</button></div>
        </form>
        <CourseCard st={st} busy={courseBusy} disabled={saving || pushing} setBusy={setCourseBusy} onCourse={(next) => { setSt(next); setPush(null) }} />
      </div>

      <div className="card">
        <div className="card-head"><span className="micro">{t('race.strategy.profilePacePerSegment')}</span></div>
        <ResponsiveContainer width="100%" height={150}>
          <AreaChart data={profile} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
            onMouseMove={(e) => { const i = (e as { activeTooltipIndex?: number }).activeTooltipIndex; setHover(i != null && coords ? Math.round((i / Math.max(1, profile.length - 1)) * (coords.length - 1)) : null) }}
            onMouseLeave={() => setHover(null)}>
            <defs><linearGradient id="eleFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={c.accent} stopOpacity={0.35} /><stop offset="100%" stopColor={c.accent} stopOpacity={0.04} /></linearGradient></defs>
            <XAxis dataKey="km" type="number" domain={[0, 'dataMax']} stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} unit={` ${distanceUnit()}`} tickFormatter={(v) => fmtDistanceValue(Number(v))} tickCount={6} />
            <YAxis stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} width={48} tickFormatter={(v) => fmtElevation(v)}
              domain={[(min: number) => Math.max(0, Math.floor((min - 15) / 10) * 10), (max: number) => Math.ceil((max + 10) / 10) * 10]} />
            <ChartTooltip formatter={(v) => [fmtElevation(Number(v)), t('common.elevation')]} labelFormatter={(l) => `${distanceUnit()} ${fmtDistanceValue(Number(l))}`} />
            <Area dataKey="ele" stroke={c.accent} strokeWidth={2} fill="url(#eleFill)" isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer>
        <ResponsiveContainer width="100%" height={150}>
          <BarChart data={paceData} margin={{ top: 12, right: 8, left: 48, bottom: 0 }} barCategoryGap={2}>
            <XAxis dataKey="label" stroke={c.muted} fontSize={11} tickLine={false} axisLine={false} minTickGap={12} />
            <YAxis hide domain={[0, Math.ceil(hi - lo + 14)]} />
            <ChartTooltip cursor={{ fill: c.border, opacity: 0.4 }}
              formatter={(_v, _n, p) => [`${fmtPace((p?.payload as Km).pace_s)}${paceUnit()}`, t('common.pace')]} labelFormatter={(l, p) => {
                const k = p?.[0]?.payload as Km | undefined
                return k ? `${distanceUnit()} ${l} · ${TERRAIN_LABEL[k.terrain] ?? k.terrain}${k.grade_pct ? ` ${k.grade_pct > 0 ? '+' : ''}${k.grade_pct} %` : ''} · ${t('race.strategy.split')} ${fmtTime(k.cum_s)}` : `${distanceUnit()} ${fmtDistanceValue(Number(l))}`
              }} />
            <Bar dataKey="fast" radius={[4, 4, 0, 0]} isAnimationActive={false}>
              {paceData.map((k) => <Cell key={k.segment} fill={k.terrain === 'subida' ? c.up : k.terrain === 'bajada' ? c.down : c.flat} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <div className="row small muted" style={{ justifyContent: 'center', gap: 14 }}>
          <span className="row" style={{ gap: 6 }}><span className="dot" style={{ background: 'var(--z4)' }} />{t('race.strategy.uphill')}</span>
          <span className="row" style={{ gap: 6 }}><span className="dot" style={{ background: 'var(--z2)' }} />{t('race.strategy.flat')}</span>
          <span className="row" style={{ gap: 6 }}><span className="dot" style={{ background: 'var(--z1)' }} />{t('race.strategy.downhill')}</span>
          <span>· {t('race.strategy.tallerBarFaster')}</span>
        </div>
      </div>

      {coords && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <Suspense fallback={<Skeleton h={280} />}><RouteMap coords={coords} marks={marks} highlight={hover} /></Suspense>
        </div>
      )}

      <div className="card">
        <div className="card-head row spread">
          <span className="micro">{t('race.strategy.segmentSegmentPlan')}</span>
          <button className="btn btn-primary" disabled={busy || dirty} onClick={async () => {
            setPush({ tone: 'info', text: t('race.strategy.saving') })
            try {
              const r = await api.post<{ garmin: { ok: boolean; error?: string } | null }>(`/api/races/${race.id}/strategy/push`)
              setPush(r.garmin ? (r.garmin.ok ? { tone: 'ok', text: t('race.strategy.watchOneStepPer') } : { tone: 'bad', text: t('race.strategy.savedPlanButGarmin', { err: r.garmin.error ?? '' }) })
                : { tone: 'ok', text: t('race.strategy.savedRaceDayWorkout') })
            } catch (e) { setPush({ tone: 'bad', text: (e as Error).message }) }
          }}><Icon name="watch" size={16} />{t('common.sendWatch')}</button>
        </div>
        {dirty ? <p className="small">{t('race.strategy.unsaved')}</p> : push && <div style={{ marginBottom: 10 }}><Banner tone={push.tone}>{push.text}</Banner></div>}
        <div className="splits">
          {st.segments.map((k) => (
            <div key={k.segment} className="split" style={{ ['--tc' as string]: TERRAIN_COLOR[k.terrain] }}>
              <div className="split-km num">{k.segment}{k.distance_m < distanceMeters(1) - 1 && <div className="small muted">{fmtDistance(k.distance_m)}</div>}</div>
              <div className="split-main">
                <div className="row" style={{ gap: 8 }}>
                  <b className="num">{fmtPace(k.pace_s)}{paceUnit()}</b>
                  <span className="small muted">{TERRAIN_LABEL[k.terrain] ?? k.terrain}{k.gain_m || k.loss_m ? ` · +${fmtElevation(k.gain_m)}/−${fmtElevation(k.loss_m)}` : ''}</span>
                </div>
                {k.note && <div className="small text-2">{k.note}</div>}
              </div>
              <div className="split-cum num small muted">{fmtTime(k.cum_s)}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="pair-grid">
        <div className="card">
          <div className="card-head"><span className="micro">{t('race.strategy.howRun')}</span></div>
          <ul className="tips">{st.tips.map((t) => <li key={t}>{t}</li>)}</ul>
        </div>
        <div className="card">
          <div className="card-head"><span className="micro">{t('race.strategy.foodDrink')}</span></div>
          <ul className="tips">{st.fuel.map((t) => <li key={t}>{t}</li>)}</ul>
        </div>
      </div>
      <p className="small muted">{t('race.strategy.evenEffortPacingOver')}</p>
    </div>
  )
}
