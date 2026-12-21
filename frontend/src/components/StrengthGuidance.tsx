import { useState } from 'react'
import { fmt, l, type Goal, type Library, type Save } from '../strength'

type Priority = { start: string; end: string; focus: string }
type Prompt = { id: string; token: string; when: string; percent: number; reason: string; focus: string }
export type Advice = {
  priorities?: Priority[]
  prompts: Prompt[]
  readiness: { as_of?: string; status?: string; confidence?: string }
  runs: { date: string; trimp: number; duration?: number; hr?: number }[]
}

const goals: Record<string, string> = {
  running: l('Running performance', 'Rendimiento en carrera'),
  fitness: l('General fitness', 'Forma física general'),
  hypertrophy: l('Hypertrophy', 'Hipertrofia'),
  maximal: l('Maximal strength', 'Fuerza máxima'),
  endurance: l('Muscular endurance', 'Resistencia muscular'),
  maintenance: l('Maintenance', 'Mantenimiento'),
  custom: l('Custom', 'Personalizado'),
}
const priorities: Record<string, string> = {
  balanced: l('Balanced', 'Equilibrada'),
  running: l('Running', 'Carrera'),
  strength: l('Strength', 'Fuerza'),
}
export function Goals({ d, items, set }: { d: Library; items: Goal[]; set: (v: Goal[]) => void }) {
  return (
    <>
      {items.map((g, i) => {
        const change = (v: Partial<Goal>) => set(items.map((x) => (x === g ? { ...x, ...v } : x)))
        return (
          <fieldset key={i} className="form-row">
            <label>
              {i ? l('Secondary goal', 'Objetivo secundario') : l('Primary goal', 'Objetivo principal')}
              <select value={g.kind} onChange={(e) => change({ kind: e.target.value })}>
                {Object.entries(goals).map(([k, n]) => (
                  <option key={k} value={k}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {l('Description', 'Descripción')}
              <input
                placeholder={l('Improve squat depth', 'Mejorar la profundidad de la sentadilla')}
                value={g.description}
                onChange={(e) => change({ description: e.target.value })}
              />
            </label>
            <label>
              {l('Exercise', 'Ejercicio')}
              <select value={g.exercise} onChange={(e) => change({ exercise: e.target.value })}>
                <option value="">—</option>
                {Object.values(d.exercises)
                  .filter((x) => !d.archived[x.id] || x.id === g.exercise)
                  .map((x) => (
                    <option key={x.id} value={x.id} disabled={!!d.archived[x.id]}>
                      {x.name} {d.archived[x.id] && l('Archived', 'Archivado')}
                    </option>
                  ))}
              </select>
            </label>
            {(['weight', 'reps', 'seconds'] as const).map((k, j) => (
              <label key={k}>
                {
                  [
                    l('Weight', 'Peso') + ' · ' + d.units.weight,
                    l('Reps', 'Repeticiones'),
                    l('Duration (s)', 'Duración (s)'),
                  ][j]
                }
                <input
                  type="number"
                  min={k === 'reps' ? 1 : 0}
                  step={k === 'reps' ? 1 : 'any'}
                  value={g[k] ?? ''}
                  onChange={(e) => change({ [k]: e.target.value ? +e.target.value : null })}
                />
              </label>
            ))}
            <button
              aria-label={l('Remove goal', 'Eliminar objetivo')}
              className="btn"
              onClick={() => set(items.filter((x) => x !== g))}
            >
              ×
            </button>
          </fieldset>
        )
      })}
      {items.length < 2 && (
        <button
          className="btn"
          onClick={() => set([...items, { kind: 'fitness', description: '', exercise: '' }])}
        >
          + {l('Goal', 'Objetivo')}
        </button>
      )}
    </>
  )
}

function Recommendation({ d, item, save }: { d: Library; item: Prompt; save: Save }) {
  const [mode, choose] = useState('sets'),
    [percent, adjust] = useState(Math.min(90, item.percent))
  const reasons: Record<string, string> = {
    race: l('Goal race within 48 hours · skip strength', 'Carrera objetivo en 48 horas · omitir fuerza'),
    legs: l(
      'Race week · omit lower-body and explosive work',
      'Semana de carrera · omitir piernas y trabajo explosivo',
    ),
    taper: l('Taper · reduce working sets', 'Puesta a punto · reducir series'),
    tune: l('Preparation race · reduce sets', 'Carrera preparatoria · reducir series'),
    return: l('Return gradually after the race', 'Vuelta gradual tras la carrera'),
    run: l(
      'Leg fatigue before a key run · move or reduce sets',
      'Fatiga de piernas antes de una carrera clave · mover o reducir series',
    ),
    muscles: l(
      'Recent work on the same muscles · allow recovery',
      'Trabajo reciente de los mismos músculos · dejar tiempo para recuperar',
    ),
    recovery: l('Low readiness · reduce sets', 'Preparación baja · reducir series'),
  }
  const act = (choice: string) => save('respond', { token: item.token, choice, mode, percent })
  return (
    <div className="vstack">
      <b>
        {d.sessions[item.id].date} · {d.sessions[item.id].name}
      </b>
      <div>
        {reasons[item.reason]} · {item.when} {item.reason !== 'legs' && ` · −${item.percent}%`} ·{' '}
        {priorities[item.focus]}
      </div>
      {item.reason === 'recovery' && (
        <span>
          {d.readiness.as_of} · {l('Confidence', 'Confianza')}: {d.readiness.confidence}
        </span>
      )}
      <div>
        {['accept', 'skip', 'keep'].map((k, i) => (
          <button key={k} className="btn" onClick={() => act(k)}>
            {[l('Accept', 'Aceptar'), l('Skip', 'Omitir'), l('Keep original', 'Mantener original')][i]}
          </button>
        ))}
      </div>
      <details>
        <summary>{l('Customize', 'Personalizar')}</summary>
        <div className="form-row">
          <label>
            {l('Reduce', 'Reducir')}
            <select value={mode} onChange={(e) => choose(e.target.value)}>
              <option value="sets">{l('Sets', 'Series')}</option>
              <option value="reps">{l('Reps', 'Repeticiones')}</option>
              <option value="weight">{l('Resistance', 'Resistencia')}</option>
            </select>
          </label>
          <label>
            {l('Reduction (%)', 'Reducción (%)')}
            <input type="number" min="1" max="99" value={percent} onChange={(e) => adjust(+e.target.value)} />
          </label>
          <button className="btn" onClick={() => act('custom')}>
            {l('Apply', 'Aplicar')}
          </button>
        </div>
      </details>
    </div>
  )
}

export function Guidance({ d, save }: { d: Library; save: Save }) {
  const [ranges, edit] = useState(d.priorities ?? [])
  return (
    <section className="card vstack">
      <details>
        <summary>{l('Training priorities', 'Prioridades de entrenamiento')}</summary>
        <p className="form-hint">
          {l(
            'Choose which training takes priority when running and strength overlap.',
            'Elige qué entrenamiento tiene prioridad cuando coincidan carrera y fuerza.',
          )}
        </p>
        {ranges.map((r, i) => {
          const change = (v: Partial<Priority>) => edit(ranges.map((x) => (x === r ? { ...x, ...v } : x)))
          return (
            <div className="form-row" key={i}>
              <label>
                {l('Priority', 'Prioridad')}
                <select value={r.focus} onChange={(e) => change({ focus: e.target.value })}>
                  {Object.entries(priorities).map(([k, n]) => (
                    <option key={k} value={k}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              {(['start', 'end'] as const).map((k) => (
                <label key={k}>
                  {k === 'start' ? l('From', 'Desde') : l('Through', 'Hasta')}
                  <input
                    type="date"
                    min={k === 'end' ? r.start : undefined}
                    value={r[k]}
                    onChange={(e) => change({ [k]: e.target.value })}
                  />
                </label>
              ))}
              <button
                aria-label={l('Remove date range', 'Eliminar intervalo')}
                className="btn"
                onClick={() => edit(ranges.filter((x) => x !== r))}
              >
                ×
              </button>
            </div>
          )
        })}
        <button
          className="btn"
          onClick={() => edit([...ranges, { start: d.today, end: d.today, focus: 'balanced' }])}
        >
          + {l('Date range', 'Intervalo de fechas')}
        </button>
        <button className="btn" onClick={() => save('priorities', { ranges })}>
          {l('Save', 'Guardar')}
        </button>
      </details>
      {Object.values(d.plans)
        .filter((p) => !d.archived[p.id])
        .flatMap(
          (p) =>
            p.goals?.map((g, i) => {
              const hit =
                g.exercise &&
                [g.weight, g.reps, g.seconds].some((v) => v != null) &&
                d.progress.rows.some(
                  (r) =>
                    !r.warmup &&
                    r.exercise === g.exercise &&
                    (['weight', 'reps', 'seconds'] as const).every(
                      (k) => g[k] == null || (r[k] != null && r[k] >= g[k]),
                    ),
                )
              return (
                <div key={p.id + i}>
                  {hit ? '✓ ' : ''}
                  {p.name} · {goals[g.kind]} · {g.description} {d.exercises[g.exercise]?.name}{' '}
                  {g.weight != null && `${fmt(g.weight)} ${d.units.weight}`} {g.reps != null && `× ${g.reps}`}{' '}
                  {g.seconds != null && `${g.seconds} s`}
                </div>
              )
            }) ?? [],
        )}
      {d.prompts.map((item) => (
        <Recommendation key={item.token} d={d} item={item} save={save} />
      ))}
    </section>
  )
}
