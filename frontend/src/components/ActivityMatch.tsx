import { useEffect, useState } from 'react'
import { api, ApiError, fmtDate, fmtTime, STATUS_LABEL } from '../api'
import { t } from '../i18n'
import { Banner, Sheet, Skeleton } from '../ui'
import { fmtDistance } from '../units'

type Run = { id: number; name: string; date: string; distance_m?: number; duration_s?: number; lap_count: number }
type Slot = {
  id: number; title: string; date: string; distance_m: number; duration_s: number; step_count: number
  status: string; activity_id: number | null; source: 'automatic' | 'confirmed' | null
  reopen_status: string | null; legacy: boolean; token: string; match?: { reason: string }
}
type Review = { activity: Run; linked: Slot | null; candidates: Slot[]; token: string; keep_unplanned: boolean; first_date: string; last_date: string }

const reasons = () => ({
  competing: t('match.competing'), agreement: t('match.agreement'), structure: t('match.structure'),
  late: t('match.late'), incomplete: t('match.incomplete'), occupied: t('match.occupied'), identity: t('match.identity'),
})

function slotDescription(slot: Slot) {
  return [slot.title, fmtDate(slot.date), slot.distance_m ? fmtDistance(slot.distance_m) : null].filter(Boolean).join(' · ')
}

function Comparison({ run, slot }: { run: Run; slot: Slot }) {
  return <div className="table-wrap">
    <table className="small">
      <thead><tr><th scope="col">{t('common.type')}</th><th scope="col">{t('common.planned')}</th><th scope="col">{t('match.recorded')}</th></tr></thead>
      <tbody>
        <tr><th scope="row">{t('match.date')}</th><td>{fmtDate(slot.date)}</td><td>{fmtDate(run.date)}</td></tr>
        <tr><th scope="row">{t('match.distance')}</th><td>{slot.distance_m ? fmtDistance(slot.distance_m) : '–'}</td><td>{run.distance_m ? fmtDistance(run.distance_m) : '–'}</td></tr>
        <tr><th scope="row">{t('match.duration')}</th><td>{slot.duration_s ? fmtTime(slot.duration_s) : '–'}</td><td>{run.duration_s ? fmtTime(run.duration_s) : '–'}</td></tr>
        <tr><th scope="row">{t('match.segments')}</th><td>{slot.step_count || '–'}</td><td>{run.lap_count || '–'}</td></tr>
      </tbody>
    </table>
  </div>
}

