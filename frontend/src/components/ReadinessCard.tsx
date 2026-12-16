import { fmtDistance } from '../units'
import { useState } from 'react'
import { api, fmtDate, localizeDates, useApi, type Decision, type Readiness, type Workout } from '../api'
import { Banner, Icon, Markdown, Skeleton } from '../ui'
import { BreakForm } from './Replan'
import { t } from '../i18n'
import { tabHash } from '../routes'
import { readinessLabel } from '../readiness'

// Daily readiness: 0-100 score from HRV, sleep, resting HR, load and a 2-question check-in. When it
// is low and today's session is hard, the app proposes a softer version; the athlete decides.
export type ReadinessView = {
  readiness: Readiness
  workout: Workout | null
  proposal: { workout_id: number; from: string; to: string; to_km: number; reason: string } | null
  checkin: { feel?: number; legs?: number; sick?: boolean } | null
  explanation: string | null
  decision?: Decision
}
type WRow = { date: string; sleep_score?: number; rest_hr?: number; training_readiness?: number; body_battery?: number; hrv_rmssd?: number }

export const RADVICE = {
  green: t('readiness.haveRecoveredTrainPlanned'),
  amber: t('readiness.someFatigueDoSession'),
  red: t('readiness.bodyNeedsRecoverGo'),
  unknown: t('readiness.syncWatchDoCheck'),
}
const RICON = { green: 'check', amber: 'alert', red: 'x', unknown: 'heart' } as const
const FEEL = [t('readiness.awful'), t('readiness.bad'), t('common.normal'), t('readiness.good'), t('readiness.great')]
const LEGS = [t('readiness.veryHeavy'), t('readiness.heavy'), t('common.normal'), t('readiness.fresh'), t('readiness.veryFresh')]
const tone = (n: number) => (n >= 65 ? 'var(--good)' : n >= 45 ? 'var(--warn)' : 'var(--bad)')

