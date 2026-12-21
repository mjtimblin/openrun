import { en, languageName as english, type Message, type MessageId } from './locales/en'
import { es, languageName as spanish } from './locales/es'

export type Lang = 'en' | 'es'
export const LANGS: [Lang, string][] = [['en', english], ['es', spanish]]
const DICTS: Record<Lang, Record<MessageId, Message>> = { en, es }
const PLURAL_RULES: Record<Lang, Intl.PluralRules> = { en: new Intl.PluralRules('en'), es: new Intl.PluralRules('es') }
const KEY = 'lang'

const isLang = (x: unknown): x is Lang => x === 'en' || x === 'es'

function detect(): Lang {
  try {
    const saved = localStorage.getItem(KEY)
    if (isLang(saved)) return saved
  } catch {
    /* storage unavailable */
  }
  for (const l of navigator.languages ?? [navigator.language]) {
    const base = l?.slice(0, 2).toLowerCase()
    if (isLang(base)) return base
  }
  return 'en'
}

let lang: Lang = detect()
document.documentElement.lang = lang

export const getLang = () => lang

/** Persist the language and reload so every module-level label is rebuilt. */
export function setLang(l: Lang, reload = true) {
  try { localStorage.setItem(KEY, l) } catch { /* ignore */ }
  if (l === lang) return
  lang = l
  document.documentElement.lang = lang
  if (reload) window.location.reload()
}

/** BCP 47 locale for dates and numbers. */
export const locale = () => (lang === 'es' ? 'es-ES' : 'en-GB')

/** Look up a message by ID and interpolate its named placeholders. */
export function t(id: MessageId, vars?: Record<string, string | number>): string {
  const messages = DICTS[lang][id] ?? en[id]
  const message = typeof messages === 'string' ? messages :
    messages[PLURAL_RULES[lang].select(Number(vars?.n))] ?? messages.other
  return vars ? message.replace(/\{(\w+)\}/g, (placeholder, key: string) => (
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : placeholder
  )) : message
}
