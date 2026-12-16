import { fmtPace } from '../units'
import { paceUnit } from '../units'
import { useEffect, useState } from 'react'
import { CartesianGrid, Legend, Line, LineChart, ReferenceArea, ResponsiveContainer, XAxis, YAxis } from 'recharts'
import ChartTooltip from '../components/ChartTooltip'
import { api, daysBetween, DIST_LABEL, fmtDate, fmtMonth, garminActivityUrl, useApi, VERDICT, type Decision } from '../api'
import { useTrainingDay } from '../trainingDay'
import { Banner, Empty, Icon, Segmented, Skeleton, StatTile } from '../ui'
import { t } from '../i18n'
import { tabHash } from '../routes'

type Section = 'records' | 'pred' | 'load' | 'health'
type PR = { time_s: number; time: string; pace: string; pace_s_km: number; date: string; approx: boolean; name?: string; external_id?: string; source?: string }
type Records = { records: Record<'all' | '1y' | '6m' | '1m', Record<string, PR>>; history_since: string | null; n_activities: number }
type Times = Record<string, { seconds: number; time: string; pace: string; pace_s_km: number }>
type Pred = {
  models: Record<string, { label: string; source?: string; vdot?: number; times: Times }>
  consensus: Times; consensus_vdot: number | null; best_effort_vdot: number | null; current_vdot: number | null
  suggest_vdot: number | null; trend: { month: string; vdot: number }[]; window_days: number
}
type LoadPt = { date: string; load: number; ctl: number; atl: number; tsb: number; acwr: number | null }
type WRow = { date: string; hrv_rmssd?: number; rest_hr?: number; sleep_score?: number }

const PR_KEYS = ['1k', 'mile', '5k', '10k', 'half', 'marathon']
const PRED_KEYS = ['5k', '10k', 'half', 'marathon']
const MODEL_ORDER = ['vdot', 'riegel', 'garmin', 'hr']

