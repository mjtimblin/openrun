import { useState } from 'react'
import { Goals, Guidance } from './StrengthGuidance'
import { DAY_NAMES, fmtDate } from '../api'
import {
  fmt,
  l,
  loading,
  names,
  strategies,
  targetHelp,
  targetPattern,
  uid,
  type Library,
  type Plan,
  type Rule,
  type Save,
  type Session,
  type Slot,
  type Target,
  type Template,
} from '../strength'

const emptySet = (): Target => ({ id: uid(), target: '', rest: 60, loads: {} })
import { Thresholds } from './StrengthProgress'
const emptySlot = (): Slot => ({
  id: uid(),
  exercise: '',
  machine: '',
  instruction: '',
  strategy: '',
  sets: [emptySet()],
})
type Props = { d: Library; save: Save }

function Sort<T>({ title, list, i, update }: { title: string; list: T[]; i: number; update: () => void }) {
  function move(to: number) {
    list.splice(to, 0, ...list.splice(i, 1))
    update()
  }
  return (
    <div className="d-flex gap-2 align-items-center flex-wrap">
      <strong className="me-auto">
        {title} {i + 1}
      </strong>
      <button
        type="button"
        aria-label={l('Move up', 'Subir')}
        className="btn btn-sm"
        disabled={!i}
        onClick={() => move(i - 1)}
      >
        ↑
      </button>
      <button
        type="button"
        aria-label={l('Move down', 'Bajar')}
        className="btn btn-sm"
        disabled={i === list.length - 1}
        onClick={() => move(i + 1)}
      >
        ↓
      </button>
      <button
        type="button"
        aria-label={l('Remove', 'Eliminar') + ' ' + title + ' ' + (i + 1)}
        className="btn btn-sm"
        onClick={() => {
          list.splice(i, 1)
          update()
        }}
      >
        ×
      </button>
    </div>
  )
}

function Options({ items }: { items: Record<string, string> }) {
  return (
    <>
      <option value="">—</option>
      {Object.entries(items).map(([id, n]) => (
        <option key={id} value={id}>
          {n}
        </option>
      ))}
    </>
  )
}

function ScheduleAction({
  title,
  date,
  apply,
}: {
  title: string
  date?: string
  apply: (value: string) => Promise<boolean>
}) {
  const [open, toggle] = useState(false)
  if (!open)
    return (
      <button className="btn" onClick={() => toggle(true)}>
        {title}
      </button>
    )
  return (
    <form
      className="hstack align-items-end"
      onSubmit={async (e) => {
        e.preventDefault()
        if (await apply(String(new FormData(e.currentTarget).get('value')))) toggle(false)
      }}
    >
      <label>
        {date ? l('Session date', 'Fecha de la sesión') : l('Repeat every (days)', 'Repetir cada (días)')}
        {date ? (
          <input type="date" name="value" defaultValue={date} required />
        ) : (
          <input type="number" name="value" min={1} max={365} defaultValue={7} required />
        )}
      </label>
      <button className="btn btn-primary">{title}</button>
      <button type="button" className="btn" onClick={() => toggle(false)}>
        {l('Cancel', 'Cancelar')}
      </button>
    </form>
  )
}

