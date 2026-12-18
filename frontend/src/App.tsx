import { Button, ButtonLink, Card, Field, Inline } from './design'
import { setUnitSystem, type UnitSystem } from './units'
import { Fragment, useCallback, useEffect, useState } from 'react'
import { api, TrainingDataVersion, type GStatus, type Plan } from './api'
import { TrainingDay } from './trainingDay'
import CoachPage from './pages/CoachPage'
import ActivitiesPage from './pages/ActivitiesPage'
import PlanPage from './pages/PlanPage'
import ProgressPage from './pages/ProgressPage'
import NutritionPage from './pages/NutritionPage'
import StrengthPage from './pages/StrengthPage'
import RacesPage from './pages/RacesPage'
import SettingsPage from './pages/SettingsPage'
import TodayPage from './pages/TodayPage'
import Onboarding, { type OnbState } from './components/Onboarding'
import PrivacySheet from './components/Privacy'
import Tour from './components/Tour'
import { REPO_URL } from './project'
import { Banner, Icon, Segmented, type IconName } from './ui'
import { getLang, LANGS, setLang, t, type Lang } from './i18n'
import { inviteCode, localizeHash, resetCode, tabFromHash, tabHash, tabSlug, type Tab } from './routes'

const PRIMARY: [Tab, string, IconName][] = [
  ['today', t('navigation.today'), 'home'],
  ['plan', t('navigation.plan'), 'calendar'],
  ['strength', t('common.strength'), 'dumbbell'],
  ['activities', t('navigation.activities'), 'activity'],
  ['progress', t('navigation.progress'), 'trophy'],
  ['nutrition', t('nutrition.title'), 'utensils'],
]
const TITLES: Record<Tab, string> = { strength: t('common.strength'), today: t('navigation.today'), plan: t('navigation.plan'), activities: t('navigation.activities'), races: t('navigation.races'), progress: t('navigation.progress'), nutrition: t('nutrition.title'), coach: t('navigation.aiCoach'), settings: t('navigation.settings') }

const readHash = (): Tab => tabFromHash() ?? 'today'

function ago(isoTs?: string | null) {
  if (!isoTs) return t('common.never')
  const m = Math.round((Date.now() - new Date(isoTs).getTime()) / 60000)
  return m < 1 ? t('app.now') : m < 60 ? t('time.minutesAgo', { n: m }) : m < 1440 ? t('time.hoursAgo', { n: Math.round(m / 60) }) : t('time.daysAgo', { n: Math.round(m / 1440) })
}

