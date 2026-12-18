import { Inline } from '../design'
import IconButton from './IconButton'
import { minuteSymbol, fmtDur, fmtStepDuration } from '../units'
import { useState } from 'react'
import { levelLabel, ZONE_LABEL, zoneVar, type Step } from '../api'
import { t } from '../i18n'
import { KIND, HEIGHT, flatten, zoneMinutes, type Segment } from './stepProfileModel'

export default function StepProfile({ steps, height = 72, legend = true, onHover }: {
  steps: Step[]; height?: number; legend?: boolean; onHover?: (path: string | null) => void
}) {
  const [svg, setSvg] = useState<SVGSVGElement | null>(null)
  const [selected, setSelected] = useState<number | null>(null)
  const segs = flatten(steps)
  const total = segs.reduce((a, s) => a + s.sec, 0)
  const hasOpen = segs.some((s) => s.open || s.timedEstimate)
  if (!total && !hasOpen) return null
  const W = 1000, gap = segs.length > 40 ? 0.6 : 1.5
  // Keep untimed steps without an estimate visible without adding to the totals.
  const weights = segs.map((s) => s.open && !s.sec ? 60 : s.sec)
  const totalWeight = weights.reduce((a, weight) => a + weight, 0)
  const widths = weights.map((weight) => weight / totalWeight * W)
  const starts = [0]
  for (const width of widths) starts.push(starts[starts.length - 1] + width)
  const totalMin = Math.round(total / 60)
  const minutesByZone = zoneMinutes(segs)
  const profileLabel = hasOpen
    ? t('workout.profile.workoutProfileEstimatedMinutes', { n: totalMin })
    : t('workout.profile.workoutProfileMinutes', { n: totalMin })
  const label = total ? profileLabel + minutesByZone.map(([l, m]) => `${levelLabel(l)} ${Math.round(m)} min`).join(', ') : t('workout.profile.workoutProfile')
  const name = (s: Segment) => [s.zone && ZONE_LABEL[s.zone] && s.kind === 'run' ? ZONE_LABEL[s.zone] : KIND[s.kind] ?? s.kind, s.repeatLabel].filter(Boolean).join(' ')
  const duration = (s: Segment) => s.open ? t('common.untilLapButton') : `${s.timedEstimate ? '≈ ' : ''}${fmtStepDuration(Math.round(s.sec))}`
  const facts = (s: Segment) => [s.pace, s.distance].filter(Boolean).join(' · ')
  const describe = (s: Segment) => [`${name(s)} ${duration(s)}`, facts(s)].filter(Boolean).join(' · ')
  const select = (i: number | null) => {
    setSelected(i)
    onHover?.(i == null ? null : segs[i].path)
  }
  const active = selected != null && segs[selected] ? selected : Math.max(0, segs.findIndex(s => s.kind === 'run'))
  const tip = segs[active]
  return (
    <div>
      <svg ref={setSvg} className="profile" viewBox={`0 0 ${W} 100`} preserveAspectRatio="none" style={{ height }} role="group" aria-label={label}>
        {segs.map((s, i) => {
          const w = widths[i], x = starts[i]
          const h = HEIGHT[s.level] * 100
          return (
            <g key={i} className="profile-segment" role="button" tabIndex={i === active ? 0 : -1}
              aria-label={describe(s)} aria-pressed={active === i}
              onPointerEnter={(e) => { if (e.pointerType === 'mouse') select(i) }} onFocus={() => select(i)} onClick={() => select(i)}
              onKeyDown={(e) => {
                const next = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1
                  : e.key === 'Home' ? 0 : e.key === 'End' ? segs.length - 1 : null
                if (next != null) {
                  e.preventDefault()
                  svg?.querySelectorAll<SVGGElement>('.profile-segment')[Math.max(0, Math.min(next, segs.length - 1))]?.focus()
                } else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(i) }
              }}>
              <rect x={x} y={0} width={w} height={100} fill="transparent" />
              <rect x={x + gap / 2} y={100 - h} width={Math.max(w - gap, 0.8)} height={h} rx={2}
                fill={zoneVar(s.level)} opacity={s.kind === 'warmup' || s.kind === 'cooldown' ? 0.7 : 1} />
            </g>
          )
        })}
      </svg>
      {total > 0 && !segs.some(s => s.open && !s.sec) && <div className="profile-axis num" aria-hidden>{[0, 1, 2, 3, 4].map(i => <span key={i}>{Math.round(totalMin * i / 4)}{i === 4 && ' min'}</span>)}</div>}
      <Inline className="profile-readout small num">
        <div className="grow" aria-live="polite" aria-atomic="true"><b>{name(tip)} · {duration(tip)}</b><div className="text-2">{facts(tip)}</div></div>
        {segs.length > 1 && <>
          <IconButton icon="chevronLeft" label={t('workout.previousStep')} disabled={!active} onClick={() => select(active - 1)} />
          <IconButton icon="chevronRight" label={t('workout.nextStep')} disabled={active === segs.length - 1} onClick={() => select(active + 1)} />
        </>}
      </Inline>
      {legend && total > 0 && (
        <div className="profile-legend">
          <span><b className="text-main">{fmtDur(totalMin)}</b> {hasOpen ? t('workout.profile.estimatedTotal') : t('workout.profile.total')}</span>
          {minutesByZone.map(([l, m]) => (
            <span key={l}><i style={{ background: zoneVar(l) }} />{levelLabel(l)} {Math.round(m)}{minuteSymbol()}</span>
          ))}
        </div>
      )}
    </div>
  )
}
