import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { fmtDistance } from './units'
import { getLang, locale, t } from './i18n'

export type GStatus = {
  connected: boolean
  state?: 'disconnected' | 'connected' | 'reconnect_required' | 'unavailable'
  name?: string
  needs_mfa?: boolean
  error?: string
  last_sync?: string | null
}

export type Decision = { status: 'applied' | 'proposed' | 'deferred' | 'no_action'; reason: string; evidence_dates: string[]; retry_at?: string | null }

export type Step = {
  kind: 'warmup' | 'run' | 'recovery' | 'rest' | 'cooldown' | 'repeat'
  duration_type: 'distance' | 'time' | 'open'
  duration_value: number
  estimated_duration_s?: number
  zone?: string | null
  pace_slow?: number | null
  pace_fast?: number | null
  hr_low?: number | null
  hr_high?: number | null
  repeat?: number
  steps?: Step[]
  note?: string
}

export type Workout = {
  id: number
  date: string
  week: number
  status: 'planned' | 'done' | 'skipped' | 'modified'
  activity_id?: number | null
  extra?: boolean
  race_id?: number
  garmin_workout_id?: string | null
  automatic_change_status?: 'adjusted' | 'restored' | 'changed'
  note?: string | null
  type: string
  title: string
  description: string
  steps: Step[]
  intensity: 'rest' | 'low' | 'moderate' | 'high'
  phase: string
  distance_km: number
  duration_min: number
  sport: 'running' | 'strength'
  exercises?: { name: string; sets: number; reps: string; rest_s: number; cue: string; load?: string }[]
  swapped_from?: string
}

export type PlanWeek = {
  index: number
  start: string
  end: string
  done_km: number
  phase: string
  target_km: number
  planned_km: number
  vdot: number
  is_recovery: boolean
  low_intensity_pct: number
  workouts: Workout[]
}

export type PaceRange = { slow: number; fast: number; slow_fmt: string; fast_fmt: string }
export type Prediction = { seconds: number; time: string; pace: string; pace_s_km: number }

export type Plan = {
  id: number
  name: string
  goal: string
  start_date: string
  race_date: string | null
  goal_time: string | null
  level?: string
  vdot_start: number
  vdot_goal: number | null
  paces_start: Record<string, PaceRange | number>
  predictions_start: Record<string, Prediction>
  predictions_end: Record<string, Prediction>
  warnings: string[]
  weeks: PlanWeek[]
  days_per_week?: number
  run_days?: number[]
  long_run_day?: number
  strength_days?: number[] | null
  max_weekly_km?: number | null
  hills?: boolean
}

export type Readiness = {
  status: 'green' | 'amber' | 'red' | 'unknown'
  reasons: string[]
  hrv_7d: number | null
  hrv_baseline: number | null
  swc_low: number | null
  swc_high: number | null
  score?: number | null
  components?: { key: string; label: string; score: number; value: string; date?: string; source?: string; baseline_days?: number }[] | null
  confidence?: 'high' | 'moderate' | 'limited'
  as_of?: string
  missing_inputs?: string[]
  illness?: boolean
}

export class ApiError extends Error {
  readonly detail: unknown

  constructor(detail: unknown) {
    const message = detail && typeof detail === 'object' && 'message' in detail ? detail.message : detail
    super(typeof message === 'string' ? message : JSON.stringify(detail))
    this.detail = detail
  }
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { 'Accept-Language': getLang() } }
  if (body instanceof FormData) init.body = body
  else if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { 'Accept-Language': getLang(), 'Content-Type': 'application/json' }
  }
  const r = await fetch(url, init)
  if (r.status === 401 && !url.startsWith('/api/auth')) window.dispatchEvent(new Event('openrun:auth'))
  if (!r.ok) {
    let detail: unknown = r.statusText
    try {
      detail = (await r.json()).detail ?? detail
    } catch {
      /* not json */
    }
    throw new ApiError(detail)
  }
  return r.json() as Promise<T>
}

