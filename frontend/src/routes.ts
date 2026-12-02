import { getLang, type Lang } from './i18n'

// The hash in the address bar follows the UI language, while the app keeps stable, language-neutral
// tab ids internally. Old links in any supported language keep working: every slug is an alias.
export type Tab = 'today' | 'plan' | 'activities' | 'races' | 'progress' | 'coach' | 'settings'

const TAB_SLUGS: Record<Tab, Record<Lang, string>> = {
  today: { en: 'today', es: 'hoy' },
  plan: { en: 'plan', es: 'plan' },
  activities: { en: 'activities', es: 'actividades' },
  races: { en: 'races', es: 'carreras' },
  progress: { en: 'progress', es: 'progreso' },
  coach: { en: 'coach', es: 'coach' },
  settings: { en: 'settings', es: 'ajustes' },
}

const STRATEGY: Record<Lang, string> = { en: 'strategy', es: 'estrategia' }
const INVITE: Record<Lang, string> = { en: 'invitation', es: 'invitacion' }
const RESET: Record<Lang, string> = { en: 'reset', es: 'restablecer' }

const pick = (m: Record<Lang, string>) => m[getLang()] ?? m.en

const ALIASES: Record<string, Tab> = {}
for (const tab of Object.keys(TAB_SLUGS) as Tab[]) {
  for (const lang of Object.keys(TAB_SLUGS[tab]) as Lang[]) ALIASES[TAB_SLUGS[tab][lang]] = tab
}

const parts = (hash: string) => hash.replace(/^#/, '').split('/')

export const tabSlug = (tab: Tab) => pick(TAB_SLUGS[tab])
export const tabHash = (tab: Tab) => `#${tabSlug(tab)}`
export const tabFromHash = (hash = window.location.hash): Tab | null => ALIASES[parts(hash)[0]] ?? null

export const raceStrategyHash = (id: number) => `#${pick(TAB_SLUGS.races)}/${pick(STRATEGY)}/${id}`
export const raceStrategyId = (hash = window.location.hash): number | null => {
  const p = parts(hash)
  if (ALIASES[p[0]] !== 'races' || (p[1] !== STRATEGY.en && p[1] !== STRATEGY.es)) return null
  const id = Number(p[2])
  return Number.isInteger(id) && id > 0 ? id : null
}

const codeFromHash = (names: Record<Lang, string>, hash: string) => {
  const m = hash.replace(/^#/, '').match(new RegExp(`^(?:${names.en}|${names.es})=([\\w-]+)$`))
  return m ? m[1] : null
}
export const inviteCode = (hash = window.location.hash) => codeFromHash(INVITE, hash)
export const resetCode = (hash = window.location.hash) => codeFromHash(RESET, hash)
export const inviteHash = (code: string) => `#${pick(INVITE)}=${code}`
export const resetHash = (code: string) => `#${pick(RESET)}=${code}`

/** Rewrite a link opened in another language to the current one, so the address bar always matches the UI. */
export function localizeHash(): void {
  const raw = window.location.hash.replace(/^#/, '')
  if (!raw) return
  const invite = inviteCode()
  if (invite) return replace(inviteHash(invite))
  const reset = resetCode()
  if (reset) return replace(resetHash(reset))
  const tab = ALIASES[parts(raw)[0]]
  if (!tab) return
  const p = parts(raw)
  let path = tabSlug(tab)
  if (tab === 'races' && (p[1] === STRATEGY.en || p[1] === STRATEGY.es) && p[2]) path += `/${pick(STRATEGY)}/${p[2]}`
  replace(`#${path}`)
}

function replace(hash: string) {
  if (hash !== window.location.hash) history.replaceState(null, '', hash)
}
