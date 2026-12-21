import { useEffect, useRef, useState } from 'react'
import { api, useApi } from '../api'
import { tabHash } from '../routes'
import {
  endpoint,
  fmt,
  l,
  loading,
  send,
  targetHelp,
  targetPattern,
  uid,
  type Actual,
  type Library,
  type Save,
  type Session,
  type Step,
  type Machine,
} from '../strength'

type Props = { d: Library; save: Save }
type Event = { step: string; token: string; actual: Actual; add?: string; warmup?: boolean }
const finished = (d: Library) =>
  Object.values(d.sessions)
    .filter((x) => ['early', 'done'].includes(x.status))
    .sort((a, b) => b.performed.localeCompare(a.performed) || b.ended - a.ended)
const result = (a: Actual) =>
  a.skip
    ? l('Skipped', 'Omitida')
    : `${a.seconds != null ? a.seconds + 's' : (a.reps ?? '—')}${a.right_reps != null ? ' / ' + a.right_reps : ''} × ${a.band || fmt(a.weight)}${a.right != null ? ' / ' + fmt(a.right) : ''}`
const number = (v: string) => (v === '' ? null : Number(v))

// Bounded subset sums: a matched pair consumes two physical plates.
function plates(m: Machine, left: number, right: number, previous: number[] = []) {
  type Pair = [number[], number[]]
  const cost = (p: Pair) =>
    p.flat().reduce((n, v) => n + (previous.includes(v) ? 0 : 1), p.flat().length / 1000)
  const sums = new Map<string, Pair>([['0:0', [[], []]]])
  const equal = left === right
  for (const { weight, count } of m.plates ?? []) {
    for (let i = 0; i < Math.floor(count / (equal ? 2 : 1)); i++)
      for (const [k, pair] of [...sums]) {
        const [a, b] = k.split(':').map(Number)
        for (const side of equal ? [0] : [0, 1]) {
          const u = Number((a + (side ? 0 : weight)).toFixed(5)),
            v = Number((b + (side || equal ? weight : 0)).toFixed(5))
          if (u > left + weight || v > right + weight || sums.size > 20000) continue
          const next: Pair = [
            side ? pair[0] : [...pair[0], weight],
            side || equal ? [...pair[1], weight] : pair[1],
          ]
          const key = `${u}:${v}`,
            old = sums.get(key)
          if (!old || cost(next) < cost(old)) sums.set(key, next)
        }
      }
  }
  const distance = (key: string) => {
    const [a, b] = key.split(':').map(Number)
    return Math.abs(a - left) + Math.abs(b - right)
  }
  return [...sums].sort(([a], [b]) => distance(a) - distance(b)).slice(0, 3)
}

function Fields({ a, set, unit }: { a: Actual; set: (a: Actual) => void; unit: string }) {
  return (
    <>
      <div className="form-row">
        {(['weight', 'right', 'reps', 'right_reps', 'seconds', 'rir', 'rpe', 'rest'] as const).map((k, i) => (
          <label key={k}>
            {
              [
                l('Weight', 'Peso') + ' · ' + unit,
                l('Right ', 'Derecha ') + unit,
                l('Reps', 'Repeticiones'),
                l('Right reps', 'Reps derecha'),
                l('Duration (s)', 'Duración (s)'),
                l('Reps in reserve (RIR)', 'Repeticiones en reserva (RIR)'),
                l('Effort (RPE 1–10)', 'Esfuerzo (RPE 1–10)'),
                l('Rest (s)', 'Descanso (s)'),
              ][i]
            }
            <input
              type="number"
              inputMode="decimal"
              step={k === 'reps' || k === 'right_reps' || k === 'rir' ? 1 : 'any'}
              min={k === 'rpe' ? 1 : 0}
              max={k === 'rpe' ? 10 : undefined}
              value={a[k] ?? ''}
              onChange={(e) => set({ ...a, [k]: number(e.target.value) })}
            />
          </label>
        ))}
      </div>
      <label>
        {l('Notes', 'Notas')}
        <input
          placeholder={l('How did this set feel?', '¿Cómo te sentiste en esta serie?')}
          value={a.notes ?? ''}
          onChange={(e) => set({ ...a, notes: e.target.value })}
        />
      </label>
      <label>
        <input type="checkbox" checked={!!a.failed} onChange={() => set({ ...a, failed: !a.failed })} />{' '}
        {l('Failure', 'Fallo')}
      </label>
      <label>
        <input type="checkbox" checked={!!a.limited} onChange={() => set({ ...a, limited: !a.limited })} />{' '}
        {l('Stopped at effort target', 'Paré al alcanzar el esfuerzo previsto')}
      </label>
    </>
  )
}

