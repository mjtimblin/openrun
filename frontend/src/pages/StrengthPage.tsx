import { useState } from 'react'
import { HelpField } from '../ui'
import { t } from '../i18n'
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
        <h2>{t('strength.gym')}</h2>
        <label>
          {t('common.name')}
          <input
            placeholder={t('strength.homeGym')}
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
          {t('strength.defaultGym')}
        </label>
        <p className="form-hint">
          {t('strength.equipmentHelp')}
        </p>
        {gym.equipment.map((m, i) => (
          <fieldset key={m.id} className="vstack">
            <legend>
              {t('strength.equipment')} {i + 1}
            </legend>
            <div className="form-row">
              <label>
                {t('strength.machineImplement')}
                <input
                  placeholder={t('strength.olympicBar')}
                  value={m.name}
                  onChange={(e) => {
                    m.name = e.target.value
                    update()
                  }}
                />
              </label>
              <label>
                {t('strength.equipmentType')}
                <input
                  list="strength-equipment"
                  placeholder={t('strength.barbell')}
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
                    [t('strength.barSled'), t('strength.increment'), t('strength.maximum')][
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
                  {t('strength.plateWeight')} · {unit}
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
                  {t('strength.count')}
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
                  aria-label={t('strength.removePlateSize')}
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
              + {t('strength.plateSize')}
            </button>
            {!d.gyms[gym.id]?.equipment.some((item) => item.id === m.id) && (
              <button
                className="btn btn-ghost"
                onClick={() =>
                  configure({ ...gym, equipment: gym.equipment.filter((item) => item.id !== m.id) })
                }
              >
                {t('strength.removeEquipment')}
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
          + {t('strength.equipment')}
        </button>
        <div className="hstack align-items-end">
          <button
            className="btn btn-primary"
            disabled={!gym.name.trim() || gym.equipment.some((m) => !m.name.trim())}
            onClick={async () => {
              if (await save('gym', gym)) configure(undefined)
            }}
          >
            {t('common.save')}
          </button>
          <button className="btn" onClick={() => configure(undefined)}>
            {t('common.cancel')}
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
        <h2>{ex.name || t('strength.newExercise')}</h2>
        <div className="form-row">
          <label>
            {t('strength.exerciseName')}
            <input
              placeholder={t('strength.backSquat')}
              value={ex.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
          <label>
            {t('strength.instructionsOptional')}
            <input
              placeholder={t('strength.pauseAtTheBottom')}
              value={ex.instructions}
              onChange={(e) => patch({ instructions: e.target.value })}
            />
          </label>
        </div>
        <h3>{t('strength.movementEquipment')}</h3>
        <p className="form-hint">
          {t('strength.suggestionHelp')}
        </p>
        <div className="form-row">
          <HelpField label={t('strength.movementPattern')} help={t('help.pattern')}>
            <input
              list="strength-pattern"
              placeholder={t('strength.squat')}
              value={ex.pattern}
              onChange={(e) => patch({ pattern: e.target.value })}
            />
          </HelpField>
          <label>
            {t('strength.musclesCommaSeparated')}
            <input
              list="strength-muscles"
              placeholder={t('strength.quadsGlutes')}
              value={ex.muscles}
              onChange={(e) => patch({ muscles: e.target.value })}
            />
          </label>
          <HelpField label={t('strength.equipmentType')} help={t('help.equipment')}>
            <input
              list="strength-equipment"
              placeholder={t('strength.barbell')}
              value={ex.equipment}
              onChange={(e) => patch({ equipment: e.target.value })}
            />
          </HelpField>
        </div>
        <details>
          <summary>{t('strength.alternativesGarminMapping')}</summary>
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
              {t('strength.alternatives')}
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
        <h3>{t('strength.weightsProgression')}</h3>
        <div className="form-row">
          <HelpField label={t('strength.progression')} help={t('help.progression')}>
            <select value={ex.strategy} onChange={(e) => patch({ strategy: e.target.value })}>
              {Object.entries(strategies).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </HelpField>
          <HelpField label={t('strength.movement')} help={t('help.movement')}>
            <select value={ex.movement} onChange={(e) => patch({ movement: e.target.value })}>
              {Object.entries({
                combined: t('strength.combined'),
                simultaneous: t('strength.simultaneous'),
                alternating: t('strength.alternating'),
                unilateral: 'Unilateral',
              }).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </HelpField>
          <label>
            {t('strength.load')}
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
                t('strength.repsPerSide'),
                t('strength.independentArms'),
                t('strength.machineSpecificWeights'),
              ][i]
            }
          </label>
        ))}
        {ex.specific && (
          <label>
            {t('strength.machine')}
            <select value={machine} onChange={(e) => pick(e.target.value)}>
              <option value="home">{t('strength.noGym')}</option>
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
              placeholder={t('strength.redLight')}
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
                    {loading[ex.loading]} · {unit} {k === 'right' && t('strength.right')}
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
          <summary>{t('strength.warmUps')}</summary>
          <label>
            {t('strength.warmUpMode')}
            <select value={ex.mode ?? 'adaptive'} onChange={(e) => patch({ mode: e.target.value })}>
              <option value="adaptive">{t('strength.adaptive')}</option>
              <option value="manual">Manual</option>
              <option value="full">{t('strength.full')}</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={!!ex.heaviest}
              onChange={() => patch({ heaviest: !ex.heaviest })}
            />
            {t('strength.heaviestSet')}
          </label>
          {ex.warmups?.map((w, i) => (
            <div key={i} className="form-row">
              {(['percent', 'reps', 'rest'] as const).map((k, j) => (
                <label key={k}>
                  {['%', t('strength.reps'), t('strength.restSeconds')][j]}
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
            + {t('strength.warmUpSet')}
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
            {t('common.save')}
          </button>
          <button className="btn" onClick={() => edit(undefined)}>
            {t('common.cancel')}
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
        <h2>{t('strength.exercisesWeights')}</h2>
        <p className="form-hint">
          {t('strength.garminSearchHelp')}
        </p>
        <div className="hstack align-items-end">
          <input
            aria-label={t('strength.searchExercises')}
            type="search"
            placeholder={t('strength.searchExercises')}
            value={q}
            onChange={(e) => search(e.target.value)}
          />
          <button className="btn btn-primary" onClick={() => create()}>
            + {t('strength.newExercise')}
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
              {t('strength.archivedExercises')} · {archived.length}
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
        <h2>{t('strength.gyms')}</h2>
        <p className="form-hint">
          {t('strength.gymSetupHelp')}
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
          + {t('strength.newGym')}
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
      t('strength.barbell'),
      t('strength.dumbbell'),
      t('strength.cable'),
      t('strength.band'),
      t('strength.machine'),
    ],
    pattern: [
      ...exercises.map((x) => x.pattern),
      t('strength.squat'),
      t('strength.hinge'),
      t('strength.push'),
      t('strength.pull'),
      t('strength.lunge'),
    ],
    muscles: [
      ...exercises.map((x) => x.muscles),
      t('strength.quadsGlutes'),
      t('strength.chestTriceps'),
      t('strength.backBiceps'),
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
  { group: t('strength.train'), items: [{ title: t('strength.sessions'), icon: Dumbbell }] },
  {
    group: t('strength.prepare'),
    items: [
      { title: t('strength.templatesPlans'), icon: CalendarDays },
      { title: t('strength.exercisesGyms'), icon: NotebookTabs },
    ],
  },
  {
    group: t('strength.review'),
    items: [
      { title: t('strength.progress'), icon: ChartNoAxesCombined },
      { title: t('strength.history'), icon: HistoryIcon },
    ],
  },
  { group: t('strength.devices'), items: [{ title: 'Garmin', icon: Watch }] },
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
            <summary>{t('strength.addAnExerciseOrEquipment')}</summary>
            <LibraryEditor d={d} save={save} />
          </details>
        </>
      ) : (
        <div className="strength-layout">
          <nav className="strength-nav" aria-label={t('common.strength')}>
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
              aria-label={t('strength.strengthSection')}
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
                    <h2>{t('strength.wantAGuidedWorkout')}</h2>
                    <p className="form-hint">
                      {t('strength.starterTemplateHelp')}
                    </p>
                    <div className="hstack align-items-end">
                      <button className="btn" onClick={() => switchView(1)}>
                        {t('strength.browseStarterTemplates')}
                      </button>
                      <button className="btn btn-ghost" onClick={() => switchView(2)}>
                        {t('strength.setUpExercises')}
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
                          {t('strength.performedOn')}
                          <input type="date" name="performed" required max={d.today} defaultValue={s.date} />
                        </label>
                      )}
                      <button className="btn btn-primary">
                        {s.date < d.today
                          ? t('strength.logSession')
                          : t('strength.startSession')}
                      </button>
                    </form>
                  )}
                </Agenda>
                {scheduled && (
                  <details className="card">
                    <summary>{t('strength.startADifferentWorkout')}</summary>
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
