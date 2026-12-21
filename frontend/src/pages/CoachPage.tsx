import { Button, ButtonLink, Card, Chip, Inline } from '../design'
import { useEffect, useRef, useState } from 'react'
import { api, useApi } from '../api'
import { Help, Banner, Icon, Markdown } from '../ui'
import { getLang, t } from '../i18n'
import { tabHash } from '../routes'

type Msg = { role: 'user' | 'assistant' | 'tool'; text: string; tools?: string[] }
type Info = { provider: string; model: string; configured: boolean; demo?: boolean }

const SUGGESTIONS = [
  t('coach.reviewToday'),
  t('coach.reviewMyLastWeek'),
  t('coach.whatTimeCouldI'),
  t('coach.findRacesNextMonth'),
  t('coach.myHrvLowWhat'),
]
const TOOL_LABEL: Record<string, string> = {
  get_athlete_profile: t('coach.readProfile'), update_athlete_profile: t('coach.updatedProfile'), get_plan_overview: t('coach.checkedPlan'),
  get_workouts: t('coach.lookedUpWorkouts'), get_recent_activities: t('coach.checkedActivities'), get_readiness: t('coach.checkedReadiness'),
  get_training_load: t('coach.analysedTrainingLoad'), calculate_vdot: t('coach.calculatedVdot'), create_workout: t('coach.createdChangedWorkout'),
  delete_workout: t('coach.deletedWorkout'), move_workout: t('coach.movedWorkout'), add_extra_run: t('coach.addedRun'),
  generate_plan: t('coach.generatedPlan'), adapt_today_to_readiness: t('coach.adjustedToday'), not_feeling_100: t('coach.reducedLoad'),
  push_to_garmin: t('coach.sentGarmin'), get_personal_records: t('coach.lookedUpRecords'), get_race_predictions: t('coach.calculatedPredictions'),
  get_nutrition: t('coach.readNutrition'), search_foods: t('coach.searchedFoods'), import_usda_food: t('coach.importedFood'),
  create_food: t('coach.createdFood'), create_recipe: t('coach.createdRecipe'), set_food_favorite: t('coach.updatedFavorites'),
  get_food: t('coach.readFood'), update_food: t('coach.updatedFood'), update_recipe: t('coach.updatedRecipe'), delete_food: t('coach.deletedFood'),
  log_food: t('coach.loggedFood'), update_meal_entry: t('coach.updatedMeal'), delete_meal_entry: t('coach.deletedEntry'),
  update_nutrition_targets: t('coach.updatedNutritionTargets'),
  list_races: t('coach.checkedRaces'), search_race_calendar: t('coach.searchedRaceCalendar'), add_race: t('coach.addedRace'), delete_race: t('coach.removedRace'),
  get_missed_sessions: t('coach.checkedMissedSessions'), reschedule_missed: t('coach.rescheduledSession'), report_break: t('coach.plannedReturn'),
}
const CHANGES = /workout|plan|garmin|feeling|adapt|calculate|race|extra/
const PROVIDER_NAME: Record<string, string> = { anthropic: 'Claude (API)', gemini: 'Gemini', nvidia: 'NVIDIA', ollama: 'Ollama (local)', groq: 'Groq', openrouter: 'OpenRouter', openai: 'OpenAI' }

