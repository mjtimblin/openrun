import { weightUnit, weightValue, weightKg, fmtDistance } from '../units'
import { useEffect, useState } from 'react'
import { api, fmtDate, type PlanWeek } from '../api'
import { PlanForm } from '../pages/PlanPage'
import { GarminCard, HistoryImportCard } from '../pages/SettingsPage'
import { Banner, Icon } from '../ui'
import { t } from '../i18n'
import { tabHash } from '../routes'
import { browserTimezone, trainingTimezoneChanged } from '../trainingDay'

// First run for a new user: about you → where your runs come from → goal and plan → done.
export type OnbState = { done: boolean; needed: boolean; activities: number; garmin: boolean; profile: boolean; weekly_km: number | null; longest_km: number | null; vdot: number | null }

const STEPS = [t('onboarding.about'), t('common.data'), t('onboarding.goal'), t('onboarding.ready')]

function AboutYou({ name, onNext }: { name: string; onNext: () => void }) {
  const [a, setA] = useState({ name, sex: 'male', age: '', weight_kg: '', max_hr: '', rest_hr: '' })
  const [savedWeight, setSavedWeight] = useState<number | null>(null)
  const [weightEdited, setWeightEdited] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [timezone, setTimezone] = useState(browserTimezone)
  const set = (k: string, v: string) => setA((p) => ({ ...p, [k]: v }))
  const num = (v: string) => (v.trim() === '' ? null : +v)
  useEffect(() => {  // coming back to this step: show what was saved
    api.get<Record<string, string | number | null>>('/api/athlete').then((x) => { setSavedWeight(x.weight_kg == null ? null : +x.weight_kg); setA((p) => ({
      ...p, sex: String(x.sex ?? p.sex),
      ...Object.fromEntries((['age', 'weight_kg', 'max_hr', 'rest_hr'] as const).filter((k) => x[k] != null).map((k) => [k, String(k === 'weight_kg' ? +weightValue(+x[k]!).toFixed(2) : x[k])])),
    })) }).catch(() => {})
    api.get<{ timezone: string | null }>('/api/settings').then((st) => { if (st.timezone) setTimezone(st.timezone) }).catch(() => {})
  }, [])
  return (
    <form className="stack" onSubmit={async (e) => {
      e.preventDefault()
      setErr(null)
      try {
        await api.put('/api/athlete', { name: a.name, sex: a.sex, age: num(a.age), weight_kg: weightEdited ? (num(a.weight_kg) == null ? null : weightKg(+a.weight_kg)) : savedWeight, max_hr: num(a.max_hr), rest_hr: num(a.rest_hr) })
        await api.put('/api/settings', { timezone: timezone.trim() || null })
        trainingTimezoneChanged()
        onNext()
      } catch (e) { setErr((e as Error).message) }
    }}>
      <p className="text-2" style={{ margin: 0 }}>{t('onboarding.setsHeartRateZones')}</p>
      <div className="form-grid">
        <label className="field">{t('common.name')}<input value={a.name} onChange={(e) => set('name', e.target.value)} /></label>
        <label className="field">{t('common.sex')}<select value={a.sex} onChange={(e) => set('sex', e.target.value)}><option value="male">{t('common.male')}</option><option value="female">{t('common.female')}</option></select></label>
        <label className="field">{t('common.age')}<input type="number" inputMode="numeric" min={10} max={100} required value={a.age} onChange={(e) => set('age', e.target.value)} /></label>
        <label className="field">{t('onboarding.weight', { unit: weightUnit() })}<input type="number" inputMode="decimal" min={weightValue(30)} max={weightValue(200)} step="any" value={a.weight_kg} onChange={(e) => { setWeightEdited(true); set('weight_kg', e.target.value) }} /></label>
        <label className="field">{t('onboarding.maxHrOptional')}<input type="number" inputMode="numeric" min={120} max={230} value={a.max_hr} onChange={(e) => set('max_hr', e.target.value)} /></label>
        <label className="field">{t('onboarding.restingHrOptional')}<input type="number" inputMode="numeric" min={30} max={100} value={a.rest_hr} onChange={(e) => set('rest_hr', e.target.value)} /></label>
        <label className="field">{t('settings.trainingTimezone')}<input value={timezone} placeholder={t('settings.serverTimezone')} onChange={(e) => setTimezone(e.target.value)} /></label>
      </div>
      <div className="row"><button className="btn btn-primary">{t('onboarding.continue')}<Icon name="chevronRight" size={16} /></button>{err && <span className="err small">{err}</span>}</div>
    </form>
  )
}

