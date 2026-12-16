import { unitSystem, fmtPace, paceUnit } from '../units'
import { type UnitSystem } from '../units'
import { useEffect, useRef, useState } from 'react'
import { api, fmtDate, fmtHour, fmtTimeOfDay, useApi, type GStatus } from '../api'
import { browserTimezone, trainingTimezoneChanged, useTrainingDay } from '../trainingDay'
import type { Me } from '../App'
import { DONATE_URL, REPO_URL } from '../project'
import { Banner, Icon, Segmented, Sheet, type IconName } from '../ui'
import { getLang, LANGS, locale, setLang, t, type Lang } from '../i18n'
import { isIOS, isStandalone } from '../device'
import PrivacySheet from '../components/Privacy'
import { InstallGuide } from '../components/Tour'
import { inviteHash, resetHash, tabHash } from '../routes'
import { formatHrvMeasurement } from '../readiness'

type Athlete = { name: string; sex: string; age: number | null; max_hr: number | null; rest_hr: number | null; lthr: number | null; vdot: number | null; vdot_source: string | null; hr_zones?: { zone: number; low: number; high: number }[] }
type CoachInfo = { provider: string; model: string; configured: boolean
  mcp: { remote: false; command: string; args: string[]; cwd: string } | { remote: true; url: string; image: string; http_url?: string } }

// Personal API token for the MCP server: each user's Claude Desktop sees only their own data.
function McpToken({ onToken }: { onToken: (t: string | null) => void }) {
  const acc = useApi<{ has_token?: boolean }>('/api/account')
  const [tok, setTok] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const gen = async () => {
    if (acc.data?.has_token && !confirm(t('settings.newTokenWillGenerated'))) return
    setBusy(true)
    try { const r = await api.post<{ token: string }>('/api/account/token'); setTok(r.token); onToken(r.token); acc.reload() } finally { setBusy(false) }
  }
  return (
    <div className="stack" style={{ gap: 8, margin: '10px 0' }}>
      {tok
        ? <Banner tone="ok">{t('settings.personalTokenCopyNow')}</Banner>
        : <div className="small text-2">{acc.data?.has_token ? t('settings.alreadyHavePersonalToken') : t('settings.firstGeneratePersonalToken')}</div>}
      <div className="row">
        <button className="btn btn-sm btn-primary" disabled={busy} onClick={gen}>{acc.data?.has_token ? t('settings.generateNewToken') : t('settings.generateToken')}</button>
        {acc.data?.has_token && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => api.del('/api/account/token').then(() => { setTok(null); onToken(null); acc.reload() })}>{t('settings.revoke')}</button>}
      </div>
    </div>
  )
}

function ConnHead({ icon, title, status, tone = 'good' }: { icon: IconName; title: string; status: string | null; tone?: 'good' | 'warn' }) {
  return (
    <div className="row" style={{ flexWrap: 'nowrap' }}>
      <div style={{ width: 48, height: 48, borderRadius: 12, background: 'var(--surface-2)', display: 'grid', placeItems: 'center', flex: 'none' }}><Icon name={icon} size={24} /></div>
      <h3 className="grow">{title}</h3>
      {status && <span className={`chip chip-${tone}`}>{status}</span>}
    </div>
  )
}

function GarminWorkoutRetention() {
  type Retention = { garmin_workout_retention_days: number }
  const settings = useApi<Retention>('/api/settings')
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  const saved = settings.data?.garmin_workout_retention_days
  const value = draft ?? String(saved ?? '')
  const days = Number(value)
  const canSave = saved !== undefined && Number.isSafeInteger(days) && days > 0 && days !== saved && !busy

  return (
    <form style={{ marginTop: 16 }} onSubmit={async (e) => {
      e.preventDefault()
      if (!canSave) return
      setBusy(true)
      try {
        settings.setData(await api.put<Retention>('/api/settings', { garmin_workout_retention_days: days }))
        setDraft(null)
        setMsg({ tone: 'ok', text: t('common.saved') })
      } catch (error) {
        setMsg({ tone: 'bad', text: (error as Error).message })
      } finally { setBusy(false) }
    }}>
      <div className="field-action">
        <label className="field">{t('settings.keepScheduledWorkoutsDays')}
          <input type="number" min={1} step={1} required value={value} disabled={busy || saved === undefined}
            aria-describedby="garmin-workout-retention-help" onChange={(e) => { setDraft(e.target.value); setMsg(null) }} />
        </label>
        <button className="btn btn-primary" disabled={!canSave}>{t('common.save')}</button>
      </div>
      <p id="garmin-workout-retention-help" className="small text-2" style={{ marginBottom: 0 }}>
        {t('settings.daysCountedDateScheduled')}
      </p>
      {(msg || settings.error) && <div style={{ marginTop: 10 }}><Banner tone={msg?.tone ?? 'bad'}>{msg?.text ?? settings.error}</Banner></div>}
    </form>
  )
}

type Coverage = { configured: boolean; watch_pending: number; sources: Record<string, { last_success?: string; covered?: Record<string, string>; observation_dates?: string[]; reason?: string; retry_at?: string }> }

function GarminCoverage({ connected, onSynced }: { connected: boolean; onSynced: () => void }) {
  const { data, reload } = useApi<Coverage>('/api/garmin/coverage')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!data?.configured) return null
  const localTime = (instant: string) => new Date(instant).toLocaleString(locale())
  const sources: Record<string, string> = {
    activities: t('settings.syncSource.activities'), hrv: t('settings.syncSource.hrv'), sleep: t('settings.syncSource.sleep'),
    stats: t('settings.syncSource.stats'), provider_readiness: t('settings.syncSource.providerReadiness'),
    laps: t('settings.syncSource.laps'), feedback: t('settings.syncSource.feedback'), watch: t('settings.syncSource.watch'),
  }
  return <details className="details-plain" style={{ marginTop: 12 }}>
    <summary>{t('settings.syncCoverage')}</summary>
    <ul className="small">
      {Object.entries(data.sources).map(([source, outcome]) => {
        const [day] = Object.keys(outcome.covered ?? {}).sort().slice(-1)
        const [observation] = outcome.observation_dates?.slice(-1) ?? []
        return <li key={source}><b>{sources[source]}</b> · {outcome.last_success ? localTime(outcome.last_success) : t('common.never')}
          {day && ` · ${t('settings.syncCoveredThrough', { date: fmtDate(day) })}`}
          {observation && ` · ${t('settings.syncObserved', { date: fmtDate(observation) })}`}
          {outcome.reason && ` · ${t('settings.syncPartial')}`}
          {outcome.retry_at && ` · ${t('settings.syncRetryAt', { date: localTime(outcome.retry_at) })}`}
        </li>
      })}
    </ul>
    {!!data.watch_pending && <p className="small">{t('settings.watchWaiting', { n: data.watch_pending })}</p>}
    {connected && <button className="btn btn-sm" disabled={busy} onClick={async () => {
      setBusy(true)
      setError('')
      try { await api.post('/api/garmin/sync?days=7'); onSynced() }
      catch (e) { setError((e as Error).message) }
      finally { setBusy(false); reload() }
    }}>{t('settings.retrySync')}</button>}
    {error && <Banner tone="bad">{error}</Banner>}
  </details>
}

