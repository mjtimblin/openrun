import { t } from '../i18n'
import { Help, HelpField } from '../ui'
import { useState } from 'react'
import { useApi } from '../api'
import {
  endpoint,
  fmt,
  loading,
  type Actual,
  type Config,
  type Library,
  type Load,
  type Save,
  type Target,
} from '../strength'

type Result = Actual & {
  session: string
  date: string
  context: string
  muscles: string
  loading: string
  warmup: boolean
  estimate: number | null
  volume: number | null
  state: string
}
type Suggestion = {
  id: string
  template: string
  exercise: string
  context: string
  wins: number
  losses: number
  holds: number
  kind: string
  change?: { saved?: Load; sets: Target[] }
}
export type ProgressData = import('./StrengthGuidance').Advice & {
  recommendations?: boolean
  progress: { rows: Result[]; suggestions: Suggestion[] }
  decisions?: Record<string, Suggestion & { date: string; choice: string }>
}

export function Thresholds({
  config = {},
  unit,
  set,
}: {
  config?: Config
  unit: string
  set: (v: Config) => void
}) {
  const fields = {
    increment: t('strength.weightStep') + ` · ${unit}`,
    ceiling: t('strength.maximum') + ' ' + unit,
    amount: t('strength.stepRepsSetsS'),
    limit: t('strength.maximumRepsSetsS'),
    successes: t('strength.successes'),
    review: t('strength.reviewAfter'),
    deload: t('strength.deloadAfter'),
    reduction: t('strength.reductionPercent'),
    amrap: t('strength.minimumAmrapReps'),
  }
  const hints = {
    increment: t('help.increment'), ceiling: t('help.ceiling'), amount: t('help.amount'), limit: t('help.limit'),
    successes: t('help.successes'), review: t('help.review'), deload: t('help.deload'),
    reduction: t('help.reduction'), amrap: t('help.amrap'),
  }
  return (
    <details>
      <summary>{t('strength.progressionRules')}</summary>
      <div className="form-row">
        {(Object.keys(fields) as (keyof typeof fields)[]).map((k, i) => (
          <HelpField key={k} label={fields[k]} help={hints[k]}>
            <input
              type="number"
              min={i < 2 ? 0 : 1}
              max={k === 'reduction' ? 99 : undefined}
              step={i < 2 ? 'any' : 1}
              placeholder={['—', '—', '1', '—', '2', '3', '5', '10', '—'][i]}
              value={config[k] ?? ''}
              onChange={(e) => set({ ...config, [k]: e.target.value ? +e.target.value : undefined })}
            />
          </HelpField>
        ))}
      </div>
      <label>
        <input
          type="checkbox"
          checked={config.both !== false}
          onChange={(e) => set({ ...config, both: e.target.checked })}
        />{' '}
        {t('strength.requireBothSides')}
      </label>
    </details>
  )
}

