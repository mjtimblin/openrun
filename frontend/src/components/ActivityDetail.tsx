import { fmtDistanceValue, fmtSmallLength, unitSystem, distanceUnit, paceUnit, elevationUnit, distanceValue, distanceMeters, elevationValue, fmtDistance, fmtElevation } from '../units'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Area, AreaChart, Line, LineChart, ResponsiveContainer, XAxis, YAxis, type TooltipContentProps, type TooltipValueType } from 'recharts'
import ChartTooltip from './ChartTooltip'
import { api, fmtPace, fmtTime, type SelfEvaluation } from '../api'
import { Banner, Icon, Skeleton } from '../ui'
import { t } from '../i18n'
import type { Mark } from './RouteMap'

const RouteMap = lazy(() => import('./RouteMap'))

type Streams = Partial<Record<'t' | 'd' | 'hr' | 'speed' | 'gap' | 'ele' | 'cad' | 'power' | 'stride' | 'gct' | 'vo', (number | null)[]>>
type Split = { km: number; segment: number; distance_m: number; time_s: number; pace_s: number | null; hr: number | null; cad: number | null; gain_m: number }
export type Detail = {
  activity: { id: number; name?: string; date?: string; start_time?: string; distance_m?: number; duration_s?: number; avg_hr?: number; max_hr?: number; elevation_gain?: number; avg_cadence?: number; self_evaluation?: SelfEvaluation }
  has_streams: boolean; streams: Streams; coords: [number, number][]; splits: Split[]; segments: Split[]
  dynamics: { cadence: number | null; stride_cm: number | null; gct_ms: number | null; vertical_osc_cm: number | null; power_w: number | null }
  streams_unavailable?: boolean; can_refresh_feedback?: boolean; feedback_refresh_failed?: boolean
}

export function ActivityFeedback({ evaluation }: { evaluation?: SelfEvaluation }) {
  const parts: string[] = []
  if (evaluation?.rpe != null) parts.push(t('activity.feedback.effort', { rpe: evaluation.rpe }))
  if (evaluation?.feeling) {
    const labels = { very_weak: t('activity.feedback.veryWeak'), weak: t('activity.feedback.weak'),
      normal: t('activity.feedback.normal'), strong: t('activity.feedback.strong'), very_strong: t('activity.feedback.veryStrong') }
    parts.push(t('activity.feedback.feeling', { feeling: labels[evaluation.feeling] }))
  }
  if (!parts.length) return null
  return <div className="small text-2">{parts.join(' · ')} · Garmin</div>
}

function tokens() {
  const cs = getComputedStyle(document.documentElement)
  const g = (k: string) => cs.getPropertyValue(k).trim()
  return { accent: g('--accent'), muted: g('--muted'), hr: g('--z5'), ele: g('--z0') }
}

// start and finish within ~150 m: one marker
const loop = (c: [number, number][]) => Math.hypot(c[0][0] - c[c.length - 1][0], (c[0][1] - c[c.length - 1][1]) * Math.cos(c[0][0] * Math.PI / 180)) < 0.00135

// rolling mean to tame GPS pace noise
function smooth(v: (number | null)[], w = 5) {
  return v.map((_, i) => {
    const win = v.slice(Math.max(0, i - w), i + w + 1).filter((x): x is number => x != null && x > 0)
    return win.length ? win.reduce((a, b) => a + b, 0) / win.length : null
  })
}

// total descent from the altitude stream, ignoring sub-metre GPS/baro jitter
function descent(ele?: (number | null)[]) {
  let down = 0, ref: number | null = null
  for (const e of ele ?? []) {
    if (e == null) continue
    if (ref == null) { ref = e; continue }
    if (e < ref - 1) { down += ref - e; ref = e } else if (e > ref + 1) ref = e
  }
  return Math.round(down)
}