export function GarminCard({ onChange, onAuthChange = onChange, demo, showRetention }: { onChange: () => void; onAuthChange?: () => void; demo?: boolean; showRetention?: boolean }) {
  const [st, setSt] = useState<GStatus | null>(null)
  const [email, setEmail] = useState('')
  const [pw, setPw] = useState('')
  const [code, setCode] = useState('')
  const [reconnecting, setReconnecting] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const load = () => api.get<GStatus>('/api/garmin/status').then(setSt).catch((e) => setMsg({ tone: 'bad', text: (e as Error).message }))
  useEffect(() => { load() }, [])

  const go = async (fn: () => Promise<GStatus>) => {
    setBusy(true)
    setMsg(null)
    try {
      const result = await fn()
      setPw(''); setCode('')
      setReconnecting(false)
      if (result.needs_mfa) setSt((previous) => ({ ...previous, ...result }))
      else setSt((previous) => ({ last_sync: previous?.last_sync, ...result }))
    } catch (e) {
      setPw(''); setCode('')
      setMsg({ tone: 'bad', text: (e as Error).message })
      // Status distinguishes a retryable code from a challenge already consumed
      // by authentication, even when profile loading or persistence then failed.
      await load()
    } finally { setBusy(false); onAuthChange() }
  }
  const recovery = st?.state === 'reconnect_required' || st?.state === 'unavailable'
  const label = st?.needs_mfa ? t('settings.verificationCode') : st?.connected ? t('settings.connected')
    : st?.state === 'reconnect_required' ? t('settings.reconnectRequired')
    : st?.state === 'unavailable' ? t('settings.temporarilyUnavailable') : t('settings.disconnected')
  const disconnect = () => go(async () => { await api.post('/api/garmin/logout'); return { connected: false, state: 'disconnected' } })

  if (demo)
    return (
      <div className="card">
        <ConnHead icon="watch" title="Garmin Connect" status={t('settings.offDemo')} tone="warn" />
        <p className="small text-2" style={{ marginTop: 10, marginBottom: 0 }}>{t('settings.ownInstallSignGarmin')}</p>
      </div>
    )
  return (
    <div className="card">
      <ConnHead icon="watch" title="Garmin Connect" status={st ? label : null} tone={st?.connected ? 'good' : 'warn'} />
      {st?.error && <div style={{ marginTop: 12 }}><Banner tone="bad">{st.error}</Banner></div>}
      {(recovery || st?.needs_mfa) && <div className="row" style={{ marginTop: 12 }}>
        {!st?.needs_mfa && <button className="btn" disabled={busy} onClick={() => go(() => api.get<GStatus>('/api/garmin/status'))}><Icon name="refresh" />{t('settings.retrySavedSession')}</button>}
        <button className="btn" disabled={busy} onClick={() => { setReconnecting(true); setSt((previous) => previous ? { ...previous, needs_mfa: false } : previous); setCode(''); setMsg(null) }}>{t('settings.reconnectCredentials')}</button>
        <button className="btn btn-ghost" disabled={busy} onClick={disconnect}>{t('settings.disconnect')}</button>
      </div>}
      <div style={{ marginTop: 12 }}>
        {!st ? (msg
          ? <button className="btn" disabled={busy} onClick={() => go(() => api.get<GStatus>('/api/garmin/status'))}><Icon name="refresh" />{t('common.retry')}</button>
          : <p className="small text-2">{t('common.loading')}</p>) : st.connected && !reconnecting ? (
          <>
            <p className="small text-2">{t('settings.connected')}{st.name ? ` ${t('settings.as', { name: st.name })}` : ''}. {t('settings.lastSync')}: {st.last_sync ? new Date(st.last_sync).toLocaleString(locale()) : t('common.never')}.</p>
            <div className="row">
              <button className="btn" disabled={busy} onClick={async () => {
                setBusy(true)
                setMsg({ tone: 'info', text: t('settings.downloadingWholeHistory') })
                try {
                  const r = await api.post<{ activities: number }>('/api/garmin/sync?days=14&full=true')
                  setMsg({ tone: 'ok', text: t('settings.activitiesSyncedFullHistory', { n: r.activities }) })
                  load(); onChange()
                } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) } finally { setBusy(false) }
              }}><Icon name="refresh" />{t('settings.syncFullHistory')}</button>
              <button className="btn btn-ghost" disabled={busy} onClick={disconnect}>{t('settings.disconnect')}</button>
            </div>
          </>
        ) : st?.needs_mfa ? (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); go(() => api.post('/api/garmin/mfa', { code })) }}>
            <p className="small text-2" style={{ margin: 0 }}>{t('settings.garminHasSentCode')}</p>
            <div className="field-action">
              <label className="field">{t('settings.verificationCode')}
                <input inputMode="numeric" autoComplete="one-time-code" required value={code} onChange={(e) => setCode(e.target.value)} />
              </label>
              <button className="btn btn-primary" disabled={busy || !code.trim()}>{t('settings.verify')}</button>
            </div>
          </form>
        ) : (!recovery || reconnecting) && (
          <form onSubmit={(e) => { e.preventDefault(); go(() => api.post('/api/garmin/login', { email, password: pw })) }}>
            <p className="small text-2" style={{ marginTop: 0 }}>{t('settings.useSameEmailPassword')}</p>
            <p className="small muted">{t('settings.passwordNotStoredOnly')}</p>
            <div className="form-grid">
              <label className="field">{t('settings.garminConnectEmail')}
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" data-1p-ignore data-lpignore="true" required />
              </label>
              <label className="field">{t('auth.password')}
                <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="off" data-1p-ignore data-lpignore="true" required />
              </label>
            </div>
            <button className="btn btn-primary" style={{ marginTop: 12 }} disabled={busy}>{busy ? t('settings.connecting') : reconnecting ? t('settings.reconnectCredentials') : t('settings.connect')}</button>
          </form>
        )}
      </div>
      {msg && <div style={{ marginTop: 10 }}><Banner tone={msg.tone}>{msg.text}</Banner></div>}
      {showRetention && <><GarminCoverage key={`${st?.state}:${st?.last_sync}`} connected={!!st?.connected} onSynced={onChange} /><GarminWorkoutRetention /></>}
    </div>
  )
}

// --- Helio Strap via Web Bluetooth (standard Heart Rate Service 0x180D, with RR intervals)
function parseHrm(dv: DataView) {
  const flags = dv.getUint8(0)
  let i = 1
  const hr = flags & 0x1 ? dv.getUint16(i, true) : dv.getUint8(i)
  i += flags & 0x1 ? 2 : 1
  if (flags & 0x8) i += 2 // energy expended
  const rr: number[] = []
  if (flags & 0x10) for (; i + 1 < dv.byteLength; i += 2) rr.push((dv.getUint16(i, true) / 1024) * 1000)
  return { hr, rr }
}

function HelioCard() {
  const [hr, setHr] = useState<number | null>(null)
  const [state, setState] = useState<'idle' | 'connected' | 'measuring'>('idle')
  const [left, setLeft] = useState(0)
  const [res, setRes] = useState<string | null>(null)
  const [hasRR, setHasRR] = useState(false)
  const rr = useRef<number[]>([])
  const hrs = useRef<number[]>([])
  const measuring = useRef(false)
  const devRef = useRef<{ gatt?: { disconnect: () => void } } | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bt = (navigator as any).bluetooth

  const connect = async () => {
    setRes(null)
    try {
      const dev = await bt.requestDevice({ filters: [{ services: ['heart_rate'] }] })
      devRef.current = dev
      const server = await dev.gatt.connect()
      const svc = await server.getPrimaryService('heart_rate')
      const ch = await svc.getCharacteristic('heart_rate_measurement')
      await ch.startNotifications()
      ch.addEventListener('characteristicvaluechanged', (ev: Event) => {
        const v = parseHrm((ev.target as unknown as { value: DataView }).value)
        setHr(v.hr)
        if (v.rr.length) setHasRR(true)
        if (measuring.current) {
          rr.current.push(...v.rr)
          hrs.current.push(v.hr)
        }
      })
      dev.addEventListener('gattserverdisconnected', () => { setState('idle'); setHr(null) })
      setState('connected')
    } catch (e) {
      setRes(t('common.errorDetail', { message: (e as Error).message }))
    }
  }

  const measure = () => {
    rr.current = []
    hrs.current = []
    measuring.current = true
    setState('measuring')
    let s = 180
    setLeft(s)
    const timer = setInterval(async () => {
      s -= 1
      setLeft(s)
      if (s > 0) return
      clearInterval(timer)
      measuring.current = false
      setState('connected')
      // Discard first 30 s (stabilisation), as in standard short-term HRV protocols (Task Force 1996; Plews 2013)
      let acc = 0
      const kept = rr.current.filter((x) => (acc += x) > 30000)
      const avg = hrs.current.length ? hrs.current.reduce((a, b) => a + b, 0) / hrs.current.length : undefined
      try {
        const r = await api.post<Parameters<typeof formatHrvMeasurement>[0]>('/api/wellness/hrv-reading', { rr_ms: kept, avg_hr: avg })
        setRes(formatHrvMeasurement(r))
      } catch (e) {
        setRes(t('common.errorDetail', { message: (e as Error).message }))
      }
    }, 1000)
  }

  return (
    <div className="card">
      <ConnHead icon="heart" title={t('settings.heartRateStrapHrv')} status={state === 'idle' ? null : t('settings.connected')} />
      <details style={{ marginTop: 10 }}>
        <summary className="small">{t('settings.howUseEG')}</summary>
        <p className="small text-2" style={{ marginTop: 6 }}>
        <strong>{t('settings.whileRunning')}</strong> {t('settings.turnHeartRateBroadcast')}<br />
        <strong>{t('settings.morningHrv')}</strong> {t('settings.afterWakingUpLying')}
        </p>
      </details>
      {!bt ? <div style={{ marginTop: 12 }}><Banner>{t('settings.browserDoesnTSupport')}</Banner></div> : (
        <div className="row" style={{ marginTop: 12 }}>
          {state === 'idle' && <button className="btn btn-primary" onClick={connect}><Icon name="bluetooth" />{t('settings.connectStrap')}</button>}
          {state !== 'idle' && <span className="stat-value" style={{ margin: 0 }}>{hr ?? '–'}<small>{t('common.bpm')}</small></span>}
          {state === 'connected' && <button className="btn btn-primary" onClick={measure} disabled={!hasRR}>{hasRR ? t('settings.measureHrvThreeMin') : t('settings.waitingRrIntervals')}</button>}
          {state === 'measuring' && (
            <div className="grow" style={{ maxWidth: 260 }}>
              <div className="small">{t('settings.stayStillBreatheNormally', { n: left })}</div>
              <div className="progress" style={{ marginTop: 6 }}><span style={{ width: `${((180 - left) / 180) * 100}%` }} /></div>
            </div>
          )}
          {state !== 'idle' && <button className="btn btn-ghost" onClick={() => devRef.current?.gatt?.disconnect()}>{t('settings.disconnect')}</button>}
        </div>
      )}
      {res && <div style={{ marginTop: 10 }}><Banner tone={res.startsWith('Error') ? 'bad' : 'ok'}>{res}</Banner></div>}
    </div>
  )
}