function YourData({ st, refresh, onNext }: { st: OnbState; refresh: () => Promise<void>; onNext: () => void }) {
  const [pick, setPick] = useState<'garmin' | 'files' | null>(st.garmin ? 'garmin' : null)
  const opts: [typeof pick, string, string][] = [
    ['garmin', t('onboarding.iHaveGarminWatch'), t('onboarding.syncsActivitiesSleepHrv')],
    ['files', t('onboarding.anotherWatchStrava'), t('onboarding.uploadStravaExportZip')],
  ]
  return (
    <div className="stack">
      <p className="text-2" style={{ margin: 0 }}>{t('onboarding.historyPlanStartsReal')}</p>
      <div className="choice-grid">
        {opts.map(([k, title, d]) => (
          <button key={k} type="button" className={`choice${pick === k ? ' on' : ''}`} aria-pressed={pick === k} onClick={() => setPick(k)}>
            <Icon name={k === 'garmin' ? 'watch' : 'upload'} /><b>{title}</b><span className="small muted">{d}</span>
          </button>
        ))}
      </div>
      {pick === 'garmin' && <GarminCard onChange={refresh} />}
      {pick === 'files' && <HistoryImportCard />}
      {st.activities > 0 && <Banner tone="ok">{t('onboarding.activitiesLoaded', { n: st.activities })}{st.weekly_km != null ? ` · ${t('onboarding.recentAverageWeek', { distance: fmtDistance(st.weekly_km * 1000, 1) })}` : ''}.</Banner>}
      <div className="row">
        <button className="btn btn-primary" onClick={() => refresh().then(onNext)}>{st.activities ? t('onboarding.continue') : t('onboarding.continueWithoutData')}<Icon name="chevronRight" size={16} /></button>
      </div>
    </div>
  )
}

export default function Onboarding({ name, onFinish }: { name: string; onFinish: () => void }) {
  const [step, setStep] = useState(0)
  const [week, setWeek] = useState<PlanWeek>()
  const [st, setSt] = useState<OnbState | null>(null)
  const refresh = () => api.get<OnbState>('/api/onboarding').then(setSt).catch(() => {})
  useEffect(() => { refresh() }, [])
  useEffect(() => {  // pick up Garmin syncs / file imports finishing while on the data step
    if (step !== 1) return
    const id = window.setInterval(refresh, 4000)
    return () => window.clearInterval(id)
  }, [step])
  const finish = () => api.post('/api/onboarding/done').then(onFinish)
  if (!st) return null
  const initial: Record<string, unknown> = {}
  if (st.weekly_km) initial.current_weekly_km = st.weekly_km
  if (st.longest_km) initial.longest_recent_run_km = st.longest_km
  return (
    <div className="stack" style={{ maxWidth: 820 }}>
      <div className="card stack">
        <div className="row spread">
          <h2 style={{ margin: 0 }}>{step === 0 ? `${t('onboarding.hi')}${name ? `, ${name}` : ''} 👋` : STEPS[step]}</h2>
          {step < 3 && <button className="btn btn-ghost btn-sm" onClick={finish}>{t('onboarding.skipNow')}</button>}
        </div>
        <ol className="onb-steps" aria-label={t('common.steps')}>
          {STEPS.map((s, i) => <li key={s} className={i === step ? 'on' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>{i < step ? <Icon name="check" size={14} /> : i + 1} {s}</li>)}
        </ol>
        {step === 0 && <AboutYou name={name} onNext={() => setStep(1)} />}
        {step === 1 && <YourData st={st} refresh={refresh} onNext={() => setStep(2)} />}
        {step === 1 && <div><button className="btn" onClick={() => setStep(0)}>← {t('common.back')}</button></div>}
        {step === 3 && (
          <div className="stack">
            <p style={{ margin: 0 }}>{t('onboarding.planReadyEveryMorning')}</p>
            {week && <section>
              <h3>{fmtDate(week.start)} – {fmtDate(week.end)} · {fmtDistance(week.planned_km * 1000, 1)}</h3>
              {week.workouts.map(w => <p className="row spread" key={w.id}><b>{fmtDate(w.date)}</b> {w.title}</p>)}
            </section>}
            <ul className="small text-2" style={{ margin: 0, paddingLeft: 18 }}>
              <li>{t('onboarding.todayShowsWorkoutDay')}</li>
              <li>{t('onboarding.ifMissKeySession')}</li>
              <li>{t('onboarding.turnAlerts')} <a href={`${tabHash('settings')}/notifications`} onClick={finish}>{t('onboarding.settingsNotifications')}</a> {t('onboarding.iphoneFirstAddApp')}</li>
              <li>{t('onboarding.aiCoachAnswersQuestions')}</li>
            </ul>
            <div className="row"><button className="btn btn-primary" onClick={finish}>{t('onboarding.start')}<Icon name="chevronRight" size={16} /></button></div>
          </div>
        )}
      </div>
      {step === 2 && <PlanForm initial={initial} onCreated={plan => { setWeek(plan.weeks.find(w => w.index === 1)); setStep(3) }} onCancel={() => setStep(1)} />}
    </div>
  )
}