export function Agenda({ d, save, children }: { children?: (s: Session) => React.ReactNode } & Props) {
  const gyms = Object.values(d.gyms),
    unit = d.units.weight
  const sessions = Object.values(d.sessions)
    .filter((s) => s.status === 'planned' || s.status === 'live')
    .sort((a, b) => Number(a.date < d.today) - Number(b.date < d.today) || a.date.localeCompare(b.date))
  const selected =
    sessions.find((s) => location.hash.endsWith('/' + s.id)) ?? sessions.find((s) => s.date === d.today)
  return (
    <>
      {d.prompts.length > 0 && <Guidance d={d} save={save} />}
      {sessions.length > 0 && (
        <section className={'card vstack' + (selected?.date === d.today ? ' strength-start' : '')}>
          <h2>{l('Scheduled sessions', 'Sesiones programadas')}</h2>
          {sessions.map((s) => (
            <details key={s.id} id={s.id} open={selected === s}>
              <summary>
                {s.date === d.today && <span className="chip chip-accent me-2">{l('Today', 'Hoy')}</span>}
                {fmtDate(s.date)} · {s.name}{' '}
                {s.date < d.today &&
                  s.status === 'planned' &&
                  (d.covered.includes(s.date)
                    ? l('Missed?', '¿Pendiente?')
                    : l('Awaiting sync', 'Esperando sincronización'))}
              </summary>
              <div className="vstack py-3">
                {children?.(s)}
                {s.status === 'planned' && (
                  <details>
                    <summary>{l('Manage session', 'Gestionar sesión')}</summary>
                    {!s.plan && s.date >= d.today && (
                      <ScheduleAction
                        title={l('Convert to plan', 'Convertir en plan')}
                        apply={(value) =>
                          save('convert', { id: s.id, every: Number(value), plan: uid(), rule: uid() })
                        }
                      />
                    )}
                    {gyms.length > 0 && (
                      <label>
                        {l('Gym', 'Gimnasio')}
                        <select
                          value={s.gym}
                          onChange={(e) => save('override', { id: s.id, gym: e.target.value })}
                        >
                          <Options items={names(gyms)} />
                        </select>
                      </label>
                    )}
                    <div className="d-flex gap-2 flex-wrap">
                      <ScheduleAction
                        title={l('Move', 'Mover')}
                        date={s.date}
                        apply={(date) =>
                          save('move', {
                            id: s.id,
                            date,
                            rule: uid(),
                            future:
                              !!s.plan &&
                              confirm(
                                l('Also move future sessions?', '¿Mover también las próximas sesiones?'),
                              ),
                          })
                        }
                      />
                      <button className="btn" onClick={() => save('skip', { id: s.id })}>
                        {l('Skip', 'Omitir')}
                      </button>
                    </div>
                  </details>
                )}
                {s.steps.map((x, i) => (
                  <div key={x.id} className="list-row">
                    <div>
                      <strong>
                        {i + 1} · {x.name} {d.archived[x.exercise] && l('Archived', 'Archivado')}
                      </strong>
                      <div>
                        {x.warmup && l('Warm-up · ', 'Calentamiento · ')}
                        {x.optional && l('Optional · ', 'Opcional · ')}
                        {x.target} {x.right_target && `/ ${x.right_target}`} ×{' '}
                        {x.band || `${fmt(x.weight)}${x.right != null ? ` / ${fmt(x.right)}` : ''} ${unit}`} ·{' '}
                        {loading[x.details.loading]} · {x.rest}s
                      </div>
                      {x.added != null && (
                        <p>
                          {x.added} + {fmt(x.machine.base)} = {fmt(x.nominal)} {unit}
                        </p>
                      )}
                      {s.status === 'planned' && s.date >= d.today && (
                        <details>
                          <summary>{l('Adjust locally', 'Ajustar aquí')}</summary>
                          <label>
                            {l('Machine', 'Máquina')}
                            <select
                              value={x.machine.id}
                              onChange={(e) =>
                                save('override', { id: s.id, slot: x.slot, machine: e.target.value })
                              }
                            >
                              <Options
                                items={names(
                                  gyms.find((g) => (s.gym ? g.id === s.gym : g.default))?.equipment ?? [],
                                )}
                              />
                            </select>
                          </label>
                          <p className="form-hint">{targetHelp}</p>
                          <form
                            className="form-row"
                            onSubmit={(e) => {
                              e.preventDefault()
                              const f = new FormData(e.currentTarget)
                              const loads = {
                                [x.context]: {
                                  ...(f.get('weight') ? { weight: Number(f.get('weight')) } : {}),
                                  ...(f.get('right') ? { right: Number(f.get('right')) } : {}),
                                },
                              }
                              save('override', {
                                id: s.id,
                                step: x.id,
                                values: {
                                  loads,
                                  ...(f.get('target') ? { target: f.get('target') } : {}),
                                  ...(f.get('right_target') ? { right_target: f.get('right_target') } : {}),
                                  ...(f.get('rest') ? { rest: Number(f.get('rest')) } : {}),
                                },
                              })
                            }}
                          >
                            <label>
                              {l('Target', 'Objetivo')}
                              <input name="target" pattern={targetPattern} placeholder={x.target} />
                            </label>
                            {x.details.independent && (
                              <label>
                                {l('Right target', 'Objetivo derecho')}
                                <input
                                  name="right_target"
                                  pattern={targetPattern}
                                  placeholder={x.right_target || x.target}
                                />
                              </label>
                            )}
                            <label>
                              {l('Rest (s)', 'Descanso (s)')}
                              <input name="rest" type="number" min="0" placeholder={`${x.rest}`} />
                            </label>
                            <label>
                              {l('Weight', 'Peso')} · {unit}
                              <input
                                type="number"
                                min={0}
                                step="any"
                                name="weight"
                                placeholder={String(fmt(x.weight))}
                              />
                            </label>
                            {x.details.independent && (
                              <label>
                                {l('Right', 'Derecha')} · {unit}
                                <input
                                  type="number"
                                  min={0}
                                  step="any"
                                  name="right"
                                  placeholder={String(fmt(x.right))}
                                />
                              </label>
                            )}
                            <button className="btn">{l('Apply', 'Aplicar')}</button>
                          </form>
                          {x.alternatives.map((a) => (
                            <button
                              className="btn"
                              key={a.weight}
                              onClick={() =>
                                save('override', {
                                  id: s.id,
                                  step: x.id,
                                  values: { loads: { [x.context]: a } },
                                })
                              }
                            >
                              {fmt(a.weight)} {unit}
                            </button>
                          ))}
                          {x.generated && (
                            <button
                              className="btn"
                              onClick={() => save('override', { id: s.id, step: x.id, omit: true })}
                            >
                              {l('Remove warm-up', 'Quitar calentamiento')}
                            </button>
                          )}
                          <button className="btn" onClick={() => save('override', { id: s.id, step: x.id })}>
                            {l('Reset', 'Restablecer')}
                          </button>
                        </details>
                      )}
                    </div>
                  </div>
                ))}
                {Object.entries(s.overrides)
                  .filter(([, v]) => v.omit)
                  .map(([step]) => (
                    <button key={step} className="btn" onClick={() => save('override', { id: s.id, step })}>
                      {l('Restore warm-up', 'Restaurar calentamiento')} · {step.split(':').pop()}
                    </button>
                  ))}
              </div>
            </details>
          ))}
        </section>
      )}
      {!d.prompts.length && <Guidance d={d} save={save} />}
    </>
  )
}