function ImportCard() {
  const [res, setRes] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  const upload = async (f: File) => {
    const fd = new FormData()
    fd.append('file', f)
    try {
      const r = await api.post<{ imported_days: number }>('/api/wellness/import', fd)
      setRes({ tone: 'ok', text: t('settings.daysImported', { n: r.imported_days }) })
    } catch (e) {
      setRes({ tone: 'bad', text: (e as Error).message })
    }
  }
  return (
    <div className="card">
      <ConnHead icon="heart" title={t('settings.importZeppDataHrv')} status={null} />
      <p className="small text-2" style={{ marginTop: 10 }}>{t('settings.zeppAppProfileSettings')}</p>
      <label className="field" style={{ maxWidth: 360 }}>{t('settings.file')}
        <input type="file" accept=".zip,.csv" style={{ paddingTop: 9 }} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
      </label>
      {res && <div style={{ marginTop: 10 }}><Banner tone={res.tone}>{res.text}</Banner></div>}
    </div>
  )
}

type ImportJob = { id: string; state: 'running' | 'done' | 'error'; file: number; files: number; done: number; total: number; error: string | null
  stats: { imported?: number; duplicates?: number; with_efforts?: number; oldest?: string | null; newest?: string | null } }

export function HistoryImportCard() {
  const [job, setJob] = useState<ImportJob | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(() => () => { if (timer.current) window.clearInterval(timer.current) }, [])

  const upload = async (list: FileList) => {
    setErr(null)
    setJob(null)
    setUploading(true)
    const fd = new FormData()
    Array.from(list).forEach((f) => fd.append('files', f))
    try {
      const { job: id } = await api.post<{ job: string }>('/api/import/history', fd)
      setUploading(false)
      timer.current = window.setInterval(async () => {
        try {
          const j = await api.get<ImportJob>(`/api/import/history/${id}`)
          setJob(j)
          if (j.state !== 'running' && timer.current) window.clearInterval(timer.current)
        } catch (e) {
          if (timer.current) window.clearInterval(timer.current)
          setErr((e as Error).message)
        }
      }, 700)
    } catch (e) {
      setUploading(false)
      setErr((e as Error).message)
    }
  }
  const pct = job && job.total ? Math.round((job.done / job.total) * 100) : 0
  const st = job?.stats ?? {}
  return (
    <div className="card" id="importar">
      <ConnHead icon="upload" title={t('settings.importHistoryStravaFit')} status={null} />
      <p className="small text-2" style={{ marginTop: 10 }}>
        {t('settings.bringRunsEarlierYears')}
      </p>
      <details style={{ marginBottom: 10 }}>
        <summary className="small">{t('settings.howGetFiles')}</summary>
        <ul className="small text-2" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
          <li><b>Strava:</b> {t('settings.stravaComSettingsMy')}</li>
          <li><b>{t('settings.garminFullExport')}</b> {t('settings.garminAccountPrivacyExport')}</li>
          <li><b>{t('settings.singleFiles')}</b> {t('settings.fitGpxTcxFiles')}</li>
        </ul>
      </details>
      <label className="field" style={{ maxWidth: 420 }}>{t('settings.files')}
        <input type="file" multiple accept=".zip,.fit,.gpx,.tcx,.gz" style={{ paddingTop: 9 }} disabled={uploading || job?.state === 'running'}
          onChange={(e) => e.target.files?.length && upload(e.target.files)} />
      </label>
      {uploading && <div style={{ marginTop: 10 }}><Banner tone="info">{t('common.uploading')}</Banner></div>}
      {job?.state === 'running' && (
        <div style={{ marginTop: 12 }} aria-live="polite">
          <div className="small">{t('settings.processing')}{job.files > 1 ? ` ${t('settings.fileLowercase', { n: job.file, total: job.files })}` : ''}: {job.done}/{job.total || '…'} · {t('settings.runsImported', { n: st.imported ?? 0 })}</div>
          <div className="progress" style={{ marginTop: 6 }}><span style={{ width: `${pct}%` }} /></div>
        </div>
      )}
      {job?.state === 'done' && (
        <div style={{ marginTop: 12 }}>
          <Banner tone="ok">
            {t('settings.runsImported', { n: st.imported ?? 0 })}{st.oldest ? ` (${fmtDate(st.oldest, { month: 'short', year: 'numeric' })} – ${fmtDate(st.newest ?? st.oldest, { month: 'short', year: 'numeric' })})` : ''}, {t('settings.effortsRecordsAlreadyPresent', { n: st.with_efforts ?? 0, d: st.duplicates ?? 0 })}{' '}
            <a href={tabHash('progress')}>{t('settings.viewRecords')}</a>
          </Banner>
        </div>
      )}
      {(err || job?.state === 'error') && <div style={{ marginTop: 10 }}><Banner tone="bad">{err ?? job?.error}</Banner></div>}
    </div>
  )
}

const ZONE_COLORS = ['var(--z1)', 'var(--z2)', 'var(--z3)', 'var(--z4)', 'var(--z5)']

