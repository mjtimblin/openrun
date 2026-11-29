import { fmtDistance, fmtPaceRange, paceUnit } from '../units'
import { useEffect, useState } from 'react'
import { api, fmtPace, VERDICT, ZONE_LABEL, zoneLevel, zoneVar, type Analysis, type LapRow } from '../api'
import { Banner, Icon, Segmented, Sheet, Skeleton } from '../ui'
import ActivityDetail from './ActivityDetail'
import { t } from '../i18n'

const LAP_TYPE: Record<string, string> = { WARMUP: t('Warm-up'), ACTIVE: t('Work'), REST: t('Recov.'), RECOVERY: t('Recov.'), COOLDOWN: t('Cool-down'), INTERVAL: t('Work') }

function StatusChip({ r }: { r: LapRow }) {
  if (!r.status) return r.compliance != null ? <span className="small muted num">{r.compliance}%</span> : null
  const [label, cls] = r.status === 'ok' ? ['OK', 'chip-good'] : r.status === 'fast' ? [`+${r.dev_pct}%`, 'chip-accent'] : [`${r.dev_pct}%`, 'chip-warn']
  return <span className={`chip ${cls}`} title={r.status === 'ok' ? t('In range') : r.status === 'fast' ? t('Faster than target') : t('Slower than target')}>{label}</span>
}

export function AnalysisSummary({ a }: { a: Analysis }) {
  const v = a.verdict ? VERDICT[a.verdict] : null
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row">
        {v && <span className={`chip ${v[1]}`}>{v[0]}</span>}
        {a.on_target_pct != null && <span className="chip num">{t('{pct}% of reps in range', { pct: a.on_target_pct })}</span>}
        {a.avg_dev_pct != null && <span className="chip num">{t('{pct}% vs target', { pct: `${a.avg_dev_pct > 0 ? '+' : ''}${a.avg_dev_pct}` })}</span>}
        {a.work_hr && <span className="chip num"><Icon name="heart" size={13} />{t('{bpm} bpm in reps', { bpm: a.work_hr })}</span>}
      </div>
      {a.notes.map((n) => <div key={n} className="small text-2">{n}</div>)}
    </div>
  )
}

export function LapsTable({ laps }: { laps: LapRow[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th className="hide-sm">#</th><th>{t('Type')}</th><th className="n">{t('Dist.')}</th><th className="n">{t('Pace')} ({paceUnit()})</th><th className="n hide-sm">{t('Target')}</th><th className="n">{t('HR')}</th><th></th></tr></thead>
        <tbody>
          {laps.filter((l) => l.distance_m >= 50).map((l) => (
            <tr key={l.i}>
              <td className="num hide-sm">{l.i}</td>
              <td><span className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
                {l.zone && <span className="zbar" style={{ ['--zc' as string]: zoneVar(zoneLevel(l.zone)) }} title={ZONE_LABEL[l.zone]} />}
                {LAP_TYPE[l.type] ?? l.type}
              </span></td>
              <td className="n">{fmtDistance(l.distance_m)}</td>
              <td className="n">{fmtPace(l.pace)}{l.target && <div className="small muted only-mobile">{fmtPaceRange(l.target[0], l.target[1], false)}</div>}</td>
              <td className="n muted hide-sm">{l.target ? fmtPaceRange(l.target[0], l.target[1], false) : ''}</td>
              <td className="n">{l.avg_hr ?? ''}</td>
              <td className="n"><StatusChip r={l} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function ActivityAnalysisSheet({ activityId, title, onClose, initial = 'route', laps = true }: { activityId: number; title: string; onClose: () => void; initial?: 'route' | 'plan'; laps?: boolean }) {
  // lap-by-lap comparison needs Garmin's laps; uploaded files get map and charts only
  const [view, setView] = useState<'route' | 'plan'>(laps ? initial : 'route')
  return (
    <Sheet title={title} onClose={onClose} labelledBy="an-title">
      {laps && <div style={{ marginBottom: 12 }}><Segmented label={t('View')} value={view} onChange={setView} options={[['route', t('Map and charts')], ['plan', t('Actual vs plan')]]} /></div>}
      {view === 'route' ? <ActivityDetail activityId={activityId} /> : <PlanCompare activityId={activityId} />}
    </Sheet>
  )
}

function PlanCompare({ activityId }: { activityId: number }) {
  const [a, setA] = useState<Analysis | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const url = `/api/activities/${activityId}/analysis`
  const load = (refresh = false) => {
    setErr(null)
    api.get<Analysis>(url + (refresh ? '?refresh=true' : '')).then(setA).catch((e) => setErr(e.message))
  }
  useEffect(() => { api.get<Analysis>(url).then(setA).catch((e) => setErr(e.message)) }, [url])
  return (
    <>
      {err ? <Banner tone="bad">{err}</Banner> : !a ? <><Skeleton h={28} /><Skeleton h={180} style={{ marginTop: 12 }} /></> : (
        <div className="stack">
          {a.planned_title ? <div className="small muted">{t('Compared with')}: <b>{a.planned_title}</b></div>
            : <Banner tone="info">{t('No linked OpenRun workout: showing the laps and Garmin\'s compliance score.')}</Banner>}
          <AnalysisSummary a={a} />
          <LapsTable laps={a.laps} />
          <button className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => load(true)}><Icon name="refresh" size={16} />{t('Recalculate')}</button>
        </div>
      )}
    </>
  )
}
