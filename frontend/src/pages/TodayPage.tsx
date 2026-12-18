import { Button, Card, CardHeader, Chip, Inline, Meter, Stack } from '../design'
import { distanceUnit, inputKm, fmtDistance, fmtTemperature, fmtDur } from '../units'
import { useState } from 'react'
import { addDays, api, type Weather, daysBetween, fmtDate, fmtTime, levelLabel, localizeDates, PHASE_LABEL, useApi, workoutLevel, zoneVar, type Plan, type Race, type Workout } from '../api'
import ActivityAnalysisSheet from '../components/ActivityAnalysis'
import StepProfile from '../components/StepProfile'
import WorkoutChangeHistory from '../components/WorkoutChangeHistory'
import WorkoutDetail, { WorkoutMeta } from '../components/WorkoutDetail'
import { Banner, Empty, Icon, Markdown, Skeleton } from '../ui'
import ReadinessCard, { type ReadinessView } from '../components/ReadinessCard'
import { RADVICE } from '../readiness'
import { type Act, ActFacts } from './ActivitiesPage'
import { ReplanCard, type ReplanCheck } from '../components/Replan'
import { locale, t } from '../i18n'
import { useTrainingDay } from '../trainingDay'
import { progressHash, raceStrategyHash, tabHash, type Tab } from '../routes'
import { total, type Diary } from '../nutrition'

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function WeatherChip({ date, w }: { date: string; w: Workout }) {
  const { data } = useApi<Weather>(`/api/weather?date=${date}`)
  if (!data || data.available === false || w.sport !== 'running') return null
  const hour = new Date(2000, 0, 1, data.hour).toLocaleTimeString(
    typeof locale === 'function' ? locale() : typeof document !== 'undefined' ? document.documentElement.lang : undefined,
    { hour: 'numeric', minute: '2-digit' },
  )
  return (
    <div className="mt-3">
      <Chip title={t('today.temperatureDewPointF', { f: data.sum_f })}>
        <Icon name="sun" size="sm" />{t('today.dewPointH', { temp: fmtTemperature(data.temp), dew: fmtTemperature(data.dew), hour })}
      </Chip>
      {data.too_hot && <div className="mt-2"><Banner>{t('today.extremeHeatRunFirst')}</Banner></div>}
    </div>
  )
}

