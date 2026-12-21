import { api } from './api'
import { getLang } from './i18n'

export const l = (en: string, es: string) => (getLang() === 'es' ? es : en)
export const uid = () => crypto.randomUUID()
export const targetPattern = String.raw`(?:[1-9]\d*(?:\+|s|-[1-9]\d*)?|AMRAP|\?)`
export const targetHelp = l(
  'Target: 8 reps (8), a range (8-10), at least 8 (8+), time (30s), as many reps as possible (AMRAP) or unknown (?).',
  'Objetivo: 8 repeticiones (8), un intervalo (8-10), al menos 8 (8+), tiempo (30s), todas las posibles (AMRAP) o sin definir (?).',
)
export type Config = Partial<
  Record<
    'increment' | 'ceiling' | 'amount' | 'limit' | 'successes' | 'review' | 'deload' | 'reduction' | 'amrap',
    number | null
  >
> & { both?: boolean }
export type Named = { id: string; name: string; progression?: Config; generic?: boolean }
export type Load = { weight?: number | null; right?: number | null; band?: string }
export type Machine = Named & {
  kind: string
  base?: number
  increment?: number
  maximum?: number
  plates: { weight: number; count: number }[]
}
export type Gym = Named & { default: boolean; equipment: Machine[] }
export type Exercise = Named & {
  mapping: string
  instructions: string
  pattern: string
  muscles: string
  equipment: string
  substitutes: string[]
  loading: string
  movement: string
  independent: boolean
  per_side: boolean
  specific: boolean
  loads: Record<string, Load>
  strategy: string
  warmups?: { percent: number; reps: number; rest: number }[]
  mode?: string
  heaviest?: boolean
}
export type Target = {
  id: string
  target: string
  right_target?: string
  warmup?: boolean
  rest: number
  loads: Record<string, Load>
  rir?: number | null
  rpe?: number | null
}
export type Slot = {
  id: string
  exercise: string
  machine: string
  sets: Target[]
  instruction: string
  strategy: string
  progression?: Config | null
}
export type Group = { id: string; kind: string; slots: Slot[]; rounds: number; between: number; rest: number }
export type Template = Named & { groups: Group[] }
export type Rule = {
  id: string
  anchor: string
  end?: string | null
  days: number[]
  every: number
  template: string
  gym: string
  paused: boolean
}
export type Goal = {
  kind: string
  description: string
  exercise: string
  weight?: number | null
  reps?: number | null
  seconds?: number | null
}
export type Plan = Named & { schedules: Rule[]; paused: boolean; restart?: string | null; goals?: Goal[] }
export type Step = Omit<Target, 'loads'> &
  Load & {
    slot: string
    generated?: boolean
    optional?: boolean
    exercise: string
    name: string
    context: string
    machine: Machine
    details: Exercise
    alternatives: Load[]
    instruction: string
    nominal?: number
    added?: number
  }
export type Actual = Load & {
  exercise: string
  reps?: number | null
  right_reps?: number | null
  seconds?: number | null
  rir?: number | null
  rpe?: number | null
  failed?: boolean
  limited?: boolean
  skip?: boolean
  notes?: string
  at?: number
  rest?: number
  source?: string
}
export type Session = Named & {
  date: string
  status: string
  template: string
  plan: string
  rule: string
  steps: Step[]
  gym: string
  overrides: Record<string, Partial<Target> & { omit?: boolean }>
  work: Step[]
  actual: Record<string, Actual>
  started: number
  ended: number
  performed: string
  events: string[]
}
export type Library = import('./components/StrengthProgress').ProgressData &
  import('./components/StrengthWatch').WatchData & {
    owner: number
    today: string
    units: { weight: string }
    contract_revision: string
    revision: number
    catalog: Record<string, string>
    exercises: Record<string, Exercise>
    gyms: Record<string, Gym>
    sessions: Record<string, Session>
    plans: Record<string, Plan>
    templates: Record<string, Template>
    archived: Record<string, boolean>
    starters: Record<string, string>
    covered: string[]
  }
export type Save = (action: string, payload: object) => Promise<boolean>
export const endpoint = '/api/strength'
export async function send(d: Library, action: string, payload: object, confirmChanges = true) {
  const body = { action, payload, revision: d.revision, contract_revision: d.contract_revision }
  const { approval, affected } = await api.post<{ approval: string; affected: Session[] }>(endpoint, body)
  if (
    confirmChanges &&
    affected.length &&
    !confirm(
      l('Apply changes?', '¿Aplicar cambios?') +
        '\n' +
        affected
          .map(
            (s) =>
              `${s.date} · ${s.name} · ${s.status} ${'overlap' in s ? l('Overlapping exercises', 'Ejercicios repetidos') : ''} · ${[...new Set(s.steps?.map((x) => `${x.name} ${x.target} × ${fmt(x.weight)} ${d.units.weight}`))].join(', ')}`,
          )
          .join('\n'),
    )
  )
    return null
  return api.post<Library>(endpoint, { ...body, approval })
}
export const loading: Record<string, string> = {
  total: l('Total incl. bar', 'Total con barra'),
  each: l('Per hand', 'Por mano'),
  stack: l('Stack', 'Pila'),
  plates: l('All plates', 'Discos totales'),
  side: l('Plates per side', 'Discos por lado'),
  additional: l('Added weight', 'Lastre'),
  assistance: l('Assistance', 'Asistencia'),
  none: l('Unloaded', 'Sin carga'),
  band: l('Band', 'Banda'),
}
export const strategies = {
  off: l('Off', 'Desactivada'),
  weight: l('Weight', 'Peso'),
  reps: l('Reps', 'Repeticiones'),
  sets: l('Sets', 'Series'),
  duration: l('Time', 'Tiempo'),
  assistance: l('Reduce assistance', 'Reducir asistencia'),
  double: l('Double', 'Doble'),
}
export const names = (items: Named[]) => Object.fromEntries(items.map((x) => [x.id, x.name]))
export const fmt = (n?: number | null) => (n == null ? '—' : Number(n.toFixed(3)))
