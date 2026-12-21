import { useState } from 'react'
import {
  CalendarDays,
  ChartNoAxesCombined,
  Dumbbell,
  History as HistoryIcon,
  NotebookTabs,
  Watch,
} from 'lucide-react'
import './strength.css'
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
          <input
            placeholder={l('Home gym', 'Gimnasio de casa')}
            value={gym.name}
            onChange={(e) => configure({ ...gym, name: e.target.value })}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={gym.default}
            onChange={() => configure({ ...gym, default: !gym.default })}
          />{' '}
          {l('Default gym', 'Gimnasio predeterminado')}
        </label>
        <p className="form-hint">
          {l(
            'Equipment is optional. Use the same type as the exercise to match it automatically.',
            'El equipo es opcional. Usa el mismo tipo que en el ejercicio para vincularlo automáticamente.',
          )}
        </p>
        {gym.equipment.map((m, i) => (
          <fieldset key={m.id} className="vstack">
            <legend>
              {l('Equipment', 'Equipo')} {i + 1}
            </legend>
            <div className="form-row">
              <label>
                {l('Machine / implement', 'Máquina / material')}
                <input
                  placeholder={l('Olympic bar', 'Barra olímpica')}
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
                  list="strength-equipment"
                  placeholder={l('Barbell', 'Barra')}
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
              <div className="form-row" key={i}>
                <label>
                  {l('Plate weight', 'Peso del disco')} · {unit}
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
                    min={1}
                    max={100}
                    value={p.count}
                    onChange={(e) => {
                      p.count = +e.target.value
                      update()
                    }}
                  />
                </label>
                <button
                  className="btn"
                  aria-label={l('Remove plate size', 'Eliminar tamaño de disco')}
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
            {!d.gyms[gym.id]?.equipment.some((item) => item.id === m.id) && (
              <button
                className="btn btn-ghost"
                onClick={() =>
                  configure({ ...gym, equipment: gym.equipment.filter((item) => item.id !== m.id) })
                }
              >
                {l('Remove equipment', 'Quitar equipo')}
              </button>
            )}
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
        <div className="hstack align-items-end">
          <button
            className="btn btn-primary"
            disabled={!gym.name.trim() || gym.equipment.some((m) => !m.name.trim())}
            onClick={async () => {
              if (await save('gym', gym)) configure(undefined)
            }}
          >
            {l('Save', 'Guardar')}
          </button>
          <button className="btn" onClick={() => configure(undefined)}>
            {l('Cancel', 'Cancelar')}
          </button>
        </div>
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
        <div className="form-row">
          <label>
            {l('Exercise name', 'Nombre del ejercicio')}
            <input
              placeholder={l('Back squat', 'Sentadilla trasera')}
              value={ex.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
          <label>
            {l('Instructions (optional)', 'Instrucciones (opcional)')}
            <input
              placeholder={l('Pause at the bottom', 'Pausa al bajar')}
              value={ex.instructions}
              onChange={(e) => patch({ instructions: e.target.value })}
            />
          </label>
        </div>
        <h3>{l('Movement & equipment', 'Movimiento y equipo')}</h3>
        <p className="form-hint">
          {l(
            'Choose a suggestion or enter your own. Match the equipment type to your gym for automatic selection.',
            'Elige una sugerencia o escribe otro valor. Usa el mismo tipo de equipo que en tu gimnasio para la selección automática.',
          )}
        </p>
        <div className="form-row">
          <label>
            {l('Movement pattern', 'Patrón de movimiento')}
            <input
              list="strength-pattern"
              placeholder={l('Squat', 'Sentadilla')}
              value={ex.pattern}
              onChange={(e) => patch({ pattern: e.target.value })}
            />
          </label>
          <label>
            {l('Muscles (comma-separated)', 'Músculos (separados por comas)')}
            <input
              list="strength-muscles"
              placeholder={l('Quads, glutes', 'Cuádriceps, glúteos')}
              value={ex.muscles}
              onChange={(e) => patch({ muscles: e.target.value })}
            />
          </label>
          <label>
            {l('Equipment type', 'Tipo de equipo')}
            <input
              list="strength-equipment"
              placeholder={l('Barbell', 'Barra')}
              value={ex.equipment}
              onChange={(e) => patch({ equipment: e.target.value })}
            />
          </label>
        </div>
        <details>
          <summary>{l('Alternatives & Garmin mapping', 'Alternativas y vínculo con Garmin')}</summary>
          <div className="form-row">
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
          </div>
        </details>
        <h3>{l('Weights & progression', 'Pesos y progresión')}</h3>
        <div className="form-row">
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
          <label>
            {l('Machine', 'Máquina')}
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
          </label>
        )}
        {ex.loading === 'band' && (
          <label>
            {loading.band}
            <input
              placeholder={l('Red · light', 'Roja · ligera')}
              value={load.band ?? ''}
              onChange={(e) => weight({ band: e.target.value })}
            />
          </label>
        )}
        {ex.loading !== 'none' && (
          <div className="form-row">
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
          <label>
            {l('Warm-up mode', 'Modo de calentamiento')}
            <select value={ex.mode ?? 'adaptive'} onChange={(e) => patch({ mode: e.target.value })}>
              <option value="adaptive">{l('Adaptive', 'Adaptativo')}</option>
              <option value="manual">Manual</option>
              <option value="full">{l('Full', 'Completo')}</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={!!ex.heaviest}
              onChange={() => patch({ heaviest: !ex.heaviest })}
            />
            {l('Heaviest set', 'Serie más pesada')}
          </label>
          {ex.warmups?.map((w, i) => (
            <div key={i} className="form-row">
              {(['percent', 'reps', 'rest'] as const).map((k, j) => (
                <label key={k}>
                  {['%', l('Reps', 'Repeticiones'), l('Rest (s)', 'Descanso (s)')][j]}
                  <input
                    type="number"
                    min={k === 'rest' ? 0 : 1}
                    max={k === 'percent' ? 100 : undefined}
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
            + {l('Warm-up set', 'Serie de calentamiento')}
          </button>
        </details>
        <div className="hstack align-items-end">
          <button
            className="btn btn-primary"
            disabled={!ex.name.trim()}
            onClick={async () => {
              if (await save('exercise', ex)) edit(undefined)
            }}
          >
            {l('Save', 'Guardar')}
          </button>
          <button className="btn" onClick={() => edit(undefined)}>
            {l('Cancel', 'Cancelar')}
          </button>
        </div>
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
        <p className="form-hint">
          {l(
            'Search Garmin Connect to start from an existing movement, or create your own.',
            'Busca un movimiento en Garmin Connect o crea uno propio.',
          )}
        </p>
        <div className="hstack align-items-end">
          <input
            aria-label={l('Search exercises', 'Buscar ejercicios')}
            type="search"
            placeholder={l('Search exercises', 'Buscar ejercicios')}
            value={q}
            onChange={(e) => search(e.target.value)}
          />
          <button className="btn btn-primary" onClick={() => create()}>
            + {l('New exercise', 'Nuevo ejercicio')}
          </button>
        </div>
        {exercises
          .filter((x) => matches(x.name))
          .map((x) => (
            <button key={x.id} className="list-row" onClick={() => edit(x)}>
              <span className="title">{x.name}</span>
              <span className="meta">
                {loading[x.loading]} · {fmt(x.loads[x.specific ? 'home' : 'shared']?.weight)} {unit}
              </span>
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
        <p className="form-hint">
          {l(
            'Optional: save machines, weight increments and plates for each location.',
            'Opcional: guarda máquinas, incrementos y discos de cada lugar.',
          )}
        </p>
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

function Suggestions({ d }: { d: Library }) {
  const exercises = Object.values(d.exercises)
  const lists = {
    equipment: [
      ...Object.values(d.gyms).flatMap((g) => g.equipment.map((m) => m.kind)),
      ...exercises.map((x) => x.equipment),
      l('Barbell', 'Barra'),
      l('Dumbbell', 'Mancuerna'),
      l('Cable', 'Polea'),
      l('Band', 'Banda'),
      l('Machine', 'Máquina'),
    ],
    pattern: [
      ...exercises.map((x) => x.pattern),
      l('Squat', 'Sentadilla'),
      l('Hinge', 'Bisagra'),
      l('Push', 'Empuje'),
      l('Pull', 'Tracción'),
      l('Lunge', 'Zancada'),
    ],
    muscles: [
      ...exercises.map((x) => x.muscles),
      l('Quads, glutes', 'Cuádriceps, glúteos'),
      l('Chest, triceps', 'Pecho, tríceps'),
      l('Back, biceps', 'Espalda, bíceps'),
    ],
  }
  return Object.entries(lists).map(([key, values]) => (
    <datalist key={key} id={`strength-${key}`}>
      {[...new Set(values.filter(Boolean))].map((v) => (
        <option key={v} value={v} />
      ))}
    </datalist>
  ))
}

const sections = [
  { group: l('Train', 'Entrenar'), items: [{ title: l('Sessions', 'Sesiones'), icon: Dumbbell }] },
  {
    group: l('Prepare', 'Preparar'),
    items: [
      { title: l('Templates & plans', 'Plantillas y planes'), icon: CalendarDays },
      { title: l('Exercises & gyms', 'Ejercicios y gimnasios'), icon: NotebookTabs },
    ],
  },
  {
    group: l('Review', 'Revisar'),
    items: [
      { title: l('Progress', 'Progreso'), icon: ChartNoAxesCombined },
      { title: l('History', 'Historial'), icon: HistoryIcon },
    ],
  },
  { group: l('Devices', 'Dispositivos'), items: [{ title: 'Garmin', icon: Watch }] },
]
const views = sections.flatMap((s) => s.items)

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
  const scheduled = Object.values(d.sessions).some((s) => s.status === 'planned' && s.date === d.today)
  const hasTemplates = Object.values(d.templates).some((t) => !d.archived[t.id])
  return (
    <div className="strength vstack">
      <Suggestions d={d} />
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
        <div className="strength-layout">
          <nav className="strength-nav" aria-label={l('Strength', 'Fuerza')}>
            {sections.map(({ group, items }) => (
              <div key={group}>
                <strong>{group}</strong>
                {items.map((item) => (
                  <button
                    key={item.title}
                    className="btn btn-ghost"
                    aria-pressed={views[view] === item}
                    onClick={() => switchView(views.indexOf(item))}
                  >
                    <item.icon size={18} />
                    {item.title}
                  </button>
                ))}
              </div>
            ))}
            <select
              aria-label={l('Strength section', 'Sección de fuerza')}
              value={view}
              onChange={(e) => switchView(+e.target.value)}
            >
              {sections.map(({ group, items }) => (
                <optgroup key={group} label={group}>
                  {items.map((item) => (
                    <option key={item.title} value={views.indexOf(item)}>
                      {item.title}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </nav>
          <div>
            <div hidden={view !== 0}>
              <div className="vstack">
                {!scheduled && <Starts d={d} save={save} />}
                {!hasTemplates && !scheduled && (
                  <section className="card vstack">
                    <h2>{l('Want a guided workout?', '¿Prefieres una sesión guiada?')}</h2>
                    <p className="form-hint">
                      {l(
                        'Save a starter template, then choose it above to follow each set. You can add your own exercises and weights anytime.',
                        'Guarda una plantilla inicial y selecciónala arriba para seguir cada serie. Puedes añadir ejercicios y pesos cuando quieras.',
                      )}
                    </p>
                    <div className="hstack align-items-end">
                      <button className="btn" onClick={() => switchView(1)}>
                        {l('Browse starter templates', 'Ver plantillas iniciales')}
                      </button>
                      <button className="btn btn-ghost" onClick={() => switchView(2)}>
                        {l('Set up exercises', 'Configurar ejercicios')}
                      </button>
                    </div>
                  </section>
                )}
                <Agenda d={d} save={save}>
                  {(s) => (
                    <form
                      className="hstack align-items-end"
                      onSubmit={(e) => {
                        e.preventDefault()
                        save('start', {
                          id: s.id,
                          at: Date.now(),
                          performed: new FormData(e.currentTarget).get('performed') ?? d.today,
                        })
                      }}
                    >
                      {s.date < d.today && (
                        <label>
                          {l('Performed on', 'Realizado el')}
                          <input type="date" name="performed" required max={d.today} defaultValue={s.date} />
                        </label>
                      )}
                      <button className="btn btn-primary">
                        {s.date < d.today
                          ? l('Log session', 'Registrar sesión')
                          : l('Start session', 'Iniciar sesión')}
                      </button>
                    </form>
                  )}
                </Agenda>
                {scheduled && (
                  <details className="card">
                    <summary>{l('Start a different workout', 'Iniciar otra sesión')}</summary>
                    <Starts d={d} save={save} />
                  </details>
                )}
              </div>
            </div>
            <div hidden={view !== 1}>
              <div className="vstack">
                <StrengthSchedule d={d} save={save} openLibrary={() => switchView(2)} />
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
          </div>
        </div>
      )}
    </div>
  )
}
