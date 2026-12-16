import type { Plan } from './api'

/** The athlete's preferences from the active plan, to pre-fill a new one. */
export function planPrefs(plan: Plan | null | undefined, today: string): Record<string, unknown> | undefined {
  if (!plan) return undefined
  const base = {
    goal: plan.goal, ...(plan.level ? { level: plan.level } : {}), goal_time: plan.goal_time ?? '',
    race_date: plan.race_date && plan.race_date > today ? plan.race_date : '',  // a past race is not a target any more
  }
  if (!plan.run_days) return base
  return {
    ...base, run_days: plan.run_days, long_run_day: plan.long_run_day ?? 6, max_weekly_km: plan.max_weekly_km ?? '',
    include_strength: !!plan.strength_days?.length, strength_days: plan.strength_days ?? [], hills: plan.hills ?? true,
  }
}