function Hero({ w, date, next, onOpen, onPushed, onRestored, warning, connected, week }: { w: Workout | null; date: string; next?: Workout | null; onOpen: (w: Workout) => void; onPushed: () => void; onRestored: () => void; warning?: string; connected: boolean; week?: string }) {
  const [sent, setSent] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [an, setAn] = useState(false)
  const [restored, setRestored] = useState(false)
  const today = useTrainingDay()
  const label = week ?? (date === today ? t('navigation.today') : t('navigation.plan'))
  if (!w)
    return (
      <Card className="hero">
        <div className="micro">{label}</div>
        <h2 className="mt-2">{t('common.restLabel')}</h2>
        <p className="text-2 mt-2">{t('today.sleepingWellEatingEnough')}</p>
        {next && (
          <button className="list-row next-up" onClick={() => onOpen(next)}>
            <span className="zbar" style={{ ['--zc' as string]: zoneVar(workoutLevel(next)) }} />
            <div className="grow">
              <div className="micro">{t('common.next')}: {cap(fmtDate(next.date, { weekday: 'long', day: 'numeric', month: 'short' }))}</div>
              <div className="title">{next.title}</div>
              <div className="meta"><WorkoutMeta w={next} /></div>
            </div>
            <Icon name="chevronRight" size="sm" />
          </button>
        )}
      </Card>
    )
  const lvl = workoutLevel(w)
  return (
    <Card className="hero">
      <Inline className="spread">
        <span className="micro">{label}</span>
        <Inline>
          {w.status === 'done' && <Chip className="chip-good"><Icon name="check" size="sm" />{t('today.completed')}</Chip>}
          {w.automatic_change_status === 'adjusted' ? <Chip className="chip-warn">{t('workout.history.autoAdjusted')}</Chip>
            : w.status === 'modified' && <Chip className="chip-warn">{t('common.adjusted')}</Chip>}
          {w.extra && <Chip className="chip-outline">{t('common.optional')}</Chip>}
        </Inline>
      </Inline>
      <h2>{w.title}</h2>
      <div className="text-2">{w.sport === 'running' ? levelLabel(lvl) : t('common.strength')}</div>
      <div className="session-stats num">
        {w.distance_km > 0 && <div><b>{fmtDistance(w.distance_km * 1000)}</b>{t('common.distance')}</div>}
        {w.duration_min > 0 && <div><b>{fmtDur(w.duration_min)}</b>{t('common.time')}</div>}
      </div>
      {w.sport === 'running' && <StepProfile key={w.automatic_change_status} steps={w.steps} legend={false} />}
      {w.status !== 'done' && date >= today && daysBetween(today, date) <= 2 && <WeatherChip date={date} w={w} />}
      {w.note && <div className="mt-3"><Banner>{localizeDates(w.note)}</Banner></div>}
      {warning && w.status !== 'done' && <div className="mt-3" role="status"><Banner>{localizeDates(warning)}</Banner></div>}
      <Inline className="mt-3">
        {w.status === 'done' && w.activity_id
          ? <Button variant="primary" onClick={() => setAn(true)}><Icon name="activity" />{t('common.actualVsPlan')}</Button>
          : <Button variant="primary" onClick={() => onOpen(w)}>{t('today.viewWorkout')} <Icon name="chevronRight" size="sm" /></Button>}
        {w.status === 'done' && w.activity_id && <Button onClick={() => onOpen(w)}>{t('today.viewWorkout')}</Button>}
        {connected && w.sport === 'running' && w.status !== 'done' && date >= today && (
          <Button disabled={busy} onClick={async () => {
            setBusy(true)
            setErr(null)
            try {
              const r = await api.post<{ ok: boolean; error?: string }[]>('/api/garmin/push', { ids: [w.id] })
              if (!r[0]?.ok) throw new Error(r[0]?.error ?? 'error')
              setSent(new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }))
              onPushed()
            } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
          }}>
            <Icon name={w.garmin_workout_id ? 'check' : 'watch'} />{w.garmin_workout_id ? t('today.watch') : busy ? t('common.sending') : t('common.sendWatch')}
          </Button>
        )}
      </Inline>
      {sent && <div role="status" className="small">{t('today.watch')} · {sent}</div>}
      <WorkoutChangeHistory w={w} disabled={busy} onRestored={() => { setErr(null); setRestored(true); onRestored() }} />
      {restored && <div className="mt-2" role="status"><Banner tone="ok">{t('workout.history.success')}</Banner></div>}
      {err && <div className="mt-2"><Banner tone="bad">{localizeDates(err)}</Banner></div>}
      {an && w.activity_id && <ActivityAnalysisSheet activityId={w.activity_id} title={w.title} linked initial="plan" onChange={onRestored} onClose={() => setAn(false)} />}
    </Card>
  )
}

function WeekStrip({ monday, byDate, sel, onSel }: { monday: string; byDate: Map<string, Workout[]>; sel: string; onSel: (d: string) => void }) {
  const today = useTrainingDay()
  return (
    <div className="weekstrip" role="group" aria-label={t('today.week')}>
      {Array.from({ length: 7 }, (_, i) => {
        const d = addDays(monday, i)
        const ws = (byDate.get(d) ?? []).filter((w) => w.status !== 'skipped')
        const runs = ws.filter((w) => w.sport === 'running')
        const done = runs.length > 0 && runs.every((w) => w.status === 'done')
        return (
          <button key={d} className={`daycell ${d === today ? 'today' : ''}`} aria-pressed={d === sel} onClick={() => onSel(d)}
            aria-label={`${fmtDate(d, { weekday: 'long', day: 'numeric' })}: ${ws.map((w) => w.title).join(', ') || t('common.rest')}`}>
            <span className="small muted">{fmtDate(d, { weekday: 'short', day: 'numeric' })}</span>
            <span className="zbar" style={{ ['--zc' as string]: ws.length ? zoneVar(workoutLevel(ws[0])) : 'var(--border-strong)' }} />
            <span className="grow"><b>{ws.map(w => w.title).join(' + ') || t('common.restLabel')}</b><span className="small muted">{ws.map(w => [w.sport === 'running' && levelLabel(workoutLevel(w)), w.duration_min > 0 && fmtDur(w.duration_min)].filter(Boolean).join(' · ')).join(' + ')}</span></span>
            {!!runs.length && <b className="num">{fmtDistance(runs.reduce((a, w) => a + (w.distance_km || 0), 0) * 1000, 1)}</b>}
            <Icon name={done ? 'check' : 'chevronRight'} size="sm" className={done ? 'good' : 'muted'} />
          </button>
        )
      })}
    </div>
  )
}

