import { Button, Card, CardHeader, Field, Inline, Stack } from '../design'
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
    <Stack as="form" className="gap-2" onSubmit={async (e) => {
      e.preventDefault()
      setBusy(true)
      setErr(null)
      try {
        const r = await api.post<BreakRes>('/api/replan/break', { days: +days, reason })
        const adjusted = t('replan.planAdjustedReturnRunning', { n: r.changed, days: t('common.durationDays', { n: r.easy_days }) })
        onDone(`${adjusted} ${r.notes.join(' ')}${r.rebuild ? ` ${t('replan.afterSuchLongBreak')}` : ''}`)
      } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
    }}>
      <Inline className="align-items-end">
        <Field className="short-field">{t('replan.daysOff')}<input type="number" min={1} max={120} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} /></Field>
        <Field className="grow">{t('replan.reason')}
          <select value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="illness">{t('replan.illness')}</option><option value="injury">{t('replan.injuryNiggle')}</option><option value="travel">{t('replan.travelWork')}</option><option value="other">{t('replan.other')}</option>
          </select>
        </Field>
      </Inline>
      <p className="small muted m-0">{t('replan.closesWorkoutsDidnT')}</p>
      <Inline><Button variant="primary" size="sm" type="submit" disabled={busy || !+days}>{t('replan.adjustPlan')}</Button>{err && <span className="err small">{err}</span>}</Inline>
    </Stack>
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
    <Card>
      <CardHeader><span className="micro">{t('replan.planAdjustments')}</span><Icon name="calendar" /></CardHeader>
      {paused && <Banner tone="info">{t('replan.activityChecksPaused')} <a href={`${tabHash('settings')}/devices`}>{t('settings.syncCoverage')}</a></Banner>}
      {data.match_review?.map((item) => <Inline key={item.workout_id} className="spread">
        <b>{item.title}</b><Button size="sm" onClick={() => setReview(item.workout_id)}>{t('match.review')}</Button>
      </Inline>)}
      {review != null && <Sheet title={t('match.title')} onClose={() => setReview(null)}>
        <WorkoutMatch id={review} onChange={() => { setReview(null); onChanged() }} />
      </Sheet>}
      {suggestBreak && !brk && (
        <Stack className="gap-2">
          <div><b>{t('replan.haventRunDays', { days: t('common.durationDays', { n: data.days_since_run ?? 0 }) })}</b> <span className="text-2">{t('replan.haveHadBreakIll')}</span></div>
          <Inline><Button variant="primary" size="sm" onClick={() => setBrk(true)}>{t('replan.yesAdjust')}</Button></Inline>
        </Stack>
      )}
      {brk && <BreakForm initialDays={data.days_since_run} onDone={(m) => { setMsg(m); setBrk(false); onChanged() }} />}
      {keys.map((m) => (
        <Stack key={m.id} className="gap-2 mt-2">
          <div>{t('replan.didntDo')} <b>“{m.title}”</b> ({day(m.date)}).</div>
          {m.slot ? (
            <>
              <div className="small text-2">{t('replan.iMove')} <b>{day(m.slot.date)}</b>{m.slot.replaces_title ? <> {t('replan.instead')} “{m.slot.replaces_title}”</> : ''}{t('replan.withoutTwoHardDays')}</div>
              <Inline>
                <Button variant="primary" size="sm" disabled={busy} onClick={() => act(m.id, true)}>{t('replan.reschedule')}</Button>
                <Button size="sm" disabled={busy} onClick={() => act(m.id, false)}>{t('replan.letGo')}</Button>
              </Inline>
            </>
          ) : (
            <Inline>
              <span className="small text-2 grow">{t('replan.noSlotWeekWithout')}</span>
              <Button size="sm" disabled={busy} onClick={() => act(m.id, false)}>{t('replan.ok')}</Button>
            </Inline>
          )}
        </Stack>
      ))}
      {msg && <div className="mt-2"><Banner tone={msg.startsWith('Error') ? 'bad' : 'ok'}>{localizeDates(msg)}</Banner></div>}
    </Card>
  )
}