function Summary({ d }: { d: Detail }) {
  const a = d.activity
  const pace = a.distance_m && a.duration_s ? a.duration_s / (a.distance_m / 1000) : null
  const down = d.streams.ele ? descent(d.streams.ele) : 0
  const cells: [string, React.ReactNode][] = [
    [t('common.distance'), a.distance_m ? <>{fmtDistance(a.distance_m, 2)}</> : '–'],
    [t('common.time'), fmtTime(a.duration_s)],
    [t('activity.detail.avgPace'), pace ? <>{fmtPace(pace)} <small>{paceUnit()}</small></> : '–'],
    [t('common.elevationGain'), a.elevation_gain != null || down ? <>↑{fmtElevation(a.elevation_gain ?? 0)}{down ? <small> ↓{fmtElevation(down)}</small> : null}</> : '–'],
    [t('activity.detail.avgHr'), a.avg_hr ? <>{Math.round(a.avg_hr)}{a.max_hr ? <small> / {Math.round(a.max_hr)} {t('activity.detail.max')}</small> : null}</> : '–'],
    [t('activity.detail.cadence'), a.avg_cadence ? <>{Math.round(a.avg_cadence)} <small>{t('activity.detail.spm')}</small></> : '–'],
  ]
  return (
    <div className="mini-stats mini-stats-3">
      {cells.map(([k, v]) => <div key={k}><span className="micro">{k}</span><b>{v}</b></div>)}
    </div>
  )
}