type Review = { week_start: string; comment: string; ai: boolean
  facts: { km: number; km_plan: number; carreras: number; sesiones_plan: number; hechas: number; cumplimiento_pct: number | null
    carga: { ctl: number | null; ctl_cambio: number | null; tsb: number | null; acwr: number | null } } }

function WeeklyReviewCard({ request: { data, loading, setData } }: { request: ReturnType<typeof useApi<Review>> }) {
  const [busy, setBusy] = useState(false)
  if (loading && !data) return <Card><div className="micro">{t('today.lastWeek')}</div><Skeleton className="mt-2" h={60} /></Card>
  if (!data) return null
  const f = data.facts
  const end = addDays(data.week_start, 6)
  return (
    <Card>
      <Inline className="spread">
        <div className="micro">{t('today.lastWeek')} · {fmtDate(data.week_start, { day: 'numeric', month: 'short' })}–{fmtDate(end, { day: 'numeric', month: 'short' })}</div>
        <Button variant="ghost" size="sm" iconOnly aria-label={t('today.regenerateSummary')} disabled={busy} onClick={async () => {
          setBusy(true)
          try { setData(await api.post<Review>('/api/weekly-review')) } finally { setBusy(false) }
        }}><Icon name="refresh" size="sm" className={busy ? 'spin' : ''} /></Button>
      </Inline>
      <div className="mini-stats mt-2">
        <div><span className="micro">{distanceUnit()}</span><b>{+inputKm(f.km).toFixed(1)}{f.km_plan ? <small> / {+inputKm(f.km_plan).toFixed(1)}</small> : null}</b></div>
        <div><span className="micro">{t('today.sessions')}</span><b>{f.sesiones_plan ? `${f.hechas}/${f.sesiones_plan}` : f.carreras}</b></div>
        <div title={t('today.fitnessBuiltOverLast')}><span className="micro">{t('common.fitness')}</span><b>{f.carga.ctl_cambio == null ? '–' : f.carga.ctl_cambio > 0.5 ? t('today.improving') : f.carga.ctl_cambio < -0.5 ? t('today.dropping') : t('today.stable')}</b></div>
        <div title={t('today.lastSevenDaysCompared', { v: f.carga.acwr ?? '–' })}><span className="micro">{t('common.loadVsUsual')}</span><b>{f.carga.acwr == null ? '–' : f.carga.acwr > 1.3 ? t('today.high') : f.carga.acwr >= 0.8 ? t('common.normal') : t('today.low')}</b></div>
      </div>
      <div className="text-2 mt-3">
        {data.ai ? <Markdown text={data.comment} /> : <p className="m-0 preserve-lines">{data.comment}</p>}
      </div>
      {data.ai && <div className="small muted mt-2"><Icon name="sparkles" size="sm" /> {t('today.aiCoachComment')}</div>}
    </Card>
  )
}

function RaceSoonCard({ r }: { r: Race }) {
  return (
    <Card as="a" className="race-soon text-decoration-none inherit-color" href={raceStrategyHash(r.id)}>
      <Inline className="spread flex-nowrap">
        <div className="min-w-0">
          <div className="micro">{r.days_to_go === 0 ? t('today.raceDay') : r.days_to_go === 1 ? t('today.tomorrow') : t('race.countdown.days', { n: r.days_to_go })}</div>
          <div className="fw-bold lead-text mt-1">{r.name}</div>
          <div className="small muted">{r.strategy_target_s ? `${t('common.goal')} ${fmtTime(r.strategy_target_s)} · ` : ''}{t('today.paceElevationWeatherFuelling')}</div>
        </div>
        <span className="btn btn-primary btn-sm flex-shrink-0">{t('today.strategy')}<Icon name="chevronRight" size="sm" /></span>
      </Inline>
    </Card>
  )
}

