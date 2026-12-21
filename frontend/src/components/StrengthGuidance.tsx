import { t } from '../i18n'
import { useState } from 'react'
import { fmt, type Goal, type Library, type Save } from '../strength'

type Priority = { start: string; end: string; focus: string }
type Prompt = { id: string; token: string; when: string; percent: number; reason: string; focus: string }
export type Advice = {
  priorities?: Priority[]
  prompts: Prompt[]
  readiness: { as_of?: string; status?: string; confidence?: string }
  runs: { date: string; trimp: number; duration?: number; hr?: number }[]
}

const goals: Record<string, string> = {
  running: t('strength.runningPerformance'),
  fitness: t('strength.generalFitness'),
  hypertrophy: t('strength.hypertrophy'),
  maximal: t('strength.maximalStrength'),
  endurance: t('strength.muscularEndurance'),
  maintenance: t('strength.maintenance'),
  custom: t('strength.custom'),
}
const priorities: Record<string, string> = {
  balanced: t('strength.balanced'),
  running: t('strength.running'),
  strength: t('common.strength'),
}
export function Goals({ d, items, set }: { d: Library; items: Goal[]; set: (v: Goal[]) => void }) {
  return (
    <>
      {items.map((g, i) => {
        const change = (v: Partial<Goal>) => set(items.map((x) => (x === g ? { ...x, ...v } : x)))
        return (
          <fieldset key={i} className="form-row">
            <label>
              {i ? t('strength.secondaryGoal') : t('strength.primaryGoal')}
              <select value={g.kind} onChange={(e) => change({ kind: e.target.value })}>
                {Object.entries(goals).map(([k, n]) => (
                  <option key={k} value={k}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('strength.description')}
              <input
                placeholder={t('strength.improveSquatDepth')}
                value={g.description}
                onChange={(e) => change({ description: e.target.value })}
              />
            </label>
            <label>
              {t('strength.exercise')}
              <select value={g.exercise} onChange={(e) => change({ exercise: e.target.value })}>
                <option value="">—</option>
                {Object.values(d.exercises)
                  .filter((x) => !d.archived[x.id] || x.id === g.exercise)
                  .map((x) => (
                    <option key={x.id} value={x.id} disabled={!!d.archived[x.id]}>
                      {x.name} {d.archived[x.id] && t('strength.archived')}
                    </option>
                  ))}
              </select>
            </label>
            {(['weight', 'reps', 'seconds'] as const).map((k, j) => (
              <label key={k}>
                {
                  [
                    t('strength.weight') + ' · ' + d.units.weight,
                    t('strength.reps'),
                    t('strength.durationSeconds'),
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
              aria-label={t('strength.removeGoal')}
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
          + {t('common.goal')}
        </button>
      )}
    </>
  )
}

function Recommendation({ d, item, save }: { d: Library; item: Prompt; save: Save }) {
  const [mode, choose] = useState('sets'),
    [percent, adjust] = useState(Math.min(90, item.percent))
  const reasons: Record<string, string> = {
    race: t('strength.goalRaceWithin48Hours'),
    legs: t('strength.raceWeekOmitLowerBody'),
    taper: t('strength.taperReduceWorkingSets'),
    tune: t('strength.preparationRaceReduceSets'),
    return: t('strength.returnGraduallyAfterTheRace'),
    run: t('strength.legFatigueBeforeAKey'),
    muscles: t('strength.muscleRecovery'),
    recovery: t('strength.lowReadinessReduceSets'),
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
          {d.readiness.as_of} · {t('strength.confidence')}: {d.readiness.confidence}
        </span>
      )}
      <div>
        {['accept', 'skip', 'keep'].map((k, i) => (
          <button key={k} className="btn" onClick={() => act(k)}>
            {[t('strength.accept'), t('strength.skip'), t('strength.keepOriginal')][i]}
          </button>
        ))}
      </div>
      <details>
        <summary>{t('strength.customize')}</summary>
        <div className="form-row">
          <label>
            {t('strength.reduce')}
            <select value={mode} onChange={(e) => choose(e.target.value)}>
              <option value="sets">{t('strength.sets')}</option>
              <option value="reps">{t('strength.reps')}</option>
              <option value="weight">{t('strength.resistance')}</option>
            </select>
          </label>
          <label>
            {t('strength.reduction')}
            <input type="number" min="1" max="99" value={percent} onChange={(e) => adjust(+e.target.value)} />
          </label>
          <button className="btn" onClick={() => act('custom')}>
            {t('common.apply')}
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
        <summary>{t('strength.trainingPriorities')}</summary>
        <p className="form-hint">
          {t('strength.chooseWhichTrainingTakesPriority')}
        </p>
        {ranges.map((r, i) => {
          const change = (v: Partial<Priority>) => edit(ranges.map((x) => (x === r ? { ...x, ...v } : x)))
          return (
            <div className="form-row" key={i}>
              <label>
                {t('strength.priority')}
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
                  {k === 'start' ? t('strength.from') : t('strength.through')}
                  <input
                    type="date"
                    min={k === 'end' ? r.start : undefined}
                    value={r[k]}
                    onChange={(e) => change({ [k]: e.target.value })}
                  />
                </label>
              ))}
              <button
                aria-label={t('strength.removeDateRange')}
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
          + {t('strength.dateRange')}
        </button>
        <button className="btn" onClick={() => save('priorities', { ranges })}>
          {t('common.save')}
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