function SyncChip({ st, onSynced }: { st: GStatus | null; onSynced: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  if (!st) return null
  if (!st.connected) {
    const label = st.state === 'unavailable' ? t('app.garminTemporarilyUnavailable')
      : st.state === 'reconnect_required' ? t('app.reconnectGarmin') : t('app.connectGarmin')
    return <a className="chip chip-warn" href={`${tabHash('settings')}/devices`} title={st.error ?? label} aria-label={label}><Icon name="watch" size="sm" /><span className="topbar-label">{label}</span></a>
  }
  return (
    <Button variant="ghost" size="sm" disabled={busy} title={err ?? t('app.syncGarmin')} aria-label={t('app.syncGarmin')}
      onClick={async () => {
        setBusy(true)
        setErr(null)
        try { await api.post('/api/garmin/sync?days=14'); onSynced() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
      }}>
      <Icon name="refresh" size="sm" className={busy ? 'spin' : ''} />
      <span className="small">{busy ? t('app.syncing') : err ? t('app.syncFailed') : <><span className="topbar-label">{t('app.sync')} </span>{ago(st.last_sync)}</>}</span>
    </Button>
  )
}

export type Me = { id: number; username: string; name: string; is_admin: boolean; lang?: Lang | null; is_demo?: boolean }

const inviteFromHash = () => inviteCode()
const resetFromHash = () => resetCode()

function AuthScreen({ onOk }: { onOk: () => void }) {
  const [code, setCode] = useState<string | null>(inviteFromHash)
  const [resetCode, setResetCode] = useState<string | null>(resetFromHash)
  const [username, setUsername] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [privacy, setPrivacy] = useState(false)
  const [showPrivacy, setShowPrivacy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [forgot, setForgot] = useState(false)
  const [signup, setSignup] = useState(false)
  const [openSignup, setOpenSignup] = useState(false)
  const [invite, setInvite] = useState<{ ok: boolean; note?: string } | null>(null)
  const [resetFor, setResetFor] = useState<{ username: string; name: string } | null>(null)
  useEffect(() => {
    if (!code) return
    let current = true
    api.get<{ ok: boolean; note?: string }>(`/api/auth/invite/${code}`).then((r) => {
      if (!current) return
      setInvite(r)
      if (r.note) setName((n) => n || r.note || '')
    }).catch((e) => { if (current) setErr((e as Error).message) })
    return () => { current = false }
  }, [code])
  useEffect(() => {
    if (!resetCode) return
    let current = true
    api.get<{ username: string; name: string }>(`/api/auth/reset/${resetCode}`).then((r) => {
      if (!current) return
      setResetFor(r)
      setUsername(r.username)
    }).catch((e) => { if (current) setErr((e as Error).message) })
    return () => { current = false }
  }, [resetCode])
  // A link opened while this screen is already mounted (or a different token in the same tab)
  // must switch mode and drop the previous token's data instead of keeping it active.
  useEffect(() => {
    const onHash = () => {
      const nextCode = inviteFromHash()
      const nextReset = resetFromHash()
      setCode(nextCode)
      setResetCode(nextReset)
      setSignup(false)
      setInvite(null)
      setResetFor(null)
      setErr(null)
      setPassword('')
      if (nextCode) setName('')
      if (nextReset) setUsername('')
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const mode: 'login' | 'register' | 'reset' = resetCode ? 'reset' : code || signup ? 'register' : 'login'
  const [demo, setDemo] = useState(false)
  useEffect(() => { api.get<{ demo?: boolean; open_signup: boolean }>('/api/auth').then((r) => { setDemo(!!r.demo); setOpenSignup(r.open_signup) }).catch(() => {}) }, [])
  const toLogin = () => {
    setCode(null); setResetCode(null); setSignup(false); setErr(null); setPassword(''); setPrivacy(false)
    window.location.hash = ''
  }
  const intro = mode === 'register' ? t('app.createAccountDataPlan')
    : mode === 'reset' ? (resetFor ? t('app.hiChooseNewPassword', { name: resetFor.name || resetFor.username }) : t('app.checkingLink'))
      : t('app.signSeePlan')
  const newPw = mode !== 'login'
  return (
    <div className="center-screen">
      <Card as="form" className="vstack compact-panel text-center" onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setErr(null)
        try {
          if (mode === 'register') await api.post('/api/auth/register', { code: code ?? '', username, name, password, privacy })
          else if (mode === 'reset') await api.post('/api/auth/reset', { code: resetCode, password })
          else await api.post('/api/auth', { username, password })
          if (newPw) window.location.hash = tabSlug('today')
          onOk()
        } catch (x) { setErr((x as Error).message) } finally { setBusy(false) }
      }}>
        <div>
          <img className="rounded-mark" src="/icon.svg" width={56} height={56} alt="" />
          <h2 className="mt-3">OpenRun</h2>
          <p className="small muted">{intro}</p>
          {mode === 'register' && code && invite === null && !err && <p className="small muted">{t('app.checkingInvitation')}</p>}
        </div>
        <Field className="text-start">{t('auth.username')}
          <input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} autoComplete="username" autoCapitalize="none"
            autoCorrect="off" spellCheck={false} autoFocus={mode !== 'reset'} readOnly={mode === 'reset'} required />
        </Field>
        {mode === 'register' && <p className="small muted text-start m-0">{t('app.lowercaseLettersNumbersNo')}</p>}
        {mode === 'register' && (
          <Field className="text-start">{t('common.name')}
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder={t('app.howCoachWillCall')} />
          </Field>
        )}
        <Field className="text-start">{mode === 'reset' ? t('common.newPassword') : t('auth.password')}
          <Inline className="flex-nowrap">
            <input className="grow" type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
              autoComplete={newPw ? 'new-password' : 'current-password'} minLength={newPw ? 10 : undefined} autoFocus={mode === 'reset'} required />
            <Button type="button" variant="ghost" iconOnly aria-label={showPw ? t('app.hidePassword') : t('app.showPassword')}
              aria-pressed={showPw} onClick={() => setShowPw(!showPw)}><Icon name={showPw ? 'eyeOff' : 'eye'} /></Button>
          </Inline>
        </Field>
        {newPw && (
          <p className="small muted text-start m-0">
            {t('auth.passwordRequirements')}
            {password && password.length < 10 && <> <b>{t('app.more', { n: 10 - password.length })}</b></>}
          </p>
        )}
        {mode === 'register' && (
          <Inline as="label" className="small text-start flex-nowrap align-items-start clickable">
            <input className="mt-1" type="checkbox" checked={privacy} onChange={(e) => setPrivacy(e.target.checked)} required />
            <span>{t('app.iHaveRead')} <button type="button" className="linkbtn" onClick={() => setShowPrivacy(true)}>{t('app.privacyNotice')}</button></span>
          </Inline>
        )}
        <Button variant="primary" type="submit" className="w-100" disabled={busy || !username || !password || (mode === 'register' && !privacy) || (mode === 'reset' && !resetFor)}>
          {mode === 'register' ? t('auth.createAccount') : mode === 'reset' ? t('app.saveSign') : t('auth.signIn')}
        </Button>
        {err && <Banner tone="bad">{err}</Banner>}
        {mode !== 'login'
          ? <Button type="button" variant="ghost" size="sm" onClick={toLogin}>{t('app.iAlreadyHaveAccount')}</Button>
          : <>
            <Button type="button" variant="ghost" size="sm" aria-expanded={forgot} onClick={() => setForgot(!forgot)}>{t('app.forgotPassword')}</Button>
            {forgot && <p className="small muted m-0">{t('app.askWhoeverRunsApp')}</p>}
            {openSignup
              ? <Button type="button" variant="ghost" size="sm" onClick={() => { setErr(null); setPassword(''); setSignup(true) }}>{t('auth.createAccount')}</Button>
              : <p className="small muted m-0">{t('app.noAccountAskWhoever')}</p>}
          </>}
        {mode === 'login' && demo && (
          <Button type="button" className="w-100" disabled={busy} onClick={async () => {
            setBusy(true)
            try { await api.post('/api/auth/demo'); onOk() } catch (x) { setErr((x as Error).message) } finally { setBusy(false) }
          }}><Icon name="sparkles" />{t('app.tryDemo')}</Button>
        )}
        <Inline className="small justify-content-center gap-1">
          {LANGS.map(([code, label]) => (
            <Button key={code} type="button" variant="ghost" size="sm" aria-pressed={code === getLang()} onClick={() => setLang(code)}>{label}</Button>
          ))}
        </Inline>
      </Card>
      {showPrivacy && <PrivacySheet onClose={() => setShowPrivacy(false)} />}
    </div>
  )
}

export default function App() {
  const [tab, setTab] = useState<Tab>(readHash)
  const [plan, setPlan] = useState<Plan | null | undefined>(undefined)
  const [err, setErr] = useState<string | null>(null)
  const [gst, setGst] = useState<GStatus | null>(null)
  const [tick, setTick] = useState(0) // bumps after sync so pages refetch
  const [needPin, setNeedPin] = useState(() => !!inviteFromHash() || !!resetFromHash())
  const [me, setMe] = useState<Me | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [unitsReady, setUnitsReady] = useState(false)
  const [trainingDay, setTrainingDay] = useState<{ date: string; next_day_at: string; updated_at?: string } | null>(null)
  const loadDay = useCallback(() => api.get<NonNullable<typeof trainingDay>>('/api/training-day').then(setTrainingDay).catch(() => {}), [])
  const [units, setUnits] = useState<UnitSystem>('metric')
  const [onb, setOnb] = useState<OnbState | null>(null)
  const loadMe = useCallback(() => {
    setAuthError(null)
    setUnitsReady(false)
    setTrainingDay(null)
    setUnitSystem('metric'); setUnits('metric')
    setPlan(undefined); setOnb(null)
    api.get<{ authed: boolean; user: Me | null }>('/api/auth').then((r) => {
      setMe(r.user)
      setUnitsReady(false)
      setUnitSystem('metric'); setUnits('metric')
      if (r.authed) Promise.all([loadDay(), api.get<{ unit_system: UnitSystem }>('/api/settings').then((st) => { setUnitSystem(st.unit_system); setUnits(st.unit_system) }).catch(() => {})]).then(() => setUnitsReady(true))
      if (!r.authed) setNeedPin(true)
      // the account's language wins (same on every device); a new account takes this browser's
      if (r.user?.lang && r.user.lang !== getLang()) setLang(r.user.lang)
      else if (r.user && !r.user.lang) api.put('/api/account', { lang: getLang() }).catch(() => {})
    }).catch((e) => setAuthError(e.message))
  }, [loadDay])
  useEffect(() => { queueMicrotask(loadMe) }, [loadMe])
  useEffect(() => { if (me) api.get<OnbState>('/api/onboarding').then(setOnb).catch(() => {}) }, [me])
  // one-minute tour: once per account (after the welcome steps), and again from Settings
  const [tour, setTour] = useState(false)
  useEffect(() => {
    if (!me || !onb || onb.needed) return
    const key = `openrun.tour.${me.id}`
    let seen = false
    try { seen = localStorage.getItem(key) === '1' } catch { /* private mode */ }
    if (seen) return
    api.get<{ tour_seen?: boolean }>('/api/settings').then((st) => { if (!st.tour_seen) setTour(true) }).catch(() => {})
  }, [me, onb])
  useEffect(() => {
    const on = () => setTour(true)
    window.addEventListener('openrun:tour', on)
    return () => window.removeEventListener('openrun:tour', on)
  }, [])
  const closeTour = useCallback(() => {
    setTour(false)
    if (!me) return
    try { localStorage.setItem(`openrun.tour.${me.id}`, '1') } catch { /* private mode */ }
    api.put('/api/settings', { tour_seen: true }).catch(() => {})
  }, [me])
  useEffect(() => {
    const on = () => setNeedPin(true)
    window.addEventListener('openrun:auth', on)
    return () => window.removeEventListener('openrun:auth', on)
  }, [])

  const reload = useCallback(() => {
    api.get<Plan | null>('/api/plan').then((p) => { setPlan(p); setErr(null) }).catch((e) => setErr(e.message))
  }, [])
  const loadStatus = useCallback(() => { api.get<GStatus>('/api/garmin/status').then(setGst).catch(() => {}) }, [])
  useEffect(() => { if (unitsReady) { reload(); loadStatus() } }, [reload, loadStatus, unitsReady, units, trainingDay?.updated_at])
  useEffect(() => {
    if (!unitsReady) return
    // the daily routine syncs in the background: keep the sync chip fresh
    const refresh = () => { loadStatus(); void loadDay() }
    const id = window.setInterval(refresh, 5 * 60000)
    const onVis = () => { if (document.visibilityState === 'visible') refresh() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('openrun:training-timezone', loadDay)
    return () => { window.clearInterval(id); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('openrun:training-timezone', loadDay) }
  }, [loadStatus, loadDay, unitsReady])
  const rollover = trainingDay?.next_day_at
  useEffect(() => {
    if (!unitsReady || !rollover) return
    const id = window.setTimeout(loadDay, Math.max(1000, Date.parse(rollover) - Date.now() + 500))
    return () => window.clearTimeout(id)
  }, [rollover, loadDay, unitsReady])
  useEffect(() => {
    localizeHash()
    const on = () => {
      localizeHash()
      // An invite or reset link opened in this tab must show its form even if the app is already loaded.
      if (inviteFromHash() || resetFromHash()) setNeedPin(true)
      setTab(readHash())
    }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const go = (tab: Tab) => { window.location.hash = tabSlug(tab) }
  const primary = tab === 'races' ? 'plan' : tab
  const synced = () => { reload(); loadStatus(); setTick((x) => x + 1) }
  // Auth actions refresh the indicator without bumping tick: remounting Settings
  // here would discard the pending MFA form and recovery errors.

  if (needPin) return <AuthScreen onOk={() => { setNeedPin(false); loadMe(); synced() }} />
  if (!unitsReady) return <main className="main" aria-busy={!authError}>
    {authError ? <Banner tone="bad">{t('app.connectionError', { err: authError })} <Button variant="ghost" onClick={loadMe}>{t('common.retry')}</Button></Banner> : <p className="muted">{t('common.loading')}</p>}
  </main>
  return (
    <TrainingDay.Provider value={trainingDay?.date ?? null}>
    <div className="shell">
      <nav className="sidebar" aria-label={t('app.main')}>
        <div className="brand"><img className="rounded-mark" src="/icon.svg" width={34} height={34} alt="" /><span>OpenRun</span></div>
        {PRIMARY.map(([k, l, ic]) => (
          <Fragment key={k}>
            <a href={tabHash(k)} className="navitem text-decoration-none" aria-current={tab === k ? 'page' : undefined}>
              <Icon name={ic} />{l}
            </a>
            {k === 'plan' && primary === 'plan' && <a href={tabHash('races')} className="navitem nav-child text-decoration-none" aria-current={tab === 'races' ? 'page' : undefined}>
              <Icon name="flag" size="sm" />{t('navigation.races')}
            </a>}
          </Fragment>
        ))}
        <div className="sidebar-foot">
          <a href={tabHash('coach')} className="navitem text-decoration-none" aria-current={tab === 'coach' ? 'page' : undefined}><Icon name="message" />{t('navigation.coach')}</a>
          <a href={tabHash('settings')} className="navitem text-decoration-none" aria-current={tab === 'settings' ? 'page' : undefined}>
            <Icon name="user" /><span className="text-truncate">{me && <strong className="sidebar-name text-truncate">{me.name || me.username}</strong>}{t('navigation.settings')}</span>
          </a>
          <a className="sidebar-source small muted" href={REPO_URL} target="_blank" rel="noreferrer">{t('app.openSource')}</a>
        </div>
      </nav>
      <div className={tab === 'coach' ? 'content content-coach' : 'content'}>
        <header className="topbar">
          <h1>{TITLES[primary]}</h1>
          <Inline>
            {me?.is_demo && <details className="demo-info"><summary>Demo</summary><Card className="small">{t('app.demoAccountSampleData')}</Card></details>}
            {!me?.is_demo && <SyncChip st={gst} onSynced={synced} />}
            <ButtonLink href={tabHash('coach')} variant="ghost" iconOnly className="mobile-only" aria-label={t('navigation.aiCoach')}><Icon name="message" /></ButtonLink>
            <ButtonLink href={tabHash('settings')} variant="ghost" iconOnly className="mobile-only" aria-label={t('navigation.settings')}><Icon name="user" /></ButtonLink>
          </Inline>
        </header>
        <main className={tab === 'coach' ? 'main main-coach' : 'main'} key={me?.id}>
          {err && !needPin && <Banner tone="bad">{t('app.connectionError', { err })}</Banner>}
          <Fragment key={`${units}:${tick}`}>
            <TrainingDataVersion.Provider value={tab === 'settings' || onb?.needed ? '' : `${trainingDay?.date}:${trainingDay?.updated_at}`}>
              {tab === 'today' && (onb?.needed && plan === null
                ? <Onboarding name={me?.name || ''} onFinish={() => { setOnb({ ...onb, needed: false, done: true }); reload() }} />
                : <TodayPage plan={plan} reload={reload} go={go} connected={!!gst?.connected && !me?.is_demo} />)}
              {primary === 'plan' && <div className="mb-3"><Segmented label={t('navigation.plan')} value={primary === tab ? 'plan' : 'races'} onChange={go} options={[['plan', t('navigation.schedule')], ['races', t('navigation.races')]]} /></div>}
              {tab === 'plan' && <PlanPage plan={plan} reload={reload} />}
              {tab === 'activities' && <ActivitiesPage onChanged={reload} />}
              {tab === 'races' && <RacesPage plan={plan ?? null} reload={reload} />}
              {tab === 'progress' && <ProgressPage goal={plan?.goal} />}
              {tab === 'nutrition' && <NutritionPage />}
              {tab === 'strength' && <StrengthPage />}
              {tab === 'settings' && <SettingsPage onChange={synced} onGarminAuthChange={() => { reload(); loadStatus() }} onUnits={(value) => { setUnitSystem(value); setUnits(value); synced() }} me={me} onMe={setMe} />}
            </TrainingDataVersion.Provider>
          </Fragment>
          {/* Keep the active stream alive across navigation and page refresh triggers. */}
          <CoachPage active={tab === 'coach'} onChange={reload} />
        </main>
      </div>
      {tour && <Tour onClose={closeTour} />}
      <nav className="bottombar" aria-label={t('app.main')}>
        {PRIMARY.map(([k, l, ic]) => (
          <button key={k} className="tabbtn" aria-current={primary === k ? 'page' : undefined} onClick={() => go(k)}>
            <Icon name={ic} size="lg" />{l}
          </button>
        ))}
      </nav>
    </div>
    </TrainingDay.Provider>
  )
}