function NutritionSummary() {
  const today = useTrainingDay()
  const { data } = useApi<Diary>(`/api/nutrition?day=${today}`)
  if (!data || data.day !== today || !data.entries.length) return null
  const foods = new Map(data.foods.map(f => [f.id, f]))
  const calories = Math.round(total(data.entries, foods, 'calories'))
  const incomplete = data.entries.some(e => foods.get(e.food_id)?.nutrients.calories == null)
  return <Card as="a" className="text-decoration-none inherit-color" href={tabHash('nutrition')}>
    <Inline className="spread"><h2>{t('nutrition.title')}</h2><Icon name="chevronRight" size="sm" /></Inline>
    <div className="small muted num">{t('nutrition.consumed')} · {incomplete && '≥ '}{calories.toLocaleString(locale())} kcal</div>
  </Card>
}

function LatestActivity({ onChange }: { onChange: () => void }) {
  const { data, reload } = useApi<Act[]>('/api/activities?days=30')
  const [open, setOpen] = useState(false)
  const a = data?.find(item => item.sport.includes('run'))
  if (!a) return null
  return <Card><h2>{t('today.latest')}</h2>
    <button className="list-row" onClick={() => setOpen(true)}><div className="grow"><b>{a.name}</b><div className="small muted">{fmtDate(a.date)}</div><ActFacts a={a} /></div><Icon name="chevronRight" /></button>
    {open && <ActivityAnalysisSheet activityId={a.id} title={a.name} linked={a.linked_workout} laps={!!a.analysis || !!a.external_id?.startsWith('garmin:')} onChange={() => { reload(); onChange() }} onClose={() => setOpen(false)} />}
  </Card>
}

