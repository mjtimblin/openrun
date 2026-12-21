import { getLang, type Lang } from './i18n'
import { routes as en } from './locales/en'
import { routes as es } from './locales/es'

// The hash in the address bar follows the UI language, while the app keeps stable, language-neutral
// tab ids internally. Old links in any supported language keep working: every slug is an alias.
export type Tab = keyof typeof en.tabs
const routes: Record<Lang, typeof en> = { en, es }
const current = () => routes[getLang()] ?? en

// A Map keeps lookups to the slugs we define; a plain object would also answer keys such as
// "constructor" or "__proto__", which are not tabs and would crash localizeHash().
const ALIASES = new Map<string, Tab>()
for (const { tabs } of Object.values(routes)) {
  for (const tab of Object.keys(tabs) as Tab[]) ALIASES.set(tabs[tab], tab)
}

const parts = (hash: string) => hash.replace(/^#/, '').split('/')

export const tabSlug = (tab: Tab) => current().tabs[tab]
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

export const raceStrategyHash = (id: number) => `${tabHash('races')}/${current().strategy}/${id}`
export const raceStrategyId = (hash = window.location.hash): number | null => {
  const p = parts(hash)
  if (ALIASES.get(p[0]) !== 'races' || !Object.values(routes).some((r) => p[1] === r.strategy)) return null
  if (!/^\d+$/.test(p[2] ?? '')) return null
  const id = Number(p[2])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

const codeFromHash = (key: 'invite' | 'reset', hash: string) => {
  // Accept legacy links with a suffix after the token (e.g. ?src=...) instead of dropping them.
  const m = hash.match(/^#?([\w-]+)=([\w-]+)/)
  return m && Object.values(routes).some((r) => r[key] === m[1]) ? m[2] : null
}
export const inviteCode = (hash = window.location.hash) => codeFromHash('invite', hash)
export const resetCode = (hash = window.location.hash) => codeFromHash('reset', hash)
export const inviteHash = (code: string) => `#${current().invite}=${code}`
export const resetHash = (code: string) => `#${current().reset}=${code}`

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
    if (id) path += `/${current().strategy}/${id}`
  }
  replace(`#${path}`)
}

function replace(hash: string) {
  if (hash !== window.location.hash) history.replaceState(null, '', hash)
}
