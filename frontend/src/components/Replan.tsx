import { useState } from 'react'
import { api, fmtDate, localizeDates, type Decision } from '../api'
import { Banner, Icon, Sheet } from '../ui'
import { WorkoutMatch } from './ActivityMatch'
import { t } from '../i18n'
import { tabHash } from '../routes'

// Missed sessions and breaks: the plan adapts instead of leaving holes (see backend training/replan.py).
type Missed = { id: number; date: string; title: string; key: boolean; slot: { date: string; replaces_id: number | null; replaces_title: string | null } | null }
export type ReplanCheck = { missed: Missed[]; match_review?: { workout_id: number; title: string }[]; days_since_run: number | null; suggest_break: boolean; decision?: Decision }
type BreakRes = { changed: number; vdot: number; notes: string[]; rebuild: boolean; easy_days: number }

const day = (d: string) => fmtDate(d, { weekday: 'long', day: 'numeric' })

export function BreakForm({ initialDays, onDone }: { initialDays?: number | null; onDone: (msg: string) => void }) {
  const [days, setDays] = useState(String(initialDays ?? 5))
  const [reason, setReason] = useState('illness')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  return (
    <form className="stack" style={{ gap: 10 }} onSubmit={async (e) => {
      e.preventDefault()
      setBusy(true)
      setErr(null)
      try {
        const r = await api.post<BreakRes>('/api/replan/break', { days: +days, reason })
        const adjusted = t('replan.planAdjustedReturnRunning', { n: r.changed, days: t('common.durationDays', { n: r.easy_days }) })
        onDone(`${adjusted} ${r.notes.join(' ')}${r.rebuild ? ` ${t('replan.afterSuchLongBreak')}` : ''}`)
      } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
    }}>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field" style={{ width: 120 }}>{t('replan.daysOff')}<input type="number" min={1} max={120} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} /></label>
        <label className="field grow">{t('replan.reason')}
          <select value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="illness">{t('replan.illness')}</option><option value="injury">{t('replan.injuryNiggle')}</option><option value="travel">{t('replan.travelWork')}</option><option value="other">{t('replan.other')}</option>
          </select>
        </label>
      </div>
      <p className="small muted" style={{ margin: 0 }}>{t('replan.closesWorkoutsDidnT')}</p>
      <div className="row"><button className="btn btn-primary btn-sm" disabled={busy || !+days}>{t('replan.adjustPlan')}</button>{err && <span className="err small">{err}</span>}</div>
    </form>
  )
}

export function ReplanCard({ data, onChanged, hasPlan = true }: { data: ReplanCheck | null; onChanged: () => void; hasPlan?: boolean }) {
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [brk, setBrk] = useState(false)
  const [review, setReview] = useState<number | null>(null)
  if (!data) return null
  const keys = hasPlan ? data.missed.filter((m) => m.key) : []
  const suggestBreak = hasPlan && data.suggest_break
  const paused = data.decision?.reason === 'activity_coverage_missing'
  if (!keys.length && !suggestBreak && !msg && !data.match_review?.length && !paused) return null
  const act = async (id: number, accept: boolean) => {
    setBusy(true)
    try {
      const r = await api.post<ReplanCheck & { message: string }>('/api/replan', { workout_id: id, accept })
      setMsg(localizeDates(r.message)); onChanged()
    } catch (e) { setMsg(`Error: ${(e as Error).message}`) } finally { setBusy(false) }
  }
  return (
    <div className="card">
      <div className="card-head"><span className="micro">{t('replan.planAdjustments')}</span><Icon name="calendar" size={18} /></div>
      {paused && <Banner tone="info">{t('replan.activityChecksPaused')} <a href={`${tabHash('settings')}/devices`}>{t('settings.syncCoverage')}</a></Banner>}
      {data.match_review?.map((item) => <div key={item.workout_id} className="row spread">
        <b>{item.title}</b><button className="btn btn-sm" onClick={() => setReview(item.workout_id)}>{t('match.review')}</button>
      </div>)}
      {review != null && <Sheet title={t('match.title')} onClose={() => setReview(null)}>
        <WorkoutMatch id={review} onChange={() => { setReview(null); onChanged() }} />
      </Sheet>}
      {suggestBreak && !brk && (
        <div className="stack" style={{ gap: 8 }}>
          <div><b>{t('replan.haventRunDays', { days: t('common.durationDays', { n: data.days_since_run ?? 0 }) })}</b> <span className="text-2">{t('replan.haveHadBreakIll')}</span></div>
          <div className="row"><button className="btn btn-sm btn-primary" onClick={() => setBrk(true)}>{t('replan.yesAdjust')}</button></div>
        </div>
      )}
      {brk && <BreakForm initialDays={data.days_since_run} onDone={(m) => { setMsg(m); setBrk(false); onChanged() }} />}
      {keys.map((m) => (
        <div key={m.id} className="stack" style={{ gap: 6, marginTop: 10 }}>
          <div>{t('replan.didntDo')} <b>“{m.title}”</b> ({day(m.date)}).</div>
          {m.slot ? (
            <>
              <div className="small text-2">{t('replan.iMove')} <b>{day(m.slot.date)}</b>{m.slot.replaces_title ? <> {t('replan.instead')} “{m.slot.replaces_title}”</> : ''}{t('replan.withoutTwoHardDays')}</div>
              <div className="row">
                <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => act(m.id, true)}>{t('replan.reschedule')}</button>
                <button className="btn btn-sm" disabled={busy} onClick={() => act(m.id, false)}>{t('replan.letGo')}</button>
              </div>
            </>
          ) : (
            <div className="row">
              <span className="small text-2 grow">{t('replan.noSlotWeekWithout')}</span>
              <button className="btn btn-sm" disabled={busy} onClick={() => act(m.id, false)}>{t('replan.ok')}</button>
            </div>
          )}
        </div>
      ))}
      {msg && <div style={{ marginTop: 10 }}><Banner tone={msg.startsWith('Error') ? 'bad' : 'ok'}>{localizeDates(msg)}</Banner></div>}
    </div>
  )
}
