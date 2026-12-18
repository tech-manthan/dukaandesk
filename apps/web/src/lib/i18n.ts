// Interface language. Strings come from GET /api/public/i18n/{lang}; the few UI words the API
// doesn't carry (and the English wording from the approved designs) live here as a fallback.
import { useSyncExternalStore } from 'react'
import { isBrowser } from './config'

export type Lang = 'en' | 'hi'
export type Dict = Record<string, string>

/** English labels as written in the approved designs. These win over the API's English words. */
export const LOCAL_EN: Dict = {
  'group.sell': 'Sell', 'group.money': 'Money', 'group.grow': 'Grow', 'group.service': 'Service', 'group.business': 'Business',
  'nav.dashboard': 'Dashboard', 'nav.contacts': 'Contacts', 'nav.pipeline': 'Pipeline', 'nav.followups': 'Follow-ups', 'nav.inbox': 'WhatsApp',
  'nav.field': 'Field team & calls', 'nav.appointments': 'Appointments', 'nav.invoices': 'Quotes & invoices', 'nav.payments': 'Payments & dues',
  'nav.khata': 'Khata', 'nav.cashbook': 'Cash book', 'nav.campaigns': 'Campaigns', 'nav.loyalty': 'Loyalty & referrals', 'nav.automations': 'Automations',
  'nav.tickets': 'Tickets', 'nav.renewals': 'AMC & renewals', 'nav.products': 'Products & stock', 'nav.staff': 'Staff & roles',
  'nav.integrations': 'Integrations', 'nav.settings': 'Settings', 'nav.assistant': 'AI assistant',
  'action.signout': 'Sign out', 'action.signin': 'Sign in', 'action.signup': 'Create my business', 'action.export': 'Export', 'action.addlead': 'Add lead',
  'action.viewall': 'See all', 'action.close': 'Close', 'action.retry': 'Try again', 'action.print': 'Print',
  'login.remember': 'Remember me on this computer', 'login.noaccount': 'New to DukaanDesk?', 'login.create': 'Start a free 14-day trial',
  'top.search': 'Search contacts, invoices, phone…', 'top.notifications': 'Notifications', 'top.nonew': 'No new notifications',
  'sync.pending': '{{n}} changes waiting to sync', 'sync.offline': 'Offline · showing saved copy', 'sync.synced': 'Synced',
  'trial.left': 'Pro trial: {{n}} days left', 'imp.banner': 'You are viewing {{name}} as support', 'imp.exit': 'Exit',
  'off.title': '{{name}} is switched off', 'off.body': 'This module is not on for your business.', 'off.cta': 'Open module switches',
  'common.loading': 'Loading…',
  'pub.book.title': 'Book a visit', 'pub.book.service': '1. Pick a service', 'pub.book.when': '2. Pick a day and time', 'pub.book.details': '3. Your details',
  'pub.book.confirm': 'Confirm booking', 'pub.book.done': 'Booked! We sent the details on WhatsApp.', 'pub.name': 'Your name', 'pub.mobile': 'Mobile number',
  'pub.notes': 'Address or notes', 'pub.free': 'Free', 'pub.closed': 'Closed', 'pub.nofree': 'No free times this day', 'pub.runs': 'Runs on DukaanDesk',
  'pub.portal.hello': 'Namaste, {{name}}', 'pub.portal.owe': 'You owe {{business}} {{amount}}', 'pub.portal.pay': 'Pay now', 'pub.portal.accept': 'Accept quote',
  'pub.portal.view': 'View', 'pub.portal.newreq': 'Raise a new request', 'pub.portal.requests': 'Your service requests', 'pub.portal.rewards': 'Your rewards',
  'pub.form.send': 'Send', 'pub.form.thanks': 'Thank you! We will contact you soon.',
}

