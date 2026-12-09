import { distanceUnit, inputKm, fmtDistance, fmtTemperature } from '../units'
import { useState } from 'react'
import { addDays, api, DAY_NAMES, type Weather, daysBetween, fmtDate, fmtTime, iso, levelLabel, PHASE_LABEL, useApi, workoutLevel, zoneVar, type Plan, type Race, type Workout } from '../api'
import ActivityAnalysisSheet from '../components/ActivityAnalysis'
import StepProfile from '../components/StepProfile'
import WorkoutChangeHistory from '../components/WorkoutChangeHistory'
import WorkoutDetail, { Steps, WorkoutMeta } from '../components/WorkoutDetail'
import { Banner, Empty, Icon, Skeleton } from '../ui'
import ReadinessCard from '../components/ReadinessCard'
import { ReplanCard } from '../components/Replan'
import { t } from '../i18n'
import { raceStrategyHash, tabHash, type Tab } from '../routes'

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function WeatherChip({ date, w }: { date: string; w: Workout }) {
  const { data } = useApi<Weather>(`/api/weather?date=${date}`)
  if (!data || data.available === false || w.sport !== 'running') return null
  return (
    <div style={{ marginTop: 12 }}>
      <span className="chip" title={t('today.temperatureDewPointF', { f: data.sum_f })}>
        <Icon name="sun" size={14} />{t('today.dewPointH', { temp: fmtTemperature(data.temp), dew: fmtTemperature(data.dew), hour: data.hour })}
      </span>
      {data.too_hot && <div style={{ marginTop: 8 }}><Banner>{t('today.extremeHeatRunFirst')}</Banner></div>}
    </div>
  )
}

