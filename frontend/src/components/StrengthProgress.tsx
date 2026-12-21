import { useState } from 'react'
import { useApi } from '../api'
import {
  endpoint,
  fmt,
  l,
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
    increment: l('Weight step', 'Incremento de peso') + ` · ${unit}`,
    ceiling: l('Maximum', 'Máximo') + ' ' + unit,
    amount: l('Step (reps, sets, s)', 'Paso (repeticiones, series, s)'),
    limit: l('Maximum (reps, sets, s)', 'Máximo (repeticiones, series, s)'),
    successes: l('Successes', 'Éxitos'),
    review: l('Review after', 'Revisar tras'),
    deload: l('Deload after', 'Descargar tras'),
    reduction: l('Reduction %', 'Reducción %'),
    amrap: l('Minimum AMRAP reps', 'Repeticiones mínimas en AMRAP'),
  }
  return (
    <details>
      <summary>{l('Progression rules', 'Reglas de progresión')}</summary>
      <div className="form-row">
        {(Object.keys(fields) as (keyof typeof fields)[]).map((k, i) => (
          <label key={k}>
            {fields[k]}
            <input
              type="number"
              min={i < 2 ? 0 : 1}
              max={k === 'reduction' ? 99 : undefined}
              step={i < 2 ? 'any' : 1}
              placeholder={['—', '—', '1', '—', '2', '3', '5', '10', '—'][i]}
              value={config[k] ?? ''}
              onChange={(e) => set({ ...config, [k]: e.target.value ? +e.target.value : undefined })}
            />
          </label>
        ))}
      </div>
      <label>
        <input
          type="checkbox"
          checked={config.both !== false}
          onChange={(e) => set({ ...config, both: e.target.checked })}
        />{' '}
        {l('Require both sides', 'Exigir ambos lados')}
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
    (id === 'shared' ? l('Shared', 'Compartido') : l('No machine', 'Sin máquina'))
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
    increase: l('Increase', 'Aumentar'),
    advance: l('Add reps', 'Añadir repeticiones'),
    review: l('Maintain or reduce', 'Mantener o reducir'),
    deload: l('Deload', 'Descarga'),
    repeat: l('Repeat', 'Repetir'),
    effort: l('Repeated effort limit · review', 'Límite de esfuerzo repetido · revisar'),
    accept: l('Accept', 'Aceptar'),
    dismiss: l('Dismiss', 'Descartar'),
    snooze: l('Snooze 7 days', 'Posponer 7 días'),
    success: l('Met', 'Logrado'),
    range: l('In range', 'Dentro del rango'),
    unknown: '—',
    extra: l('Additional', 'Adicional'),
    miss: l('Below target', 'Por debajo del objetivo'),
  }
  const best = (k: 'weight' | 'volume' | 'estimate' | 'reps' | 'seconds') =>
    fmt(work.reduce<number | null>((v, r) => (r[k] != null && (v == null || r[k] > v) ? r[k] : v), null))
  if (!save && !rows.length) return null
  return (
    <section className="card vstack">
      <h2>{l('Strength trends', 'Evolución de fuerza')}</h2>
      {!rows.length && (
        <p className="form-hint">
          {l(
            'Log sets in Sessions to see your best lifts and training volume here.',
            'Registra series en Sesiones para ver tus mejores marcas y el volumen de entrenamiento.',
          )}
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
            {l('Recommend progression', 'Recomendar progresión')}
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
              <summary>{l('Decisions', 'Decisiones')}</summary>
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
        {l('Filter by exercise', 'Filtrar por ejercicio')}
        <select value={filter} onChange={(e) => select(e.target.value)}>
          <option value="">{l('All exercises', 'Todos los ejercicios')}</option>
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
            {l('Runs within two days of lifting', 'Carreras en los dos días tras levantar pesas')}
          </summary>
          {d.runs
            .filter((a) =>
              work.some((r) => a.date >= r.date && Date.parse(a.date) - Date.parse(r.date) <= 172800000),
            )
            .map((a, i) => (
              <p key={i}>
                {a.date} · {fmt(a.duration)} s · {fmt(a.hr)} {l('bpm', 'ppm')} · TRIMP {fmt(a.trimp)}
              </p>
            ))}
        </details>
      )}
      {filter && (
        <>
          <b>
            {l('Best sets', 'Mejores series')} · {best('weight')} {unit} · {best('reps')} × ·{' '}
            {best('seconds')} s · {best('volume')} {unit}× · {l('Estimated', 'Estimado')} 1RM{' '}
            {best('estimate')} {unit}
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
        {l('Monthly instead of weekly', 'Mensual en vez de semanal')}
      </label>
      {periods.map((p) => {
        const list = work.filter((r) => period(r.date, monthly) === p),
          muscles = [
            ...new Set(list.flatMap((r) => r.muscles.split(',').map((x) => x.trim())).filter(Boolean)),
          ],
          vol = list.filter((r) => r.volume != null)
        return (
          <div key={p}>
            <b>{p}</b> · {new Set(list.map((r) => r.session)).size} {l('sessions', 'sesiones')} ·{' '}
            {list.length} {l('sets', 'series')} +{' '}
            {selected.filter((r) => r.warmup && period(r.date, monthly) === p).length}{' '}
            {l('warm-ups', 'calentamientos')} ·{' '}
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
