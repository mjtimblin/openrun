import { useState } from 'react'
import { StrengthProgress, Thresholds } from '../components/StrengthProgress'
import { StrengthWatch } from '../components/StrengthWatch'
import StrengthSchedule, { Agenda, Archive } from '../components/StrengthSchedule'
import { Logger, Starts, History } from '../components/StrengthLog'
import { useApi } from '../api'
import {
  endpoint,
  fmt,
  l,
  loading,
  names,
  send,
  strategies,
  uid,
  type Exercise,
  type Gym,
  type Library,
  type Load,
  type Save,
} from '../strength'

function LibraryEditor({ d, save }: { d: Library; save: Save }) {
  const [q, search] = useState('')
  const [ex, edit] = useState<Exercise>()
  const [gymDraft, configure] = useState<Gym>()
  const gym = structuredClone(gymDraft)
  const [machine, pick] = useState('home')
  const gyms = Object.values(d.gyms),
    exercises = Object.values(d.exercises).filter((x) => !x.generic && !d.archived[x.id]),
    archived = Object.values(d.exercises).filter((x) => !x.generic && d.archived[x.id]),
    unit = d.units.weight
  const matches = (s: string) => s.toLowerCase().includes(q.toLowerCase())
  if (gym) {
    const update = () => configure(gym)
    return (
      <section className="card vstack">
        <h2>{l('Gym', 'Gimnasio')}</h2>
        <label>
          {l('Name', 'Nombre')}
          <input value={gym.name} onChange={(e) => configure({ ...gym, name: e.target.value })} />
        </label>
        <label>
          <input
            type="checkbox"
            checked={gym.default}
            onChange={() => configure({ ...gym, default: !gym.default })}
          />{' '}
          {l('Default gym', 'Gimnasio predeterminado')}
        </label>
        {gym.equipment.map((m) => (
          <fieldset key={m.id} className="vstack">
            <div className="grid">
              <label>
                {l('Machine / implement', 'Máquina / material')}
                <input
                  value={m.name}
                  onChange={(e) => {
                    m.name = e.target.value
                    update()
                  }}
                />
              </label>
              <label>
                {l('Equipment type', 'Tipo de equipo')}
                <input
                  value={m.kind}
                  onChange={(e) => {
                    configure({
                      ...gym,
                      equipment: gym.equipment.map((item) =>
                        item.id === m.id ? { ...item, kind: e.target.value } : item,
                      ),
                    })
                  }}
                />
              </label>
              {(['base', 'increment', 'maximum'] as const).map((k, i) => (
                <label key={k}>
                  {
                    [l('Bar / sled', 'Barra / trineo'), l('Increment', 'Incremento'), l('Maximum', 'Máximo')][
                      i
                    ]
                  }{' '}
                  · {unit}
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={m[k] ?? ''}
                    onChange={(e) => {
                      m[k] = e.target.value ? +e.target.value : undefined
                      update()
                    }}
                  />
                </label>
              ))}
            </div>
            {m.plates.map((p, i) => (
              <div className="grid" key={i}>
                <label>
                  {unit}
                  <input
                    type="number"
                    step="any"
                    value={p.weight}
                    onChange={(e) => {
                      p.weight = +e.target.value
                      update()
                    }}
                  />
                </label>
                <label>
                  {l('Count', 'Cantidad')}
                  <input
                    type="number"
                    value={p.count}
                    onChange={(e) => {
                      p.count = +e.target.value
                      update()
                    }}
                  />
                </label>
                <button
                  className="btn"
                  onClick={() => {
                    m.plates.splice(i, 1)
                    update()
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              className="btn"
              onClick={() => {
                m.plates.push({ weight: 0, count: 2 })
                update()
              }}
            >
              + {l('Plate size', 'Tamaño de disco')}
            </button>
          </fieldset>
        ))}
        <button
          className="btn"
          onClick={() =>
            configure({
              ...gym,
              equipment: [...gym.equipment, { id: uid(), name: '', kind: '', plates: [] }],
            })
          }
        >
          + {l('Equipment', 'Equipo')}
        </button>
        <button
          className="btn btn-primary"
          onClick={async () => {
            if (await save('gym', gym)) configure(undefined)
          }}
        >
          {l('Save', 'Guardar')}
        </button>
        <button className="btn" onClick={() => configure(undefined)}>
          {l('Cancel', 'Cancelar')}
        </button>
      </section>
    )
  }
  if (ex) {
    const key = ex.specific ? machine : 'shared',
      load = ex.loads[key] ?? {}
    const patch = (v: Partial<Exercise>) => edit({ ...ex, ...v })
    const weight = (v: Load) => patch({ loads: { ...ex.loads, [key]: { ...load, ...v } } })
    return (
      <section className="card vstack">
        <h2>{ex.name || l('New exercise', 'Nuevo ejercicio')}</h2>
        <div className="grid">
          {(['name', 'instructions', 'pattern', 'muscles', 'equipment'] as const).map((k, i) => (
            <label key={k}>
              {
                [
                  l('Name', 'Nombre'),
                  l('Instructions', 'Instrucciones'),
                  l('Pattern', 'Patrón'),
                  l('Muscles', 'Músculos'),
                  l('Equipment type', 'Tipo de equipo'),
                ][i]
              }
              <input value={ex[k]} onChange={(e) => patch({ [k]: e.target.value })} />
            </label>
          ))}
          <label>
            Garmin Connect
            <select value={ex.mapping} onChange={(e) => patch({ mapping: e.target.value })}>
              <option value="">—</option>
              {Object.entries(d.catalog).map(([id, name]) => (
                <option key={id} value={id}>
                  {name} · {id}
                </option>
              ))}
            </select>
          </label>
          <label>
            {l('Alternatives', 'Alternativas')}
            <select
              multiple
              value={ex.substitutes}
              onChange={(e) => patch({ substitutes: Array.from(e.target.selectedOptions, (x) => x.value) })}
            >
              {exercises
                .filter((x) => x.id !== ex.id)
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            {l('Progression', 'Progresión')}
            <select value={ex.strategy} onChange={(e) => patch({ strategy: e.target.value })}>
              {Object.entries(strategies).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            {l('Movement', 'Movimiento')}
            <select value={ex.movement} onChange={(e) => patch({ movement: e.target.value })}>
              {Object.entries({
                combined: l('Combined', 'Combinado'),
                simultaneous: l('Simultaneous', 'Simultáneo'),
                alternating: l('Alternating', 'Alterno'),
                unilateral: 'Unilateral',
              }).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            {l('Load', 'Carga')}
            <select
              value={ex.loading}
              onChange={(e) =>
                patch({
                  loading: e.target.value,
                  specific: ['stack', 'side', 'plates'].includes(e.target.value),
                })
              }
            >
              {Object.entries(loading).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <Thresholds config={ex.progression} unit={unit} set={(progression) => patch({ progression })} />
        {(['per_side', 'independent', 'specific'] as const).map((k, i) => (
          <label key={k}>
            <input type="checkbox" checked={ex[k]} onChange={() => patch({ [k]: !ex[k] })} />{' '}
            {
              [
                l('Reps per side', 'Repeticiones por lado'),
                l('Independent arms', 'Brazos independientes'),
                l('Machine-specific weights', 'Pesos por máquina'),
              ][i]
            }
          </label>
        ))}
        {ex.specific && (
          <select value={machine} onChange={(e) => pick(e.target.value)}>
            <option value="home">{l('No gym', 'Sin gimnasio')}</option>
            {gyms.map((g) => (
              <optgroup key={g.id} label={g.name}>
                {Object.entries(names(g.equipment)).map(([id, v]) => (
                  <option key={id} value={id}>
                    {v}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        )}
        {ex.loading === 'band' && (
          <label>
            {loading.band}
            <input value={load.band ?? ''} onChange={(e) => weight({ band: e.target.value })} />
          </label>
        )}
        {ex.loading !== 'none' && (
          <div className="grid">
            {(['weight', 'right'] as const).map(
              (k) =>
                (k === 'weight' || ex.independent) && (
                  <label key={k}>
                    {loading[ex.loading]} · {unit} {k === 'right' && l('Right', 'Derecha')}
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={load[k] ?? ''}
                      placeholder={k === 'right' ? String(fmt(load.weight)) : '—'}
                      onChange={(e) => weight({ [k]: e.target.value ? +e.target.value : null })}
                    />
                  </label>
                ),
            )}
          </div>
        )}
        <details>
          <summary>{l('Warm-ups', 'Calentamiento')}</summary>
          <select value={ex.mode ?? 'adaptive'} onChange={(e) => patch({ mode: e.target.value })}>
            <option value="adaptive">{l('Adaptive', 'Adaptativo')}</option>
            <option value="manual">Manual</option>
            <option value="full">{l('Full', 'Completo')}</option>
          </select>
          <label>
            <input
              type="checkbox"
              checked={!!ex.heaviest}
              onChange={() => patch({ heaviest: !ex.heaviest })}
            />
            {l('Heaviest set', 'Serie más pesada')}
          </label>
          {ex.warmups?.map((w, i) => (
            <div key={i} className="grid">
              {(['percent', 'reps', 'rest'] as const).map((k, j) => (
                <label key={k}>
                  {['%', l('Reps', 'Repeticiones'), l('Rest (s)', 'Descanso (s)')][j]}
                  <input
                    type="number"
                    value={w[k]}
                    onChange={(e) => {
                      w[k] = +e.target.value
                      patch({ warmups: ex.warmups })
                    }}
                  />
                </label>
              ))}
              <button className="btn" onClick={() => patch({ warmups: ex.warmups?.filter((x) => x !== w) })}>
                ×
              </button>
            </div>
          ))}
          <button
            className="btn"
            onClick={() => patch({ warmups: [...(ex.warmups ?? []), { percent: 50, reps: 5, rest: 30 }] })}
          >
            +
          </button>
        </details>
        <button
          className="btn btn-primary"
          onClick={async () => {
            if (await save('exercise', ex)) edit(undefined)
          }}
        >
          {l('Save', 'Guardar')}
        </button>
        <button className="btn" onClick={() => edit(undefined)}>
          {l('Cancel', 'Cancelar')}
        </button>
        {d.exercises[ex.id] && <Archive d={d} save={save} id={ex.id} onArchived={() => edit(undefined)} />}
      </section>
    )
  }
  const create = (mapping = '') =>
    edit({
      id: uid(),
      name: d.catalog[mapping] ?? '',
      mapping,
      instructions: '',
      equipment: '',
      muscles: '',
      pattern: '',
      loads: {},
      loading: 'total',
      movement: 'combined',
      independent: false,
      specific: false,
      per_side: false,
      substitutes: [],
      strategy: 'off',
    })
  return (
    <>
      <section className="card vstack">
        <h2>{l('Exercises & weights', 'Ejercicios y pesos')}</h2>
        <input
          type="search"
          placeholder={l('Search exercises', 'Buscar ejercicios')}
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        <button className="btn btn-primary" onClick={() => create()}>
          + {l('New exercise', 'Nuevo ejercicio')}
        </button>
        {exercises
          .filter((x) => matches(x.name))
          .map((x) => (
            <button key={x.id} className="list-row" onClick={() => edit(x)}>
              {x.name} · {loading[x.loading]} · {fmt(x.loads[x.specific ? 'home' : 'shared']?.weight)} {unit}
            </button>
          ))}
        {archived.length > 0 && (
          <details>
            <summary>
              {l('Archived exercises', 'Ejercicios archivados')} · {archived.length}
            </summary>
            {archived
              .filter((x) => matches(x.name))
              .map((x) => (
                <div className="list-row" key={x.id}>
                  {x.name}
                  <Archive d={d} save={save} id={x.id} />
                </div>
              ))}
          </details>
        )}
        <details open={!!q}>
          <summary>Garmin Connect · {Object.keys(d.catalog).length}</summary>
          {Object.entries(d.catalog)
            .filter(([id, n]) => matches(n + id))
            .slice(0, 50)
            .map(([id, n]) => (
              <button className="btn btn-ghost" key={id} onClick={() => create(id)}>
                + {n}
              </button>
            ))}
        </details>
      </section>
      <section className="card vstack">
        <h2>{l('Gyms', 'Gimnasios')}</h2>
        {gyms.map((g) => (
          <button key={g.id} className="btn" onClick={() => configure(structuredClone(g))}>
            {g.default ? '★ ' : ''}
            {g.name}
          </button>
        ))}
        <button
          className="btn"
          onClick={() => configure({ id: uid(), name: '', default: false, equipment: [] })}
        >
          + {l('New gym', 'Nuevo gimnasio')}
        </button>
      </section>
    </>
  )
}

export default function StrengthPage() {
  const { data: d, setData, error } = useApi<Library>(endpoint)
  const [message, notify] = useState('')
  const [view, switchView] = useState(0)
  if (!d) return <p>{error || '…'}</p>
  const save: Save = async (action, payload) => {
    try {
      notify('')
      const next = await send(d, action, payload)
      if (next) setData(next)
      return !!next
    } catch (e) {
      notify(String(e))
      return false
    }
  }
  const live = Object.values(d.sessions).find((x) => x.status === 'live')
  return (
    <div className="vstack">
      {message && <p role="alert">{message}</p>}
      {live ? (
        <>
          <Logger key={live.id} d={d} s={live} refresh={setData} />
          <details open={!Object.values(d.exercises).some((x) => !x.generic && !d.archived[x.id])}>
            <summary>{l('Add an exercise or equipment', 'Añadir un ejercicio o material')}</summary>
            <LibraryEditor d={d} save={save} />
          </details>
        </>
      ) : (
        <>
          <nav className="d-flex gap-2 flex-wrap" aria-label={l('Strength', 'Fuerza')}>
            {[
              l('Sessions', 'Sesiones'),
              l('Templates & plans', 'Plantillas y planes'),
              l('Exercises & gyms', 'Ejercicios y gimnasios'),
              l('Progress', 'Progreso'),
              l('History', 'Historial'),
              'Garmin',
            ].map((title, i) => (
              <button
                key={i}
                aria-pressed={view === i}
                className={`btn ${view === i ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => switchView(i)}
              >
                {title}
              </button>
            ))}
          </nav>
          <div hidden={view !== 0}>
            <div className="vstack">
              <Starts d={d} save={save} />
              {!Object.keys(d.templates).length && (
                <div className="grid">
                  <button className="btn" onClick={() => switchView(2)}>
                    + {l('Create an exercise', 'Crear un ejercicio')}
                  </button>
                  <button className="btn" onClick={() => switchView(1)}>
                    {l('Use a starter or build a plan', 'Usar una plantilla o crear un plan')}
                  </button>
                </div>
              )}
              <Agenda d={d} save={save}>
                {(s) => (
                  <button
                    className="btn btn-primary"
                    onClick={() =>
                      save('start', {
                        id: s.id,
                        at: Date.now(),
                        performed:
                          s.date < d.today ? prompt(l('Performed on', 'Realizado el'), s.date) : d.today,
                      })
                    }
                  >
                    {l('Start / log', 'Iniciar / registrar')}
                  </button>
                )}
              </Agenda>
            </div>
          </div>
          <div hidden={view !== 1}>
            <div className="vstack">
              <StrengthSchedule d={d} save={save} />
            </div>
          </div>
          <div hidden={view !== 2}>
            <div className="vstack">
              <LibraryEditor d={d} save={save} />
            </div>
          </div>
          {view === 3 && <StrengthProgress d={d} save={save} />}
          {view === 4 && <History d={d} save={save} />}
          {view === 5 && <StrengthWatch d={d} save={save} refresh={setData} />}
        </>
      )}
    </div>
  )
}
