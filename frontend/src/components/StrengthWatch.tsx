import { t } from '../i18n'
import { useState } from 'react'
import { api } from '../api'
import { endpoint, fmt, type Library, type Save } from '../strength'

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
        <h2>{t('strength.garminWorkoutPreview')}</h2>
        {!d.verified && (
          <p>
            {t('strength.deliveryDisabledPendingForerunner970')}
          </p>
        )}
        {d.verified && (
          <button className="btn" disabled={busy} onClick={() => request('/send')}>
            {t('strength.sendEligibleSessions')}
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
                      sent: t('strength.sent'),
                      pending: t('strength.pending'),
                      failed: t('strength.failedRetry'),
                      review: t('strength.review'),
                      uploading: t('strength.checkGarminBeforeRetrying'),
                    } as Record<string, string>
                  )[b.state]
                }
              </summary>
              {b.previous && (
                <p>{t('strength.garminOutdated')}</p>
              )}
              {d.verified && b.pending.length > 0 && !b.blocks.length && (
                <button className="btn" onClick={() => save('watch', { ids: b.ids, approve: true })}>
                  {t('strength.acceptTheseDifferences')}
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
                {t('strength.exclude')}
              </button>
              {b.ids.length > 1 ? (
                <button className="btn" onClick={() => save('watch', { ids: [s.id] })}>
                  {t('strength.separate')}
                </button>
              ) : (
                <select
                  aria-label={t('strength.combineWith')}
                  value=""
                  onChange={(e) =>
                    save('watch', {
                      ids: [s.id, e.target.value],
                      remember: confirm(t('strength.rememberPairing')),
                    })
                  }
                >
                  <option value="">{t('strength.combineWith')}</option>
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
              {t('strength.include')} · {s.name} {s.date}
            </button>
          ))}
      </section>
      <section className="card vstack">
        <h2>{t('strength.importGarminHistory')}</h2>
        <p className="form-hint">
          {t('strength.importHelp')}
        </p>
        <div className="form-row">
          <label>
            {t('strength.fromBlankAllHistory')}
            <input type="date" value={start} max={end} onChange={(e) => from(e.target.value)} />
          </label>
          <label>
            {t('strength.through')}
            <input type="date" value={end} max={d.today} onChange={(e) => to(e.target.value)} />
          </label>
        </div>
        <button
          className="btn"
          disabled={busy || (!!start && !end)}
          onClick={() => request('/history' + (start ? `?start=${start}&end=${end}` : ''))}
        >
          {t('strength.fetchForReview')}
        </button>
        {error}
        {Object.entries(d.inbox).map(([id, r]) => (
          <details key={id}>
            <summary>
              {r.date} · {Object.keys(r.links).length}/{r.sets.length}
            </summary>
            <div className="form-row">
              <label>
                {t('strength.linkToSession')}
                <select
                  value={destination}
                  onChange={(e) => {
                    choose(e.target.value)
                    assign('')
                  }}
                >
                  <option value="">{t('strength.separateActivity')}</option>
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
                {t('strength.exercise')}
                <select value={exercise} onChange={(e) => pick(e.target.value)}>
                  <option value="">
                    {t('strength.unresolvedUseLinkedSet')}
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
                  {t('strength.set')}
                  <select value={step} onChange={(e) => assign(e.target.value)}>
                    <option value="">+ {t('strength.extraSet')}</option>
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
                    {i ? 'Garmin' : t('strength.preferManual')}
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
                {t('strength.addRemainingSets')}
              </button>
            )}
          </details>
        ))}
      </section>
    </div>
  )
}