export default function StrengthSchedule({ d, save, openLibrary }: Props & { openLibrary: () => void }) {
  const [templateDraft, edit] = useState<Template>(),
    [planDraft, plan] = useState<Plan>()
  const t = structuredClone(templateDraft),
    p = structuredClone(planDraft)
  const gyms = Object.values(d.gyms),
    templates = Object.values(d.templates),
    active = (x: { id: string }) => !d.archived[x.id]
  const archive = (id: string) => <Archive d={d} save={save} id={id} />
  if (t) {
    const update = () => edit(t)
    return (
      <form
        className="card vstack"
        onSubmit={async (e) => {
          e.preventDefault()
          const copy = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'copy'
          if (await save('template', copy ? { ...t, id: uid() } : t)) edit(undefined)
        }}
      >
        <h2>{l('Workout template', 'Plantilla de entrenamiento')}</h2>
        <p className="form-hint">
          {l(
            'Group exercises that you want to repeat together. Each round repeats all the sets in a group.',
            'Agrupa los ejercicios que quieras repetir juntos. Cada ronda repite todas las series de un grupo.',
          )}
        </p>
        <label>
          {l('Template', 'Plantilla')}
          <input
            required
            maxLength={200}
            placeholder={l('Lower body A', 'Tren inferior A')}
            value={t.name}
            onChange={(e) => edit({ ...t, name: e.target.value })}
          />
        </label>
        {!Object.values(d.exercises).some(active) && (
          <div className="hstack align-items-end">
            <p className="form-hint">
              {l(
                'Add your first exercise, then return here to finish this template.',
                'Añade tu primer ejercicio y vuelve aquí para terminar la plantilla.',
              )}
            </p>
            <button type="button" className="btn" onClick={openLibrary}>
              {l('Open exercises', 'Ver ejercicios')}
            </button>
          </div>
        )}
        {t.groups.map((g, i) => (
          <fieldset key={g.id} className="vstack">
            <Sort title={l('Group', 'Grupo')} list={t.groups} i={i} update={update} />
            <div className="form-row">
              <label>
                {l('Format', 'Formato')}
                <select
                  value={g.kind}
                  onChange={(e) => {
                    g.kind = e.target.value
                    update()
                  }}
                >
                  {Object.entries({
                    straight: l('Straight', 'Normal'),
                    superset: l('Superset', 'Superserie'),
                    circuit: l('Circuit', 'Circuito'),
                    drop: l('Drop', 'Descendente'),
                  }).map(([k, v]) => (
                    <option value={k} key={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              {(['rounds', 'between', 'rest'] as const).map((k, j) => (
                <label key={k}>
                  {
                    [
                      l('Rounds', 'Rondas'),
                      l('Between (s)', 'Entre ejercicios (s)'),
                      l('Round rest (s)', 'Entre rondas (s)'),
                    ][j]
                  }
                  <input
                    type="number"
                    min={k === 'rounds' ? 1 : 0}
                    max={k === 'rounds' ? 50 : undefined}
                    value={g[k]}
                    onChange={(e) => {
                      g[k] = +e.target.value
                      update()
                    }}
                  />
                </label>
              ))}
            </div>
            {g.slots.map((s, j) => {
              const ex = d.exercises[s.exercise],
                key = ex?.specific ? s.machine || 'home' : 'shared'
              return (
                <div key={s.id} className="vstack">
                  <Sort title={l('Exercise', 'Ejercicio')} list={g.slots} i={j} update={update} />
                  <div className="form-row">
                    <label>
                      {l('Exercise', 'Ejercicio')}
                      <select
                        required
                        value={s.exercise}
                        onChange={(e) => {
                          s.exercise = e.target.value
                          s.sets.forEach((a) => (a.loads = {}))
                          update()
                        }}
                      >
                        {ex && d.archived[ex.id] && (
                          <option value={ex.id} disabled>
                            {ex.name} · {l('Archived', 'Archivado')}
                          </option>
                        )}
                        <Options items={names(Object.values(d.exercises).filter(active))} />
                      </select>
                    </label>
                    <label>
                      {l('Machine', 'Máquina')}
                      <select
                        value={s.machine}
                        onChange={(e) => {
                          s.machine = e.target.value
                          update()
                        }}
                      >
                        <Options
                          items={names(
                            gyms.flatMap((g) =>
                              g.equipment.map((m) => ({ ...m, name: g.name + ' · ' + m.name })),
                            ),
                          )}
                        />
                      </select>
                    </label>
                    <label>
                      {l('Instructions', 'Instrucciones')}
                      <input
                        placeholder={l('Lower slowly', 'Baja despacio')}
                        value={s.instruction}
                        onChange={(e) => {
                          s.instruction = e.target.value
                          update()
                        }}
                      />
                    </label>
                    <label>
                      {l('Progression', 'Progresión')}
                      <select
                        value={s.strategy}
                        onChange={(e) => {
                          s.strategy = e.target.value
                          update()
                        }}
                      >
                        <Options items={strategies} />
                      </select>
                    </label>
                  </div>
                  <Thresholds
                    unit={d.units.weight}
                    config={s.progression ?? ex?.progression}
                    set={(v) => {
                      s.progression = v
                      update()
                    }}
                  />
                  {s.progression && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        s.progression = null
                        update()
                      }}
                    >
                      {l('Use exercise rules', 'Usar reglas del ejercicio')}
                    </button>
                  )}
                  <p className="form-hint">{targetHelp}</p>
                  {s.sets.map((a, h) => (
                    <div key={a.id} className="vstack strength-set">
                      <Sort title={l('Set', 'Serie')} list={s.sets} i={h} update={update} />
                      <div className="form-row">
                        <label>
                          {l('Target', 'Objetivo')}
                          <input
                            required
                            pattern={targetPattern}
                            title={targetHelp}
                            placeholder="8-10"
                            value={a.target}
                            onChange={(e) => {
                              a.target = e.target.value
                              update()
                            }}
                          />
                        </label>
                        {ex?.per_side && (
                          <label>
                            {l('Right', 'Derecha')}
                            <input
                              pattern={targetPattern}
                              title={targetHelp}
                              placeholder={a.target || '8-10'}
                              value={a.right_target ?? ''}
                              onChange={(e) => {
                                a.right_target = e.target.value
                                update()
                              }}
                            />
                          </label>
                        )}
                        {(['weight', 'right'] as const).map(
                          (k) =>
                            (k === 'weight' || ex?.independent) && (
                              <label key={k}>
                                {loading[ex?.loading] || l('Weight', 'Peso')} · {d.units.weight}{' '}
                                {k === 'right' && l('Right', 'Derecha')}
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  placeholder={String(fmt(ex?.loads[key]?.weight))}
                                  value={a.loads[key]?.[k] ?? ''}
                                  onChange={(e) => {
                                    a.loads[key] = {
                                      ...a.loads[key],
                                      [k]: e.target.value ? +e.target.value : null,
                                    }
                                    update()
                                  }}
                                />
                              </label>
                            ),
                        )}
                        {(['rest', 'rir', 'rpe'] as const).map((k) => (
                          <label key={k}>
                            {k === 'rest'
                              ? l('Rest (s)', 'Descanso (s)')
                              : k === 'rir'
                                ? l('Reps in reserve (RIR)', 'Repeticiones en reserva (RIR)')
                                : l('Effort (RPE 1–10)', 'Esfuerzo (RPE 1–10)')}
                            <input
                              type="number"
                              min={k === 'rpe' ? 1 : 0}
                              max={k === 'rpe' ? 10 : undefined}
                              step={k === 'rpe' ? 'any' : 1}
                              value={a[k] ?? ''}
                              onChange={(e) => {
                                if (k === 'rest') a.rest = +e.target.value
                                else a[k] = e.target.value ? +e.target.value : null
                                update()
                              }}
                            />
                          </label>
                        ))}
                      </div>
                      <label>
                        <input
                          type="checkbox"
                          checked={!!a.warmup}
                          onChange={() => {
                            a.warmup = !a.warmup
                            update()
                          }}
                        />{' '}
                        {l('Warm-up', 'Calentamiento')}
                      </label>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      s.sets.push({ ...structuredClone(s.sets[s.sets.length - 1] ?? emptySet()), id: uid() })
                      update()
                    }}
                  >
                    + {l('Set', 'Serie')}
                  </button>
                </div>
              )
            })}
            <button
              type="button"
              className="btn"
              onClick={() => {
                g.slots.push(emptySlot())
                update()
              }}
            >
              + {l('Exercise', 'Ejercicio')}
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          className="btn"
          onClick={() => {
            t.groups.push({
              id: uid(),
              kind: 'straight',
              slots: [emptySlot()],
              rounds: 1,
              rest: 60,
              between: 0,
            })
            update()
          }}
        >
          + {l('Group', 'Grupo')}
        </button>
        <div className="hstack align-items-end">
          <button className="btn btn-primary">{l('Save', 'Guardar')}</button>
          {d.templates[t.id] && (
            <button className="btn" value="copy">
              {l('Save copy', 'Guardar copia')}
            </button>
          )}
          <button type="button" className="btn" onClick={() => edit(undefined)}>
            {l('Cancel', 'Cancelar')}
          </button>
        </div>
      </form>
    )
  }
  if (p) {
    const update = () => plan(p)
    const changeRule = (id: string, values: Partial<Rule>) =>
      plan({ ...p, schedules: p.schedules.map((r) => (r.id === id ? { ...r, ...values } : r)) })
    return (
      <section className="card vstack">
        <label>
          {l('Plan name', 'Nombre del plan')}
          <input
            placeholder={l('Winter strength', 'Fuerza de invierno')}
            value={p.name}
            onChange={(e) => plan({ ...p, name: e.target.value })}
          />
        </label>
        <Goals d={d} items={p.goals ?? []} set={(goals) => plan({ ...p, goals })} />
        <label>
          <input type="checkbox" checked={p.paused} onChange={() => plan({ ...p, paused: !p.paused })} />
          {l('Paused', 'Pausado')}
        </label>
        <label>
          {l('Restart', 'Reanudar')}
          <input
            type="date"
            value={p.restart ?? ''}
            onChange={(e) => plan({ ...p, restart: e.target.value || null })}
          />
        </label>
        {p.schedules.map((r, i) => (
          <fieldset key={r.id} className="vstack">
            <Sort title={l('Schedule', 'Calendario')} list={p.schedules} i={i} update={update} />
            <div className="form-row">
              <label>
                {l('Template', 'Plantilla')}
                <select value={r.template} onChange={(e) => changeRule(r.id, { template: e.target.value })}>
                  <Options items={names(templates.filter(active))} />
                </select>
              </label>
              <label>
                {l('Gym', 'Gimnasio')}
                <select value={r.gym} onChange={(e) => changeRule(r.id, { gym: e.target.value })}>
                  <Options items={names(gyms)} />
                </select>
              </label>
              <label>
                {l('Start', 'Inicio')}
                <input
                  type="date"
                  value={r.anchor}
                  onChange={(e) => changeRule(r.id, { anchor: e.target.value })}
                />
              </label>
              <label>
                {l('End', 'Fin')}
                <input
                  type="date"
                  min={r.anchor}
                  value={r.end ?? ''}
                  onChange={(e) => changeRule(r.id, { end: e.target.value || null })}
                />
              </label>
              <label>
                {r.days.length ? l('Every N weeks', 'Cada N semanas') : l('Every N days', 'Cada N días')}
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={r.every}
                  onChange={(e) => changeRule(r.id, { every: +e.target.value })}
                />
              </label>
            </div>
            <p className="form-hint">
              {l(
                'Select weekdays to repeat by week. Leave all days off to repeat every N days from the start date.',
                'Elige días para repetir por semanas. Sin días seleccionados, se repite cada N días desde el inicio.',
              )}
            </p>
            <div className="hstack align-items-end">
              {DAY_NAMES.map((v, j) => (
                <button
                  key={j}
                  aria-pressed={r.days.includes(j)}
                  className={'btn ' + (r.days.includes(j) ? 'btn-primary' : '')}
                  onClick={() =>
                    changeRule(r.id, {
                      days: r.days.includes(j) ? r.days.filter((x) => x !== j) : [...r.days, j],
                    })
                  }
                >
                  {v}
                </button>
              ))}
            </div>
            <label>
              <input
                type="checkbox"
                checked={r.paused}
                onChange={() => changeRule(r.id, { paused: !r.paused })}
              />
              {l('Paused', 'Pausado')}
            </label>
          </fieldset>
        ))}
        <button
          className="btn"
          onClick={() => {
            p.schedules.push({
              id: uid(),
              template: '',
              gym: '',
              anchor: d.today,
              days: [],
              every: 7,
              paused: false,
            })
            update()
          }}
        >
          + {l('Schedule', 'Calendario')}
        </button>
        <div className="hstack align-items-end">
          <button
            className="btn btn-primary"
            disabled={!p.name.trim() || p.schedules.some((r) => !r.template || !r.anchor)}
            onClick={async () => {
              if (await save('plan', p)) plan(undefined)
            }}
          >
            {l('Save', 'Guardar')}
          </button>
          <button className="btn" onClick={() => plan(undefined)}>
            {l('Cancel', 'Cancelar')}
          </button>
        </div>
      </section>
    )
  }
  return (
    <>
      <section className="card vstack">
        <h2>{l('Templates', 'Plantillas')}</h2>
        <p className="form-hint">
          {l(
            'A template saves one workout. Choose a starter to add it to your library, then start it in Sessions or schedule it for a date.',
            'Una plantilla guarda una sesión. Elige una inicial para añadirla a tu biblioteca y luego úsala en Sesiones o programa una fecha.',
          )}
        </p>
        <details open={!templates.some(active)}>
          <summary>{l('Starter templates', 'Plantillas iniciales')}</summary>
          <div className="hstack align-items-end">
            {Object.entries(d.starters).map(([focus, title]) => (
              <button key={focus} className="btn" onClick={() => save('starter', { focus, id: uid() })}>
                + {title}
              </button>
            ))}
          </div>
        </details>
        {templates.map((x) => (
          <div key={x.id} className="hstack align-items-end">
            <button className="btn" onClick={() => edit(structuredClone(x))}>
              {x.name}
            </button>
            {active(x) && (
              <ScheduleAction
                title={l('Schedule once', 'Programar una vez')}
                date={d.today}
                apply={(date) => save('once', { id: uid(), template: x.id, date })}
              />
            )}
            {archive(x.id)}
          </div>
        ))}
        <button className="btn btn-primary" onClick={() => edit({ id: uid(), name: '', groups: [] })}>
          + {l('Template', 'Plantilla')}
        </button>
      </section>
      <section className="card vstack">
        <h2>{l('Plans', 'Planes')}</h2>
        <p className="form-hint">
          {l(
            'Save a template above first. Then create a plan to repeat it on a schedule and track goals.',
            'Primero guarda una plantilla arriba. Después crea un plan para repetirla según un calendario y seguir tus objetivos.',
          )}
        </p>
        {Object.values(d.plans).map((x) => (
          <div key={x.id}>
            <button className="btn" onClick={() => plan(structuredClone(x))}>
              {x.name}
            </button>
            {archive(x.id)}
          </div>
        ))}
        <button className="btn" onClick={() => plan({ id: uid(), name: '', paused: false, schedules: [] })}>
          + {l('Plan', 'Plan')}
        </button>
      </section>
    </>
  )
}

export function Archive({ d, save, id, onArchived }: Props & { id: string; onArchived?: () => void }) {
  if (d.archived[id])
    return (
      <button className="btn" onClick={() => save('restore', { id })}>
        {l('Restore', 'Restaurar')}
      </button>
    )
  const exercise = d.exercises[id]
  const templates = Object.values(d.templates)
  const refs = [
    ...templates.filter((t) => t.groups.some((g) => g.slots.some((s) => s.exercise === id))),
    ...Object.values(d.plans).filter((p) => p.schedules.some((r) => r.template === id)),
  ]
  const choices = (
    exercise ? Object.values(d.exercises).filter((x) => !x.generic) : d.templates[id] ? templates : []
  ).filter((x) => x.id !== id && !d.archived[x.id])
  return (
    <details>
      <summary>{exercise ? l('Delete exercise', 'Eliminar ejercicio') : l('Archive', 'Archivar')}</summary>
      {exercise && (
        <p>
          {l(
            `Archive ${exercise.name}? Your workout history stays intact. You can restore it later.`,
            `¿Archivar ${exercise.name}? Se conserva tu historial de entrenamientos. Puedes restaurarlo después.`,
          )}
        </p>
      )}
      <p>
        {l('Linked: ', 'Vinculados: ')}
        {refs.map((x) => x.name).join(', ') || '—'}
      </p>
      <form
        className="vstack"
        onSubmit={async (e) => {
          e.preventDefault()
          const replacement = new FormData(e.currentTarget).get('replacement')
          if (await save('archive', { id, replacement })) onArchived?.()
        }}
      >
        {choices.length > 0 && (!exercise || refs.length > 0) && (
          <select name="replacement" aria-label={l('Replacement', 'Reemplazo')}>
            <option value="">
              {d.templates[id]
                ? l('Cancel future uses', 'Cancelar usos futuros')
                : l('Keep references marked archived', 'Mantener referencias archivadas')}
            </option>
            {choices.map((x) => (
              <option key={x.id} value={x.id}>
                {l('Replace with', 'Sustituir por')} {x.name}
              </option>
            ))}
          </select>
        )}
        <button className="btn">
          {exercise
            ? l('Confirm deletion', 'Confirmar eliminación')
            : l('Confirm archive', 'Confirmar archivo')}
        </button>
      </form>
    </details>
  )
}
