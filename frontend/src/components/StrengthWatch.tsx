import { t } from '../i18n'
import { useState } from 'react'
import { Button, Field, Inline, Stack } from '../design'
import { tabHash } from '../routes'
import { api, useApi, fmtDate } from '../api'
import { endpoint, fmt, send, type Session, type Library, type Save } from '../strength'

export type WatchData = {
  verified: boolean
  watch: {
    revision: string
    eligible: boolean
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

type Props = { d: Library; save: Save }

const reasons: Record<string, string> = {
  mapping: t('strength.watchMapping'),
  'load convention': t('strength.watchLoad'),
  'unknown weight': t('strength.watchWeight'),
  equipment: t('strength.watchEquipment'),
  target: t('strength.watchTarget'),
  'warmup-note': t('strength.watchWarmup'),
  'rir-note': t('strength.watchRir'),
  'rpe-note': t('strength.watchRpe'),
}

export function SessionWatch({
  d,
  session,
  save,
  refresh,
}: Props & { session: Session; refresh: (d: Library) => void }) {
  const [error, warn] = useState('')
  const [busy, wait] = useState(false)
  const b = d.watch.find((batch) => batch.ids.includes(session.id))
  const settings = <a href={`${tabHash('settings')}/devices`}>{t('strength.deliverySettings')}</a>
  if (!b) return session.excluded ? settings : null
  async function deliver(revision: string) {
    wait(true)
    warn('')
    try {
      refresh(await api.post<Library>(`${endpoint}/send?revision=${encodeURIComponent(revision)}`, {}))
    } catch (e) {
      warn(String(e))
    } finally {
      wait(false)
    }
  }
  return (
    <details>
      <summary>
        {t('strength.garminWorkoutPreview')}
        {d.verified && (
          <>
            {' '}
            ·{' '}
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
          </>
        )}
      </summary>
      <Stack className="pt-2 gap-2">
        {!d.verified && <p className="form-hint">{t('strength.deliveryDisabledPendingForerunner970')}</p>}
        {b.ids.length > 1 && <strong>{b.ids.map((id) => d.sessions[id].name).join(' + ')}</strong>}
        {b.previous && <p>{t('strength.garminOutdated')}</p>}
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
        <p>
          {[...new Set([...b.blocks, ...Object.values(b.differences).flat()])]
            .map((code) => reasons[code] ?? code)
            .join(' · ')}
        </p>

        {d.verified && b.eligible && ['pending', 'failed'].includes(b.state) && (
          <Button disabled={busy} onClick={() => deliver(b.revision)}>
            {t('common.sendWatch')}
          </Button>
        )}
        {error && <p role="alert">{error}</p>}
        {settings}
      </Stack>
    </details>
  )
}

export function GarminStrengthSettings() {
  const [opened, setOpened] = useState(false)
  const { data: d, setData, error } = useApi<Library>(opened ? endpoint : null)
  const [start, from] = useState('')
  const [end, to] = useState<string | null>(null)
  const [message, warn] = useState('')
  const [busy, wait] = useState(false)
  const [imported, setImported] = useState(false)
  async function update(payload?: object) {
    if (!d || busy) return
    wait(true)
    warn('')
    try {
      if (payload) {
        const next = await send(d, 'watch', payload)
        if (next) setData(next)
      } else {
        setImported(false)
        const range = start ? `?start=${start}&end=${end ?? d.today}` : ''
        setData(await api.post<Library>(endpoint + '/history' + range, {}))
        setImported(true)
      }
    } catch (e) {
      warn(String(e))
    } finally {
      wait(false)
    }
  }
  const sessions = Object.values(d?.sessions ?? {})
  const singles = new Set(d?.watch.filter((b) => b.ids.length === 1).map((b) => b.ids[0]))
  const excluded = sessions.filter((s) => s.status === 'planned' && s.excluded && s.date >= (d?.today ?? ''))
  return (
    <details
      className="details-plain mt-3"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true)
      }}
    >
      <summary>{t('common.strength')}</summary>
      {error && <p role="alert">{error}</p>}
      {!d && !error && t('common.loading')}
      {d && (
        <fieldset className="vstack gap-3 mt-3" disabled={busy}>
          <Stack className="gap-2">
            <strong>{t('strength.deliverySettings')}</strong>
            <p className="form-hint">{t('strength.deliveryHelp')}</p>
            {!d.verified && <p className="form-hint">{t('strength.deliveryDisabledPendingForerunner970')}</p>}
            {d.watch.map((b) => {
              const s = d.sessions[b.ids[0]]
              return (
                <Inline key={s.id}>
                  <span className="grow">
                    {fmtDate(s.date)} · {b.ids.map((id) => d.sessions[id].name).join(' + ')}
                  </span>
                  <button className="btn" onClick={() => update({ ids: b.ids, exclude: true })}>
                    {t('strength.exclude')}
                  </button>
                  {b.ids.length > 1 ? (
                    <button className="btn" onClick={() => update({ ids: [s.id] })}>
                      {t('strength.separate')}
                    </button>
                  ) : (
                    sessions.some((x) => x.date === s.date && singles.has(x.id) && x.id !== s.id) && (
                      <select
                        aria-label={t('strength.combineWith')}
                        value=""
                        onChange={(e) =>
                          update({
                            ids: [s.id, e.target.value],
                            remember:
                              !!s.template &&
                              !!d.sessions[e.target.value].template &&
                              s.template !== d.sessions[e.target.value].template &&
                              confirm(t('strength.rememberPairing')),
                          })
                        }
                      >
                        <option value="">{t('strength.combineWith')}</option>
                        {sessions
                          .filter((x) => x.date === s.date && singles.has(x.id) && x.id !== s.id)
                          .map((x) => (
                            <option value={x.id} key={x.id}>
                              {x.name}
                            </option>
                          ))}
                      </select>
                    )
                  )}
                </Inline>
              )
            })}
            {excluded.map((s) => (
              <Inline key={s.id}>
                <span className="grow">
                  {fmtDate(s.date)} · {s.name}
                </span>
                <Button size="sm" onClick={() => update({ ids: [s.id] })}>
                  {t('strength.include')}
                </Button>
              </Inline>
            ))}
          </Stack>
          <form
            className="vstack gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              update()
            }}
          >
            <strong>{t('strength.importGarminHistory')}</strong>
            <p className="form-hint">{t('strength.importHelp')}</p>
            <div className="form-row">
              <Field>
                {t('strength.fromBlankAllHistory')}
                <input type="date" value={start} max={d.today} onChange={(e) => from(e.target.value)} />
              </Field>
              <Field>
                {t('strength.through')}
                <input
                  type="date"
                  disabled={!start}
                  required
                  value={end ?? d.today}
                  max={d.today}
                  onChange={(e) => to(e.target.value)}
                />
              </Field>
            </div>

            <Button type="submit" disabled={!!start && (!(end ?? d.today) || start > (end ?? d.today))}>
              {busy ? t('common.loading') : t('strength.fetchForReview')}
            </Button>
            {imported && (
              <p role="status">
                {Object.keys(d.inbox).length ? (
                  <a href={`${tabHash('strength')}/history`}>{t('strength.reviewImports')}</a>
                ) : (
                  t('strength.noImports')
                )}
              </p>
            )}
          </form>
          {message && <p role="alert">{message}</p>}
        </fieldset>
      )}
    </details>
  )
}

export function GarminReview({ d, save }: Props) {
  if (!Object.keys(d.inbox).length) return null
  return (
    <section className="card vstack">
      <h2>{t('strength.reviewImports')}</h2>
      {Object.entries(d.inbox).map(([id, r]) => (
        <ImportedWorkout key={id} id={id} r={r} d={d} save={save} />
      ))}
    </section>
  )
}

function ImportedWorkout({ id, r, d, save }: Props & { id: string; r: WatchData['inbox'][string] }) {
  const [destination, choose] = useState(''),
    [exercise, pick] = useState(''),
    [step, assign] = useState('')
  const sessions = Object.values(d.sessions)

  return (
    <details>
      {' '}
      <summary>
        {fmtDate(r.date)} · {Object.keys(r.links).length}/{r.sets.length}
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
                (s) => (s.performed || s.date) === r.date && ['planned', 'done', 'early'].includes(s.status),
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
            <option value="">{t('strength.unresolvedUseLinkedSet')}</option>
            {Object.values(d.exercises).map((x) => (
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
                  {i + 1} · {x.name} · {fmt(d.sessions[destination].actual?.[x.id]?.weight)} {d.units.weight}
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
  )
}
