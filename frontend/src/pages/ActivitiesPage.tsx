import { paceUnit, fmtDistance, fmtElevation } from '../units'
import { useState } from 'react'
import { api, fmtDate, fmtPace, fmtTime, garminActivityUrl, useApi, VERDICT } from '../api'
import ActivityAnalysisSheet from '../components/ActivityAnalysis'
import { Banner, Empty, Icon, Segmented, Skeleton } from '../ui'
import { t } from '../i18n'

export type Act = {
  id: number; date: string; name: string; sport: string; distance_m: number; duration_s: number; pace_s_km?: number
  avg_hr?: number; elevation_gain?: number | null; trimp: number; training_effect?: number; external_id?: string
  analysis?: { verdict: string | null } | null
}

const isRun = (a: Act) => a.sport === 'running' || a.sport.includes('run')

type UploadNotice = { text: string; tone: 'ok' | 'bad' | 'info' }

function UploadActivity({ onDone }: { onDone: (notice: UploadNotice | null) => void }) {
  const [busy, setBusy] = useState(false)
  const upload = async (files: FileList) => {
    setBusy(true)
    onDone(null)
    const fd = new FormData()
    Array.from(files).forEach((f) => fd.append('files', f))
    try {
      const { job } = await api.post<{ job: string }>('/api/import/history', fd)
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 600))
        const j = await api.get<{ state: string; stats: { imported?: number; duplicates?: number } }>(`/api/import/history/${job}`)
        if (j.state === 'error') throw new Error()
        if (j.state === 'done') {
          const text = j.stats.imported ? (j.stats.imported > 1 ? t('activities.activitiesUploaded', { n: j.stats.imported }) : t('activities.oneActivityUploaded')) : j.stats.duplicates ? t('activities.activityWasAlreadyThere') : t('activities.noRunsFoundFile')
          onDone({ text, tone: j.stats.imported ? 'ok' : 'info' })
          return
        }
      }
      onDone({ text: t('activities.uploadPending'), tone: 'info' })
    } catch {
      onDone({ text: t('activities.uploadFailed'), tone: 'bad' })
    } finally { setBusy(false) }
  }
  return (
    <label className={`btn file-btn${busy ? ' disabled' : ''}`} title={t('activities.fitGpxTcxFiles')}>
      <Icon name="upload" size={16} />{busy ? t('common.uploading') : t('activities.uploadActivity')}
      <input className="sr-only" type="file" multiple accept=".fit,.gpx,.tcx,.gz,.zip" disabled={busy} onChange={(e) => { if (e.target.files?.length) upload(e.target.files); e.target.value = '' }} />
    </label>
  )
}

/** One line of the plain facts a runner looks for: distance, time, pace, climb, heart rate. */
export function ActFacts({ a }: { a: Act }) {
  const run = isRun(a)
  const parts: React.ReactNode[] = []
  if (a.distance_m) parts.push(<span key="d"><b>{fmtDistance(a.distance_m, 2)}</b></span>)
  parts.push(<span key="t">{fmtTime(a.duration_s)}</span>)
  if (run && a.pace_s_km) parts.push(<span key="p">{fmtPace(a.pace_s_km)} {paceUnit()}</span>)
  if (run && a.elevation_gain) parts.push(<span key="e" title={t('common.elevationGain')}>↑ {fmtElevation(a.elevation_gain)}</span>)
  if (a.avg_hr) parts.push(<span key="h" title={t('activities.averageHeartRate')}><Icon name="heart" size={12} /> {Math.round(a.avg_hr)}</span>)
  return <div className="meta num act-facts">{parts}</div>
}

export default function ActivitiesPage() {
  const [days, setDays] = useState<'90' | '365'>('90')
  const { data, loading, reload } = useApi<Act[]>(`/api/activities?days=${days}`)
  const [upMsg, setUpMsg] = useState<UploadNotice | null>(null)
  const [f, setF] = useState<'running' | 'strength_training' | 'all'>('running')
  const [open, setOpen] = useState<Act | null>(null)
  const list = (data ?? []).filter((a) => f === 'all' || (f === 'running' ? isRun(a) : a.sport === f))
  const runs = list.filter(isRun)
  const km = runs.reduce((s, a) => s + (a.distance_m || 0), 0) / 1000
  const climb = runs.reduce((s, a) => s + (a.elevation_gain || 0), 0)
  const secs = list.reduce((s, a) => s + (a.duration_s || 0), 0)
  return (
    <div className="stack">
      <div className="toolbar spread">
        <div className="toolbar">
          <Segmented label={t('common.type')} value={f} onChange={setF} options={[['running', t('activities.running')], ['strength_training', t('common.strength')], ['all', t('activities.all')]]} />
          <Segmented label={t('common.period')} value={days} onChange={setDays} options={[['90', t('activities.threeMonths')], ['365', t('common.twelveMonths')]]} />
        </div>
        <UploadActivity onDone={(notice) => { setUpMsg(notice); if (notice?.tone === 'ok') reload() }} />
      </div>
      {upMsg && <Banner tone={upMsg.tone}>{upMsg.text}</Banner>}
      {loading && !data ? <Skeleton h={320} /> : (
        <>
          {list.length > 0 && (
            <div className="mini-stats">
              <div><span className="micro">{t('navigation.activities')}</span><b>{list.length}</b></div>
              {runs.length > 0 && <div><span className="micro">{t('common.distance')}</span><b>{fmtDistance(km * 1000, 1)}</b></div>}
              <div><span className="micro">{t('common.time')}</span><b>{Math.round(secs / 3600)} <small>h</small></b></div>
              {climb > 0 && <div><span className="micro">{t('common.elevationGain')}</span><b>{fmtElevation(climb)}</b></div>}
            </div>
          )}
          <div className="card">
            {list.length === 0 ? <Empty icon="activity" title={t('activities.nothingYet')}>{t('activities.connectGarminSettingsUpload')}</Empty> : (
              <div className="list">
                {list.map((a) => {
                  const url = garminActivityUrl(a.external_id)
                  const run = isRun(a)
                  return (
                    <div key={a.id} className={`list-row${run ? ' clickable' : ''}`} onClick={run ? () => setOpen(a) : undefined}
                      role={run ? 'button' : undefined} tabIndex={run ? 0 : undefined}
                      onKeyDown={run ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(a) } } : undefined}>
                      <Icon name={run ? 'activity' : a.sport.includes('strength') ? 'dumbbell' : 'heart'} className="muted" />
                      <div className="grow">
                        <div className="row" style={{ gap: 8 }}>
                          <span className="title">{a.name}</span>
                          {a.analysis?.verdict && <span className={`chip ${VERDICT[a.analysis.verdict][1]}`} style={{ height: 22, fontSize: 12 }}>{VERDICT[a.analysis.verdict][0]}</span>}
                        </div>
                        <div className="small muted">{fmtDate(a.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</div>
                        <ActFacts a={a} />
                      </div>
                      {url && <a className="btn btn-ghost btn-icon" href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} aria-label={t('activities.viewGarminConnect')}><Icon name="external" size={18} /></a>}
                      {run && <Icon name="chevronRight" size={18} className="muted" />}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}
      {open && <ActivityAnalysisSheet activityId={open.id} title={open.name} laps={!!open.analysis || !!open.external_id?.startsWith('garmin:')} onClose={() => setOpen(null)} />}
    </div>
  )
}