/** Hindi for the words the API doesn't send. */
export const LOCAL_HI: Dict = {
  'group.sell': 'बिक्री', 'group.money': 'पैसा', 'group.grow': 'बढ़त', 'group.service': 'सेवा', 'group.business': 'व्यापार',
  'nav.field': 'फील्ड टीम और कॉल', 'nav.payments': 'भुगतान और बकाया', 'nav.products': 'उत्पाद और स्टॉक', 'nav.staff': 'स्टाफ और भूमिकाएं',
  'nav.renewals': 'AMC और नवीनीकरण', 'nav.loyalty': 'लॉयल्टी और रेफ़रल', 'nav.assistant': 'AI सहायक',
  'action.signout': 'साइन आउट', 'action.signin': 'साइन इन करें', 'action.signup': 'मेरा व्यापार बनाएं', 'action.export': 'एक्सपोर्ट', 'action.addlead': 'लीड जोड़ें',
  'action.viewall': 'सब देखें', 'action.close': 'बंद करें', 'action.retry': 'फिर कोशिश करें', 'action.print': 'प्रिंट',
  'login.remember': 'इस कंप्यूटर पर याद रखें', 'login.noaccount': 'दुकानडेस्क पर नए हैं?', 'login.create': '14 दिन का मुफ़्त ट्रायल शुरू करें',
  'top.search': 'संपर्क, बिल, फ़ोन खोजें…', 'top.notifications': 'सूचनाएं', 'top.nonew': 'कोई नई सूचना नहीं',
  'sync.pending': '{{n}} बदलाव सिंक होने बाकी', 'sync.offline': 'ऑफ़लाइन · सेव कॉपी दिख रही है', 'sync.synced': 'सिंक हो गया',
  'trial.left': 'प्रो ट्रायल: {{n}} दिन बाकी', 'imp.banner': 'आप {{name}} को सपोर्ट के रूप में देख रहे हैं', 'imp.exit': 'बाहर निकलें',
  'off.title': '{{name}} बंद है', 'off.body': 'यह मॉड्यूल आपके व्यापार के लिए चालू नहीं है।', 'off.cta': 'मॉड्यूल स्विच खोलें',
  'common.loading': 'लोड हो रहा है…',
  'pub.book.title': 'विज़िट बुक करें', 'pub.book.service': '1. सेवा चुनें', 'pub.book.when': '2. दिन और समय चुनें', 'pub.book.details': '3. आपकी जानकारी',
  'pub.book.confirm': 'बुकिंग पक्की करें', 'pub.book.done': 'बुक हो गया! जानकारी व्हाट्सऐप पर भेज दी है।', 'pub.name': 'आपका नाम', 'pub.mobile': 'मोबाइल नंबर',
  'pub.notes': 'पता या नोट', 'pub.free': 'मुफ़्त', 'pub.closed': 'बंद', 'pub.nofree': 'इस दिन कोई समय खाली नहीं', 'pub.runs': 'दुकानडेस्क पर चलता है',
  'pub.portal.hello': 'नमस्ते, {{name}}', 'pub.portal.owe': 'आपको {{business}} को {{amount}} देने हैं', 'pub.portal.pay': 'अभी भुगतान करें', 'pub.portal.accept': 'कोटेशन स्वीकार करें',
  'pub.portal.view': 'देखें', 'pub.portal.newreq': 'नई शिकायत दर्ज करें', 'pub.portal.requests': 'आपकी सेवा अनुरोध', 'pub.portal.rewards': 'आपके रिवॉर्ड',
  'pub.form.send': 'भेजें', 'pub.form.thanks': 'धन्यवाद! हम जल्द संपर्क करेंगे।',
}

/** The public i18n endpoint wraps the table twice ({strings:{strings:{...}}}); accept either shape. */
export function normalizeStrings(resp: unknown): Dict {
  let cur: any = resp
  for (let i = 0; i < 3 && cur && typeof cur === 'object' && cur.strings && typeof cur.strings === 'object'; i++) cur = cur.strings
  const out: Dict = {}
  if (cur && typeof cur === 'object') for (const [k, v] of Object.entries(cur)) if (typeof v === 'string') out[k] = v
  return out
}

/** English: the design wording wins. Hindi: local words fill gaps, server words win, except the
 *  few nav labels the designs name more fully than the server does. */
const HI_DESIGN_KEYS = ['nav.payments', 'nav.products', 'nav.staff', 'nav.renewals', 'nav.loyalty', 'nav.field']
export function mergeDict(lang: Lang, server: Dict): Dict {
  if (lang === 'en') return { ...server, ...LOCAL_EN }
  const out: Dict = { ...LOCAL_EN, ...LOCAL_HI, ...server }
  for (const k of HI_DESIGN_KEYS) if (LOCAL_HI[k]) out[k] = LOCAL_HI[k]
  return out
}

/** Looks a key up and fills {{vars}}. Falls back to English, then to the key's own fallback text. */
export function translate(dict: Dict, key: string, vars?: Record<string, string | number>, fallback?: string): string {
  let s = dict[key] ?? LOCAL_EN[key] ?? fallback ?? key
  if (vars) s = s.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : ''))
  return s
}

// ---- store ----
const LANG_KEY = 'dd.lang'
let lang: Lang = 'en'
let dict: Dict = mergeDict('en', {})
let version = 0
const listeners = new Set<() => void>()
const emit = () => { version++; listeners.forEach((l) => l()) }

export function currentLang(): Lang { return lang }

export async function setLanguage(next: Lang, loader: (l: Lang) => Promise<unknown>): Promise<void> {
  lang = next
  if (isBrowser()) { try { window.localStorage.setItem(LANG_KEY, next) } catch { /* private mode */ } }
  if (typeof document !== 'undefined') document.documentElement.lang = next
  dict = mergeDict(next, {})
  emit()
  try {
    const server = normalizeStrings(await loader(next))
    if (lang === next) { dict = mergeDict(next, server); emit() }
  } catch { /* keep local words */ }
}

export function savedLanguage(): Lang {
  if (!isBrowser()) return 'en'
  try { return window.localStorage.getItem(LANG_KEY) === 'hi' ? 'hi' : 'en' } catch { return 'en' }
}

export function t(key: string, vars?: Record<string, string | number>, fallback?: string) { return translate(dict, key, vars, fallback) }

export function useI18n() {
  useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => version, () => 0)
  return { t, lang }
}