import {StrengthSummary} from '../components/StrengthLog'
export default function TodayPage({ plan, reload, go, connected }: { plan: Plan | null | undefined; reload: () => void; go: (t: Tab) => void; connected: boolean }) {
  const today = useTrainingDay()
  const races = useApi<Race[]>('/api/races')
  const [sel, setSel] = useState<string | null>(null)
  const [pick, setPick] = useState<Workout | null>(null)
  const readiness = useApi<ReadinessView>(plan ? '/api/readiness' : null)
  const replan = useApi<ReplanCheck>('/api/replan')
  const weekly = useApi<Review>('/api/weekly-review')
  const refreshWorkout = () => { reload(); readiness.reload(); replan.reload(); weekly.reload() }

  if (plan === undefined) return <Stack><Skeleton h={28} w={240} /><Skeleton h={260} /><Skeleton h={90} /></Stack>

  const all = plan?.weeks.flatMap((w) => w.workouts) ?? []
  const byDate = new Map<string, Workout[]>()
  for (const w of all) byDate.set(w.date, [...(byDate.get(w.date) ?? []), w])
  const started = plan ? today >= plan.start_date : false
  const weekNow = plan?.weeks.find((w) => w.start <= today && today <= w.end)
  const focusWeek = weekNow ?? (plan && !started ? plan.weeks[0] : null)
  const monday = focusWeek?.start ?? addDays(today, -((new Date(today).getUTCDay() + 6) % 7))
  const selDay = sel ?? (focusWeek && !weekNow ? (focusWeek.workouts.find((w) => w.sport === 'running')?.date ?? monday) : today)
  const dayWs = (byDate.get(selDay) ?? []).filter((w) => w.status !== 'skipped')
  const heroW = dayWs.find((w) => w.sport === 'running') ?? dayWs[0] ?? null
  const otherWs = dayWs.filter((w) => w !== heroW)
  const nextW = heroW ? null : all.filter((w) => w.date > selDay && w.sport === 'running' && w.status !== 'skipped' && w.status !== 'done').sort((a, b) => a.date.localeCompare(b.date))[0]
  const nextRace = races.data?.find((r) => r.days_to_go >= 0)
  const status = readiness.data?.readiness.status
  const warning = selDay === today && (status === 'amber' || status === 'red' || readiness.data?.proposal) ? readiness.data?.proposal?.reason || readiness.data?.readiness.reasons[0] || (status && RADVICE[status]) : undefined
  const raceSoon = nextRace && nextRace.days_to_go <= 7
  const week = weekNow && weekNow.index >= 1 && plan ? `${PHASE_LABEL[weekNow.phase] ?? weekNow.phase} · ${t('today.weekLabel', { n: weekNow.index, total: plan.weeks.filter(x => x.index >= 1).length })}${weekNow.is_recovery ? ` · ${t('common.recoveryWeek')}` : ''}` : undefined

  return (
    <Stack>
      <StrengthSummary today={selDay}/>
      <Inline className="spread">
        <div>
          <div className="text-2 fw-semibold">{cap(fmtDate(selDay, { weekday: 'long', day: 'numeric', month: 'long' }))}</div>
        </div>
        {selDay !== today && <Button size="sm" onClick={() => setSel(today)}>{t('today.return')}</Button>}
      </Inline>

      {nextRace && (raceSoon || !plan) && <RaceSoonCard r={nextRace} />}

      {!plan ? (
        <>
          <Card>
            <Empty icon="calendar" title={t('today.noActivePlan')}>{t('today.createPlanGoalAsk')}</Empty>
            <Inline className="justify-content-center">
              <Button variant="primary" onClick={() => go('plan')}>{t('today.createPlan')}</Button>
              <Button onClick={() => go('coach')}>{t('today.talkCoach')}</Button>
            </Inline>
          </Card>
        </>
      ) : (
        <>
          {!started && (
            <Card>
              <Inline className="spread">
                <div>
                  <div className="micro">{t('today.beforePlan')}</div>
                  <div className="fw-semibold mt-1">{t('today.planStartsDays', { name: plan.name, date: fmtDate(plan.start_date, { weekday: 'long', day: 'numeric', month: 'long' }), days: t('common.durationDays', { n: daysBetween(today, plan.start_date) }) })}</div>
                  <div className="small muted">{t('today.untilThenKeepFollowing')}</div>
                </div>
                <Button onClick={() => go('plan')}>{t('today.viewPlan')}<Icon name="chevronRight" size="sm" /></Button>
              </Inline>
            </Card>
          )}
          <div className="today-grid">
            <Stack>
              <Stack>
                <Hero key={heroW?.id ?? selDay} w={heroW} date={selDay} next={nextW} onOpen={setPick} onPushed={reload} onRestored={refreshWorkout} connected={connected} warning={warning} week={week} />
                {otherWs.map((w) => (
                  <Card key={w.id} as="button" className="list-row" onClick={() => setPick(w)}>
                    <Icon name={w.sport === 'strength' ? 'dumbbell' : 'activity'} />
                    <div className="grow"><div className="title">{w.title}</div><div className="meta"><WorkoutMeta w={w} /></div></div>
                    <Icon name="chevronRight" size="sm" />
                  </Card>
                ))}
              </Stack>
              <Card className="agenda">
                <CardHeader>
                  <h2>{weekNow ? t('today.weekLabel2') : t('today.weekOnePlan')}</h2>
                  <a href={tabHash('plan')}>{t('today.viewPlan')} <Icon name="chevronRight" size="sm" /></a>
                </CardHeader>
                {focusWeek && <><Inline className="spread small"><span className="muted num">{+inputKm(focusWeek.done_km).toFixed(1)} / {fmtDistance(focusWeek.planned_km * 1000, 1)}</span><a href={progressHash('load')}>{t('progress.load')} <Icon name="chevronRight" size="sm" /></a></Inline><Meter percent={focusWeek.done_km / (focusWeek.planned_km || 1) * 100} /></>}
                <WeekStrip monday={monday} byDate={byDate} sel={selDay} onSel={d => { setSel(d); window.scrollTo(0, 0) }} />
              </Card>
            </Stack>
            <Stack>
              <ReadinessCard request={readiness} onChanged={reload} />
              {nextRace && !raceSoon && <RaceSoonCard r={nextRace} />}
              <LatestActivity onChange={refreshWorkout} />
              <NutritionSummary />
              <ReplanCard data={replan.data} onChanged={refreshWorkout} />
            </Stack>
          </div>
        </>
      )}
      {!plan && <><LatestActivity onChange={refreshWorkout} /><NutritionSummary /><ReplanCard data={replan.data} onChanged={refreshWorkout} hasPlan={false} /></>}
      <WeeklyReviewCard request={weekly} />
      {pick && <WorkoutDetail w={pick} onClose={() => setPick(null)} onChange={refreshWorkout} />}
    </Stack>
  )
}