export default function ActivityMatch({ id, target, manualDate = '', onChange }: { id: number; target?: Slot; manualDate?: string; onChange?: (linked: boolean) => void }) {
  const url = `/api/activities/${id}/match`
  const [review, setReview] = useState<Review | null>(null)
  const [date, setDate] = useState(manualDate)
  const [manual, setManual] = useState(!!manualDate)
  const [pending, setPending] = useState<{ action: 'link' | 'unlink'; slot?: Slot } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    api.get<Review>(url + (date ? `?date=${date}` : '')).then((value) => { if (current) setReview(value) })
      .catch((e: Error) => { if (current) setError(e.message) })
    return () => { current = false }
  }, [url, date])

  async function save(action: 'link' | 'unlink' | 'keep' | 'enable', slot?: Slot) {
    if (!review) return
    setBusy(true)
    setError('')
    try {
      const value = await api.post<Review>(url, { action, expected: review.token, workout_id: slot?.id, workout_token: slot?.token })
      setReview(value)
      setDate('')
      setManual(false)
      onChange?.(!!value.linked)
    } catch (e) {
      if (e instanceof ApiError && e.detail && typeof e.detail === 'object' && 'match_review' in e.detail) {
        setReview(e.detail.match_review as Review)
        setDate('')
        setError(t('match.conflict'))
      } else setError((e as Error).message)
    } finally {
      setPending(null)
      setBusy(false)
    }
  }

  if (!review) return error ? <Banner tone="bad">{error}</Banner> : <Skeleton h={96} />
  const { activity, linked, keep_unplanned } = review
  const reopenStatus = STATUS_LABEL[linked?.reopen_status ?? 'planned']
  const labels: Record<string, string> = reasons()
  const choices = target ? [...review.candidates].sort((a, b) => Number(b.id === target.id) - Number(a.id === target.id)) : review.candidates
  return <div className="stack">
    {error && <Banner tone="bad">{error}</Banner>}
    {linked ? <section className="card stack">
      <div className="row spread"><b>{linked.title}</b><span className="chip">{linked.source === 'automatic' ? t('match.automatic') : linked.source === 'confirmed' ? t('match.confirmed') : t('match.legacy')}</span></div>
      <Comparison run={activity} slot={linked} />
      <div className="actions">
        <button className="btn btn-sm" disabled={busy} onClick={() => { setManual(true); setDate(activity.date) }}>{t('match.change')}</button>
        <button className="btn btn-sm" disabled={busy} onClick={() => setPending({ action: 'unlink' })}>{t('match.unlink')}</button>
      </div>
    </section> : <div className="actions">
      {!manual && <button className="btn btn-sm" disabled={busy} onClick={() => { setManual(true); setDate(activity.date) }}>{t('match.find')}</button>}
      <button className="btn btn-sm" disabled={busy} onClick={() => save(keep_unplanned ? 'enable' : 'keep')}>{keep_unplanned ? t('match.enable') : t('match.keep')}</button>
    </div>}
    {manual && <label className="field">{t('match.workoutDate')}
      <input type="date" value={date} min={review.first_date} max={review.last_date} disabled={busy} onChange={(e) => setDate(e.target.value)} />
    </label>}
    {!choices.length && <p className="small muted">{date ? t('match.noWorkouts') : !linked ? (keep_unplanned ? t('match.disabled') : t('match.noSuggestions')) : null}</p>}
    {choices.map((slot) => <section key={slot.id} className="card stack">
      <div className="row spread"><b>{slot.title}</b><span className="chip">{STATUS_LABEL[slot.status]}</span></div>
      {slot.match && <span className="small text-2">{labels[slot.match.reason]}</span>}
      <Comparison run={activity} slot={slot} />
      <div className="actions">{!slot.activity_id && <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => setPending({ action: 'link', slot })}>{t('match.link')}</button>}</div>
    </section>)}
    {pending && <Sheet title={pending.action === 'link' ? t('match.link') : t('match.unlink')} onClose={() => { if (!busy) setPending(null) }}>
      <div className="stack">
        {linked && <Banner>{linked.legacy ? t('match.legacyReopen', { title: slotDescription(linked), status: reopenStatus }) : t('match.reopen', { title: slotDescription(linked), status: reopenStatus })}</Banner>}
        {pending.slot && <p>{pending.slot.status === 'skipped' ? t('match.confirmSkipped', { title: slotDescription(pending.slot) }) : t('match.confirmLink', { title: slotDescription(pending.slot) })}</p>}
        {!pending.slot && <p>{t('match.unlinkNote')}</p>}
        <div className="actions">
          <button className="btn btn-primary" disabled={busy} onClick={() => save(pending.action, pending.slot)}>{t('match.confirm')}</button>
          <button className="btn" disabled={busy} onClick={() => setPending(null)}>{t('common.cancel')}</button>
        </div>
      </div>
    </Sheet>}
  </div>
}

type WorkoutReview = { workout: Slot; candidates: Run[]; can_select: boolean; first_date: string; last_date: string }

export function WorkoutMatch({ id, onChange }: { id: number; onChange: () => void }) {
  const [result, setResult] = useState<{ date: string; data: WorkoutReview } | null>(null)
  const [date, setDate] = useState('')
  const [activity, setActivity] = useState<number | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    api.get<WorkoutReview>(`/api/workouts/${id}/activity-match${date ? `?date=${date}` : ''}`)
      .then((data) => { if (current) { setResult({ date, data }); setError('') } })
      .catch((e: Error) => { if (current) setError(e.message) })
    return () => { current = false }
  }, [id, date])
  const data = result?.data
  if (!data) return error ? <Banner tone="bad">{error}</Banner> : <Skeleton h={96} />
  const candidates = result.date === date ? data.candidates : []
  return <div className="stack">
    {error && <Banner tone="bad">{error}</Banner>}
    {data.workout.activity_id && <button className="btn" onClick={() => setActivity(data.workout.activity_id)}>{t('match.reviewLinked')}</button>}
    {data.can_select && (date ? <label className="field">{t('match.activityDate')}
      <input type="date" value={date} min={data.first_date} max={data.last_date} onChange={(e) => setDate(e.target.value)} />
    </label> : <button className="btn" onClick={() => setDate(data.workout.date)}>{t('match.findActivity')}</button>)}
    {result.date !== date && !error && <Skeleton h={48} />}
    {candidates.map((run) => <button key={run.id} className="list-row" onClick={() => setActivity(run.id)}>
      <span className="grow"><b>{run.name}</b><span className="small muted" style={{ display: 'block' }}>{fmtDate(run.date)} · {run.distance_m ? fmtDistance(run.distance_m) : '–'} · {run.duration_s ? fmtTime(run.duration_s) : '–'}</span></span>
    </button>)}
    {!data.workout.activity_id && !candidates.length && result.date === date && <p className="small muted">{date ? t('match.noActivities') : t('match.noSuggestions')}</p>}
    {activity != null && <Sheet title={t('match.title')} onClose={() => setActivity(null)}>
      <ActivityMatch id={activity} target={activity === data.workout.activity_id ? undefined : data.workout} manualDate={date ? data.workout.date : undefined} onChange={onChange} />
    </Sheet>}
  </div>
}