function useTokens() {
  const read = () => {
    const cs = getComputedStyle(document.documentElement)
    const g = (n: string) => cs.getPropertyValue(n).trim()
    return { s1: g('--series-1'), s2: g('--series-2'), s3: g('--series-3'), muted: g('--muted'), border: g('--border'), good: g('--good') }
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

function RecordsView() {
  const { data, loading } = useApi<Records>('/api/records')
  const [win, setWin] = useState<'all' | '1y' | '6m' | '1m'>('all')
  const today = useTrainingDay()
  if (loading && !data) return <Skeleton h={320} />
  if (!data) return null
  const rec = data.records[win]
  return (
    <div className="card">
      <div className="card-head" style={{ flexWrap: 'wrap' }}>
        <Segmented label={t('common.period')} value={win} onChange={setWin} options={[['all', t('progress.allTime')], ['1y', t('common.twelveMonths')], ['6m', t('progress.sixMonths')], ['1m', t('progress.thirtyDays')]]} />
        {data.history_since && (
          <span className="small muted">
            {t('progress.historySinceActivities', { date: fmtDate(data.history_since, { day: 'numeric', month: 'short', year: 'numeric' }), n: data.n_activities })} ·{' '}
            <a href={tabHash('settings')} onClick={() => setTimeout(() => document.getElementById('importar')?.scrollIntoView({ behavior: 'smooth' }), 300)}>{t('progress.importEarlierYears')}</a>
          </span>
        )}
      </div>
      <div className="list">
        {PR_KEYS.map((k) => {
          const r = rec[k]
          const url = garminActivityUrl(r?.external_id)
          return (
            <div key={k} className="list-row">
              <div style={{ width: 92, fontWeight: 700 }}>{DIST_LABEL[k]}</div>
              {r ? (
                <>
                  <div className="grow">
                    <div className="big-time">{r.time}</div>
                    <div className="meta num">{fmtPace(r.pace_s_km)} {paceUnit()} · {fmtDate(r.date, { day: 'numeric', month: 'short', year: 'numeric' })}{r.approx ? ` · ${t('progress.approx')}` : ''}</div>
                  </div>
                  <div className="right row" style={{ flexWrap: 'nowrap' }}>
                    {daysBetween(r.date, today) <= 30 && <span className="chip chip-accent">{t('progress.new')}</span>}
                    {url && <a className="btn btn-ghost btn-icon" href={url} target="_blank" rel="noreferrer" aria-label={t('progress.viewActivityGarmin', { dist: DIST_LABEL[k] })}><Icon name="external" size={18} /></a>}
                  </div>
                </>
              ) : <div className="grow muted">{t('progress.noRecord')}</div>}
            </div>
          )
        })}
      </div>
      <p className="small muted" style={{ marginTop: 12, marginBottom: 0 }}>
        {t('progress.bestEffortsWithinAny')}
      </p>
    </div>
  )
}

function PredictionsView({ goal }: { goal?: string }) {
  const distances = goal && PRED_KEYS.includes(goal) ? [goal, ...PRED_KEYS.filter(k => k !== goal)] : PRED_KEYS
  const { data, loading, reload } = useApi<Pred>('/api/predictions')
  const [msg, setMsg] = useState<string | null>(null)
  const c = useTokens()
  if (loading && !data) return <Skeleton h={320} />
  if (!data) return null
  const models = MODEL_ORDER.filter((m) => data.models[m])
  if (!models.length) return <>
    <div className="card"><Empty icon="trophy" title={t('progress.noDataPredict')}>{t('progress.syncActivitiesEffortsLeast')}</Empty></div>
    <PaceInsightsCard onApplied={reload} />
  </>
  return (
    <div className="stack">
      {data.suggest_vdot && (
        <Banner tone="info">
          {t('progress.recentEffortsPointVdot')} <b>{data.suggest_vdot}</b> {t('progress.planUses')} <b>{data.current_vdot}</b>.{' '}
          <button className="btn btn-sm" style={{ marginLeft: 8 }} onClick={async () => {
            const r = await api.post<{ vdot: number; workouts_updated: number; garmin_updated: number }>('/api/athlete/recalibrate', { vdot: data.suggest_vdot, source: 'race_estimate' })
            setMsg(t('progress.vdotWorkoutsRePaced', {
              vdot: r.vdot,
              workouts: t('settings.workoutsRePaced', { n: r.workouts_updated }),
              garmin: t('settings.updatedGarmin', { n: r.garmin_updated }),
            }))
            reload()
          }}>{t('progress.recalibratePaces')}</button>
        </Banner>
      )}
      {msg && <Banner tone="ok">{msg}</Banner>}
      <div className="card">
        <div className="card-head"><span className="micro">{t('progress.racePrediction')}</span>{data.consensus_vdot && <span className="chip num">{t('progress.consensusVdot')} {data.consensus_vdot}</span>}</div>
        <div className="only-mobile list">
          {distances.map((k) => (
            <div key={k} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
              <div className="row spread">
                <b>{DIST_LABEL[k]}</b>
                <span><b className="big-time">{data.consensus[k]?.time ?? '–'}</b> <span className="small muted">{fmtPace(data.consensus[k]?.pace_s_km)}{paceUnit()}</span></span>
              </div>
              <details className="small num"><summary>{t('readiness.details')}</summary>{models.map(m => <div key={m} className="row spread"><span>{data.models[m].label}</span><b>{data.models[m].times[k]?.time ?? '–'}</b></div>)}</details>
            </div>
          ))}
        </div>
        <div className="table-wrap only-desktop">
          <table>
            <thead><tr><th>{t('common.distance')}</th><th className="n">{t('progress.consensus')}</th>{models.map((m) => <th key={m} className="n">{data.models[m].label}</th>)}</tr></thead>
            <tbody>
              {distances.map((k) => (
                <tr key={k}>
                  <td style={{ fontWeight: 600 }}>{DIST_LABEL[k]}</td>
                  <td className="n"><b className="big-time" style={{ fontSize: 17 }}>{data.consensus[k]?.time ?? '–'}</b><div className="small muted">{fmtPace(data.consensus[k]?.pace_s_km)}{paceUnit()}</div></td>
                  {models.map((m) => <td key={m} className="n num">{data.models[m].times[k]?.time ?? '–'}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="small muted" style={{ margin: '12px 0 0', paddingLeft: 18 }}>
          {models.map((m) => <li key={m}><b>{data.models[m].label}</b>{data.models[m].vdot ? ` (VDOT ${data.models[m].vdot})` : ''}: {data.models[m].source}</li>)}
          <li>{t('progress.consensusMedianModelsVdot', { days: t('common.durationDays', { n: data.window_days }) })}</li>
        </ul>
      </div>
      <PaceInsightsCard onApplied={reload} />
      {data.trend.length > 1 && (
        <div className="card">
          <div className="card-head"><span className="micro">{t('progress.fitnessTrendVdotMonth')}</span></div>
          <ResponsiveContainer width="100%" height={180}>
            <LineChart data={data.trend} margin={{ top: 8, right: 8, left: -20, bottom: 0 }}>
              <CartesianGrid stroke={c.border} vertical={false} />
              <XAxis dataKey="month" tickFormatter={(m: string) => fmtMonth(m)} stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} />
              <YAxis stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} domain={['dataMin - 1', 'dataMax + 1']} />
              <ChartTooltip labelFormatter={(m) => fmtMonth(String(m))} />
              <Line dataKey="vdot" name="VDOT" stroke={c.s1} strokeWidth={2} dot={{ r: 4 }} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  )
}

function LoadView() {
  const { data, loading } = useApi<{ series: LoadPt[] }>('/api/load?days=120')
  const est = useApi<{ vdot: number; n_runs: number } | null>('/api/fitness-estimate')
  const c = useTokens()
  if (loading && !data) return <Skeleton h={320} />
  const all = data?.series ?? []
  const first = all.findIndex((p) => p.load > 0)
  const series = first >= 0 ? all.slice(Math.max(0, first - 3)) : []
  const last = series[series.length - 1]
  const acwr = last?.acwr
  return (
    <div className="stack">
      {last && (
        <Banner tone={acwr && acwr > 1.5 ? 'bad' : acwr && acwr > 1.3 ? 'warn' : last.tsb < -20 ? 'warn' : 'info'}>
          {acwr && acwr > 1.3 ? t('progress.haveTrainedMuchMore')
            : last.tsb < -20 ? t('progress.carryingQuiteBitFatigue')
              : last.tsb > 5 ? t('progress.freshGoodRaceTest')
                : t('progress.loadUnderControlBuilding')}
        </Banner>
      )}
      <div className="grid stats">
        <StatTile label={t('common.fitness')} value={last ? Math.round(last.ctl) : '–'} sub={t('progress.trainingLastSixWeeks')} />
        <StatTile label={t('progress.fatigue')} value={last ? Math.round(last.atl) : '–'} sub={t('progress.trainingLastSevenDays')} />
        <StatTile label={t('progress.freshness')} value={last ? Math.round(last.tsb) : '–'} sub={t('progress.fitnessFatigueBetweenTen')} />
        <StatTile label={t('common.loadVsUsual')} value={acwr ?? '–'} tone={acwr && acwr > 1.5 ? 'bad' : acwr && acwr > 1.3 ? 'warn' : ''} sub={t('progress.lastWeekLastFour')} />
        <StatTile label={t('progress.levelHr')} value={est.data?.vdot ?? '–'} sub={est.data ? t('progress.vdotEstimatedRunsRough', { n: est.data.n_runs }) : t('progress.needsMaxRestingHr')} />
      </div>
      <div className="card">
        <div className="card-head"><span className="micro">{t('progress.fitnessFatigueFreshness')}</span></div>
        {series.length === 0 ? <Empty icon="activity" title={t('progress.noLoadYet')}>{t('progress.syncGarmin')}</Empty> : (
          <ResponsiveContainer width="100%" height={260}>
            <LineChart data={series} margin={{ top: 8, right: 8, left: -20, bottom: 0 }}>
              <CartesianGrid stroke={c.border} vertical={false} />
              <XAxis dataKey="date" tickFormatter={(d: string) => fmtDate(d, { day: 'numeric', month: 'short' })} stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} minTickGap={30} />
              <YAxis stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} />
              <ReferenceArea y1={-10} y2={5} fill={c.good} fillOpacity={0.08} />
              <ChartTooltip labelFormatter={(d) => fmtDate(String(d), { day: 'numeric', month: 'short', year: 'numeric' })} />
              <Legend />
              <Line dataKey="ctl" name={t('common.fitness')} stroke={c.s2} strokeWidth={2} dot={false} />
              <Line dataKey="atl" name={t('progress.fatigue')} stroke={c.s1} strokeWidth={2} dot={false} />
              <Line dataKey="tsb" name={t('progress.freshness')} stroke={c.s3} strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  )
}

function HealthView() {
  const { data, loading } = useApi<{ rows: WRow[]; readiness: { swc_low: number | null; swc_high: number | null } }>('/api/wellness?days=60')
  const c = useTokens()
  if (loading && !data) return <Skeleton h={320} />
  const rows = data?.rows ?? []
  return (
    <div className="stack">
      <div className="card">
        <div className="card-head"><span className="micro">{t('progress.overnightHrvRmssd')}</span></div>
        <p className="small muted">{t('progress.bandNormalRange60')}</p>
        {!rows.some((r) => r.hrv_rmssd) ? <Empty icon="heart" title={t('progress.noHrvYet')}>{t('progress.garminZeppMeasurementChest')}</Empty> : (
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={rows} margin={{ top: 8, right: 8, left: -20, bottom: 0 }}>
              <CartesianGrid stroke={c.border} vertical={false} />
              <XAxis dataKey="date" tickFormatter={(d: string) => fmtDate(d, { day: 'numeric', month: 'short' })} stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} minTickGap={30} />
              <YAxis stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} domain={['auto', 'auto']} unit=" ms" width={64} />
              <ChartTooltip labelFormatter={(d) => fmtDate(String(d), { day: 'numeric', month: 'short', year: 'numeric' })} />
              {data?.readiness.swc_low && data.readiness.swc_high && <ReferenceArea y1={data.readiness.swc_low} y2={data.readiness.swc_high} fill={c.good} fillOpacity={0.14} />}
              <Line dataKey="hrv_rmssd" name="HRV" unit=" ms" stroke={c.s2} strokeWidth={2} dot={{ r: 3 }} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
      <div className="card">
        <div className="card-head"><span className="micro">{t('progress.sleepRestingHr')}</span></div>
        {!rows.some((r) => r.sleep_score || r.rest_hr) ? <Empty icon="moon" title={t('progress.noData')} /> : (
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={rows} margin={{ top: 8, right: 8, left: -20, bottom: 0 }}>
              <CartesianGrid stroke={c.border} vertical={false} />
              <XAxis dataKey="date" tickFormatter={(d: string) => fmtDate(d, { day: 'numeric', month: 'short' })} stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} minTickGap={30} />
              <YAxis stroke={c.muted} fontSize={12} tickLine={false} axisLine={false} domain={['auto', 'auto']} />
              <ChartTooltip labelFormatter={(d) => fmtDate(String(d), { day: 'numeric', month: 'short', year: 'numeric' })} />
              <Legend />
              <Line dataKey="sleep_score" name={t('progress.sleep0100')} stroke={c.s2} strokeWidth={2} dot={{ r: 3 }} />
              <Line dataKey="rest_hr" name={t('progress.restingHrBpm')} stroke={c.s1} strokeWidth={2} dot={{ r: 3 }} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  )
}

type PaceEvidence = { id: number; date: string; verdict: string; name?: string }
type PaceProposal = { from: number; to: number; reason: string; token: string; evidence: PaceEvidence[] }
type PaceRecord = { date: string; from: number; to: number; reason: string; revision?: number; workouts_updated?: number; evidence?: PaceEvidence[] }
type PaceRestore = Decision & { workouts?: { id: number; date: string; title: string }[]; vdot?: number }
type Insights = { pending: PaceProposal | null; log: PaceRecord[]; sessions: PaceEvidence[]; auto: boolean; decision: Decision; undo_revision: number | null }

function PaceRuns({ runs }: { runs: PaceEvidence[] }) {
  return <div className="row">{runs.map((run) => <span key={run.id} className={`chip ${VERDICT[run.verdict]?.[1] ?? ''}`}>
    {run.name ? `${run.name} · ` : ''}{fmtDate(run.date)} · {VERDICT[run.verdict]?.[0] ?? run.verdict}
  </span>)}</div>
}

function paceDecisionText(reason: string) {
  if (reason === 'activity_coverage_missing') return t('progress.paceDecision.activityCoverageMissing')
  if (reason === 'pace_laps_incomplete') return t('progress.paceDecision.lapsIncomplete')
  return t('progress.paceDecision.proposalStale')
}

function PaceInsightsCard({ onApplied }: { onApplied: () => void }) {
  const { data, reload } = useApi<Insights>('/api/pace-insights')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  const [preview, setPreview] = useState<PaceRestore | null>(null)
  if (!data) return null
  const pending = data.pending
  const undoPath = `/api/pace-insights/${data.undo_revision}/undo`
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setNote(null)
    try { await action() } catch (e) { setNote({ tone: 'bad', text: (e as Error).message }) }
    finally { setBusy(false) }
  }
  return (
    <div className="card">
      <div className="card-head"><span className="micro">{t('progress.automaticPacesPostRun')}</span><span className={`chip ${data.auto ? 'chip-good' : ''}`}>{data.auto ? t('progress.automatic') : t('common.manual')}</span></div>
      <p className="small text-2">{t('progress.eachQualitySessionCompared')}</p>
      {data.sessions.length > 0 ? (
        <PaceRuns runs={data.sessions} />
      ) : <p className="small muted">{t('progress.noOpenrunQualitySessions')}</p>}
      {data.decision.status === 'deferred' && <p className="small muted">{paceDecisionText(data.decision.reason)}</p>}
      {pending && (
        <Banner tone="info">
          {t('progress.proposal')}: VDOT {pending.from} → <b>{pending.to}</b> ({pending.reason}).
          <PaceRuns runs={pending.evidence} />
          <button className="btn btn-sm" disabled={busy} onClick={() => run(async () => {
            const result = await api.post<Insights>('/api/pace-insights/apply', { token: pending.token })
            reload()
            if (result.decision.status === 'applied') {
              onApplied()
              setNote({ tone: 'ok', text: t('progress.paceApplied') })
            } else setNote({ tone: 'bad', text: paceDecisionText(result.decision.reason) })
          })}>{t('common.apply')}</button>
        </Banner>
      )}
      {data.log.length > 0 && (
        <ul className="small text-2" style={{ margin: '8px 0 0', paddingLeft: 18 }}>
          {data.log.slice().reverse().map((x) => <li key={x.revision ?? x.date + x.to}>{fmtDate(x.date, { day: 'numeric', month: 'short' })}: VDOT {x.from} → {x.to} · {paceHistoryReason(x)}
            {!!x.evidence?.length && <details><summary>{t('progress.paceSupportingRuns')}</summary><PaceRuns runs={x.evidence} /></details>}
          </li>)}
        </ul>
      )}
      {data.undo_revision != null && !preview && <button className="btn btn-sm" disabled={busy} onClick={() => run(async () => {
        const result = await api.get<PaceRestore>(undoPath)
        if (result.status === 'proposed') setPreview(result)
        else setNote({ tone: 'bad', text: t('progress.paceDecision.restoreConflict') })
      })}>{t('progress.pacePreviewRestore')}</button>}
      {preview && <div className="stack">
        <p className="small">{t('progress.paceRestoreTo', { vdot: preview.vdot ?? '–' })}</p>
        <ul className="small">{preview.workouts?.map((w) => <li key={w.id}>{fmtDate(w.date)} · {w.title}</li>)}</ul>
        <div className="row">
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => run(async () => {
            const result = await api.post<PaceRestore>(undoPath)
            setPreview(null)
            reload()
            if (result.status === 'applied') onApplied()
            setNote(result.status === 'applied' ? { tone: 'ok', text: t('progress.paceRestored') } : { tone: 'bad', text: t('progress.paceDecision.restoreConflict') })
          })}>{t('progress.paceConfirmRestore')}</button>
          <button className="btn btn-sm" disabled={busy} onClick={() => setPreview(null)}>{t('common.cancel')}</button>
        </div>
      </div>}
      {note && <Banner tone={note.tone}>{note.text}</Banner>}
    </div>
  )
}

function paceHistoryReason(change: Insights['log'][number]) {
  if (change.reason === 'pace_insight') return t('progress.paceEvidenceApplied', { n: change.workouts_updated ?? 0 })
  if (change.reason === 'undo') return t('progress.paceRestored')
  if (change.reason === 'return_from_break') return t('progress.paceReturnFromBreak')
  if (change.reason === 'race_estimate') return t('progress.bestEffortsNinetyD')
  if (change.reason === 'plan setup') return t('progress.pacePlanSetup')
  if (change.reason === 'manual' || change.reason === 'profile') return t('common.manual')
  return change.reason // Historical records may contain a custom description.
}

export default function ProgressPage({ goal }: { goal?: string }) {
  const [sec, setSec] = useState<Section>(() => {
    try { const v = localStorage.getItem('progress-sec') as Section; return ['records', 'pred', 'load', 'health'].includes(v) ? v : 'records' } catch { return 'records' }
  })
  useEffect(() => { try { localStorage.setItem('progress-sec', sec) } catch { /* private mode */ } }, [sec])
  return (
    <div className="stack progress-page">
      <Segmented label={t('progress.section')} value={sec} onChange={setSec}
        options={[['records', t('progress.records')], ['pred', t('progress.predictions')], ['load', t('progress.load')], ['health', t('progress.health')]]} />
      {sec === 'records' && <RecordsView />}
      {sec === 'pred' && <PredictionsView goal={goal} />}
      {sec === 'load' && <LoadView />}
      {sec === 'health' && <HealthView />}
    </div>
  )
}
