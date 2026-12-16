import { useState } from 'react'
import { api, fmtDur, type Workout, useApi } from '../api'
import { useTrainingDay } from '../trainingDay'
import { locale, t } from '../i18n'
import { fmtDistance } from '../units'
import { Banner, Icon, Sheet, Skeleton } from '../ui'
import StepProfile from './StepProfile'

type Version = Pick<Workout, 'title' | 'distance_km' | 'duration_min' | 'steps'>
type History = {
  original: Version
  adjusted: Version
  reason: string
  changed_at: string
  sent_at: string | null
  linked_at: string | null
  restored_at: string | null
  can_restore: boolean
  original_current: boolean
  status: Workout['status']
  activity_id: number | null
  activity: { name: string | null; start_time: string | null; distance_m: number | null; duration_s: number | null; garmin: boolean } | null
  current_title: string
}

function displayTime(value: string, withDate = false) {
  // Both the sync log and Garmin's start time are local wall-clock times.
  const date = new Date(value.replace(' ', 'T'))
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale(), { timeStyle: 'short', ...(withDate ? { dateStyle: 'medium' } : {}) })
}

function VersionCard({ version, label, current }: { version: Version; label: string; current: boolean }) {
  return <section className={`workout-change-version${current ? ' current' : ''}`}>
    <div className="micro">{label}</div>
    <h3>{version.title}</h3>
    <p className="small muted num">{fmtDur(version.duration_min)} · {fmtDistance(version.distance_km * 1000)}</p>
    <StepProfile steps={version.steps} height={34} legend={false} />
  </section>
}

function ChangeHistorySheet({ w, onClose, onRestored }: { w: Workout; onClose: () => void; onRestored: (w: Workout) => void }) {
  const today = useTrainingDay()
  const url = `/api/workouts/${w.id}/change-history`
  const { data, loading, error, reload } = useApi<History>(url)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const activity = data?.activity
  const activityName = activity?.name || t('workout.history.activity')
  const activityMeta = [activity?.start_time && displayTime(activity.start_time),
    activity?.duration_s != null && fmtDur(activity.duration_s / 60),
    activity?.distance_m != null && fmtDistance(activity.distance_m)].filter(Boolean).join(' · ')

  const restore = async () => {
    if (!data || busy) return
    setBusy(true)
    setFailure(null)
    try {
      const restored = await api.post<Workout>(`${url}/restore`, { activity_id: data.activity_id, status: data.status })
      onRestored(restored)
      onClose()
    } catch (e) {
      setFailure((e as Error).message)
      setConfirm(false)
      reload()
    } finally {
      setBusy(false)
    }
  }

  return <Sheet title={t('workout.history.title')} onClose={() => {
    if (busy) return
    if (confirm) setConfirm(false)
    else onClose()
  }}>
    {loading ? <Skeleton h={100} /> : error || !data ? <Banner tone="bad">{error}</Banner> : confirm ? (
      <div className="stack">
        <h3>{t('workout.history.confirm', { title: data.original.title })}</h3>
        <p>{data.status === 'skipped' ? t('workout.history.confirmSkipped') : data.status === 'done'
          ? t('workout.history.confirmCompleted') : data.activity_id || w.date < today
            ? t('workout.history.confirmPast') : t('workout.history.confirmPending')}</p>
        {data.activity_id && <p>{t('workout.history.confirmLinked', { activity: activityName })}</p>}
        <div className="row">
          <button className="btn" autoFocus disabled={busy} onClick={() => setConfirm(false)}>{t('common.cancel')}</button>
          <button className="btn btn-primary" disabled={busy} onClick={restore}>
            {data.activity_id ? t('workout.history.restoreAndRelink') : t('workout.history.restore')}
          </button>
        </div>
      </div>
    ) : (
      <div className="stack">
        <div><div className="micro">{displayTime(data.changed_at, true)} · {t('workout.history.morningSync')}</div><p className="text-2">{data.reason}</p></div>
        <div className="workout-change-versions">
          <VersionCard version={data.original} label={data.original_current ? t('workout.history.originalCurrent') : t('workout.history.original')} current={data.original_current} />
          <VersionCard version={data.adjusted} label={data.restored_at ? t('workout.history.undone') : data.can_restore ? t('workout.history.adjustedCurrent') : t('workout.history.adjusted')} current={data.can_restore} />
        </div>
        {activity ? <div className="workout-change-activity">
          <div className="micro">{activity.garmin ? t('workout.history.garminActivity') : t('workout.history.linkedActivity')}</div>
          <div className="row spread"><strong>{activityName}</strong>{activityMeta && <span className="small num">{activityMeta}</span>}</div>
          <div className="small">{t('workout.history.comparedWith', { title: data.current_title })} {data.can_restore && t('workout.history.ranOriginal')}</div>
        </div> : <p className="small muted">{t('workout.history.noActivity')}</p>}
        <details>
          <summary>{t('workout.history.log')}</summary>
          <ol className="small text-2" style={{ paddingInlineStart: 22 }}>
            <li>{displayTime(data.changed_at, true)} · {t('workout.history.adjustedEvent')}</li>
            {data.sent_at && <li>{displayTime(data.sent_at, true)} · {t('workout.history.sentEvent')}</li>}
            {data.linked_at && <li>{displayTime(data.linked_at, true)} · {t('workout.history.linkedEvent')}</li>}
            {data.restored_at && <li>{displayTime(data.restored_at, true)} · {t('workout.history.restoredEvent')}</li>}
          </ol>
        </details>
        {failure && <Banner tone="bad">{failure}</Banner>}
        {data.can_restore ? <button className="btn btn-primary" onClick={() => { setFailure(null); setConfirm(true) }}>{t('workout.history.restoreOriginal')}</button>
          : !data.restored_at && <Banner tone="info">{t('workout.history.laterChanges')}</Banner>}
      </div>
    )}
  </Sheet>
}

export default function WorkoutChangeHistory({ w, onRestored, disabled }: { w: Workout; onRestored: (w: Workout) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  if (!w.automatic_change_status) return null
  return <>
    <div className="row spread workout-change-entry">
      <button className="btn btn-ghost" disabled={disabled} onClick={() => setOpen(true)}>
        <Icon name="history" size={17} />{t('workout.history.title')}
      </button>
      <span className="small muted">{w.automatic_change_status === 'restored' ? t('workout.history.undone') : t('workout.history.morningSync')}</span>
    </div>
    {open && <ChangeHistorySheet w={w} onClose={() => setOpen(false)} onRestored={onRestored} />}
  </>
}