function ProfileCard() {
  const [a, setA] = useState<Athlete | null>(null)
  const [race, setRace] = useState({ distance: '5k', time: '' })
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  useEffect(() => { api.get<Athlete>('/api/athlete').then(setA).catch(() => {}) }, [])
  if (!a) return null
  const num = (v: string) => (v === '' ? null : +v)
  return (
    <div className="card">
      <ConnHead icon="user" title={t('settings.profileZones')} status={a.vdot ? `VDOT ${a.vdot}` : null} />
      <div className="form-grid" style={{ marginTop: 14 }}>
        <label className="field">{t('common.sex')}<select value={a.sex} onChange={(e) => setA({ ...a, sex: e.target.value })}><option value="male">{t('common.male')}</option><option value="female">{t('common.female')}</option></select></label>
        <label className="field">{t('common.age')}<input type="number" inputMode="numeric" value={a.age ?? ''} onChange={(e) => setA({ ...a, age: num(e.target.value) })} /></label>
        <label className="field">{t('settings.maxHr')}<input type="number" inputMode="numeric" value={a.max_hr ?? ''} onChange={(e) => setA({ ...a, max_hr: num(e.target.value) })} /></label>
        <label className="field">{t('settings.restingHr')}<input type="number" inputMode="numeric" value={a.rest_hr ?? ''} onChange={(e) => setA({ ...a, rest_hr: num(e.target.value) })} /></label>
        <label className="field">{t('settings.thresholdHrLthr')}<input type="number" inputMode="numeric" value={a.lthr ?? ''} onChange={(e) => setA({ ...a, lthr: num(e.target.value) })} /></label>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn btn-primary" onClick={() => api.put<Athlete>('/api/athlete', a).then((r) => { setA(r); setMsg({ tone: 'ok', text: t('common.saved') }) })}>{t('common.save')}</button>
        {a.vdot_source && <span className="small muted">VDOT {a.vdot} · {t('settings.source')}: {a.vdot_source}</span>}
      </div>
      {a.hr_zones && (
        <div style={{ marginTop: 14 }}>
          <div className="micro" style={{ marginBottom: 6 }}>{t('settings.hrZones')}</div>
          <div style={{ display: 'flex', gap: 2, borderRadius: 8, overflow: 'hidden' }}>
            {a.hr_zones.map((z, i) => (
              <div key={z.zone} style={{ flex: 1, background: ZONE_COLORS[i], color: i === 4 ? '#fff' : '#0E1116', padding: '6px 4px', textAlign: 'center', fontSize: 12, fontWeight: 600 }}>
                Z{z.zone}<br /><span className="num">{z.low}–{z.high}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <hr />
      <h3>{t('settings.newRaceResultTest')}</h3>
      <p className="small muted">{t('settings.recalculatesVdotPacesAll')}</p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field" style={{ width: 140 }}>{t('common.distance')}
          <select value={race.distance} onChange={(e) => setRace({ ...race, distance: e.target.value })}>
            {[['mile', t('race.distance.mile')], ['3k', '3K'], ['5k', '5K'], ['10k', '10K'], ['15k', '15K'], ['half', t('common.half')], ['marathon', t('race.distance.marathon')]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <label className="field" style={{ width: 160 }}>{t('common.time')}<input placeholder={t('settings.mmSsHMm')} value={race.time} onChange={(e) => setRace({ ...race, time: e.target.value })} /></label>
        <button className="btn" disabled={!race.time} onClick={() => api.post<{ vdot: number; workouts_updated: number; garmin_updated?: number }>('/api/athlete/race-result', { ...race, recalibrate: true })
          .then((r) => { setMsg({ tone: 'ok', text: `VDOT ${r.vdot} · ${t('settings.workoutsRePaced', { n: r.workouts_updated })}${r.garmin_updated ? ` · ${t('settings.updatedGarmin', { n: r.garmin_updated })}` : ''}` }); setA({ ...a, vdot: r.vdot }) })
          .catch((e) => setMsg({ tone: 'bad', text: e.message }))}>{t('common.apply')}</button>
      </div>
      {msg && <div style={{ marginTop: 10 }}><Banner tone={msg.tone}>{msg.text}</Banner></div>}
    </div>
  )
}

function CopyBlock({ text }: { text: string }) {
  const [ok, setOk] = useState(false)
  return (
    <div className="copy-block">
      <pre>{text}</pre>
      <button className="btn btn-sm" onClick={() => navigator.clipboard?.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1500) })}>
        {ok ? t('settings.copied') : t('settings.copy')}
      </button>
    </div>
  )
}

function CoachCard({ admin }: { admin: boolean }) {
  const { data } = useApi<CoachInfo>('/api/coach/info')
  const [tab, setTab] = useState<'mcp' | 'nvidia' | 'gemini' | 'ollama' | 'api' | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [how, setHow] = useState<'docker' | 'clone'>('docker')
  if (!data) return null
  const shown = tab ?? (['nvidia', 'gemini', 'ollama'].includes(data.provider) ? data.provider as 'nvidia' | 'gemini' | 'ollama' : data.provider === 'anthropic' ? 'api' : 'nvidia')
  const tk = token ?? t('settings.personalToken')
  const server = !data.mcp.remote
    ? { command: data.mcp.command, args: data.mcp.args, env: { PYTHONPATH: data.mcp.cwd } }
    : how === 'docker'
      ? { command: 'docker', args: ['run', '-i', '--rm', '-e', 'OPENRUN_URL', '-e', 'OPENRUN_API_TOKEN', data.mcp.image, 'python', '-m', 'app.mcp_server'],
          env: { OPENRUN_URL: data.mcp.url, OPENRUN_API_TOKEN: tk } }
      : { command: `${t('settings.pathRepo')}/backend/.venv/bin/python`, args: ['-m', 'app.mcp_server'],
          env: { PYTHONPATH: `${t('settings.pathRepo')}/backend`, OPENRUN_URL: data.mcp.url, OPENRUN_API_TOKEN: tk } }
  const claudeCfg = JSON.stringify({ mcpServers: { openrun: server } }, null, 2)
  const httpUrl = data.mcp.remote ? data.mcp.http_url : undefined
  const mcpConfig = (
    <>
      <McpToken onToken={setToken} />
      {token && <><p className="muted">{t('settings.mcpRawToken')}</p><CopyBlock text={token} /></>}
      {httpUrl && (
        <>
          <h3>{t('settings.mcpDirectHttp')}</h3>
          <p className="muted">{t('settings.mcpDirectHttpHelp')} <a href={`${REPO_URL}/blob/main/docs/mcp.md#direct-http-connection`}>{t('settings.mcpClientSetup')}</a></p>
          <CopyBlock text={httpUrl} />
        </>
      )}
      {data.mcp.remote && (
        <>
          <p className="muted">{t('settings.openrunRunsServerMcp')}</p>
          <Segmented label={t('settings.howRunMcpServer')} value={how} onChange={setHow} options={[['docker', t('settings.dockerNothingElseInstall')], ['clone', t('settings.cloneRepo')]]} />
          <div style={{ height: 10 }} />
        </>
      )}
      <CopyBlock text={claudeCfg} />
    </>
  )
  if (!admin)
    return (
      <div className="card">
        <ConnHead icon="sparkles" title={t('navigation.aiCoach')} status={data.configured ? t('settings.ready') : t('settings.notConfigured')} tone={data.configured ? 'good' : 'warn'} />
        <p className="small text-2" style={{ marginTop: 10 }}>{t('settings.askCoachCoachTab')}</p>
        <details>
          <summary className="small">{t('settings.advancedUseDataClaude')}</summary>
          <div className="small" style={{ marginTop: 8 }}>
            {mcpConfig}
          </div>
        </details>
      </div>
    )
  return (
    <div className="card">
      <ConnHead icon="sparkles" title={t('navigation.aiCoach')} status={`${data.provider} · ${data.configured ? t('settings.ready') : t('settings.notConfigured')}`} tone={data.configured ? 'good' : 'warn'} />
      <p className="small text-2" style={{ marginTop: 10 }}>{t('settings.coachRunsInsideOpenrun')}</p>
      <Segmented label={t('settings.coachOption')} value={shown} onChange={setTab}
        options={[['nvidia', t('settings.freeNvidia')], ['gemini', t('settings.freeGemini')], ['api', t('settings.paidApi')], ['ollama', t('settings.localOllama')], ['mcp', t('settings.outsideAppMcp')]]} />
      <div style={{ marginTop: 12 }} className="small">
        {shown === 'mcp' && (
          <>
            <p><b>{t('settings.noExtraCostClaude')}</b> {t('settings.connectOpenrunMcpServer')}</p>
            {mcpConfig}
            <p className="muted">{t('settings.restartClaudeDesktopAlso')}</p>
          </>
        )}
        {shown === 'nvidia' && (
          <>
            <p><b>{t('settings.freeAppChatNvidia')}</b> {t('settings.createAccountBuildNvidia')}</p>
            <CopyBlock text={'OPENRUN_PROVIDER=nvidia\nNVIDIA_API_KEY=nvapi-...\n# optional: OPENRUN_MODEL=minimaxai/minimax-m3.1-flash (default)'} />
            <p className="muted">{t('settings.fortyRequestsPerMinute')}</p>
          </>
        )}
        {shown === 'gemini' && (
          <>
            <p><b>{t('settings.freeAppChat')}</b> {t('settings.createApiKeyGoogle')}</p>
            <CopyBlock text={'export OPENRUN_PROVIDER=gemini\nexport GEMINI_API_KEY=...\n./run.sh'} />
            <p className="muted">{t('settings.noteFreeTierGoogle')}</p>
          </>
        )}
        {shown === 'ollama' && (
          <>
            <p><b>{t('settings.value100LocalFree')}</b> {t('settings.installOllamaModelTool')}</p>
            <CopyBlock text={'ollama pull qwen3:8b\nexport OPENRUN_PROVIDER=ollama\n./run.sh'} />
            <p className="muted">{t('settings.fullyPrivateButSmall')}</p>
          </>
        )}
        {shown === 'api' && (
          <>
            <p><b>{t('settings.bestAppQualityPay')}</b></p>
            <CopyBlock text={'export ANTHROPIC_API_KEY=sk-ant-...\nexport OPENRUN_MODEL=claude-haiku-5-5   # cheaper\n./run.sh'} />
            <p className="muted">{t('settings.also')} <code style={{ overflowWrap: 'anywhere' }}>OPENRUN_PROVIDER=groq|openrouter|openai</code> {t('settings.apiKey')}</p>
          </>
        )}
      </div>
    </div>
  )
}

type Settings = { timezone: string | null; auto_sync: boolean; sync_time: string; auto_adapt: boolean; auto_push: boolean; auto_share_garmin: boolean; auto_pace: boolean; run_hour: number; lat: number | null; lon: number | null; notify_morning: boolean; notify_analysis: boolean; notify_weekly: boolean }
type DailyLog = { items?: { at: string; steps: { step: string; ok: boolean; result?: unknown; error?: string }[] }[]; last_date?: string }

function Toggle({ label, help, checked, onChange }: { label: string; help: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', gap: 12, padding: '8px 0', cursor: 'pointer' }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 2, flex: 'none', padding: 0 }} />
      <span><b>{label}</b><br /><span className="small muted">{help}</span></span>
    </label>
  )
}

function summarize(step: { step: string; ok: boolean; result?: unknown; error?: string }) {
  if (!step.ok) return `error: ${step.error}`
  const r = step.result as Record<string, unknown> | unknown[] | null
  if (Array.isArray(r)) return r.length ? t('settings.changes', { n: r.length }) : t('settings.noChanges')
  if (r && typeof r === 'object') {
    const { workout_cleanup, ...rest } = r
    const summary = Object.entries(rest).filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length))
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
    if (workout_cleanup && typeof workout_cleanup === 'object') {
      const cleanup = workout_cleanup as { removed: number; failed: number; unverified: number; stopped?: string }
      summary.push(t('settings.garminWorkoutsRemoved', { n: cleanup.removed }))
      if (cleanup.failed) summary.push(t('settings.cleanupFailures', { n: cleanup.failed }))
      if (cleanup.unverified) summary.push(t('settings.workoutOwnershipUnverified', { n: cleanup.unverified }))
      if (cleanup.stopped === 'rate_limit') summary.push(t('settings.cleanupPausedGarminRate'))
      if (cleanup.stopped === 'reconnect_required') summary.push(t('settings.cleanupPausedReconnectGarmin'))
      if (cleanup.stopped === 'unverified_account') summary.push(t('settings.cleanupPausedGarminAccount'))
    }
    return summary.join(' · ') || 'ok'
  }
  return 'ok'
}

function AutomationCard({ selfHost }: { selfHost: boolean }) {
  const { data: st, setData } = useApi<Settings>('/api/settings')
  const log = useApi<DailyLog>('/api/daily/log')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  if (!st) return null
  const save = async (patch: Partial<Settings>) => {
    try {
      setData(await api.put<Settings>('/api/settings', patch))
      setMsg(null)
      if ('timezone' in patch) trainingTimezoneChanged()
    } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) }
  }
  const last = log.data?.items?.[log.data.items.length - 1]
  return (
    <div className="card">
      <ConnHead icon="zap" title={t('settings.dailyAutomation')} status={st.auto_sync ? t('settings.daily', { time: fmtTimeOfDay(st.sync_time) }) : t('settings.off')} tone={st.auto_sync ? 'good' : 'warn'} />
      <p className="small text-2" style={{ marginTop: 10 }}>{selfHost
        ? t('settings.everyMorningSyncGarmin')
        : t('settings.everyMorningServerSyncs')}</p>
      <Toggle label={t('settings.dailyRoutine')} help={selfHost ? t('settings.needsOpenrunRunningSee') : t('settings.runsServerTimeEven')} checked={st.auto_sync} onChange={(v) => save({ auto_sync: v })} />
      <div className="row" style={{ paddingLeft: 32, marginBottom: 6 }}>
        <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={(e) => {
          e.preventDefault()
          const zone = String(new FormData(e.currentTarget).get('timezone') ?? '').trim()
          void save({ timezone: zone || null })
        }}>
          <label className="field">{t('settings.trainingTimezone')}<input key={st.timezone} name="timezone" defaultValue={st.timezone ?? ''} placeholder={t('settings.serverTimezone')} /></label>
          <button className="btn btn-sm">{t('common.save')}</button>
          <button className="btn btn-sm" type="button" onClick={() => save({ timezone: browserTimezone() || null })}>{t('settings.useBrowserTimezone')}</button>
        </form>
        <label className="field" style={{ width: 140 }}>{t('settings.routineTime')}<input type="time" value={st.sync_time} onChange={(e) => e.target.value && save({ sync_time: e.target.value })} /></label>
        <label className="field" style={{ width: 160 }}>{t('settings.usuallyTrain')}
          <select value={st.run_hour} onChange={(e) => save({ run_hour: +e.target.value })}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{fmtHour(h)}</option>)}</select>
        </label>
      </div>
      <Toggle label={t('common.sendWatch')} help={t('settings.keepsNextSevenDays')} checked={st.auto_push} onChange={(v) => save({ auto_push: v })} />
      <Toggle label={t('settings.shareGarmin')} help={t('settings.shareGarminHelp')} checked={st.auto_share_garmin} onChange={(v) => save({ auto_share_garmin: v })} />
      <Toggle label={t('settings.adjustPacesAutomatically')} help={t('settings.postRunAnalysisVdot')} checked={st.auto_pace} onChange={(v) => save({ auto_pace: v })} />
      <Toggle label={t('settings.adaptReadiness')} help={t('settings.lowHrvRestingHr')} checked={st.auto_adapt} onChange={(v) => save({ auto_adapt: v })} />
      <details style={{ marginTop: 6 }}>
        <summary className="small">{t('settings.locationWeather')} {st.lat != null ? `(${st.lat.toFixed(2)}, ${st.lon?.toFixed(2)})` : t('settings.automaticStartLatestRun')}</summary>
        <div className="row" style={{ marginTop: 8, alignItems: 'flex-end' }}>
          <label className="field" style={{ width: 130 }}>{t('settings.latitude')}<input type="number" step="0.01" defaultValue={st.lat ?? ''} onBlur={(e) => save({ lat: e.target.value === '' ? null : +e.target.value })} /></label>
          <label className="field" style={{ width: 130 }}>{t('settings.longitude')}<input type="number" step="0.01" defaultValue={st.lon ?? ''} onBlur={(e) => save({ lon: e.target.value === '' ? null : +e.target.value })} /></label>
          {'geolocation' in navigator && window.isSecureContext && (
            <button className="btn btn-sm" onClick={() => navigator.geolocation.getCurrentPosition((p) => save({ lat: +p.coords.latitude.toFixed(3), lon: +p.coords.longitude.toFixed(3) }))}>{t('settings.useMyLocation')}</button>
          )}
        </div>
      </details>
      <hr />
      <div className="row spread">
        <span className="small muted">{last ? t('settings.lastRoutine', { date: new Date(last.at).toLocaleString(locale()) }) : t('settings.routineHasNotRun')}</span>
        <button className="btn btn-sm" disabled={busy} onClick={async () => {
          setBusy(true)
          setMsg(null)
          try { await api.post('/api/daily/run'); log.reload(); setMsg({ tone: 'ok', text: t('settings.routineDone') }) } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) } finally { setBusy(false) }
        }}><Icon name="refresh" size={16} className={busy ? 'spin' : ''} />{busy ? t('settings.running') : t('settings.runNow')}</button>
      </div>
      {last && (
        <ul className="small text-2" style={{ margin: '8px 0 0', paddingLeft: 18 }}>
          {last.steps.map((x) => <li key={x.step}><b className={x.ok ? '' : 'bad'}>{x.step}</b>: {summarize(x)}</li>)}
        </ul>
      )}
      {msg && <div style={{ marginTop: 10 }}><Banner tone={msg.tone}>{msg.text}</Banner></div>}
      {selfHost && <details style={{ marginTop: 10 }}>
        <summary className="small">{t('settings.startAutomaticallyLoginMacos')}</summary>
        <p className="small text-2" style={{ marginTop: 6 }}>{t('settings.routineRunEveryDay')}</p>
        <CopyBlock text={t('settings.scriptsInstallAutostartSh')} />
        <p className="small muted">{t('settings.statusRestartPinChange')}</p>
      </details>}
    </div>
  )
}