export function Logger({ d, s, refresh }: { d: Library; s: Session; refresh: (d: Library) => void }) {
  const key = `strength:${d.owner}:${s.id}:${d.contract_revision}`
  const [pending, queue] = useState<Event[]>(() => JSON.parse(localStorage.getItem(key) ?? '[]'))
  const [warning, warn] = useState(''),
    [now, tick] = useState(Date.now),
    [rest, timer] = useState(0),
    [index, go] = useState<number>(),
    [extra, add] = useState(''),
    [draft, edit] = useState<Actual>(),
    [warm, mark] = useState(false)
  const [reason, why] = useState(''),
    [date, move] = useState(''),
    [wake, keep] = useState(false)
  const busy = useRef(false),
    audio = useRef<AudioContext | null>(null),
    [previous, setPrevious] = useState<Record<string, number[]>>({})
  useEffect(
    () => () => {
      void audio.current?.close()
    },
    [],
  )
  useEffect(() => {
    const id = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  useEffect(() => {
    if (!rest) return
    const alarm = setTimeout(
      () => {
        timer(0)
        navigator.vibrate?.(300)
        const ctx = audio.current
        if (ctx?.state === 'running') {
          const tone = ctx.createOscillator(),
            volume = ctx.createGain()
          volume.gain.value = 0.12
          tone.connect(volume).connect(ctx.destination)
          tone.start()
          tone.stop(ctx.currentTime + 0.3)
        }
      },
      Math.max(0, rest - Date.now()),
    )
    return () => clearTimeout(alarm)
  }, [rest])
  useEffect(() => {
    if (!wake || !navigator.wakeLock) return
    const lock = navigator.wakeLock.request('screen')
    lock.catch(() => keep(false))
    return () => {
      void lock.then((x) => x.release()).catch(() => {})
    }
  }, [wake])
  useEffect(() => {
    async function flush() {
      if (!pending.length || busy.current || !navigator.onLine) return
      busy.current = true
      try {
        const latest = await api.get<Library>(endpoint)
        if (latest.owner !== d.owner || latest.contract_revision !== d.contract_revision)
          throw Error(l('Account or units changed', 'Han cambiado la cuenta o las unidades'))
        const next = await send(latest, 'record', { id: s.id, events: pending }, false)
        if (next) {
          const remaining = (JSON.parse(localStorage.getItem(key) ?? '[]') as Event[]).filter(
            (e) => !next.sessions[s.id].events.includes(e.token),
          )
          localStorage.setItem(key, JSON.stringify(remaining))
          queue(remaining)
          refresh(next)
          warn('')
        }
      } catch (e) {
        warn(String(e))
      } finally {
        busy.current = false
      }
    }
    void flush()
    window.addEventListener('online', flush)
    const id = setInterval(flush, 10000)
    return () => {
      clearInterval(id)
      window.removeEventListener('online', flush)
    }
  }, [pending, key, d.owner, d.contract_revision, s.id, refresh])
  const actual = { ...s.actual, ...Object.fromEntries(pending.map((e) => [e.step, e.actual])) }
  const x: Step | undefined = extra ? undefined : s.work[index ?? s.work.findIndex((x) => !actual[x.id])]
  const ex = d.exercises[draft?.exercise ?? (extra || x?.exercise || '')]
  const target = (v?: string) => (v && /^\d+(\+|-\d+)?$/.test(v) ? parseInt(v) : null)
  const a: Actual = draft ??
    (x && actual[x.id]) ?? {
      exercise: ex?.id,
      weight: x?.weight,
      right: x?.right,
      band: x?.band,
      reps: target(x?.target),
      right_reps: target(x?.right_target),
      seconds: x?.target.endsWith('s') ? parseFloat(x.target) : null,
      rest: x?.rest ?? 0,
    }
  const last = finished(d)
    .flatMap((o) => Object.values(o.actual))
    .find((y) => y.exercise === a.exercise && !y.skip)
  const select = (i?: number) => {
    go(i)
    edit(undefined)
    add('')
    mark(false)
  }
  function record(skip = false) {
    if (
      !skip &&
      (Object.entries(a).some(
        ([k, v]) =>
          typeof v === 'number' &&
          (v < 0 || (['reps', 'right_reps', 'rir', 'rest'].includes(k) && !Number.isInteger(v))),
      ) ||
        (a.rpe != null && (a.rpe < 1 || a.rpe > 10)))
    ) {
      warn(l('Check set values. RPE must be 1–10.', 'Revisa la serie. El RPE debe ser 1–10.'))
      return
    }
    const events = [
      ...pending,
      {
        token: uid(),
        step: x?.id ?? uid(),
        actual: skip
          ? { exercise: x?.exercise ?? a.exercise, skip, at: Date.now() }
          : { ...a, rest: a.rest ?? 0, at: Date.now(), skip, source: undefined },
        add: extra || undefined,
        warmup: warm,
      },
    ]
    localStorage.setItem(key, JSON.stringify(events))
    queue(events)
    select()
    if (!skip && a.rest) {
      timer(Date.now() + 1000 * a.rest)
      if (window.AudioContext) {
        audio.current ??= new AudioContext()
        void audio.current.resume().catch(() => {})
      }
    }
  }
  async function finish() {
    try {
      const next = await send(d, 'finish', {
        id: s.id,
        events: [],
        at: Date.now(),
        early: !!reason,
        reason,
        reschedule: date,
        new: uid(),
      })
      if (next) {
        localStorage.removeItem(key)
        refresh(next)
      }
    } catch (e) {
      warn(String(e))
    }
  }
  const gym = Object.values(d.gyms).find((g) => (s.gym ? g.id === s.gym : g.default))
  function choose(id: string, extraSet = false) {
    if (!id) return
    const e = d.exercises[id],
      machines = gym?.equipment.filter((m) => m.kind === e.equipment) ?? [],
      load =
        e.loads[
          e.specific ? (machines.length === 1 ? machines[0].id : gym ? 'gym:' + gym.id : 'home') : 'shared'
        ]
    if (extraSet) add(id)
    edit({ exercise: id, ...load, rest: a.rest })
  }
  const m = x?.machine,
    side = ex?.loading === 'side' || ex?.independent,
    left =
      side || a.weight == null ? a.weight : (a.weight - (ex?.loading === 'total' ? (m?.base ?? 0) : 0)) / 2
  const choices = Object.values(d.exercises).filter((e) => !d.archived[e.id])
  const score = (e: typeof ex) =>
    Number(x?.details.substitutes.includes(e.id)) * 5 +
    Number(!!e.pattern && e.pattern === x?.details.pattern) +
    Number(!!e.muscles && e.muscles === x?.details.muscles) +
    Number(gym?.equipment.some((m) => m.kind === e.equipment))
  return (
    <section className="card vstack">
      <h2>
        {s.name} · {Math.floor((now - s.started) / 60000)} min
      </h2>
      <div role="status">
        {pending.length ? l('Pending', 'Pendiente') : l('Saved', 'Guardado')} · {Object.keys(actual).length}/
        {s.work.length + pending.filter((e) => e.add).length} {warning}
      </div>
      <label>
        <input type="checkbox" checked={wake} onChange={() => keep(!wake)} />
        {l('Keep screen on', 'Mantener pantalla encendida')}
      </label>
      {!!rest && (
        <div>
          <button className="btn" onClick={() => timer(rest - 15000)}>
            −15
          </button>{' '}
          {Math.ceil((rest - now) / 1000)}s{' '}
          <button className="btn" onClick={() => timer(rest + 15000)}>
            +15
          </button>
        </div>
      )}
      <div className="hstack align-items-end">
        {s.work.map((y, i) => (
          <button className={'btn ' + (y === x ? 'btn-primary' : '')} key={y.id} onClick={() => select(i)}>
            {i + 1} {actual[y.id]?.skip ? '×' : actual[y.id] ? '✓' : y.name}
          </button>
        ))}
      </div>
      {ex && (
        <>
          <h2>
            {ex.name} · {loading[ex.loading]}
          </h2>
          <p>
            {ex.muscles} · {x?.instruction || ex.instructions}
          </p>
          {x && (
            <strong>
              {x.warmup ? l('Warm-up', 'Calentamiento') : x.name} · {x.target} × {fmt(x.weight)}{' '}
              {d.units.weight} {x.rir != null && `${x.rir} RIR`}{' '}
              {'optional' in x &&
                !!x.optional &&
                l('Similar work done; optional', 'Trabajo similar realizado; opcional')}
            </strong>
          )}
          {last && (
            <p>
              {l('Previous', 'Anterior')}: {result(last)} {d.units.weight}
            </p>
          )}
          <label>
            {l('Exercise for this set', 'Ejercicio de esta serie')}
            <select value={ex.id} onChange={(e) => choose(e.target.value, !!extra)}>
              {choices
                .sort((a, b) => score(b) - score(a))
                .map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
            </select>
          </label>
          {extra && (
            <label>
              <input type="checkbox" checked={warm} onChange={() => mark(!warm)} />
              {l('Warm-up', 'Calentamiento')}
            </label>
          )}
          <Fields a={a} set={edit} unit={d.units.weight} />
          {m?.plates?.length && left != null && x?.exercise === a.exercise ? (
            <details>
              <summary>
                {l('Plates', 'Discos')} · {fmt(m.base)} {d.units.weight}
              </summary>
              {plates(m, left, side ? (a.right ?? left) : left, previous[ex.id]).map(([k, [u, v]]) => (
                <button
                  className="btn"
                  key={k}
                  onClick={() => {
                    setPrevious({ ...previous, [ex.id]: [...u, ...v] })
                    const [b, c] = k.split(':').map(Number)
                    edit({
                      ...a,
                      weight: side ? b : b + c + (ex.loading === 'total' ? (m.base ?? 0) : 0),
                      right: side ? c : null,
                    })
                  }}
                >
                  {u.join(' | ')} ━ {v.join(' | ')} · {k}
                </button>
              ))}
            </details>
          ) : null}
          <div className="hstack align-items-end">
            <button className="btn btn-primary" onClick={() => record()}>
              {l('Confirm set', 'Confirmar serie')}
            </button>
            <button className="btn" onClick={() => (extra ? select() : record(true))}>
              {l('Skip', 'Omitir')}
            </button>
          </div>
        </>
      )}
      {!ex && (
        <p className="form-hint">
          {choices.length
            ? l('Choose an exercise below to log a set.', 'Elige un ejercicio para registrar una serie.')
            : l(
                'Add an exercise in the library below to log your first set.',
                'Añade un ejercicio en la biblioteca de abajo para registrar tu primera serie.',
              )}
        </p>
      )}
      <select
        aria-label={l('Add set', 'Añadir serie')}
        value=""
        onChange={(e) => choose(e.target.value, true)}
      >
        <option value="">+ {l('Add set', 'Añadir serie')}</option>
        {choices.map((e) => (
          <option key={e.id} value={e.id}>
            {e.name}
          </option>
        ))}
      </select>
      <details>
        <summary>{l('Finish early', 'Terminar antes')}</summary>
        <label>
          {l('Reason', 'Motivo')}
          <input
            placeholder={l('Ran out of time', 'Falta de tiempo')}
            value={reason}
            onChange={(e) => why(e.target.value)}
          />
        </label>
        <label>
          {l('Reschedule remaining', 'Reprogramar pendientes')}
          <input type="date" min={d.today} value={date} onChange={(e) => move(e.target.value)} />
        </label>
      </details>
      <button className="btn" disabled={!!pending.length} onClick={finish}>
        {l('Finish', 'Finalizar')}
      </button>
    </section>
  )
}

export function Starts({ d, save }: Props) {
  const [day, date] = useState(d.today),
    [gym, selectGym] = useState(''),
    [template, pick] = useState('')
  return (
    <div className="card vstack strength-start">
      <h2>{l('Start a workout', 'Iniciar sesión de fuerza')}</h2>
      <p className="form-hint">
        {l(
          'Start empty to add sets as you go, or choose a saved template. Pick an earlier date to log a past workout.',
          'Empieza en blanco para añadir series sobre la marcha o elige una plantilla guardada. Selecciona una fecha anterior para registrar otra sesión.',
        )}
      </p>
      <div className="form-row">
        <label>
          {l('Training date', 'Fecha de entrenamiento')}
          <input type="date" max={d.today} value={day} onChange={(e) => date(e.target.value)} />
        </label>
        {Object.keys(d.gyms).length > 0 && (
          <label>
            {l('Gym', 'Gimnasio')}
            <select value={gym} onChange={(e) => selectGym(e.target.value)}>
              <option value="">{l('Default gym', 'Gimnasio predeterminado')}</option>
              {Object.values(d.gyms).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {l('Workout', 'Sesión')}
          <select value={template} onChange={(e) => pick(e.target.value)}>
            <option value="">{l('Empty workout', 'Sesión vacía')}</option>
            {Object.values(d.templates)
              .filter((t) => !d.archived[t.id])
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </select>
        </label>
      </div>
      <button
        disabled={!day || day > d.today}
        className="btn btn-primary"
        onClick={() =>
          save('start', {
            id: uid(),
            at: Date.now(),
            template,
            gym,
            name: l('Strength', 'Fuerza'),
            date: day,
            performed: day,
          })
        }
      >
        {day < d.today ? l('Log workout', 'Registrar sesión') : l('Start workout', 'Empezar a entrenar')}
      </button>
    </div>
  )
}

function Repeat({ d, save, s }: Props & { s: Session }) {
  const [mode, choose] = useState('current')
  const [preview, show] = useState<Session>()
  const [error, fail] = useState('')
  async function prepare() {
    fail('')
    try {
      const { affected } = await api.post<{ affected: Session[] }>(endpoint, {
        action: 'start',
        payload: { id: uid(), source: s.id, mode, at: Date.now() },
        revision: d.revision,
        contract_revision: d.contract_revision,
      })
      show(affected[0])
    } catch (e) {
      fail(String(e))
    }
  }
  return (
    <details>
      <summary>{l('Repeat session', 'Repetir sesión')}</summary>
      <label>
        {l('Use for this workout', 'Usar en esta sesión')}
        <select value={mode} disabled={!!preview} onChange={(e) => choose(e.target.value)}>
          <option value="current">{l('Current weights', 'Pesos actuales')}</option>
          <option value="original">{l('Original targets', 'Objetivos originales')}</option>
          <option value="actual">{l('Actual sets', 'Series realizadas')}</option>
        </select>
      </label>
      {error && <p role="alert">{error}</p>}
      {!preview ? (
        <button className="btn" onClick={prepare}>
          {l('Preview', 'Vista previa')}
        </button>
      ) : (
        <form
          className="vstack"
          onSubmit={(e) => {
            e.preventDefault()
            const fields = new FormData(e.currentTarget)
            const edits = Object.fromEntries(
              preview.steps.map((x) => [
                x.id,
                Object.fromEntries(
                  ['target', 'right_target', 'weight', 'right', 'rest'].flatMap((k) => {
                    const value = fields.get(`${x.id}:${k}`)
                    return value ? [[k, k.includes('target') ? value : Number(value)]] : []
                  }),
                ),
              ]),
            )
            save('start', { id: preview.id, source: s.id, mode, at: Date.now(), edits })
          }}
        >
          <p className="form-hint">{targetHelp}</p>
          {preview.steps.map((x) => (
            <fieldset className="form-row" key={x.id}>
              <legend>
                {x.name} · {loading[x.details.loading]}
              </legend>
              {(['target', 'right_target', 'weight', 'right', 'rest'] as const).map((k, i) =>
                !x.details.independent && k.startsWith('right') ? null : (
                  <label key={k}>
                    {
                      [
                        l('Target', 'Objetivo'),
                        l('Right target', 'Objetivo derecho'),
                        d.units.weight,
                        l('Right', 'Derecha') + ' ' + d.units.weight,
                        l('Rest (s)', 'Descanso (s)'),
                      ][i]
                    }
                    <input
                      name={`${x.id}:${k}`}
                      pattern={i < 2 ? targetPattern : undefined}
                      type={i < 2 ? 'text' : 'number'}
                      min="0"
                      step="any"
                      placeholder={String(x[k] ?? '—')}
                    />
                  </label>
                ),
              )}
            </fieldset>
          ))}
          <button className="btn btn-primary">{l('Start', 'Empezar')}</button>
          <button type="button" className="btn" onClick={() => show(undefined)}>
            {l('Cancel', 'Cancelar')}
          </button>
        </form>
      )}
    </details>
  )
}

export function History({ d, save }: { d: Library; save?: Save }) {
  const [correction, change] = useState<{ id: string; step: string; a: Actual }>()
  return (
    <section className="card vstack">
      <h2>{l('Strength history', 'Historial de fuerza')}</h2>
      {!finished(d).length && (
        <p className="form-hint">
          {l(
            'Finish a workout to review or repeat it here.',
            'Termina una sesión para revisarla o repetirla aquí.',
          )}
        </p>
      )}
      {finished(d).map((s) => (
        <details key={s.id}>
          <summary>
            {s.performed} · {s.name} · {s.status}
          </summary>
          {s.work.map((x) => {
            const a = s.actual[x.id],
              plan = s.steps.find((y) => y.id === x.id)
            return (
              <div key={x.id}>
                {plan && `${plan.name} ${plan.target} × ${fmt(plan.weight)} → `}
                {x.name} {a ? result(a) : '—'} {d.units.weight} · {loading[x.details.loading]}
                {save &&
                  a &&
                  !a.skip &&
                  !x.warmup &&
                  a.weight != null &&
                  !d.exercises[x.exercise]?.generic &&
                  x.context &&
                  (!x.details.specific || x.machine.id) && (
                    <button
                      className="btn"
                      onClick={() => {
                        const ex = d.exercises[x.exercise]
                        if (
                          confirm(
                            `${x.name} · ${result(a)} ${d.units.weight} · ${x.machine.name || l('Shared', 'Compartido')}\n${l('Use this working weight?', '¿Usar este peso de trabajo?')}`,
                          )
                        )
                          save('exercise', {
                            ...ex,
                            loads: { ...ex.loads, [x.context]: { weight: a.weight, right: a.right } },
                          })
                      }}
                    >
                      {l('Review weight', 'Revisar peso')}
                    </button>
                  )}
                {save && (
                  <button
                    className="btn"
                    onClick={() =>
                      change({
                        id: s.id,
                        step: x.id,
                        a: { ...a, exercise: x.exercise, skip: false, source: undefined },
                      })
                    }
                  >
                    ✎
                  </button>
                )}
                {save && correction?.id === s.id && correction.step === x.id && (
                  <>
                    <Fields
                      a={correction.a}
                      set={(a) => change({ ...correction, a })}
                      unit={d.units.weight}
                    />
                    <button
                      className="btn"
                      onClick={async () => {
                        if (
                          await save('record', {
                            id: s.id,
                            events: [
                              { token: uid(), step: x.id, actual: { ...correction.a, at: Date.now() } },
                            ],
                          })
                        )
                          change(undefined)
                      }}
                    >
                      {l('Correct', 'Corregir')}
                    </button>
                  </>
                )}
              </div>
            )
          })}
          {save && (
            <>
              <Repeat d={d} save={save} s={s} />
              <button
                className="btn"
                onClick={() => save('save_template', { id: s.id, template: uid(), name: s.name })}
              >
                {l('Save template', 'Guardar plantilla')}
              </button>
              {!s.template && (
                <select
                  aria-label={l('Link to scheduled session', 'Vincular a sesión programada')}
                  value=""
                  onChange={(e) => save('link', { id: s.id, destination: e.target.value })}
                >
                  <option value="">{l('Link to', 'Vincular a')}</option>
                  {Object.values(d.sessions)
                    .filter((o) => o.status === 'planned')
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.date} · {o.name}
                      </option>
                    ))}
                </select>
              )}
            </>
          )}
        </details>
      ))}
    </section>
  )
}

export function StrengthSummary({ today }: { today?: string }) {
  const { data } = useApi<Library>(endpoint)
  if (!data) return null
  const active = Object.values(data.sessions).find(
    (s) => s.status === 'live' || (s.date === today && s.status === 'planned'),
  )
  return today ? (
    <a className="btn" href={tabHash('strength') + (active ? '/' + active.id : '')}>
      {active?.status === 'live' ? l('Resume', 'Reanudar') : l('Start', 'Iniciar')} ·{' '}
      {active?.name ?? l('Strength', 'Fuerza')}
    </a>
  ) : (
    <History d={data} />
  )
}
