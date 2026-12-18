// Display helpers for money (paise), dates in India time, and GST.
import { formatINR, computeGst, type LineItemInput, type GstTotals } from '@dukaandesk/shared'

export { formatINR, amountInWords } from '@dukaandesk/shared'

/** ₹12,34,567 (no paise unless there are some). Null and undefined show as a dash. */
export function inr(paise: number | null | undefined, opts: { decimals?: boolean } = {}): string {
  if (paise === null || paise === undefined || Number.isNaN(paise)) return '—'
  const decimals = opts.decimals ?? Math.abs(Math.round(paise)) % 100 !== 0
  return formatINR(paise, { decimals })
}

/** Short form for tiles: ₹4.2L, ₹1.1Cr, ₹48k. */
export function inrShort(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return '—'
  const r = paise / 100, a = Math.abs(r), sign = r < 0 ? '-' : ''
  const trim = (n: number) => (Math.round(n * 10) / 10).toString()
  if (a >= 1e7) return `${sign}₹${trim(a / 1e7)}Cr`
  if (a >= 1e5) return `${sign}₹${trim(a / 1e5)}L`
  if (a >= 1e3) return `${sign}₹${trim(a / 1e3)}k`
  return `${sign}₹${Math.round(a)}`
}

/** Parses what a person types as rupees ("1,250.50", "₹ 999") into paise. Returns null for anything else. */
export function parseRupees(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null
  if (typeof input === 'number') return Number.isFinite(input) ? Math.round(input * 100) : null
  const s = input.replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '')
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return null
  const [whole, frac = ''] = s.replace('-', '').split('.')
  const paise = Number(whole) * 100 + Number((frac + '00').slice(0, 2))
  if (!Number.isSafeInteger(paise)) return null
  return s.startsWith('-') ? -paise : paise
}
/** Paise as an editable rupee string: 125050 -> "1250.50", 100000 -> "1000". */
export function paiseToInput(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return ''
  const neg = paise < 0, a = Math.abs(paise)
  const s = `${Math.floor(a / 100)}${a % 100 ? '.' + String(a % 100).padStart(2, '0') : ''}`
  return neg ? '-' + s : s
}

const TZ = 'Asia/Kolkata'
const d = (v: string | number | Date) => (v instanceof Date ? v : new Date(v))
const valid = (v: unknown): v is string | number | Date => v !== null && v !== undefined && v !== '' && !Number.isNaN(d(v as string).getTime())

/** "18 Dec 2026" */
export function fmtDate(v: string | number | Date | null | undefined): string {
  if (!valid(v)) return '—'
  // a bare YYYY-MM-DD is a calendar date; don't shift it through time zones
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, day] = v.split('-').map(Number)
    return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, day)))
  }
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: TZ }).format(d(v))
}
/** "18 Dec, 4:30 pm" */
export function fmtDateTime(v: string | number | Date | null | undefined): string {
  if (!valid(v)) return '—'
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ }).format(d(v))
}
/** "4:30 pm" */
export function fmtTime(v: string | number | Date | null | undefined): string {
  if (!valid(v)) return '—'
  return new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ }).format(d(v))
}
/** Today's date in India as YYYY-MM-DD. */
export function todayIST(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}
export function addDays(ymd: string, n: number): string {
  const [y, m, day] = ymd.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, day + n))
  return t.toISOString().slice(0, 10)
}
/** "2 hours ago", "in 3 days" */
export function relTime(v: string | number | Date | null | undefined, now: Date = new Date()): string {
  if (!valid(v)) return '—'
  const diff = (d(v).getTime() - now.getTime()) / 1000
  const rtf = new Intl.RelativeTimeFormat('en-IN', { numeric: 'auto' })
  const a = Math.abs(diff)
  if (a < 60) return rtf.format(Math.round(diff), 'second')
  if (a < 3600) return rtf.format(Math.round(diff / 60), 'minute')
  if (a < 86400) return rtf.format(Math.round(diff / 3600), 'hour')
  return rtf.format(Math.round(diff / 86400), 'day')
}
/** datetime-local input value (IST) <-> ISO string */
export function toLocalInput(iso: string | null | undefined): string {
  if (!valid(iso)) return ''
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d(iso))
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00'
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour') === '24' ? '00' : g('hour')}:${g('minute')}`
}
export function fromLocalInput(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null
  return new Date(`${v}:00+05:30`).toISOString()
}

/** Instant totals while the user types; the server's /documents/preview is the final word. */
export function localTotals(items: LineItemInput[], sellerState: string, placeOfSupply: string): GstTotals {
  return computeGst(items.filter((i) => i.name && i.qty > 0), sellerState, placeOfSupply)
}
export function gstLabel(t: Pick<GstTotals, 'interState'>): string { return t.interState ? 'IGST' : 'CGST + SGST' }

// ---- validation ----
export const isPhone10 = (s: string) => /^[6-9]\d{9}$/.test(s.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, ''))
export const normPhone = (s: string) => s.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '')
export const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)
export const isPincode = (s: string) => /^[1-9]\d{5}$/.test(s)
export const isUpiVpa = (s: string) => /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/.test(s)

export type Tone = 'green' | 'red' | 'amber' | 'teal' | 'gray' | 'rani'
const TONES: Record<string, Tone> = {
  paid: 'green', won: 'green', done: 'green', resolved: 'green', active: 'green', accepted: 'green', issued: 'teal', confirmed: 'green', connected: 'green',
  overdue: 'red', lost: 'red', cancelled: 'red', rejected: 'red', urgent: 'red', suspended: 'red', failed: 'red', no_show: 'red', expired: 'red',
  partial: 'amber', due: 'amber', open: 'amber', pending: 'amber', high: 'amber', waiting: 'amber', trial: 'amber', scheduled: 'amber', sent: 'teal',
  in_progress: 'teal', booked: 'teal', new: 'teal', lead: 'teal', customer: 'green', supplier: 'rani',
  draft: 'gray', closed: 'gray', normal: 'gray', low: 'gray', waived: 'gray',
}
export const toneFor = (status: string | null | undefined): Tone => TONES[String(status ?? '').toLowerCase()] ?? 'gray'
export const titleCase = (s: string | null | undefined) => String(s ?? '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
export const initials = (name: string | null | undefined) =>
  String(name ?? '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?'