type Net = { lan_enabled: boolean; pin_enabled: boolean; urls: string[]; local: boolean; public?: boolean }

function MobileCard({ data, selfHost }: { data: Net | null; selfHost: boolean }) {
  if (!data) return null
  if (data.public || !selfHost)
    return (
      <div className="card stack">
        <ConnHead icon="smartphone" title={t('settings.openrunPhone')} status={isStandalone() ? t('settings.installed') : null} />
        <p className="small text-2" style={{ margin: 0 }}>{t('settings.addHomeScreenOpens')}</p>
        <InstallGuide />
        {!isStandalone() && <CopyBlock text={window.location.origin} />}
      </div>
    )
  return (
    <div className="card">
      <ConnHead icon="watch" title={t('settings.openrunPhone')} status={data.lan_enabled ? t('settings.wiFiEnabled') : t('settings.computerOnly')} tone={data.lan_enabled ? 'good' : 'warn'} />
      {data.lan_enabled ? (
        <>
          <p className="small text-2" style={{ marginTop: 10 }}>{t('settings.phoneSameWiFi')}</p>
          {data.urls.map((u) => <CopyBlock key={u} text={u} />)}
          <p className="small muted">{t('settings.asksPinOnceThen')}</p>
        </>
      ) : (
        <>
          <p className="small text-2" style={{ marginTop: 10 }}>{t('settings.rightNowOnlyOpens')}</p>
          <CopyBlock text={t('settings.openrunHost00')} />
          <p className="small muted">{t('settings.awayHomeInstallTailscale')}</p>
        </>
      )}
    </div>
  )
}

