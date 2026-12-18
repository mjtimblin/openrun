import { getLang, type Lang } from './i18n'

// The hash in the address bar follows the UI language, while the app keeps stable, language-neutral
// tab ids internally. Old links in any supported language keep working: every slug is an alias.
export type Tab = 'today' | 'plan' | 'activities' | 'races' | 'progress' | 'nutrition' | 'coach' | 'settings' | 'strength'

const TAB_SLUGS: Record<Tab, Record<Lang, string>> = {
  today: { en: 'today', es: 'hoy' },
  strength: { en: 'strength', es: 'fuerza' },
  plan: { en: 'plan', es: 'plan' },
  activities: { en: 'activities', es: 'actividades' },
  races: { en: 'races', es: 'carreras' },
  progress: { en: 'progress', es: 'progreso' },
  nutrition: { en: 'nutrition', es: 'nutricion' },
  coach: { en: 'coach', es: 'coach' },
  settings: { en: 'settings', es: 'ajustes' },
}

const STRATEGY: Record<Lang, string> = { en: 'strategy', es: 'estrategia' }
const INVITE: Record<Lang, string> = { en: 'invitation', es: 'invitacion' }
const RESET: Record<Lang, string> = { en: 'reset', es: 'restablecer' }

const pick = (m: Record<Lang, string>) => m[getLang()] ?? m.en

// A Map keeps lookups to the slugs we define; a plain object would also answer keys such as
// "constructor" or "__proto__", which are not tabs and would crash localizeHash().
const ALIASES = new Map<string, Tab>()
for (const tab of Object.keys(TAB_SLUGS) as Tab[]) {
  for (const lang of Object.keys(TAB_SLUGS[tab]) as Lang[]) ALIASES.set(TAB_SLUGS[tab][lang], tab)
}

const parts = (hash: string) => hash.replace(/^#/, '').split('/')

export const tabSlug = (tab: Tab) => pick(TAB_SLUGS[tab])
export const tabHash = (tab: Tab) => `#${tabSlug(tab)}`
export const tabFromHash = (hash = window.location.hash): Tab | null => ALIASES.get(parts(hash)[0]) ?? null

export type ProgressSection = 'records' | 'pred' | 'load' | 'health'
export const progressHash = (section: ProgressSection) => `${tabHash('progress')}/${section}`
export function progressSection(hash = window.location.hash): ProgressSection | null {
  const section = parts(hash)[1]
  return tabFromHash(hash) === 'progress' && (section === 'records' || section === 'pred' || section === 'load' || section === 'health') ? section : null
}

export const raceDetailHash = (id: number) => `${tabHash('races')}/${id}`
export function raceDetailId(hash = window.location.hash): number | null {
  const raw = parts(hash)[1]
  return tabFromHash(hash) === 'races' && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

export const raceStrategyHash = (id: number) => `#${pick(TAB_SLUGS.races)}/${pick(STRATEGY)}/${id}`
export const raceStrategyId = (hash = window.location.hash): number | null => {
  const p = parts(hash)
  if (ALIASES.get(p[0]) !== 'races' || (p[1] !== STRATEGY.en && p[1] !== STRATEGY.es)) return null
  if (!/^\d+$/.test(p[2] ?? '')) return null
  const id = Number(p[2])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

const codeFromHash = (names: Record<Lang, string>, hash: string) => {
  // Accept legacy links with a suffix after the token (e.g. ?src=...) instead of dropping them.
  const m = hash.replace(/^#/, '').match(new RegExp(`^(?:${names.en}|${names.es})=([\\w-]+)`))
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
  const tab = ALIASES.get(parts(raw)[0])
  if (!tab) return
  let path = tabSlug(tab)
  const section = progressSection()
  if (section) return replace(progressHash(section))
  if (tab === 'strength' && /^[a-zA-Z0-9:_-]+$/.test(parts(raw)[1] ?? '')) path += `/${parts(raw)[1]}`
  if (tab === 'settings' && /^[a-z-]+$/.test(parts(raw)[1] ?? '')) path += `/${parts(raw)[1]}`
  if (tab === 'races') {
    const detail = raceDetailId()
    if (detail) return replace(raceDetailHash(detail))
    const id = raceStrategyId()
    if (id) path += `/${pick(STRATEGY)}/${id}`
  }
  replace(`#${path}`)
}

function replace(hash: string) {
  if (hash !== window.location.hash) history.replaceState(null, '', hash)
}