export default function ActivityDetail({ activityId }: { activityId: number }) {
  const [d, setD] = useState<Detail | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const [activeChart, setActiveChart] = useState<string | null>(null)
  const c = useMemo(() => tokens(), [])
  // Keep map inputs stable while chart hover updates the highlighted point.
  const marks = useMemo<Mark[]>(() => {
    if (!d || d.coords.length < 2) return []
    return loop(d.coords) ? [{ at: d.coords[0], label: t('activity.detail.startFinish'), kind: 'start' }]
      : [{ at: d.coords[0], label: t('common.startPoint'), kind: 'start' }, { at: d.coords[d.coords.length - 1], label: t('common.finish'), kind: 'finish' }]
  }, [d])
  useEffect(() => {
    api.get<Detail>(`/api/activities/${activityId}/detail`).then(setD).catch((e) => setErr((e as Error).message))
  }, [activityId])
  const refreshFeedback = async () => {
    setRefreshing(true)
    setRefreshFailed(false)
    try {
      const updated = await api.get<Detail>(`/api/activities/${activityId}/detail?refresh_feedback=true`)
      setD(updated)
      setRefreshFailed(!!updated.feedback_refresh_failed)
    } catch {
      setRefreshFailed(true)
    } finally {
      setRefreshing(false)
    }
  }
  const rows = useMemo(() => {
    if (!d?.streams.d) return []
    const s = d.streams
    const sp = smooth(s.speed ?? [], 6)
    return (s.d ?? []).map((dist, i) => ({
      i, km: dist != null ? distanceValue(dist) : null,
      pace: sp[i] && sp[i]! > 1.2 ? Math.min(1000 / sp[i]!, 600) : null,
      hr: s.hr?.[i] || null, ele: s.ele?.[i] ?? null,
    })).filter((r) => r.km != null)
  }, [d])

  if (err) return <Banner tone="bad">{err}</Banner>
  if (!d) return <div className="stack"><Skeleton h={220} /><Skeleton h={120} /></div>
  const summary = <>
    <Summary d={d} />
    {(d.activity.self_evaluation || d.can_refresh_feedback) && <div className="row">
      <ActivityFeedback evaluation={d.activity.self_evaluation} />
      {d.can_refresh_feedback && <button className="btn btn-ghost btn-sm" disabled={refreshing} onClick={refreshFeedback}>
        <Icon name="refresh" size={16} />{t('activity.feedback.refresh')}
      </button>}
    </div>}
    {refreshFailed && <Banner tone="bad">{t('activity.feedback.refreshFailed')}</Banner>}
  </>
  if (!d.has_streams) return <div className="stack">{summary}<Banner tone="info">
    {d.streams_unavailable ? t('activity.detail.streamsUnavailable') : t('activity.detail.activityHasNoDetailed')}
  </Banner></div>

  const n = Math.max(1, rows.length - 1)
  const point = rows[hover ?? selected ?? -1]
  const coordIdx = point && d.coords.length ? Math.round((point.i / Math.max(1, (d.streams.d?.length ?? n + 1) - 1)) * (d.coords.length - 1)) : null
  const selectSplit = (split: Split) => {
    const end = Math.min(split.segment, rows[n]?.km ?? split.segment)
    const after = rows.findIndex(row => row.km != null && row.km > end)
    setSelected(after < 0 ? rows.length - 1 : Math.max(0, after - 1))
  }
  const onMove = (e: { activeTooltipIndex?: string | number | null }) => setHover(e.activeTooltipIndex == null ? null : Number(e.activeTooltipIndex))
  const dy = d.dynamics
  const paces = d.segments.map((x) => x.pace_s ?? 0).filter(Boolean)
  const best = paces.length ? Math.min(...paces) : 0
  const common = { syncId: `act-${activityId}`, margin: { top: 6, right: 8, left: 0, bottom: 0 }, onMouseMove: onMove, onTouchMove: onMove, onClick: onMove, onMouseLeave: () => setHover(null) }
  const selectChart = (key: string) => ({
    onPointerEnter: () => setActiveChart(key),
    onTouchStartCapture: () => setActiveChart(key),
    onFocusCapture: () => setActiveChart(key),
  })
  const renderPoint = (row?: typeof rows[number]) => {
    if (!row || row.km == null) return null
    return <>
      <b>{fmtDistanceValue(row.km)} {distanceUnit()}</b>
      {row.ele != null && <div>{t('common.elevation')}: {fmtElevation(row.ele)}</div>}
      {row.pace != null && <div>{t('common.pace')}: {fmtPace(row.pace)}{paceUnit()}</div>}
      {row.hr != null && <div>{t('common.hr')}: {row.hr} {t('common.bpm')}</div>}
    </>
  }
  const renderTip = ({ payload }: TooltipContentProps<TooltipValueType, string | number>) => renderPoint(payload[0]?.payload)
  const xAxis = <XAxis dataKey="km" type="number" domain={[0, 'dataMax']} stroke={c.muted} fontSize={11} tickLine={false} axisLine={false} unit={` ${distanceUnit()}`} tickFormatter={(v) => fmtDistanceValue(Number(v))} tickCount={6} />

  return (
    <div className="stack">
      {summary}
      {d.coords.length < 2 && <p className="small muted">{t('activity.detail.noRoute')}</p>}
      {!d.streams.hr?.some(Boolean) && <p className="small muted">{t('activity.detail.noHeart')}</p>}
      {rows.length > 1 && <div className="activity-cursor">
        <input type="range" min={0} max={n} value={hover ?? selected ?? 0} aria-label={t('common.distance')} onChange={e => setSelected(+e.target.value)} />
        <div className="row small num">{renderPoint(point ?? rows[0])}</div>
      </div>}
      {d.coords.length > 1 && (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          <Suspense fallback={<Skeleton h={240} />}>
            <RouteMap coords={d.coords} height={240} highlight={coordIdx} marks={marks} />
          </Suspense>
        </div>
      )}
      {d.streams.ele && (
        <div {...selectChart('ele')}>
          <div className="micro">{t('activity.detail.elevationProfile')}{d.activity.elevation_gain ? ` · ↑${fmtElevation(d.activity.elevation_gain)}` : ''}</div>
          <ResponsiveContainer width="100%" height={90}>
            <AreaChart data={rows} {...common}>
              {xAxis}
              <YAxis stroke={c.muted} fontSize={11} tickLine={false} axisLine={false} width={44} domain={['dataMin - 5', 'dataMax + 5']} tickFormatter={(v) => `${Math.round(elevationValue(v))}`} />
              <ChartTooltip show={activeChart === 'ele'} content={renderTip} />
              <Area dataKey="ele" stroke={c.ele} fill={c.ele} fillOpacity={0.2} strokeWidth={1.5} isAnimationActive={false} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
      <div {...selectChart('pace')}>
        <div className="micro">{t('common.pace')}</div>
        <ResponsiveContainer width="100%" height={120}>
          <LineChart data={rows} {...common}>
            {xAxis}
            <YAxis stroke={c.muted} fontSize={11} tickLine={false} axisLine={false} width={44} reversed domain={['dataMin - 10', 'dataMax + 10']} tickFormatter={(v) => fmtPace(v)} />
            <ChartTooltip show={activeChart === 'pace'} content={renderTip} />
            <Line dataKey="pace" stroke={c.accent} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
          </LineChart>
        </ResponsiveContainer>
      </div>
      {d.streams.hr?.some(Boolean) && (
        <div {...selectChart('hr')}>
          <div className="micro">{t('activity.detail.heartRate')}</div>
          <ResponsiveContainer width="100%" height={110}>
            <LineChart data={rows} {...common}>
              {xAxis}
              <YAxis stroke={c.muted} fontSize={11} tickLine={false} axisLine={false} width={44} domain={['dataMin - 5', 'dataMax + 5']} />
              <ChartTooltip show={activeChart === 'hr'} content={renderTip} />
              <Line dataKey="hr" stroke={c.hr} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
      {d.segments.length > 0 && (
        <div className="table-wrap" tabIndex={0} role="region" aria-label={t('activity.detail.activitySplits')}>
          <table>
            <caption className="micro">{t('activity.detail.activitySplits')}</caption>
            <thead><tr><th>{distanceUnit()}</th><th className="n">{t('common.pace')}</th><th></th><th className="n">{t('common.hr')}</th><th className="n">{t('activity.detail.cad')}</th><th className="n">{t('activity.detail.climb')}</th></tr></thead>
            <tbody>
              {d.segments.map((x) => (
                <tr key={x.segment}>
                  <td className="num"><button className="btn btn-ghost" disabled={!rows.length} onClick={() => selectSplit(x)} aria-pressed={point?.km != null && Math.ceil(point.km) === x.segment}>{x.distance_m < distanceMeters(1) - 1 ? fmtDistance(x.distance_m) : x.segment}</button></td>
                  <td className="n">{fmtPace(x.pace_s)}</td>
                  <td style={{ width: '35%', minWidth: 28 }}><div className="progress"><span style={{ width: `${x.pace_s && best ? Math.max(8, 100 - (x.pace_s - best) * 1.5) : 0}%` }} /></div></td>
                  <td className="n">{x.hr ?? ''}</td>
                  <td className="n">{x.cad ?? '–'}</td>
                  <td className="n">{x.gain_m ? `+${fmtElevation(x.gain_m)}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(dy.stride_cm || dy.gct_ms || dy.vertical_osc_cm || dy.power_w) && (<div>
        <div className="micro" style={{ marginBottom: 6 }}>{t('activity.detail.runningForm')}</div>
      <div className="mini-stats">
                {dy.stride_cm && <div><span className="micro">{t('activity.detail.stride')}</span><b>{unitSystem() === 'imperial' ? (dy.stride_cm / 30.48).toFixed(2) : (dy.stride_cm / 100).toFixed(2)} <small>{elevationUnit()}</small></b></div>}
        {dy.gct_ms && <div><span className="micro">{t('activity.detail.groundContact')}</span><b>{Math.round(dy.gct_ms)} <small>ms</small></b></div>}
        {dy.vertical_osc_cm && <div><span className="micro">{t('activity.detail.vertOscillation')}</span><b>{fmtSmallLength(dy.vertical_osc_cm)}</b></div>}
        {dy.power_w && <div><span className="micro">{t('activity.detail.power')}</span><b>{Math.round(dy.power_w)} <small>W</small></b></div>}
      </div>
      </div>)}
      <p className="small muted" style={{ margin: 0 }}>
        <Icon name="activity" size={13} /> {fmtTime(d.activity.duration_s)} · {t('activity.detail.mapOpenstreetmap')}
      </p>
    </div>
  )
}