const b64ToBytes = (b64: string) => {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0))
}

function NotificationsCard() {
  const { data: st, setData } = useApi<Settings>('/api/settings')
  const info = useApi<{ public_key: string; devices: number }>('/api/push')
  const [here, setHere] = useState<boolean | null>(null)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  useEffect(() => {
    if (!supported) return
    navigator.serviceWorker.getRegistration('/').then((r) => r?.pushManager.getSubscription()).then((s) => setHere(!!s)).catch(() => setHere(false))
  }, [supported])
  if (!st) return null
  const save = async (patch: Partial<Settings>) => {
    try { setData(await api.put<Settings>('/api/settings', patch)) } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) }
  }
  const enable = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') throw new Error(t('settings.permissionDeniedAllowBrowser'))
      const reg = await navigator.serviceWorker.register('/sw.js')
      await navigator.serviceWorker.ready
      const key = info.data?.public_key ?? (await api.get<{ public_key: string }>('/api/push')).public_key
      const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) })
      await api.post('/api/push/subscribe', sub.toJSON())
      setHere(true)
      info.reload()
      setMsg({ tone: 'ok', text: t('settings.notificationsEnabledDevice') })
    } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) } finally { setBusy(false) }
  }
  const disable = async () => {
    setBusy(true)
    try {
      const sub = await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription()
      if (sub) { await api.post('/api/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe() }
      setHere(false)
      info.reload()
    } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) } finally { setBusy(false) }
  }
  const needsInstall = isIOS() && !isStandalone()
  return (
    <div className="card stack">
      <ConnHead icon="alert" title={t('settings.notifications')} status={info.data ? t('settings.devices', { n: info.data.devices }) : null} tone={info.data?.devices ? 'good' : 'warn'} />
      <p className="small text-2" style={{ margin: 0 }}>{t('settings.appSOwnAlerts')}</p>
      {!supported ? <Banner tone="info">{needsInstall ? t('settings.iphoneShareAddHome') : t('settings.browserDoesNotSupport')}</Banner>
        : needsInstall ? <Banner tone="info">{t('settings.iphoneNotificationsOnlyWork')}</Banner>
          : (
            <div className="row">
              {here ? <button className="btn btn-sm" disabled={busy} onClick={disable}>{t('settings.turnOffDevice')}</button>
                : <button className="btn btn-primary btn-sm" disabled={busy || here === null} onClick={enable}><Icon name="alert" size={16} />{t('settings.turnDevice')}</button>}
              {!!info.data?.devices && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={async () => {
                try { await api.post('/api/push/test'); setMsg({ tone: 'ok', text: t('settings.sentShouldArriveFew') }) } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) }
              }}>{t('settings.sendTest')}</button>}
            </div>
          )}
      <Toggle label={t('settings.workoutDay')} help={t('settings.morningAfterRoutine', { time: fmtTimeOfDay(st.sync_time) })} checked={st.notify_morning} onChange={(v) => save({ notify_morning: v })} />
      <Toggle label={t('settings.analysisEachRun')} help={t('settings.whenNewRunSyncs')} checked={st.notify_analysis} onChange={(v) => save({ notify_analysis: v })} />
      <Toggle label={t('settings.weeklySummary')} help={t('settings.mondaysHowWeekWent')} checked={st.notify_weekly} onChange={(v) => save({ notify_weekly: v })} />
      {msg && <Banner tone={msg.tone}>{msg.text}</Banner>}
    </div>
  )
}

function DeleteAccount({ onClose }: { onClose: () => void }) {
  const [pw, setPw] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <Sheet title={t('settings.deleteMyAccount')} onClose={onClose} labelledBy="del-title">
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setErr(null)
        try { await api.post('/api/account/delete', { password: pw }); window.location.hash = ''; window.location.reload() } catch (x) { setErr((x as Error).message); setBusy(false) }
      }}>
        <Banner tone="bad">{t('settings.planActivitiesHealthData')}</Banner>
        <p className="small text-2" style={{ margin: 0 }}>{t('settings.tipDownloadDataFirst')}</p>
        <label className="field">{t('settings.passwordConfirm')}
          <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} required autoFocus />
        </label>
        <div className="row">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
          <span className="grow" />
          <button className="btn btn-danger" disabled={!pw || busy}><Icon name="trash" size={16} />{t('settings.deleteGood')}</button>
        </div>
        {err && <Banner tone="bad">{err}</Banner>}
      </form>
    </Sheet>
  )
}

function AccountCard({ me, onMe }: { me: Me; onMe: (me: Me) => void }) {
  const [privacy, setPrivacy] = useState(false)
  const [del, setDel] = useState(false)
  const acc = useApi<{ ai?: { count: number; limit: number | null } }>('/api/account')
  const [name, setName] = useState(me.name)
  const [cur, setCur] = useState('')
  const [pw, setPw] = useState('')
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  const save = async (body: object, ok: string) => {
    if (saving) return
    setSaving(true)
    setMsg(null)
    try {
      const updated = await api.put<Me>('/api/account', body)
      if ('name' in body) setName(updated.name)
      else { setCur(''); setPw('') }
      onMe(updated)
      setMsg({ tone: 'ok', text: ok })
    } catch (e) { setMsg({ tone: 'bad', text: (e as Error).message }) }
    finally { setSaving(false) }
  }
  return (
    <div className="card stack">
      <ConnHead icon="user" title={t('settings.account')} status={me.is_admin ? t('settings.administrator') : null} />
      <p className="small text-2" style={{ margin: 0 }}>{t('auth.username')} <b>{me.username}</b>. {t('settings.dataPlanGarminCoach')}</p>
      {acc.data?.ai && !me.is_demo && (
        <div className="small text-2">{t('settings.aiCoachToday')} <b className="num">{acc.data.ai.count}</b> {acc.data.ai.limit != null ? t('settings.requestsResetsDaily', { n: acc.data.ai.limit }) : t('settings.requestsNoLimit')}</div>
      )}
      {me.is_demo ? (
        <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => api.post('/api/auth/logout').then(() => { window.location.hash = ''; window.location.reload() })}>{t('settings.signOut')}</button>
      ) : (<>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field grow">{t('common.name')}<input value={name} disabled={saving} onChange={(e) => setName(e.target.value)} /></label>
        <button className="btn btn-sm" disabled={saving || !name.trim() || name === me.name} onClick={() => save({ name }, t('settings.nameSaved'))}>{t('common.save')}</button>
      </div>
      <details>
      <summary className="small">{t('settings.changePassword')}</summary>
      <form className="stack" style={{ marginTop: 8 }} onSubmit={(e) => { e.preventDefault(); save({ current_password: cur, new_password: pw }, t('settings.passwordChangedOtherDevices')) }}>
        <input type="text" autoComplete="username" value={me.username} readOnly hidden />
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
          <label className="field">{t('settings.currentPassword')}<input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></label>
          <label className="field">{t('common.newPassword')}<input type="password" autoComplete="new-password" minLength={10} value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        </div>
        <div className="row">
          <button className="btn btn-sm" disabled={saving || !pw || !cur}>{t('settings.changePassword')}</button>
        </div>
      </form>
      </details>
      </>)}
      {msg && <Banner tone={msg.tone}>{msg.text}</Banner>}
      <hr style={{ margin: '4px 0' }} />
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => window.dispatchEvent(new Event('openrun:tour'))}><Icon name="help" size={16} />{t('settings.appTour')}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPrivacy(true)}><Icon name="shield" size={16} />{t('common.privacy')}</button>
        <a className="btn btn-ghost btn-sm" href="/api/account/export" download><Icon name="download" size={16} />{t('settings.downloadMyData')}</a>
        {!me.is_demo && <button type="button" className="btn btn-ghost btn-sm" onClick={() => api.post('/api/auth/logout').then(() => { window.location.hash = ''; window.location.reload() })}><Icon name="external" size={16} />{t('settings.signOut')}</button>}
        {!me.is_admin && !me.is_demo && <button type="button" className="btn btn-ghost btn-sm" style={{ color: 'var(--bad)' }} onClick={() => setDel(true)}><Icon name="trash" size={16} />{t('settings.deleteMyAccount')}</button>}
      </div>
      {privacy && <PrivacySheet onClose={() => setPrivacy(false)} />}
      {del && <DeleteAccount onClose={() => setDel(false)} />}
    </div>
  )
}