function Hero({ w, date, next, onOpen, onPushed, onRestored }: { w: Workout | null; date: string; next?: Workout | null; onOpen: (w: Workout) => void; onPushed: () => void; onRestored: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [an, setAn] = useState(false)
  const [restored, setRestored] = useState(false)
  const today = iso(new Date())
  const label = date === today ? t('navigation.today') : fmtDate(date, { weekday: 'long', day: 'numeric', month: 'short' })
  if (!w)
    return (
      <div className="card hero" style={{ ['--hero-zone' as string]: 'var(--z0)' }}>
        <div className="micro">{label}</div>
        <h2 style={{ marginTop: 6 }}>{t('common.restLabel')}</h2>
        <p className="text-2" style={{ marginTop: 6 }}>{t('today.sleepingWellEatingEnough')}</p>
        {next && (
          <button className="list-row next-up" onClick={() => onOpen(next)}>
            <span className="zbar" style={{ ['--zc' as string]: zoneVar(workoutLevel(next)) }} />
            <div className="grow">
              <div className="micro">{t('common.next')}: {cap(fmtDate(next.date, { weekday: 'long', day: 'numeric', month: 'short' }))}</div>
              <div className="title">{next.title}</div>
              <div className="meta"><WorkoutMeta w={next} /></div>
            </div>
            <Icon name="chevronRight" size={16} />
          </button>
        )}
      </div>
    )
  const lvl = workoutLevel(w)
  return (
    <div className="card hero" style={{ ['--hero-zone' as string]: zoneVar(lvl) }}>
      <div className="row spread">
        <span className="micro">{label}</span>
        <div className="row">
          {w.status === 'done' && <span className="chip chip-good"><Icon name="check" size={14} />{t('today.completed')}</span>}
          {w.automatic_change_status === 'adjusted' ? <span className="chip chip-warn">{t('workout.history.autoAdjusted')}</span>
            : w.status === 'modified' && <span className="chip chip-warn">{t('common.adjusted')}</span>}
          {w.extra && <span className="chip chip-outline">{t('common.optional')}</span>}
        </div>
      </div>
      <h2 style={{ marginTop: 6, fontSize: 28, lineHeight: '34px' }}>{w.title}</h2>
      <div className="text-2 num" style={{ marginTop: 4 }}><WorkoutMeta w={w} />{w.sport === 'running' ? ` · ${levelLabel(lvl)}` : ''}</div>
      {w.sport === 'running' && <div style={{ marginTop: 16 }}><StepProfile key={w.automatic_change_status} steps={w.steps} /></div>}
      {w.status !== 'done' && date >= iso(new Date()) && daysBetween(iso(new Date()), date) <= 2 && <WeatherChip date={date} w={w} />}
      {w.note && <div style={{ marginTop: 12 }}><Banner>{w.note}</Banner></div>}
      <details style={{ marginTop: 12 }}>
        <summary className="small">{t('today.stepsRationale')}</summary>
        <p className="small text-2" style={{ marginTop: 8 }}>{w.description}</p>
        {w.sport === 'running' && <Steps steps={w.steps} />}
      </details>
      <div className="row" style={{ marginTop: 16 }}>
        {w.status === 'done' && w.activity_id
          ? <button className="btn btn-primary" onClick={() => setAn(true)}><Icon name="activity" />{t('common.actualVsPlan')}</button>
          : <button className="btn btn-primary" onClick={() => onOpen(w)}>{t('today.viewDetails')}</button>}
        {w.status === 'done' && w.activity_id && <button className="btn" onClick={() => onOpen(w)}>{t('today.viewWorkout')}</button>}
        {w.sport === 'running' && w.status !== 'done' && date >= today && (
          <button className="btn" disabled={busy} onClick={async () => {
            setBusy(true)
            setErr(null)
            try {
              const r = await api.post<{ ok: boolean; error?: string }[]>('/api/garmin/push', { ids: [w.id] })
              if (!r[0]?.ok) throw new Error(r[0]?.error ?? 'error')
              onPushed()
            } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
          }}>
            <Icon name={w.garmin_workout_id ? 'check' : 'watch'} />{w.garmin_workout_id ? t('today.watch') : busy ? t('common.sending') : t('common.sendWatch')}
          </button>
        )}
      </div>
      <WorkoutChangeHistory w={w} disabled={busy} onRestored={() => { setErr(null); setRestored(true); onRestored() }} />
      {restored && <div role="status" style={{ marginTop: 10 }}><Banner tone="ok">{t('workout.history.success')}</Banner></div>}
      {err && <div style={{ marginTop: 10 }}><Banner tone="bad">{err}</Banner></div>}
      {an && w.activity_id && <ActivityAnalysisSheet activityId={w.activity_id} title={w.title} initial="plan" onClose={() => setAn(false)} />}
    </div>
  )
}

function WeekStrip({ monday, byDate, sel, onSel }: { monday: string; byDate: Map<string, Workout[]>; sel: string; onSel: (d: string) => void }) {
  const today = iso(new Date())
  return (
    <div className="weekstrip" role="group" aria-label={t('today.week')}>
      {DAY_NAMES.map((dn, i) => {
        const d = addDays(monday, i)
        const ws = (byDate.get(d) ?? []).filter((w) => w.status !== 'skipped')
        const runs = ws.filter((w) => w.sport === 'running')
        const done = runs.length > 0 && runs.every((w) => w.status === 'done')
        return (
          <button key={d} className={`daycell ${d === today ? 'today' : ''}`} aria-pressed={d === sel} onClick={() => onSel(d)}
            aria-label={`${fmtDate(d, { weekday: 'long', day: 'numeric' })}: ${ws.map((w) => w.title).join(', ') || t('common.rest')}`}>
            <span className="dname">{dn}</span>
            <span className="dnum">{+d.slice(8)}</span>
            <span className="dkm num">{runs.length ? fmtDistance(runs.reduce((a, w) => a + (w.distance_km || 0), 0) * 1000, 1) : ws.length ? t('today.gym') : ''}</span>
            <span className="bars">
              {ws.map((w) => <span key={w.id} className={w.extra ? 'extra' : ''} style={{ ['--zc' as string]: zoneVar(workoutLevel(w)) }} />)}
            </span>
            {done && <Icon name="check" size={14} className="done" />}
          </button>
        )
      })}
    </div>
  )
}

type Review = { week_start: string; comment: string; ai: boolean
  facts: { km: number; km_plan: number; carreras: number; sesiones_plan: number; hechas: number; cumplimiento_pct: number | null
    carga: { ctl: number | null; ctl_cambio: number | null; tsb: number | null; acwr: number | null } } }

function WeeklyReviewCard() {
  const { data, loading, setData } = useApi<Review>('/api/weekly-review')
  const [busy, setBusy] = useState(false)
  if (loading && !data) return <div className="card"><div className="micro">{t('today.lastWeek')}</div><Skeleton h={60} style={{ marginTop: 10 }} /></div>
  if (!data) return null
  const f = data.facts
  const end = addDays(data.week_start, 6)
  return (
    <div className="card">
      <div className="row spread">
        <div className="micro">{t('today.lastWeek')} · {fmtDate(data.week_start, { day: 'numeric', month: 'short' })}–{fmtDate(end, { day: 'numeric', month: 'short' })}</div>
        <button className="btn btn-ghost btn-icon btn-sm" aria-label={t('today.regenerateSummary')} disabled={busy} onClick={async () => {
          setBusy(true)
          try { setData(await api.post<Review>('/api/weekly-review')) } finally { setBusy(false) }
        }}><Icon name="refresh" size={16} className={busy ? 'spin' : ''} /></button>
      </div>
      <div className="mini-stats" style={{ marginTop: 10 }}>
        <div><span className="micro">{distanceUnit()}</span><b>{+inputKm(f.km).toFixed(1)}{f.km_plan ? <small> / {+inputKm(f.km_plan).toFixed(1)}</small> : null}</b></div>
        <div><span className="micro">{t('today.sessions')}</span><b>{f.sesiones_plan ? `${f.hechas}/${f.sesiones_plan}` : f.carreras}</b></div>
        <div title={t('today.fitnessBuiltOverLast')}><span className="micro">{t('common.fitness')}</span><b>{f.carga.ctl_cambio == null ? '–' : f.carga.ctl_cambio > 0.5 ? t('today.improving') : f.carga.ctl_cambio < -0.5 ? t('today.dropping') : t('today.stable')}</b></div>
        <div title={t('today.lastSevenDaysCompared', { v: f.carga.acwr ?? '–' })}><span className="micro">{t('common.loadVsUsual')}</span><b>{f.carga.acwr == null ? '–' : f.carga.acwr > 1.3 ? t('today.high') : f.carga.acwr >= 0.8 ? t('common.normal') : t('today.low')}</b></div>
      </div>
      <p className="text-2" style={{ marginTop: 12, marginBottom: 0, whiteSpace: 'pre-wrap' }}>{data.comment}</p>
      {data.ai && <div className="small muted" style={{ marginTop: 6 }}><Icon name="sparkles" size={13} /> {t('today.aiCoachComment')}</div>}
    </div>
  )
}

function RaceSoonCard({ r }: { r: Race }) {
  return (
    <a className="card race-soon" href={raceStrategyHash(r.id)} style={{ textDecoration: 'none', color: 'inherit' }}>
      <div className="row spread" style={{ flexWrap: 'nowrap' }}>
        <div style={{ minWidth: 0 }}>
          <div className="micro">{r.days_to_go === 0 ? t('today.raceDay') : r.days_to_go === 1 ? t('today.tomorrow') : t('race.countdown.days', { n: r.days_to_go })}</div>
          <div style={{ fontWeight: 700, fontSize: 18, marginTop: 4 }}>🏁 {r.name}</div>
          <div className="small muted">{r.strategy_target_s ? `${t('common.goal')} ${fmtTime(r.strategy_target_s)} · ` : ''}{t('today.paceElevationWeatherFuelling')}</div>
        </div>
        <span className="btn btn-primary btn-sm" style={{ flex: 'none' }}>{t('today.strategy')}<Icon name="chevronRight" size={16} /></span>
      </div>
    </a>
  )
}

export default function TodayPage({ plan, reload, go }: { plan: Plan | null | undefined; reload: () => void; go: (t: Tab) => void }) {
  const today = iso(new Date())
  const races = useApi<Race[]>('/api/races')
  const [sel, setSel] = useState<string | null>(null)
  const [pick, setPick] = useState<Workout | null>(null)
  const [readinessRevision, setReadinessRevision] = useState(0)
  const refreshWorkout = () => { reload(); setReadinessRevision((revision) => revision + 1) }

  if (plan === undefined) return <div className="stack"><Skeleton h={28} w={240} /><Skeleton h={260} /><Skeleton h={90} /></div>

  const all = plan?.weeks.flatMap((w) => w.workouts) ?? []
  const byDate = new Map<string, Workout[]>()
  for (const w of all) byDate.set(w.date, [...(byDate.get(w.date) ?? []), w])
  const started = plan ? today >= plan.start_date : false
  const weekNow = plan?.weeks.find((w) => w.start <= today && today <= w.end)
  const focusWeek = weekNow ?? (plan && !started ? plan.weeks[0] : null)
  const monday = focusWeek?.start ?? addDays(today, -((new Date().getDay() + 6) % 7))
  const selDay = sel ?? (focusWeek && !weekNow ? (focusWeek.workouts.find((w) => w.sport === 'running')?.date ?? monday) : today)
  const dayWs = (byDate.get(selDay) ?? []).filter((w) => w.status !== 'skipped')
  const heroW = dayWs.find((w) => w.sport === 'running') ?? dayWs[0] ?? null
  const otherWs = dayWs.filter((w) => w !== heroW)
  const nextW = heroW ? null : all.filter((w) => w.date > selDay && w.sport === 'running' && w.status !== 'skipped' && w.status !== 'done').sort((a, b) => a.date.localeCompare(b.date))[0]
  const nextA = races.data?.find((r) => r.priority === 'A' && r.days_to_go >= 0)
  const nextRace = nextA ?? races.data?.find((r) => r.days_to_go >= 0)

  return (
    <div className="stack">
      <div className="row spread">
        <div>
          <div className="text-2" style={{ fontWeight: 600 }}>{cap(fmtDate(today, { weekday: 'long', day: 'numeric', month: 'long' }))}</div>
          {weekNow && plan && (weekNow.index >= 1
            ? <div className="small muted">{t('today.weekLabel', { n: weekNow.index, total: plan.weeks.filter((x) => x.index >= 1).length })} · {PHASE_LABEL[weekNow.phase] ?? weekNow.phase}{weekNow.is_recovery ? ` · ${t('common.recoveryWeek')}` : ''}</div>
            : <div className="small muted">{t('today.beforePlan')}</div>)}
        </div>
        {nextRace && (
          <a href={tabHash('races')} className="chip" style={{ textDecoration: 'none' }}>
            <span className={`prio prio-${nextRace.priority}`} style={{ width: 18, height: 18, fontSize: 10 }}>{nextRace.priority}</span>
            {nextRace.name.length > 28 ? nextRace.name.slice(0, 26) + '…' : nextRace.name} · {nextRace.days_to_go} d
          </a>
        )}
      </div>

      {nextRace && nextRace.days_to_go <= 21 && (nextRace.distance_m ?? 0) >= 3000 && <RaceSoonCard r={nextRace} />}

      {!plan ? (
        <div className="card">
          <Empty icon="calendar" title={t('today.noActivePlan')}>{t('today.createPlanGoalAsk')}</Empty>
          <div className="row" style={{ justifyContent: 'center' }}>
            <button className="btn btn-primary" onClick={() => go('plan')}>{t('today.createPlan')}</button>
            <button className="btn" onClick={() => go('coach')}>{t('today.talkCoach')}</button>
          </div>
        </div>
      ) : (
        <>
          {!started && (
            <div className="card">
              <div className="row spread">
                <div>
                  <div className="micro">{t('today.beforePlan')}</div>
                  <div style={{ fontWeight: 600, marginTop: 4 }}>{t('today.planStartsDays', { name: plan.name, date: fmtDate(plan.start_date, { weekday: 'long', day: 'numeric', month: 'long' }), days: t('common.durationDays', { n: daysBetween(today, plan.start_date) }) })}</div>
                  <div className="small muted">{t('today.untilThenKeepFollowing')}</div>
                </div>
                <button className="btn" onClick={() => go('plan')}>{t('today.viewPlan')}<Icon name="chevronRight" size={16} /></button>
              </div>
            </div>
          )}
          <div className="grid-2">
            <div className="stack">
              <Hero key={heroW?.id ?? selDay} w={heroW} date={selDay} next={nextW} onOpen={setPick} onPushed={reload} onRestored={refreshWorkout} />
              {otherWs.map((w) => (
                <button key={w.id} className="card list-row" style={{ padding: '12px 16px' }} onClick={() => setPick(w)}>
                  <Icon name={w.sport === 'strength' ? 'dumbbell' : 'activity'} />
                  <div className="grow"><div className="title">{w.title}</div><div className="meta"><WorkoutMeta w={w} /></div></div>
                  <Icon name="chevronRight" size={16} />
                </button>
              ))}
              <div className="card">
                <div className="card-head">
                  <span className="micro">{weekNow ? t('today.weekLabel2') : t('today.weekOnePlan')}</span>
                  {focusWeek && <span className="small muted num">{+inputKm(focusWeek.done_km).toFixed(1)} / {fmtDistance(focusWeek.planned_km * 1000, 1)}</span>}
                </div>
                <WeekStrip monday={monday} byDate={byDate} sel={selDay} onSel={setSel} />
              </div>
            </div>
            <div className="stack">
              <ReplanCard onChanged={reload} />
              <ReadinessCard key={readinessRevision} onChanged={reload} />
            </div>
          </div>
        </>
      )}
      <WeeklyReviewCard />
      {pick && <WorkoutDetail w={pick} onClose={() => setPick(null)} onChange={refreshWorkout} />}
    </div>
  )
}