function period(day: string, monthly: boolean) {
  if (monthly) return day.slice(0, 7)
  const d = new Date(day)
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

export function StrengthProgress({ d, save }: { d: Library; save?: Save }) {
  const [monthly, toggle] = useState(false),
    [filter, select] = useState('')
  const { rows, suggestions } = d.progress,
    unit = d.units.weight
  const machine = (id: string) =>
    Object.values(d.gyms)
      .flatMap((g) => g.equipment.map((m) => ({ ...m, name: g.name + ' · ' + m.name })))
      .find((m) => m.id === id)?.name ??
    (id === 'shared' ? t('strength.shared') : t('strength.noMachine'))
  const key = (r: Result) => JSON.stringify([r.exercise, r.context, r.loading])
  const choices = new Map(
    rows
      .filter((r) => !d.exercises[r.exercise].generic)
      .map((r) => [
        key(r),
        `${d.exercises[r.exercise].name} · ${machine(r.context)} · ${loading[r.loading]}`,
      ]),
  )
  const selected = rows.filter((r) => !filter || key(r) === filter),
    work = selected.filter((r) => !r.warmup)
  const periods = [...new Set(selected.map((r) => period(r.date, monthly)))].reverse()
  const labels: Record<string, string> = {
    increase: t('strength.increase'),
    advance: t('strength.addReps'),
    review: t('strength.maintainOrReduce'),
    deload: t('strength.deload'),
    repeat: t('strength.repeat'),
    effort: t('strength.repeatedEffortLimitReview'),
    accept: t('strength.accept'),
    dismiss: t('strength.dismiss'),
    snooze: t('strength.snooze7Days'),
    success: t('strength.met'),
    range: t('strength.inRange'),
    unknown: '—',
    extra: t('strength.additional'),
    miss: t('strength.belowTarget'),
  }
  const best = (k: 'weight' | 'volume' | 'estimate' | 'reps' | 'seconds') =>
    fmt(work.reduce<number | null>((v, r) => (r[k] != null && (v == null || r[k] > v) ? r[k] : v), null))
  if (!save && !rows.length) return null
  return (
    <section className="card vstack">
      <h2>{t('strength.strengthTrends')}</h2>
      {!rows.length && (
        <p className="form-hint">
          {t('strength.progressEmpty')}
        </p>
      )}
      {save && (
        <>
          <label>
            <input
              type="checkbox"
              checked={d.recommendations !== false}
              onChange={(e) => save('progression', { enabled: e.target.checked })}
            />{' '}
            {t('strength.recommendProgression')}
          </label>
          {suggestions.map((s) => (
            <div key={s.id}>
              <strong>
                {d.templates[s.template].name} · {d.exercises[s.exercise].name} · {machine(s.context)}
              </strong>
              <p>
                {labels[s.kind]} · ✓ {s.wins} · ↓ {s.losses} · RIR/RPE {s.holds}
              </p>
              {s.change && (
                <p>
                  {s.change.sets
                    .filter((t) => !t.warmup)
                    .map(
                      (t) =>
                        `${t.target} × ${fmt(t.loads[s.context]?.weight ?? s.change?.saved?.weight ?? d.exercises[s.exercise].loads[s.context]?.weight)} ${unit}`,
                    )
                    .join(' · ')}
                </p>
              )}
              {['accept', 'dismiss', 'snooze'].map((choice) =>
                choice === 'accept' && !s.change ? null : (
                  <button className="btn" key={choice} onClick={() => save('decision', { id: s.id, choice })}>
                    {labels[choice]}
                  </button>
                ),
              )}
            </div>
          ))}
          {!!Object.keys(d.decisions ?? {}).length && (
            <details>
              <summary>{t('strength.decisions')}</summary>
              {Object.values(d.decisions ?? {}).map((x) => (
                <p key={x.id}>
                  {x.date} · {d.exercises[x.exercise].name} · {labels[x.kind]} · {labels[x.choice]}
                </p>
              ))}
            </details>
          )}
        </>
      )}
      <label>
        {t('strength.filterByExercise')}
        <select value={filter} onChange={(e) => select(e.target.value)}>
          <option value="">{t('strength.allExercises')}</option>
          {[...choices].map(([k, name]) => (
            <option key={k} value={k}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {filter && (
        <details>
          <summary>
            {t('strength.nearbyRuns')}
          </summary>
          {d.runs
            .filter((a) =>
              work.some((r) => a.date >= r.date && Date.parse(a.date) - Date.parse(r.date) <= 172800000),
            )
            .map((a, i) => (
              <p key={i}>
                {a.date} · {fmt(a.duration)} s · {fmt(a.hr)} {t('common.bpm')} · TRIMP {fmt(a.trimp)}<Help label="TRIMP" text={t('help.trimp')} />
              </p>
            ))}
        </details>
      )}
      {filter && (
        <>
          <b>
            {t('strength.bestSets')} · {best('weight')} {unit} · {best('reps')} × ·{' '}
            {best('seconds')} s · {best('volume')} {unit}× · {t('strength.estimated')} 1RM{' '}
            {best('estimate')} {unit}<Help label="1RM" text={t('help.maxRep')} />
          </b>
          {work
            .slice()
            .reverse()
            .map((r, i) => (
              <div key={i}>
                {r.date} · {fmt(r.weight)} {unit} × {fmt(r.reps)}{' '}
                {r.right_reps != null && ` / ${fmt(r.right ?? r.weight)} × ${r.right_reps}`} ·{' '}
                {fmt(r.seconds)} s · {labels[r.state]}
              </div>
            ))}
        </>
      )}
      <label>
        <input type="checkbox" checked={monthly} onChange={() => toggle(!monthly)} />{' '}
        {t('strength.monthlyInsteadOfWeekly')}
      </label>
      {periods.map((p) => {
        const list = work.filter((r) => period(r.date, monthly) === p),
          muscles = [
            ...new Set(list.flatMap((r) => r.muscles.split(',').map((x) => x.trim())).filter(Boolean)),
          ],
          vol = list.filter((r) => r.volume != null)
        return (
          <div key={p}>
            <b>{p}</b> · {t('strength.sessionCount', { n: new Set(list.map((r) => r.session)).size })} ·{' '}
            {t('strength.setCount', { n: list.length })} +{' '}
            {t('strength.warmUpCount', { n: selected.filter((r) => r.warmup && period(r.date, monthly) === p).length })} ·{' '}
            {vol.length ? fmt(vol.reduce((n, r) => n + (r.volume ?? 0), 0)) : '—'} {unit}×
            {muscles.map((m) => {
              const sets = list.filter((r) => r.muscles.split(',').some((x) => x.trim() === m)),
                days = [...new Set(sets.map((r) => r.date))]
              return (
                <div key={m}>
                  {m} <meter min="0" max={list.length} value={sets.length} /> {sets.length} ·{' '}
                  {days
                    .map((day, i) =>
                      i ? `+${(Date.parse(day) - Date.parse(days[i - 1])) / 86400000} d` : day,
                    )
                    .join(' ')}
                </div>
              )
            })}
          </div>
        )
      })}
    </section>
  )
}

export function ProgressStrength() {
  const { data } = useApi<Library>(endpoint)
  return data ? <StrengthProgress d={data} /> : null
}