type Invite = { code: string; note: string | null; expires_at: string }
type UserRow = Me & { created_at: string; activities: number; ai_today: number; ai_limit: number | null; ai_limit_custom: boolean
  last_seen_at?: string | null; garmin?: boolean; garmin_synced_at?: string | null }
type Backup = { last: string | null; offsite: boolean; last_offsite: string | null; error: string | null }

const since = (iso?: string | null) => {
  if (!iso) return t('common.never')
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  return m < 60 ? t('time.minutesAgo', { n: Math.max(1, m) }) : m < 1440 ? t('time.hoursAgo', { n: Math.round(m / 60) }) : t('time.daysAgo', { n: Math.round(m / 1440) })
}

function ShareLink({ url, text }: { url: string; text: string }) {
  const share = (navigator as { share?: (d: object) => Promise<void> }).share
  return (
    <div className="stack" style={{ gap: 4 }}>
      <CopyBlock text={url} />
      {share && <button className="btn btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => share.call(navigator, { title: 'OpenRun', text, url }).catch(() => {})}><Icon name="share" size={16} />{t('common.send')}</button>}
    </div>
  )
}

function AiLimit({ u, def, onSaved }: { u: UserRow; def: number; onSaved: () => void }) {
  const [v, setV] = useState(u.ai_limit_custom ? String(u.ai_limit ?? '') : '')
  const save = () => api.put(`/api/users/${u.id}/limits`, { ai_daily_limit: v.trim() === '' ? null : +v }).then(onSaved)
  return (
    <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
      <span className="num small" title={t('settings.aiCoachRequestsToday')}>{u.ai_today}/{u.ai_limit ?? '∞'}</span>
      <input aria-label={t('settings.dailyAiLimit', { user: u.username })} className="input-xs" inputMode="numeric" placeholder={u.is_admin ? '∞' : String(def)}
        value={v} onChange={(e) => setV(e.target.value.replace(/\D/g, ''))} onBlur={save} onKeyDown={(e) => { if (e.key === 'Enter') save() }} />
    </div>
  )
}

function UsersCard({ me }: { me: Me }) {
  const { data, reload } = useApi<{ users: UserRow[]; invites: Invite[]; ai_default_limit: number; backup?: Backup }>('/api/users')
  const [note, setNote] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [reset, setReset] = useState<{ user: string; url: string } | null>(null)
  const link = (c: string) => `${window.location.origin}/${inviteHash(c)}`
  if (!data) return null
  return (
    <div className="card stack">
      <ConnHead icon="user" title={t('settings.users')} status={`${data.users.length}`} />
      <p className="small text-2" style={{ margin: 0 }}>{t('settings.inviteOtherPeopleEach')}</p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field grow">{t('settings.whomOptional')}<input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('settings.eGSam')} /></label>
        <button className="btn btn-primary btn-sm" onClick={async () => {
          setErr(null)
          try { await api.post('/api/users/invites', { note }); setNote(''); reload() } catch (e) { setErr((e as Error).message) }
        }}><Icon name="plus" size={16} />{t('settings.createInvitation')}</button>
      </div>
      {data.invites.map((i) => (
        <div key={i.code} className="stack" style={{ gap: 4 }}>
          <div className="row small"><b className="grow">{i.note || t('settings.invitation')}</b><span className="muted">{t('settings.expires', { date: fmtDate(i.expires_at.slice(0, 10)) })}</span>
            <button className="btn btn-ghost btn-icon btn-sm" aria-label={t('settings.revokeInvitation')} onClick={() => api.del(`/api/users/invites/${i.code}`).then(reload)}><Icon name="trash" size={16} /></button>
          </div>
          <ShareLink url={link(i.code)} text={t('settings.iMInvitingOpenrun')} />
        </div>
      ))}
      <div className="table-wrap users-table" tabIndex={0} role="region" aria-label={t('settings.users')}>
        <table className="table">
          <thead><tr><th>{t('settings.user')}</th><th>{t('settings.lastSeen')}</th><th>Garmin</th><th>{t('navigation.activities')}</th><th>{t('settings.aiTodayLimit')}</th><th /></tr></thead>
          <tbody>
            {data.users.map((u) => (
              <tr key={u.id}>
                <td><b>{u.name || u.username}</b><div className="small muted">{u.username}{u.is_admin ? ' · admin' : ''}{u.created_at ? ` · ${t('settings.since', { date: fmtDate(u.created_at.slice(0, 10)) })}` : ''}</div></td>
                <td className="small">{u.is_demo ? '—' : since(u.last_seen_at)}</td>
                <td className="small">{u.is_demo ? '—' : u.garmin ? <span title={t('settings.lastSync')}>{t('settings.sync', { when: since(u.garmin_synced_at) })}</span> : <span className="muted">{t('settings.notConnected')}</span>}</td>
                <td>{u.activities}</td>
                <td><AiLimit u={u} def={data.ai_default_limit} onSaved={reload} /></td>
                <td style={{ whiteSpace: 'nowrap' }}>{u.id !== me.id && !u.is_demo && (
                  <button className="btn btn-ghost btn-icon btn-sm" aria-label={t('settings.passwordResetLink', { user: u.username })} title={t('settings.passwordResetLinkLabel')} onClick={async () => {
                    try { const r = await api.post<Invite>(`/api/users/${u.id}/reset-link`); setReset({ user: u.name || u.username, url: `${window.location.origin}/${resetHash(r.code)}` }) } catch (e) { setErr((e as Error).message) }
                  }}><Icon name="key" size={16} /></button>
                )}{u.id !== me.id && (
                  <button className="btn btn-ghost btn-icon btn-sm" aria-label={t('settings.delete', { user: u.username })} onClick={async () => {
                    if (!confirm(t('settings.deleteAccountAllTheir', { user: u.username }))) return
                    try { await api.del(`/api/users/${u.id}`); reload() } catch (e) { setErr((e as Error).message) }
                  }}><Icon name="trash" size={16} /></button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {reset && (
        <div className="stack" style={{ gap: 4 }}>
          <div className="row small"><b className="grow">{t('settings.passwordResetLink', { user: reset.user })}</b>
            <button className="btn btn-ghost btn-icon btn-sm" aria-label={t('common.close')} onClick={() => setReset(null)}><Icon name="x" size={16} /></button></div>
          <ShareLink url={reset.url} text={t('settings.openLinkChooseNew')} />
          <p className="small muted" style={{ margin: 0 }}>{t('settings.worksOnceExpiresThree')}</p>
        </div>
      )}
      {data.backup && (
        <div className="small text-2">
          <Icon name="shield" size={14} /> {t('settings.backup')}: {data.backup.last ? new Date(data.backup.last).toLocaleString(locale()) : t('settings.notYet')}
          {' · '}{data.backup.offsite ? (data.backup.last_offsite ? t('settings.offSiteCopyOk') : t('settings.offSiteCopyPending')) : t('settings.noOffSiteCopy')}
          {data.backup.error && <div className="bad">{data.backup.error}</div>}
        </div>
      )}
      <p className="small muted" style={{ margin: 0 }}>{t('settings.aiLimitDailyRequests', { n: data.ai_default_limit })}</p>
      {err && <Banner tone="bad">{err}</Banner>}
    </div>
  )
}

const LANGUAGE_RETURN = 'openrun:language-return'

function ThemeCard({ onUnits }: { onUnits: (value: UnitSystem) => void }) {
  const [unitError, setUnitError] = useState<string | null>(null)
  const [theme, setTheme] = useState<'system' | 'light' | 'dark'>(() => {
    try { return (localStorage.getItem('theme') as 'light' | 'dark') || 'system' } catch { return 'system' }
  })
  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', theme)
    try { if (theme === 'system') localStorage.removeItem('theme'); else localStorage.setItem('theme', theme) } catch { /* private mode */ }
  }, [theme])
  const language = useRef<HTMLDivElement>(null)
  const [languageBusy, setLanguageBusy] = useState(false)
  const [restoreLanguage] = useState(() => {
    try { return sessionStorage.getItem(LANGUAGE_RETURN) === getLang() } catch { return false }
  })
  const [languageNotice, setLanguageNotice] = useState<'ok' | 'bad' | null>(restoreLanguage ? 'ok' : null)

  useEffect(() => {
    if (!restoreLanguage) return
    try { sessionStorage.removeItem(LANGUAGE_RETURN) } catch { /* storage unavailable */ }
    const controls = language.current
    if (!controls) return
    const selected = controls.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
    selected?.focus({ preventScroll: true })
    const restore = () => controls.scrollIntoView({ block: 'center', behavior: 'instant' })
    restore()
    // Settings cards above Appearance load independently and can shift its position.
    // Keep the controls in view while the layout settles, stopping as soon as the user interacts.
    const observer = new ResizeObserver(restore)
    observer.observe(controls)
    observer.observe(document.body)
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'] as const
    const stop = () => {
      observer.disconnect()
      window.clearTimeout(timeout)
      for (const event of events) window.removeEventListener(event, stop, true)
    }
    const timeout = window.setTimeout(stop, 3000)
    for (const event of events) window.addEventListener(event, stop, { capture: true, passive: true })
    return stop
  }, [restoreLanguage])

  const changeLanguage = async (l: Lang) => {
    if (l === getLang() || languageBusy) return
    setLanguageNotice(null)
    setLanguageBusy(true)
    try {
      await api.put('/api/account', { lang: l })
      try { sessionStorage.setItem(LANGUAGE_RETURN, l) } catch { /* storage unavailable */ }
      setLang(l)
    } catch {
      setLanguageNotice('bad')
      setLanguageBusy(false)
    }
  }

  return (
    <div className="card stack" id="appearance">
      <ConnHead icon={theme === 'dark' ? 'moon' : 'sun'} title={t('settings.appearanceLanguage')} status={null} />
      <div className="settings-options">
        <div className="field">{t('settings.theme')}</div>
        <Segmented label={t('settings.theme')} value={theme} onChange={setTheme} options={[['system', t('settings.system')], ['light', t('settings.light')], ['dark', t('settings.dark')]]} />
      </div>
      <div className="settings-options">
        <div className="field">{t('common.units')}</div>
        <Segmented label={t('common.units')} value={unitSystem()} options={[["metric", t('settings.metric')], ["imperial", t('settings.imperial')]]}
          onChange={(value: UnitSystem) => { api.put('/api/settings', { unit_system: value }).then(() => onUnits(value)).catch((e) => setUnitError(e.message)) }} />
        <div className="small num">{fmtPace(300)} {paceUnit()}</div>
        <p className="small muted">{t('settings.changingUnitsUpdatesPresentation')}</p>
        {unitError && <Banner tone="bad">{unitError}</Banner>}
      </div>
      <div ref={language} className="settings-options">
        <div className="field">{t('settings.language')}</div>
        <Segmented label={t('settings.language')} value={getLang()} options={LANGS} disabled={languageBusy} onChange={changeLanguage} />
        {languageNotice === 'ok' && <Banner tone="ok">{t('settings.language.updated')}</Banner>}
        {languageNotice === 'bad' && <Banner tone="bad">{t('settings.language.updateFailed')}</Banner>}
      </div>
    </div>
  )
}

function SupportCard() {
  return (
    <div className="card">
      <ConnHead icon="heart" title={t('settings.supportOpenrun')} status={null} />
      <p className="small text-2" style={{ marginTop: 10 }}>{t('settings.openrunFreeOpenSource')}</p>
      <div className="row">
        <a className="btn btn-primary" href={DONATE_URL} target="_blank" rel="noreferrer"><Icon name="heart" />{t('settings.buyMeCoffee')}</a>
        <a className="btn btn-ghost btn-wrap" href={REPO_URL} target="_blank" rel="noreferrer"><Icon name="external" />{t('settings.codeIdeasBugsGithub')}</a>
      </div>
    </div>
  )
}

const settingsPath = () => window.location.hash.split('/')[1] ?? ''

export default function SettingsPage({ onChange, onGarminAuthChange, onUnits, me, onMe }: { onChange: () => void; onGarminAuthChange: () => void; onUnits: (value: UnitSystem) => void; me: Me | null; onMe: (me: Me) => void }) {
  const net = useApi<Net>('/api/network')
  const today = useTrainingDay()
  const admin = !!me?.is_admin
  const selfHost = admin && !!net.data && !net.data.public
  const [path, setPath] = useState(settingsPath)
  const [visited, setVisited] = useState(() => new Set([path]))
  const indexScroll = useRef(0)
  useEffect(() => {
    const change = () => {
      const next = settingsPath()
      if (!path) indexScroll.current = window.scrollY
      setVisited(previous => new Set(previous).add(next))
      setPath(next)
      requestAnimationFrame(() => {
        document.getElementById(next ? 'settings-back' : `settings-${path}`)?.focus({ preventScroll: true })
        window.scrollTo(0, next ? 0 : indexScroll.current)
      })
    }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [path])
  const sections: [string, IconName, string, React.ReactNode, string?][] = [
    ['appearance', 'sun', `${t('settings.appearanceLanguage')} · ${t('common.units')}`, <ThemeCard onUnits={onUnits} />, `${getLang().toUpperCase()} · ${unitSystem() === 'metric' ? t('settings.metric') : t('settings.imperial')}`],
    ['devices', 'watch', t('settings.devicesHeading'), <><GarminCard onChange={onChange} onAuthChange={onGarminAuthChange} demo={!!me?.is_demo} showRetention />{'bluetooth' in navigator ? <HelioCard /> : <Banner tone="info">{t('settings.unsupported')}</Banner>}</>],
    ['import', 'upload', t('settings.importHeading'), <><HistoryImportCard /><ImportCard /></>],
    ['profile', 'heart', t('settings.profileZones'), <ProfileCard />],
    ['automation', 'zap', t('settings.dailyAutomation'), <AutomationCard selfHost={selfHost} />],
    ['coach', 'sparkles', t('navigation.aiCoach'), <CoachCard admin={admin} />],
    ['notifications', 'alert', t('settings.notifications'), <NotificationsCard />],
    ['help', 'smartphone', t('settings.helpHeading'), <><MobileCard data={net.data ?? null} selfHost={selfHost} /><SupportCard /></>],
    ['account', 'user', t('settings.account'), me && <AccountCard me={me} onMe={onMe} />, me?.name || me?.username],
  ]
  if (me?.is_admin) sections.push(['admin', 'user', t('settings.administration'), <UsersCard me={me} />])
  const selected = sections.find(([id]) => id === path)?.[0]
  return (
    <div className={`settings-layout ${selected ? 'has-selection' : ''}`}>
      <nav className="card settings-index" aria-label={t('navigation.settings')}>
        {sections.map(([id, icon, title, , value]) => <a key={id} id={`settings-${id}`} className="list-row" href={`${tabHash('settings')}/${id}`} aria-current={id === (selected || 'appearance') ? 'page' : undefined}>
          <Icon name={icon} /><span className="grow">{title}{value && <small className="muted">{value}</small>}</span><Icon name="chevronRight" size={16} />
        </a>)}
      </nav>
      <div className="settings-detail stack">
        <a className="btn btn-ghost" id="settings-back" href={tabHash('settings')}>‹ {t('settings.backIndex')}</a>
        {sections.map(([id, , , panel]) => (visited.has(id) || id === (selected || 'appearance')) && <section key={id} className="stack" hidden={id !== (selected || 'appearance')}>{panel}</section>)}
        <p className="small muted">OpenRun · {t('settings.onlySeeData')} · {fmtDate(today, { year: 'numeric' })}</p>
      </div>
    </div>
  )
}
