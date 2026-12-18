import { Button, ButtonLink, Chip, Inline, Stack } from '../design'
import { fmtDistance, fmtPaceRange, paceUnit } from '../units'
import { useEffect, useState } from 'react'
import { api, fmtPace, VERDICT, ZONE_LABEL, zoneLevel, zoneVar, type Analysis, type LapRow } from '../api'
import { Banner, Icon, Segmented, Sheet, Skeleton } from '../ui'
import ActivityDetail, { ActivityFeedback } from './ActivityDetail'
import ActivityMatch from './ActivityMatch'
import { t } from '../i18n'
import { tabHash } from '../routes'

const LAP_TYPE: Record<string, string> = { WARMUP: t('common.warmUp'), ACTIVE: t('common.work'), REST: t('activity.analysis.recov'), RECOVERY: t('activity.analysis.recov'), COOLDOWN: t('common.coolDown'), INTERVAL: t('common.work') }

function StatusChip({ r }: { r: LapRow }) {
  if (!r.status) return r.compliance != null ? <span className="small muted num">{r.compliance}%</span> : null
  const [label, cls] = r.status === 'ok' ? ['OK', 'chip-good'] : r.status === 'fast' ? [`+${r.dev_pct}%`, 'chip-accent'] : [`${r.dev_pct}%`, 'chip-warn']
  return <Chip className={`${cls}`} title={r.status === 'ok' ? t('activity.analysis.range') : r.status === 'fast' ? t('activity.analysis.fasterThanTarget') : t('activity.analysis.slowerThanTarget')}>{label}</Chip>
}

export function AnalysisSummary({ a }: { a: Analysis }) {
  const v = a.verdict ? VERDICT[a.verdict] : null
  return (
    <Stack className="gap-2">
      <Inline>
        {v && <Chip className={`${v[1]}`}>{v[0]}</Chip>}
        {a.on_target_pct != null && <Chip className="num">{t('activity.analysis.repsRange', { pct: a.on_target_pct })}</Chip>}
        {a.avg_dev_pct != null && <Chip className="num">{t('activity.analysis.vsTarget', { pct: `${a.avg_dev_pct > 0 ? '+' : ''}${a.avg_dev_pct}` })}</Chip>}
        {a.work_hr && <Chip className="num"><Icon name="heart" size="sm" />{t('activity.analysis.bpmReps', { bpm: a.work_hr })}</Chip>}
      </Inline>
      {a.notes.map((n) => <div key={n} className="small text-2">{n}</div>)}
    </Stack>
  )
}

export function LapsTable({ laps }: { laps: LapRow[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th className="hide-sm">#</th><th>{t('common.type')}</th><th className="n">{t('activity.analysis.dist')}</th><th className="n">{t('common.pace')} ({paceUnit()})</th><th className="n hide-sm">{t('activity.analysis.target')}</th><th className="n">{t('common.hr')}</th><th></th></tr></thead>
        <tbody>
          {laps.filter((l) => l.distance_m >= 50).map((l) => (
            <tr key={l.i}>
              <td className="num hide-sm">{l.i}</td>
              <td><Inline as="span" className="flex-nowrap">
                {l.zone && <span className="zbar" style={{ ['--zc' as string]: zoneVar(zoneLevel(l.zone)) }} title={ZONE_LABEL[l.zone]} />}
                {LAP_TYPE[l.type] ?? l.type}
              </Inline></td>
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

type View = 'route' | 'plan' | 'share' | 'match'

export default function ActivityAnalysisSheet({ activityId, title, onClose, initial = 'route', laps = true, linked, running = true, onChange }: { activityId: number; title: string; onClose: () => void; initial?: 'route' | 'plan'; laps?: boolean; linked?: boolean; running?: boolean; onChange?: () => void }) {
  const [view, setView] = useState<View>(laps ? initial : 'route')
  const [linkOverride, setLinkOverride] = useState<boolean | null>(null)
  const options: [View, string][] = [['route', t('activity.analysis.mapCharts')]]
  if (laps) options.push(['plan', t('common.actualVsPlan')])
  if (running) options.push(['match', t('match.title')])
  if (linkOverride ?? linked) options.push(['share', t('activity.share')])
  return (
    <Sheet title={title} onClose={onClose} headerAction={<ButtonLink href={tabHash('coach')} variant="ghost" iconOnly title={t('today.talkCoach')} aria-label={t('today.talkCoach')}><Icon name="message" /></ButtonLink>}>
      <div className="analysis-switch">{options.length > 1 && <Segmented label={t('activity.analysis.view')} value={view} onChange={setView} options={options} />}</div>
      {view === 'share' && <ShareImage activityId={activityId} />}
      {view === 'route' && <ActivityDetail activityId={activityId} />}
      {view === 'plan' && <PlanCompare activityId={activityId} />}
      {view === 'match' && <ActivityMatch id={activityId} onChange={(value) => { setLinkOverride(value); onChange?.() }} />}
    </Sheet>
  )
}

export function ShareImage({ activityId }: { activityId: number }) {
  const [failed, setFailed] = useState(false)
  const url = `/api/activities/${activityId}/share.png`
  if (failed) return <Banner tone="bad">{t('activity.shareFailed')}</Banner>
  return <Stack className="align-items-center">
    <img className="map-frame" src={url} alt={t('activity.shareAlt')} onError={() => setFailed(true)} />
    <ButtonLink variant="primary" href={url} download={`openrun-${activityId}.png`}>{t('activity.download')}</ButtonLink>
  </Stack>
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
      {err ? <Banner tone="bad">{err}</Banner> : !a ? <><Skeleton h={28} /><Skeleton className="mt-3" h={180} /></> : (
        <Stack>
          <ActivityFeedback evaluation={a.self_evaluation} />
          {a.planned_title ? <div className="small muted">{t('activity.analysis.compared')}: <b>{a.planned_title}</b></div>
            : <Banner tone="info">{t('activity.analysis.noLinkedOpenrunWorkout')}</Banner>}
          <AnalysisSummary a={a} />
          <LapsTable laps={a.laps} />
          <Button variant="ghost" size="sm" className="align-self-start" onClick={() => load(true)}><Icon name="refresh" size="sm" />{t('activity.analysis.recalculate')}</Button>
        </Stack>
      )}
    </>
  )
}