export const api = {
  get: <T,>(u: string) => req<T>('GET', u),
  post: <T,>(u: string, b?: unknown) => req<T>('POST', u, b ?? {}),
  put: <T,>(u: string, b?: unknown) => req<T>('PUT', u, b),
  del: <T,>(u: string) => req<T>('DELETE', u),
}

export { fmtPace } from './units'

export const ZONE_LABEL: Record<string, string> = {
  recovery: t('common.recovery'), easy: t('api.easy'), long: t('api.long'), marathon: t('race.distance.marathon'), half: t('common.half'),
  threshold: t('api.threshold'), ten_k: '10K', five_k: '5K', interval: t('api.intervalsI'), repetition: t('api.repetitionsR'),
}

export const iso = (d: Date) => {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000)
  return z.toISOString().slice(0, 10)
}

export const DAY_NAMES = [t('api.mon'), t('api.tue'), t('api.wed'), t('api.thu'), t('api.fri'), t('api.sat'), t('api.sun')]

export const PHASE_LABEL: Record<string, string> = { base: t('api.base'), build: t('api.build'), peak: t('api.peak'), taper: t('api.taper'), race: t('api.race') }
export const STATUS_LABEL: Record<string, string> = { planned: t('common.planned'), done: t('common.done'), skipped: t('api.skipped'), modified: t('common.adjusted') }
export const DIST_LABEL: Record<string, string> = { '1k': '1K', mile: t('race.distance.mile'), '5k': '5K', '10k': '10K', half: t('race.distance.halfMarathon'), marathon: t('race.distance.marathon') }

// Intensity zone tokens (index 0..6) per pace zone / workout type
const ZONE_LEVEL: Record<string, number> = {
  recovery: 1, easy: 2, long: 2, marathon: 3, half: 3, threshold: 4, ten_k: 4, five_k: 5, interval: 5, repetition: 6,
}
export const zoneLevel = (zone?: string | null) => (zone ? ZONE_LEVEL[zone] ?? 2 : 0)
export const zoneVar = (lvl: number) => `var(--z${lvl})`
// plain words for the intensity levels (instead of Z1…Z6)
export const LEVEL_LABEL = [t('common.strength'), t('api.veryEasy'), t('api.easy'), t('api.steady'), t('api.hard'), t('api.veryHard'), t('api.sprint')]
export const levelLabel = (lvl: number) => LEVEL_LABEL[lvl] ?? ''
const TYPE_LEVEL: Record<string, number> = {
  recovery: 1, easy: 2, long: 2, strides: 2, shakeout: 1, progression: 3, hills: 5, fartlek: 4, tempo: 4, threshold: 4, cruise: 4,
  vo2max: 5, intervals: 5, reps: 6, repetition: 6, race_pace: 4, race: 5, strength: 0,
}
export const workoutLevel = (w: Pick<Workout, 'type' | 'intensity' | 'sport'>) =>
  w.sport === 'strength' ? 0 : TYPE_LEVEL[w.type] ?? ({ low: 2, moderate: 4, high: 5, rest: 0 }[w.intensity] ?? 2)