function Scale({ label, opts, value, onPick }: { label: string; opts: string[]; value?: number; onPick: (v: number) => void }) {
  return (
    <div role="radiogroup" aria-label={label}>
      <div className="micro" style={{ marginBottom: 4 }}>{label}</div>
      <div className="scale">
        {opts.map((o, i) => (
          <button key={o} type="button" role="radio" aria-checked={value === i + 1} className={`scale-btn${value === i + 1 ? ' on' : ''}`} onClick={() => onPick(i + 1)}>
            <b>{i + 1}</b><span>{o}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

type View = ReadinessView
export default function ReadinessCard({ onChanged, request }: { onChanged: () => void; request: ReturnType<typeof useApi<View>> }) {
  const { data: view, loading, reload, setData: setV, error } = request
  const rows = useApi<{ rows: WRow[] }>('/api/wellness?days=3')
  const [expanded, setExpanded] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [more, setMore] = useState(false)
  const [brk, setBrk] = useState(false)
  const [ci, setCi] = useState<{ feel?: number; legs?: number; sick?: boolean } | null>(null)
  const run = async (fn: () => Promise<View | string>) => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await fn()
      if (typeof r === 'string') { setMsg(r); reload() } else setV(r)
      onChanged()
    } catch (e) { setMsg(t('common.errorDetail', { message: (e as Error).message })) } finally { setBusy(false) }
  }
  if (loading && !view) return <div className="card"><Skeleton h={56} w={56} style={{ borderRadius: '50%' }} /><Skeleton h={14} style={{ marginTop: 12 }} /><Skeleton h={14} w="60%" style={{ marginTop: 8 }} /></div>
  if (!view) return <Banner tone="bad">{error} <button className="btn" onClick={reload}>{t('common.retry')}</button></Banner>
  const r = view.readiness
  const st = r.status
  const draft = ci ?? view.checkin ?? {}
  const last = [...(rows.data?.rows ?? [])].reverse().find((x) => x.training_readiness || x.body_battery)
  const sendCheckin = () => run(async () => {
    const updated = await api.post<View>('/api/readiness/checkin', draft)
    setCi(null)
    return updated
  })

  const confidenceLabels = { high: t('readiness.confidence.high'), moderate: t('readiness.confidence.moderate'), limited: t('readiness.confidence.limited') }
  const inputs: Record<string, string> = { hrv: t('readiness.input.hrv'), sleep: t('readiness.input.sleep'), rhr: t('readiness.input.rhr'), load: t('readiness.input.load'), feel: t('readiness.input.feel') }
  const sources: Record<string, string> = { ble: t('readiness.source.ble'), garmin: t('readiness.source.garmin'), zepp: t('readiness.source.zepp'), self: t('readiness.source.self'), activities: t('readiness.source.activities') }
  return (
    <div className="card readiness">
      <div className="card-head"><h2>{t('readiness.heading')}</h2></div>
      <div className="row" style={{ gap: 14, flexWrap: 'nowrap' }}>
        <div className={`ring ready-${st}`} style={{ background: `conic-gradient(currentColor ${r.score ?? 0}%, var(--surface-3) 0)` }} aria-label={r.score != null ? t('readiness.scoreOut100', { n: r.score }) : undefined}>
          {r.score != null ? <b className="num" style={{ fontSize: 18 }}>{r.score}</b> : <Icon name={RICON[st]} size={24} />}
        </div>
        <div className="grow">
          <div style={{ fontWeight: 700, fontSize: 17 }} className={`ready-${st}`}>{readinessLabel(st)}</div>
          <div className="small text-2">{r.illness ? RADVICE.red : r.confidence === 'limited' ? t('readiness.limitedGuidance') : RADVICE[st]}</div>
          {r.confidence && r.as_of && <div className="small muted">{confidenceLabels[r.confidence]} · {fmtDate(r.as_of)}</div>}
        </div>
      </div>
      <button type="button" className="btn btn-ghost btn-sm readiness-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? t('readiness.showLess') : t('readiness.showMore')} <Icon name="chevronDown" size={16} />
      </button>

      {expanded && !!r.components?.length && (
        <div className="rparts">
          {[...r.components].sort((a, b) => a.score - b.score).map((c) => (
            <div key={c.key} className="rpart">
              <span className="small">{c.label}</span>
              <div className="progress" aria-hidden><span style={{ width: `${c.score}%`, background: tone(c.score) }} /></div>
              <span className="small muted num">{c.value}</span>
              {c.date && <span className="small muted">{fmtDate(c.date)}{c.source && sources[c.source] ? ` · ${sources[c.source]}` : ''}{c.baseline_days ? ` · ${t('readiness.baselineDays', { n: c.baseline_days })}` : ''}</span>}
            </div>
          ))}
        </div>
      )}
      {expanded && !!r.missing_inputs?.length && <p className="small muted">{t('readiness.missingInputs', { inputs: r.missing_inputs.map((key) => inputs[key]).filter(Boolean).join(', ') })}</p>}
      {!!r.reasons.length && <ul className="small text-2" style={{ margin: '12px 0', paddingLeft: 18 }}>{r.reasons.slice(0, expanded ? undefined : 2).map((x) => <li key={x}>{x}</li>)}</ul>}

      {view.proposal && (
        <div className="proposal">
          <div className="small"><b>{t('readiness.proposalToday')}</b> “{view.proposal.from}” → <b>“{view.proposal.to}”</b> ({fmtDistance(view.proposal.to_km * 1000)})</div>
          {view.explanation
            ? <div className="small text-2 proposal-explanation"><Icon name="sparkles" size={14} /><Markdown text={view.explanation} /></div>
            : <button className="btn btn-ghost btn-sm" style={{ paddingLeft: 0 }} disabled={busy} onClick={() => run(() => api.get<View>('/api/readiness?explain=true'))}><Icon name="sparkles" size={16} />{t('readiness.why')}</button>}
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => run(() => api.post<View>('/api/readiness/proposal', { accept: true }))}><Icon name="check" size={16} />{t('readiness.easeOff')}</button>
            <button className="btn btn-sm" disabled={busy} onClick={() => run(() => api.post<View>('/api/readiness/proposal', { accept: false }))}>{t('readiness.keepPlan')}</button>
          </div>
        </div>
      )}
      {!view.proposal && view.workout?.status === 'modified' && view.workout.note && (
        <div style={{ marginTop: 10 }}><Banner tone="info">{t('navigation.today')}: “{view.workout.title}”. {localizeDates(view.workout.note)}</Banner></div>
      )}

      {(!view.checkin || expanded) && <hr />}
      {expanded && <a className="btn btn-ghost btn-sm" href={`${tabHash('settings')}/devices`}>{t('readiness.measureHrv')}</a>}
      {expanded && view.checkin && !ci && (
        <div className="row small" style={{ justifyContent: 'space-between' }}>
          <span className="muted">{t('readiness.todaysCheck')} {draft.sick ? t('readiness.sick') : `${FEEL[(draft.feel ?? 3) - 1].toLowerCase()}, ${t('readiness.legs')} ${LEGS[(draft.legs ?? 3) - 1].toLowerCase()}`}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setCi({ ...view.checkin })}>{t('readiness.change')}</button>
        </div>
      )}
      {(!view.checkin || (expanded && ci)) && (
        <div className="stack" style={{ gap: 10 }}>
          <div className="small text-2">{t('readiness.howTodayTwoTaps')}</div>
          <Scale label={t('readiness.overallFeeling')} opts={FEEL} value={draft.feel} onPick={(x) => setCi({ ...draft, feel: x })} />
          <Scale label={t('readiness.legsLabel')} opts={LEGS} value={draft.legs} onPick={(x) => setCi({ ...draft, legs: x })} />
          <label className="row small" style={{ gap: 8 }}>
            <input type="checkbox" checked={!!draft.sick} onChange={(e) => setCi({ ...draft, sick: e.target.checked })} />{t('readiness.imIllColdFever')}
          </label>
          <div className="row">
            <button className="btn btn-sm btn-primary" disabled={busy || !(draft.feel || draft.legs || draft.sick)} onClick={sendCheckin}>{t('readiness.saveCheck')}</button>
            {ci && view.checkin && <button className="btn btn-sm btn-ghost" onClick={() => setCi(null)}>{t('common.cancel')}</button>}
          </div>
        </div>
      )}

      {expanded && (last || r.hrv_7d) && (
        <details className="details-plain" style={{ marginTop: 12 }}>
          <summary className="small">{t('readiness.details')}</summary>
          {r.hrv_7d && <p className="small muted num" style={{ margin: '8px 0' }}>{t('readiness.hrvSevenDayAverage', { v: r.hrv_7d, lo: r.swc_low ?? '–', hi: r.swc_high ?? '–' })}</p>}
          {last && (
            <>
            <p className="small muted">{fmtDate(last.date)}</p>
            <div className="mini-stats" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
              <div><span className="micro">{t('readiness.garminReadiness')}</span><b>{last.training_readiness ?? '–'}</b></div>
              <div><span className="micro">Body Battery</span><b>{last.body_battery ?? '–'}</b></div>
            </div>
            </>
          )}
        </details>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn btn-sm btn-ghost" aria-expanded={more} onClick={() => setMore(!more)}>{t('readiness.notFeeling100')}<Icon name="chevronDown" size={16} /></button>
      </div>
      {more && (
        <div style={{ marginTop: 6 }}>
          <p className="small muted">{t('readiness.qualityEasyThirtyVolume')}</p>
          <div className="row">
            {[3, 5, 7].map((d) => (
              <button key={d} className="btn btn-sm" disabled={busy} onClick={() => run(async () => {
                const x = await api.post<unknown[]>('/api/not-feeling-100', { days: d, mode: 'reduce' })
                return t('readiness.workoutsAdjustedOverNext', { n: x.length, window: t('readiness.overNextDays', { n: d }) })
              })}>{t('readiness.reduceD', { d })}</button>
            ))}
            <button className="btn btn-sm" disabled={busy} onClick={() => run(async () => {
              const x = await api.post<unknown[]>('/api/not-feeling-100', { days: 3, mode: 'rest' })
              return t('readiness.workoutsChangedRecoveryRuns', { n: x.length })
            })}>{t('readiness.restThreeD')}</button>
            <button className="btn btn-sm" aria-expanded={brk} onClick={() => setBrk(!brk)}>{t('readiness.iveHadBreak')}</button>
          </div>
          {brk && <div style={{ marginTop: 10 }}><BreakForm onDone={(m) => { setMsg(m); setBrk(false); reload(); onChanged() }} /></div>}
        </div>
      )}
      {msg && <div style={{ marginTop: 10, whiteSpace: 'pre-wrap' }}><Banner tone={msg.startsWith('Error') ? 'bad' : 'info'}>{msg}</Banner></div>}
    </div>
  )
}
