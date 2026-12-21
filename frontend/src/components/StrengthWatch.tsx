import { useState } from 'react'
import { api } from '../api'
import { endpoint, l, fmt, type Library, type Save } from '../strength'

export type WatchData = {
  verified: boolean
  watch: {
    ids: string[]
    state: string
    previous: boolean
    pending: string[][]
    blocks: string[]
    differences: Record<string, string[]>
  }[]
  inbox: Record<
    string,
    {
      date: string
      links: Record<string, string[]>
      sets: { index: string; label: string; reps: number | null; weight: number | null; unit: string }[]
    }
  >
}

export function StrengthWatch({
  d,
  save,
  refresh,
}: {
  d: Library
  save: Save
  refresh: (d: Library) => void
}) {
  const [start, from] = useState(''),
    [end, to] = useState(d.today),
    [error, warn] = useState(''),
    [busy, wait] = useState(false)
  const [destination, choose] = useState(''),
    [exercise, pick] = useState(''),
    [step, assign] = useState('')
  const sessions = Object.values(d.sessions)
  async function request(path: string) {
    wait(true)
    warn('')
    try {
      refresh(await api.post<Library>(endpoint + path, {}))
    } catch (e) {
      warn(String(e))
    } finally {
      wait(false)
    }
  }
  return (
    <div className="vstack">
      <section className="card vstack">
        <h2>{l('Garmin workout preview', 'Vista previa de sesiones en Garmin')}</h2>
        {!d.verified && (
          <p>
            {l(
              'Delivery disabled pending Forerunner 970 verification.',
              'Envío desactivado hasta verificar el Forerunner 970.',
            )}
          </p>
        )}
        {d.verified && (
          <button className="btn" disabled={busy} onClick={() => request('/send')}>
            {l('Send eligible sessions', 'Enviar sesiones compatibles')}
          </button>
        )}
        {d.watch.map((b) => {
          const s = d.sessions[b.ids[0]]
          return (
            <details key={s.id}>
              <summary>
                {s.date} · {b.ids.map((id) => d.sessions[id].name).join(' + ')} ·{' '}
                {
                  (
                    {
                      sent: l('Sent', 'Enviado'),
                      pending: l('Pending', 'Pendiente'),
                      failed: l('Failed · retry', 'Error · reintentar'),
                      review: l('Review', 'Revisar'),
                      uploading: l('Check Garmin before retrying', 'Comprueba Garmin antes de reintentar'),
                    } as Record<string, string>
                  )[b.state]
                }
              </summary>
              {b.previous && (
                <p>{l('An older revision is still on Garmin.', 'Garmin conserva una versión anterior.')}</p>
              )}
              {d.verified && b.pending.length > 0 && !b.blocks.length && (
                <button className="btn" onClick={() => save('watch', { ids: b.ids, approve: true })}>
                  {l('Accept these differences', 'Aceptar estas diferencias')}
                </button>
              )}
              {b.ids.flatMap((id) =>
                d.sessions[id].steps.map((x) => (
                  <p key={id + x.id}>
                    {x.name} · {x.target} × {fmt(x.weight)} {d.units.weight} · {x.rest}s
                  </p>
                )),
              )}
              <p>{[...b.blocks, ...Object.values(b.differences).flat()].join(' · ')}</p>
              <button className="btn" onClick={() => save('watch', { ids: b.ids, exclude: true })}>
                {l('Exclude', 'Excluir')}
              </button>
              {b.ids.length > 1 ? (
                <button className="btn" onClick={() => save('watch', { ids: [s.id] })}>
                  {l('Separate', 'Separar')}
                </button>
              ) : (
                <select
                  aria-label={l('Combine with', 'Combinar con')}
                  value=""
                  onChange={(e) =>
                    save('watch', {
                      ids: [s.id, e.target.value],
                      remember: confirm(l('Remember pairing?', '¿Recordar combinación?')),
                    })
                  }
                >
                  <option value="">{l('Combine with', 'Combinar con')}</option>
                  {sessions
                    .filter((x) => x.id !== s.id && x.date === s.date && x.status === 'planned')
                    .map((x) => (
                      <option value={x.id} key={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              )}
            </details>
          )
        })}
        {sessions
          .filter((s) => 'excluded' in s && s.excluded)
          .map((s) => (
            <button key={s.id} className="btn" onClick={() => save('watch', { ids: [s.id] })}>
              {l('Include', 'Incluir')} · {s.name} {s.date}
            </button>
          ))}
      </section>
      <section className="card vstack">
        <h2>{l('Import Garmin history', 'Importar historial de Garmin')}</h2>
        <p className="form-hint">
          {l(
            'Fetch workouts to review each set before adding it to your history.',
            'Obtén sesiones y revisa cada serie antes de añadirla al historial.',
          )}
        </p>
        <div className="form-row">
          <label>
            {l('From (blank: all history)', 'Desde (vacío: todo)')}
            <input type="date" value={start} max={end} onChange={(e) => from(e.target.value)} />
          </label>
          <label>
            {l('Through', 'Hasta')}
            <input type="date" value={end} max={d.today} onChange={(e) => to(e.target.value)} />
          </label>
        </div>
        <button
          className="btn"
          disabled={busy || (!!start && !end)}
          onClick={() => request('/history' + (start ? `?start=${start}&end=${end}` : ''))}
        >
          {l('Fetch for review', 'Obtener para revisar')}
        </button>
        {error}
        {Object.entries(d.inbox).map(([id, r]) => (
          <details key={id}>
            <summary>
              {r.date} · {Object.keys(r.links).length}/{r.sets.length}
            </summary>
            <div className="form-row">
              <label>
                {l('Link to session', 'Vincular a sesión')}
                <select
                  value={destination}
                  onChange={(e) => {
                    choose(e.target.value)
                    assign('')
                  }}
                >
                  <option value="">{l('Separate activity', 'Actividad independiente')}</option>
                  {sessions
                    .filter(
                      (s) =>
                        (s.performed || s.date) === r.date && ['planned', 'done', 'early'].includes(s.status),
                    )
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                {l('Exercise', 'Ejercicio')}
                <select value={exercise} onChange={(e) => pick(e.target.value)}>
                  <option value="">
                    {l('Unresolved / use linked set', 'Sin resolver / usar serie vinculada')}
                  </option>
                  {Object.values(d.exercises)
                    .filter((x) => !d.archived[x.id])
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              </label>
              {destination && (
                <label>
                  {l('Set', 'Serie')}
                  <select value={step} onChange={(e) => assign(e.target.value)}>
                    <option value="">+ {l('Extra set', 'Serie extra')}</option>
                    {d.sessions[destination]?.steps.map((x, i) => (
                      <option key={x.id} value={x.id}>
                        {i + 1} · {x.name} · {fmt(d.sessions[destination].actual?.[x.id]?.weight)}{' '}
                        {d.units.weight}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {r.sets.map((x) => (
              <p key={x.index}>
                {r.links[x.index] ? '✓ ' : ''}
                {x.label} · {x.reps ?? '—'} × {fmt(x.weight)} {d.units.weight} ({x.unit}){' '}
                {['manual', 'garmin'].map((v, i) => (
                  <button
                    key={v}
                    className="btn"
                    onClick={() =>
                      save('review', {
                        id,
                        destination,
                        links: [{ index: x.index, step, exercise, prefer_device: !!i }],
                      })
                    }
                  >
                    {i ? 'Garmin' : l('Prefer manual', 'Preferir manual')}
                  </button>
                ))}
              </p>
            ))}
            {!step && (
              <button
                className="btn"
                onClick={() =>
                  save('review', {
                    id,
                    destination,
                    links: r.sets.filter((x) => !r.links[x.index]).map((x) => ({ index: x.index, exercise })),
                  })
                }
              >
                {l('Add remaining sets', 'Añadir series restantes')}
              </button>
            )}
          </details>
        ))}
      </section>
    </div>
  )
}