// Date-only values are local calendar days; instants (timestamps) keep their own timezone.
const localDate = (d: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T12:00` : d)
export const fmtDate = (d: string, o: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' }) => {
  const date = localDate(d)
  return Number.isNaN(date.getTime()) ? d : date.toLocaleDateString(locale(), o)
}
export const fmtMonth = (m: string, o: Intl.DateTimeFormatOptions = { month: 'short', year: 'numeric' }) => {
  const date = localDate(/^\d{4}-\d{2}$/.test(m) ? `${m}-01` : m)
  return Number.isNaN(date.getTime()) ? m : date.toLocaleDateString(locale(), o)
}
/** Format an ISO instant with a readable date and time. */
export const fmtDateTime = (d: string, o: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return fmtDate(d, { day: 'numeric', month: 'short', year: 'numeric' })
  const date = new Date(d)
  return Number.isNaN(date.getTime()) ? d : date.toLocaleString(locale(), o)
}
/** Format a wall-clock HH:MM value without applying a timezone conversion. */
export const fmtTimeOfDay = (value: string, o: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }) => {
  const match = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(?:h)?\s*$/.exec(value)
  if (!match || +match[1] > 23 || +match[2] > 59) return value
  return new Date(2000, 0, 1, +match[1], +match[2]).toLocaleTimeString(locale(), o)
}
/** Format every clock time in free-form text, preserving labels and other text. */
export const fmtTimeText = (value: string, o: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }) =>
  value.replace(/\b(\d{1,2}):(\d{2})\b/g, (match, hour: string, minute: string) => (
    +hour > 23 || +minute > 59 ? match : new Date(2000, 0, 1, +hour, +minute).toLocaleTimeString(locale(), o)
  ))
export const fmtHour = (hour: number) => fmtTimeOfDay(`${String(hour).padStart(2, '0')}:00`, { hour: 'numeric', minute: '2-digit' })
const localizedDate = (year: number, month: number, day: number, withYear: boolean) => {
  const date = new Date(year, month - 1, day, 12)
  if (Number.isNaN(date.getTime()) || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date.toLocaleDateString(locale(), withYear ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' })
}
/** Localize dates embedded in server-generated messages (ISO dates and legacy DD/MM dates). */
export const localizeDates = (text: string) => text
  .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (match, year: string, month: string, day: string) => localizedDate(+year, +month, +day, true) ?? match)
  .replace(/\b(\d{2})\/(\d{2})\b/g, (match, day: string, month: string) => localizedDate(2000, +month, +day, false) ?? match)
export { fmtDur } from './units'
export const daysBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86400000
export const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10)
export const garminActivityUrl = (externalId?: string | null) =>
  externalId?.startsWith('garmin:') ? `https://connect.garmin.com/modern/activity/${externalId.slice(7)}` : null

export const TrainingDataVersion = createContext('')

export function useApi<T>(url: string | null) {
  const version = useContext(TrainingDataVersion)
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(!!url)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!url) return
    let live = true
    api.get<T>(url)
      .then((d) => { if (live) { setData(d); setError(null) } })
      .catch((e) => { if (live) setError(e.message) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [url, nonce, version])
  const reload = useCallback(() => { setLoading(true); setNonce((n) => n + 1) }, [])
  return { data, loading, error, reload, setData }
}

export type Race = {
  id: number; name: string; date: string; distance_m: number | null; priority: 'A' | 'B' | 'C'; location: string | null
  url: string | null; source: string; external_id: string | null; goal_time_s: number | null; result_time_s: number | null
  notes: string | null; days_to_go: number; has_course?: boolean; strategy_target_s?: number | null
}
export const fmtTime = (s?: number | null) => {
  if (!s) return '–'
  const r = Math.round(s), h = Math.floor(r / 3600), m = Math.floor((r % 3600) / 60), sec = r % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}
export const fmtKm = (m?: number | null) => m == null ? '' : fmtDistance(m)

export type LapRow = {
  i: number; type: string; step: number | null; distance_m: number; duration_s: number; pace: number | null
  avg_hr: number | null; max_hr: number | null; compliance: number | null; zone: string | null; kind: string | null
  target: [number, number] | null; status: 'ok' | 'fast' | 'slow' | null; dev_pct: number | null
}
export type SelfEvaluation = {
  source: 'garmin'; rpe?: number; feeling?: 'very_weak' | 'weak' | 'normal' | 'strong' | 'very_strong'
}
export type Analysis = {
  laps: LapRow[]; n_work: number; verdict: 'too_easy' | 'too_hard' | 'on_target' | null; notes: string[]
  on_target_pct?: number; avg_dev_pct?: number; work_hr?: number | null; planned_id: number | null; planned_title: string | null
  self_evaluation?: SelfEvaluation
}
export const VERDICT: Record<string, [string, string]> = {
  too_easy: [t('api.easierThanPlanned'), 'chip-good'], on_target: [t('api.target'), 'chip-accent'], too_hard: [t('api.harderThanPlanned'), 'chip-warn'],
}
export type Weather = { available?: false; temp: number; dew: number; rh: number; hour: number; pct: number; sum_f: number; too_hot: boolean; date: string }