export default function CoachPage({ active, onChange }: { active: boolean; onChange: () => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const info = useApi<Info>(active ? '/api/coach/info' : null)
  const historyRequested = useRef(false)
  const messages = useRef<HTMLDivElement>(null)
  const ta = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!active || historyRequested.current) return
    historyRequested.current = true
    api.get<Msg[]>('/api/chat').then((history) => {
      setMsgs((current) => current.length ? current : history)
    }).catch(() => { historyRequested.current = false })
  }, [active])
  useEffect(() => {
    const el = messages.current
    if (active && el) el.scrollTop = el.scrollHeight
  }, [active, msgs, busy, failure])
  useEffect(() => {
    const el = ta.current
    if (active && el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 160)}px` }
  }, [active, text])

  const [status, setStatus] = useState<string | null>(null)

  const send = async (q: string) => {
    if (!q.trim() || busy) return
    setText('')
    setStatus(null)
    setFailure(null)
    const base: Msg[] = [...msgs, { role: 'user', text: q }]
    setMsgs(base)
    setBusy(true)
    const tools: string[] = []
    let answer = ''
    let restoreDraft = false
    let quotaMessage = ''
    // live view: the whole turn (tool chips + answer so far) is re-rendered on every event
    const render = () => setMsgs([...base, ...(tools.length ? [{ role: 'tool' as const, text: '', tools: [...tools] }] : []),
      ...(answer ? [{ role: 'assistant' as const, text: answer }] : [])])
    try {
      const r = await fetch('/api/chat/stream', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Language': getLang() }, body: JSON.stringify({ message: q }) })
      restoreDraft = [401, 403, 422].includes(r.status)
      if (r.status === 401) { window.dispatchEvent(new Event('openrun:auth')); throw new Error(t('coach.sessionExpired')) }
      if (!r.ok || !r.body) throw new Error(`Error ${r.status}`)
      const reader = r.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let complete = false
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i).replace(/^data: /, '')
          buf = buf.slice(i + 2)
          if (!line.trim()) continue
          const ev = JSON.parse(line) as { type: string; delta?: string; name?: string; text?: string; reply?: string; error?: boolean; code?: string; tools?: { tool: string }[] }
          if (ev.type === 'text' && ev.delta) { answer += ev.delta; setStatus(null) }
          else if (ev.type === 'tool' && ev.name) {
            tools.push(ev.name)
            answer = '' // text written before a tool call was the model "thinking aloud"; the final reply comes after
            setStatus(TOOL_LABEL[ev.name] ?? ev.name)
          } else if (ev.type === 'status' && ev.text) setStatus(ev.text)
          else if (ev.type === 'done') {
            if (ev.error) {
              if (ev.code === 'quota') {
                restoreDraft = true
                quotaMessage = ev.reply ?? ''
              }
              for (const { tool } of ev.tools ?? []) if (!tools.includes(tool)) tools.push(tool)
              throw new Error()
            }
            complete = true
            answer = ev.reply || answer
            if ((ev.tools ?? []).some((x) => CHANGES.test(x.tool))) onChange()
          }
          render()
        }
      }
      if (!complete) throw new Error()
    } catch {
      if (tools.some((tool) => CHANGES.test(tool))) onChange()
      // The server can save the prompt before streaming the first event. Only an
      // explicit rejection is safe to put back in the composer for resubmission.
      const rejected = restoreDraft && !tools.length && !answer
      if (rejected) {
        setMsgs(base.slice(0, -1))
        setText((draft) => draft || q)
      } else render()
      setFailure(quotaMessage || (rejected
        ? t('coach.replyInterruptedRetry')
        : t('coach.replyInterruptedFollowUp')))
    } finally {
      setBusy(false)
      setStatus(null)
    }
  }

  return (
    <div className="chat" hidden={!active}>
      <Inline className="chat-toolbar spread">
        {info.data?.configured && !info.data.demo && (
          <details className="small"><summary>{t('navigation.aiCoach')}</summary><Chip>
            <Icon name="sparkles" size="sm" />{PROVIDER_NAME[info.data.provider] ?? info.data.provider} · {info.data.model}<Help label={t('navigation.aiCoach')} text={t('help.provider')} />
          </Chip></details>
        )}
        {msgs.length > 0 && <Button variant="ghost" size="sm" disabled={busy} onClick={() => { if (window.confirm(t('coach.confirmClear'))) api.del('/api/chat').then(() => { setMsgs([]); setFailure(null) }).catch(e => setFailure(e.message)) }}><Icon name="plus" size="sm" />{t('coach.newConversation')}</Button>}
      </Inline>
      <div className="msgs" ref={messages} aria-live="polite">
        {info.error && <Banner tone="bad">{info.error} <Button onClick={info.reload}>{t('common.retry')}</Button></Banner>}
        {info.data && (info.data.demo || !info.data.configured) && <Card className="coach-empty vstack">
          <Icon name="message" size="display" /><h2>{info.data.demo ? t('coach.aiCoachOffDemo') : t('coach.coachHasNoAi')}</h2>
          <Inline><ButtonLink variant="primary" href={tabHash('today')}>{t('navigation.today')}<Icon name="chevronRight" /></ButtonLink>
            {!info.data.demo && <ButtonLink href={`${tabHash('settings')}/coach`}>{t('coach.settingsAiCoach')}</ButtonLink>}</Inline>
        </Card>}
        {msgs.length === 0 && info.data?.configured && !info.data.demo && (
          <Card>
            <p className="text-2">{t('coach.askAnythingCoachReads')}</p>
            <Inline>{SUGGESTIONS.map((s) => <Button key={s} size="sm" className="btn-wrap" onClick={() => send(s)}>{s}</Button>)}</Inline>
          </Card>
        )}
        {msgs.map((m, i) => m.role === 'tool' ? (
          <div key={i} className="toolcard">
            {[...new Set(m.tools)].map((x) => <Chip key={x}><Icon name={CHANGES.test(x) ? 'zap' : 'check'} size="sm" />{TOOL_LABEL[x] ?? x}</Chip>)}
          </div>
        ) : (
          <div key={i} className={`msg ${m.role}`}>{m.role === 'assistant' ? <Markdown text={m.text} /> : m.text}</div>
        ))}
        {busy && <div className="toolcard"><Chip><Icon name="refresh" size="sm" className="spin" />{status ? `${status}…` : t('coach.thinking')}</Chip></div>}
        {failure && <Banner tone="bad">{failure} <a href={tabHash('settings')}>{t('coach.settingsAiCoach')}</a></Banner>}
      </div>
      {info.data?.configured && !info.data.demo && <form className="composer" onSubmit={(e) => { e.preventDefault(); send(text) }}>
        <label className="sr-only" htmlFor="coach-input">{t('coach.messageCoach')}</label>
        <textarea id="coach-input" ref={ta} rows={1} value={text} placeholder={t('coach.writeCoach')} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(text) } }} />
        <Button variant="primary" iconOnly type="submit" disabled={busy || !text.trim()} aria-label={t('common.send')}><Icon name="send" /></Button>
      </form>}
    </div>
  )
}
