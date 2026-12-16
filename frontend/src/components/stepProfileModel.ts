import { fmtDistance, fmtPaceRange } from '../units'
import { zoneLevel, type Step } from '../api'
import { t } from '../i18n'

export const KIND: Record<string, string> = {
  warmup: t('common.warmUp'), run: t('common.work'), recovery: t('common.recovery'), rest: t('common.restLabel'), cooldown: t('common.coolDown'),
}
export const HEIGHT = [0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1]

export type Segment = { sec: number; open: boolean; level: number; kind: string; zone?: string | null; pace?: string; path: string; group?: number; repeatLabel?: string; distance?: string; timedEstimate?: boolean }

export function stepSeconds(s: Step): number {
  if (s.duration_type === 'time') return s.duration_value
  if (s.duration_type === 'distance') {
    const pace = s.pace_slow && s.pace_fast ? (s.pace_slow + s.pace_fast) / 2 : 360
    return (s.duration_value / 1000) * pace
  }
  return s.estimated_duration_s ?? 0
}

/** Flatten repeats into time-proportional segments. `path` identifies the source step ("2.1" = repeat 2, child 1). */
export function flatten(steps: Step[], prefix = '', group?: number): Segment[] {
  const out: Segment[] = []
  steps.forEach((s, i) => {
    const path = prefix + i
    if (s.kind === 'repeat') {
      const count = s.repeat ?? 1
      for (let r = 1; r <= count; r++) {
        for (const child of flatten(s.steps ?? [], `${path}.`, i)) {
          out.push({ ...child, repeatLabel: [`${r}/${count}`, child.repeatLabel].filter(Boolean).join(' · ') })
        }
      }
      return
    }
    const level = s.kind === 'rest' ? 0 : s.zone ? zoneLevel(s.zone) : s.kind === 'recovery' ? 1 : 2
    const sec = stepSeconds(s)
    out.push({
      sec, open: s.duration_type === 'open', level, kind: s.kind, zone: s.zone, path, group,
      timedEstimate: s.duration_type === 'distance',
      distance: s.duration_type === 'distance' ? fmtDistance(s.duration_value)
        : sec && s.pace_slow && s.pace_fast ? `≈ ${fmtDistance(sec * 2000 / (s.pace_slow + s.pace_fast))}` : undefined,
      pace: s.pace_slow && s.pace_fast ? fmtPaceRange(s.pace_slow, s.pace_fast) : undefined,
    })
  })
  return out
}

export function zoneMinutes(segs: Segment[]) {
  const m = new Map<number, number>()
  for (const s of segs) {
    if (s.open && !s.sec) continue
    m.set(s.level, (m.get(s.level) ?? 0) + s.sec / 60)
  }
  return [...m.entries()].sort((a, b) => b[0] - a[0])
}
