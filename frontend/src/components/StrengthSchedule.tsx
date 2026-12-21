import { useState } from 'react'
import { Goals, Guidance } from './StrengthGuidance'
import { DAY_NAMES, fmtDate } from '../api'
import {
  fmt,
  l,
  loading,
  names,
  strategies,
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

function Sort<T>({ list, i, update }: { list: T[]; i: number; update: () => void }) {
  function move(to: number) {
    list.splice(to, 0, ...list.splice(i, 1))
    update()
  }
  return (
    <div className="d-flex gap-2">
      <button className="btn btn-sm" disabled={!i} onClick={() => move(i - 1)}>
        ↑
      </button>
      <button className="btn btn-sm" disabled={i === list.length - 1} onClick={() => move(i + 1)}>
        ↓
      </button>
      <button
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

export function Agenda({ d, save, children }: { children?: (s: Session) => React.ReactNode } & Props) {
  const gyms = Object.values(d.gyms),
    unit = d.units.weight
  const sessions = Object.values(d.sessions)
    .filter((s) => s.status === 'planned' || s.status === 'live')
    .sort((a, b) => a.date.localeCompare(b.date))
  return (
    <>
      <Guidance d={d} save={save} />
      <section className="card vstack">
        <h2>{l('Sessions', 'Sesiones')}</h2>
        {sessions.map((s) => (
          <details key={s.id} id={s.id} open={location.hash.endsWith('/' + s.id)}>
            <summary>
              {fmtDate(s.date)} · {s.name}{' '}
              {s.date < d.today &&
                s.status === 'planned' &&
                (d.covered.includes(s.date)
                  ? l('Missed?', '¿Pendiente?')
                  : l('Awaiting sync', 'Esperando sincronización'))}
            </summary>
            <div className="vstack py-3">
              {children?.(s)}
              {!s.plan && s.date >= d.today && s.status === 'planned' && (
                <button
                  className="btn"
                  onClick={() => {
                    const every = Number(prompt(l('Repeat every N days', 'Repetir cada N días'), '7'))
                    if (every) save('convert', { id: s.id, every, plan: uid(), rule: uid() })
                  }}
                >
                  {l('Convert to plan', 'Convertir en plan')}
                </button>
              )}
              {s.status === 'planned' && (
                <>
                  <label>
                    {l('Gym', 'Gimnasio')}
                    <select
                      value={s.gym}
                      onChange={(e) => save('override', { id: s.id, gym: e.target.value })}
                    >
                      <Options items={names(gyms)} />
                    </select>
                  </label>
                  <div className="d-flex gap-2 flex-wrap">
                    <button
                      className="btn"
                      onClick={() => {
                        const date = prompt(l('New date', 'Nueva fecha'), s.date)
                        if (date)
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
                      }}
                    >
                      {l('Move', 'Mover')}
                    </button>
                    <button className="btn" onClick={() => save('skip', { id: s.id })}>
                      {l('Skip', 'Omitir')}
                    </button>
                  </div>
                </>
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
                        <form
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
                          <input name="target" placeholder={x.target} />
                          {x.details.independent && (
                            <input name="right_target" placeholder={l('Right target', 'Objetivo derecho')} />
                          )}
                          <input name="rest" type="number" min="0" placeholder={`${x.rest}s`} />
                          <input type="number" step="any" name="weight" placeholder={unit} />
                          {x.details.independent && (
                            <input
                              type="number"
                              step="any"
                              name="right"
                              placeholder={l('Right', 'Derecha')}
                            />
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
    </>
  )
}

export default function StrengthSchedule({ d, save }: Props) {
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
      <section className="card vstack">
        <label>
          {l('Template', 'Plantilla')}
          <input value={t.name} onChange={(e) => edit({ ...t, name: e.target.value })} />
        </label>
        {t.groups.map((g, i) => (
          <fieldset key={g.id} className="vstack">
            <Sort list={t.groups} i={i} update={update} />
            <div className="grid">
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
                  <Sort list={g.slots} i={j} update={update} />
                  <div className="grid">
                    <label>
                      {l('Exercise', 'Ejercicio')}
                      <select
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
                      className="btn"
                      onClick={() => {
                        s.progression = null
                        update()
                      }}
                    >
                      {l('Use exercise rules', 'Usar reglas del ejercicio')}
                    </button>
                  )}
                  {s.sets.map((a, h) => (
                    <div key={a.id} className="vstack">
                      <div className="grid">
                        <label>
                          {l('Target', 'Objetivo')}
                          <input
                            placeholder="8 / 8-10 / 8+ / 30s / AMRAP"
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
                                {loading[ex?.loading]} · {d.units.weight}{' '}
                                {k === 'right' && l('Right', 'Derecha')}
                                <input
                                  type="number"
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
                            {k === 'rest' ? l('Rest (s)', 'Descanso (s)') : k.toUpperCase()}
                            <input
                              type="number"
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
                      <Sort list={s.sets} i={h} update={update} />
                    </div>
                  ))}
                  <button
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
        <button
          className="btn btn-primary"
          onClick={async () => {
            if (await save('template', t)) edit(undefined)
          }}
        >
          {l('Save', 'Guardar')}
        </button>
        <button
          className="btn"
          onClick={async () => {
            if (await save('template', { ...t, id: uid() })) edit(undefined)
          }}
        >
          {l('Save copy', 'Guardar copia')}
        </button>
        <button className="btn" onClick={() => edit(undefined)}>
          {l('Cancel', 'Cancelar')}
        </button>
      </section>
    )
  }
  if (p) {
    const update = () => plan(p)
    const changeRule = (id: string, values: Partial<Rule>) =>
      plan({ ...p, schedules: p.schedules.map((r) => (r.id === id ? { ...r, ...values } : r)) })
    return (
      <section className="card vstack">
        <label>
          {l('Plan', 'Plan')}
          <input value={p.name} onChange={(e) => plan({ ...p, name: e.target.value })} />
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
            <Sort list={p.schedules} i={i} update={update} />
            <div className="grid">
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
                  value={r.end ?? ''}
                  onChange={(e) => changeRule(r.id, { end: e.target.value || null })}
                />
              </label>
              <label>
                {r.days.length ? l('Every N weeks', 'Cada N semanas') : l('Every N days', 'Cada N días')}
                <input
                  type="number"
                  value={r.every}
                  onChange={(e) => changeRule(r.id, { every: +e.target.value })}
                />
              </label>
            </div>
            <div className="d-flex flex-wrap">
              {DAY_NAMES.map((v, j) => (
                <button
                  key={j}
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
        <button
          className="btn btn-primary"
          onClick={async () => {
            if (await save('plan', p)) plan(undefined)
          }}
        >
          {l('Save', 'Guardar')}
        </button>
        <button className="btn" onClick={() => plan(undefined)}>
          {l('Cancel', 'Cancelar')}
        </button>
      </section>
    )
  }
  return (
    <>
      <section className="card vstack">
        <h2>{l('Templates', 'Plantillas')}</h2>
        {templates.map((x) => (
          <div key={x.id}>
            <button className="btn" onClick={() => edit(structuredClone(x))}>
              {x.name}
            </button>
            {active(x) && (
              <button
                className="btn"
                onClick={() => {
                  const date = prompt(l('Date', 'Fecha'), d.today)
                  if (date) save('once', { id: uid(), template: x.id, date })
                }}
              >
                + {l('Once', 'Una vez')}
              </button>
            )}
            {archive(x.id)}
          </div>
        ))}
        <button className="btn btn-primary" onClick={() => edit({ id: uid(), name: '', groups: [] })}>
          + {l('Template', 'Plantilla')}
        </button>
        <details>
          <summary>{l('Starter templates', 'Plantillas iniciales')}</summary>
          {Object.entries(d.starters).map(([focus, title]) => (
            <button key={focus} className="btn" onClick={() => save('starter', { focus, id: uid() })}>
              {title}
            </button>
          ))}
        </details>
      </section>
      <section className="card vstack">
        <h2>{l('Plans', 'Planes')}</h2>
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
