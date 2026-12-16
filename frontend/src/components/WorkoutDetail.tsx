import { fmtPaceRange, fmtDistance, fmtStepDuration } from '../units'
import { useState } from 'react'
import { api, fmtDate, fmtDur, localizeDates, PHASE_LABEL, STATUS_LABEL, useApi, workoutLevel, ZONE_LABEL, zoneLevel, zoneVar, type Step, type Workout } from '../api'
import { useTrainingDay } from '../trainingDay'
import { ExerciseList, RoutineBlock } from './Exercises'
import { Banner, Icon, Sheet, Skeleton } from '../ui'
import StepProfile from './StepProfile'
import { KIND } from './stepProfileModel'
import WorkoutChangeHistory from './WorkoutChangeHistory'
import { ShareImage } from './ActivityAnalysis'
import { WorkoutMatch } from './ActivityMatch'
import { t } from '../i18n'

function dur(s: Step) {
  if (s.duration_type === 'distance') return fmtDistance(s.duration_value)
  if (s.duration_type === 'time') return fmtStepDuration(s.duration_value)
  return t('common.untilLapButton')
}

export function Steps({ steps, hl, prefix = '' }: { steps: Step[]; hl?: string | null; prefix?: string }) {
  return (
    <ul className="steps">
      {steps.map((s, i) => {
        const path = prefix + i
        if (s.kind === 'repeat')
          return (
            <li key={i} className="rep">
              <strong>{s.repeat}× {t('workout.detail.repeats')}</strong>
              <Steps steps={s.steps ?? []} hl={hl} prefix={`${path}.`} />
            </li>
          )
        const lvl = s.kind === 'rest' ? 0 : s.zone ? zoneLevel(s.zone) : s.kind === 'recovery' ? 1 : 2
        return (
          <li key={i} className={hl === path ? 'hl' : ''}>
            <span className="stepbar" style={{ ['--zc' as string]: zoneVar(lvl) }} />
            <div className="grow">
              <div><strong>{KIND[s.kind]}</strong> · {dur(s)}{s.zone ? <span className="muted"> · {ZONE_LABEL[s.zone] ?? s.zone}</span> : null}</div>
              {s.pace_slow && s.pace_fast ? <div className="num" style={{ fontWeight: 600 }}>{fmtPaceRange(s.pace_slow, s.pace_fast)}</div> : null}
              {s.note ? <div className="muted small">{s.note}</div> : null}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

export function WorkoutMeta({ w }: { w: Workout }) {
  return (
    <span className="num">
      {w.sport === 'running' ? `${fmtDistance(w.distance_km * 1000)} · ${fmtDur(w.duration_min)}` : `${fmtDur(w.duration_min || 45)} · ${t('workout.detail.strength')}`}
    </span>
  )
}

type Alt = Pick<Workout, 'type' | 'title' | 'description' | 'intensity' | 'distance_km' | 'duration_min' | 'steps'> & { key: string; same_stimulus: boolean }
type Notice = { tone: 'ok' | 'bad' | 'info'; text: string }
type WorkoutUpdate = Workout & { watch?: { ok: number; failed: number }; warnings: string[] }

function updateNotice(text: string, update: WorkoutUpdate, watchSuccess: string): Notice {
  const watch = update.watch?.failed ? t('common.couldNotUpdateWatch') : update.watch?.ok ? watchSuccess : ''
  return { tone: update.watch?.failed ? 'bad' : update.warnings.length ? 'info' : 'ok',
    text: [text, watch, ...update.warnings.map(localizeDates)].filter(Boolean).join(' · ') }
}

/** Other sessions that can take this one's place: same stimulus first, an easier option last. */
function SwapList({ w, busy, onPick }: { w: Workout; busy: boolean; onPick: (a: Alt) => void }) {
  const alts = useApi<Alt[]>(`/api/workouts/${w.id}/alternatives`)
  if (alts.error) return <Banner tone="bad">{alts.error}</Banner>
  if (!alts.data) return <Skeleton h={120} />
  if (!alts.data.length) return <p className="small muted">{t('workout.detail.thereNoAlternativesWorkout')}</p>
  return (
    <div className="stack" style={{ gap: 8 }}>
      <p className="small text-2" style={{ margin: 0 }}>{t('workout.detail.pickAnotherSessionDay')}</p>
      {alts.data.map((a) => (
        <button key={a.key} className="altcard" disabled={busy} style={{ ['--zc' as string]: zoneVar(workoutLevel({ ...a, sport: 'running' })) }} onClick={() => onPick(a)}>
          <span className="row spread" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
            <strong style={{ overflowWrap: 'anywhere' }}>{a.title}</strong>
            <span className={`chip ${a.same_stimulus ? 'chip-good' : a.intensity === 'low' ? '' : 'chip-outline'}`} style={{ flexShrink: 0 }}>
              {a.same_stimulus ? t('workout.detail.sameGoal') : a.intensity === 'low' ? t('workout.detail.easier') : t('workout.detail.similar')}
            </span>
          </span>
          <span className="num small muted">{fmtDistance(a.distance_km * 1000)} · {fmtDur(a.duration_min)}</span>
          <span className="small text-2 clamp3">{a.description}</span>
        </button>
      ))}
    </div>
  )
}

export default function WorkoutDetail({ w: initial, onClose, onChange }: { w: Workout; onClose: () => void; onChange: () => void }) {
  const today = useTrainingDay()
  const [w, setW] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<Notice | null>(null)
  const [newDate, setNewDate] = useState(w.date)
  const [confirmDel, setConfirmDel] = useState(false)
  const [swapping, setSwapping] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [hl, setHl] = useState<string | null>(null)
  const lvl = workoutLevel(w)
  const open = w.status !== 'done'
  const canSwap = open && w.sport === 'running' && !w.race_id && w.type !== 'race' && w.type !== 'shakeout'

  const applyWorkout = (workout: Workout) => {
    setW(workout)
    setNewDate(workout.date)
    setHl(null)
  }
  const act = async <T extends Workout | void,>(fn: () => Promise<T>, success: string | ((workout: T) => Notice), close = false) => {
    setBusy(true)
    setMsg(null)
    try {
      const workout = await fn()
      if (workout) applyWorkout(workout)
      setMsg(typeof success === 'string' ? { tone: 'ok', text: success } : success(workout))
      onChange()
      if (close) onClose()
    } catch (e) {
      setMsg({ tone: 'bad', text: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const swap = async (a: Alt) => {
    await act(() => api.post<WorkoutUpdate>(`/api/workouts/${w.id}/swap`, { key: a.key }), (r) => {
      setSwapping(false)
      return updateNotice(t('workout.detail.changed', { title: r.title }), r, t('common.watchUpdated'))
    })
  }

  return (
    <Sheet title={w.title} onClose={onClose} labelledBy="wd-title" headerAction={w.activity_id != null && (
      <button className="btn btn-ghost btn-icon" aria-label={t('activity.share')} title={t('activity.share')}
        aria-haspopup="dialog" onClick={() => setSharing(true)}><Icon name="share" size={19} /></button>
    )}>
      {sharing && w.activity_id != null && (
        <Sheet title={t('activity.share')} onClose={() => setSharing(false)}>
          <ShareImage activityId={w.activity_id} />
        </Sheet>
      )}
      {reviewing && <Sheet title={t('match.title')} onClose={() => setReviewing(false)}>
        <WorkoutMatch id={w.id} onChange={() => { onChange(); onClose() }} />
      </Sheet>}
      <div className="row small text-2" style={{ marginBottom: 12 }}>
        <span className="chip"><span className="zbar" style={{ ['--zc' as string]: zoneVar(lvl) }} />{fmtDate(w.date, { weekday: 'long', day: 'numeric', month: 'long' })}</span>
        <span className="chip"><WorkoutMeta w={w} /></span>
        {w.phase && <span className="chip">{PHASE_LABEL[w.phase] ?? w.phase}</span>}
        <span className={`chip ${w.status === 'done' ? 'chip-good' : w.status === 'skipped' ? 'chip-bad' : w.status === 'modified' ? 'chip-warn' : ''}`}>{STATUS_LABEL[w.status] ?? w.status}</span>
        {w.extra && <span className="chip chip-outline">{t('common.optional')}</span>}
        {w.garmin_workout_id && <span className="chip chip-good"><Icon name="watch" size={14} />{t('common.garminLabel')}</span>}
      </div>
      {swapping ? (
        <>
          <SwapList w={w} busy={busy} onPick={swap} />
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="btn" onClick={() => setSwapping(false)}>{t('workout.detail.keepWorkout')}</button>
          </div>
        </>
      ) : (
        <>
          {w.sport === 'running' && <StepProfile key={w.automatic_change_status} steps={w.steps} onHover={setHl} />}
          <p style={{ marginTop: 12 }} className="text-2">{w.description}</p>
          {w.swapped_from && <p className="small muted">{t('workout.detail.replacesOriginalPlan', { title: w.swapped_from })}</p>}
          {w.note && <Banner>{localizeDates(w.note)}</Banner>}
          {w.sport === 'running' && <Steps steps={w.steps} hl={hl} />}
          {w.sport === 'strength' && w.exercises && <ExerciseList items={w.exercises} storeKey={`ex-${w.id}`} />}
          {w.sport === 'running' && (w.intensity === 'high' || w.intensity === 'moderate' || w.type === 'race') && <RoutineBlock kind="warmup" />}
          {w.sport === 'running' && <RoutineBlock kind="mobility" />}

          <hr />
          <div className="actions">
            {w.sport === 'running' && <button className="btn" aria-haspopup="dialog" onClick={() => setReviewing(true)}>{t('match.title')}</button>}
            {w.sport === 'running' && open && w.status !== 'skipped' && (
              <button className="btn btn-primary" disabled={busy} onClick={() => act(() => api.post('/api/garmin/push', { ids: [w.id] }).then((r) => {
                const res = (r as { ok: boolean; error?: string }[])[0]
                if (!res.ok) throw new Error(res.error)
              }), t('workout.detail.sentGarminConnectSync'))}>
                <Icon name="watch" />{w.garmin_workout_id ? t('workout.detail.resendWatch') : t('common.sendWatch')}
              </button>
            )}
            {w.sport === 'strength' && (
              <button className={`btn ${w.status === 'done' ? '' : 'btn-primary'}`} disabled={busy} onClick={() => act(() => api.post<Workout>(`/api/workouts/${w.id}/done`), (r) => ({ tone: 'ok', text: r.status === 'done' ? t('workout.detail.sessionDone') : t('workout.detail.unmarked') }))}>
                <Icon name="check" />{w.status === 'done' ? t('workout.detail.unmark') : t('workout.detail.markDone')}
              </button>
            )}
          </div>
          <details className="workout-edit">
            <summary>{t('workout.detail.changeWorkout')}</summary>
            <div className="actions">
            {canSwap && <button className="btn" disabled={busy} onClick={() => { setMsg(null); setSwapping(true) }}><Icon name="refresh" />{t('workout.detail.changeWorkout')}</button>}
            <button className="btn" disabled={busy || w.status === 'skipped' || w.activity_id != null} onClick={() => act(() => api.post<Workout>(`/api/workouts/${w.id}/skip`), t('workout.detail.markedSkipped'))}>
              <Icon name="skip" />{t('common.skip')}
            </button>
          </div>
          {open && (
            <div className="moverow">
              <label className="field">{t('workout.detail.moveAnotherDay')}
                <input type="date" value={newDate} min={today} disabled={busy} onChange={(e) => setNewDate(e.target.value)} />
              </label>
              <button className="btn" disabled={busy || !newDate || newDate === w.date}
                 onClick={() => act(() => api.post<WorkoutUpdate>(`/api/workouts/${w.id}/move`, { date: newDate }),
                   (r) => updateNotice(t('workout.detail.moved'), r, t('workout.detail.rescheduledGarmin')))}>
                <Icon name="move" />{t('workout.detail.move')}
              </button>
            </div>
          )}
          <div className="actions" style={{ marginTop: 16 }}>
            {!confirmDel ? (
              <button className="btn btn-danger" disabled={busy} onClick={() => setConfirmDel(true)}><Icon name="trash" />{t('workout.detail.delete')}</button>
            ) : (
              <>
                <button className="btn btn-danger" disabled={busy} onClick={() => act(async () => { await api.del(`/api/workouts/${w.id}`) }, t('workout.detail.deleted'), true)}>{t('workout.detail.yesDelete')}</button>
                <button className="btn" onClick={() => setConfirmDel(false)}>{t('common.cancel')}</button>
              </>
            )}
          </div>
          </details>
          <WorkoutChangeHistory w={w} disabled={busy} onRestored={(workout) => {
            applyWorkout(workout)
            setMsg({ tone: 'ok', text: t('workout.history.success') })
            onChange()
          }} />
        </>
      )}
      {msg && <div style={{ marginTop: 12 }}><Banner tone={msg.tone}>{msg.text}</Banner></div>}
    </Sheet>
  )
}
