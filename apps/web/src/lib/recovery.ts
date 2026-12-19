// Account recovery helpers: reset and cancel links (token in the address's #fragment), new
// password checks, who may reset whose two-factor, and the steps of a support reset.
import { isBrowser } from './config'

const TOKEN_RE = /(?:^|[#&?])token=([0-9a-f]{64})(?=$|[&#])/

/**
 * The 64-hex token from a link's fragment: `#token=…` in the browser, or `#/reset-password#token=…`
 * in the desktop app's hash routing. Anything else is not a token.
 */
export function readHashToken(hash: string | null | undefined): string | null {
  if (!hash || hash.length > 600) return null
  const m = TOKEN_RE.exec(hash)
  return m ? m[1]! : null
}

/** The address without the token part, so it doesn't stay in the address bar, history or bookmarks. */
export function addressWithoutToken(loc: { pathname: string; search: string; hash: string }): string {
  let hash = loc.hash || ''
  if (hash.startsWith('#/')) {
    // Desktop (hash routing): keep the route, drop the second fragment and any ?token=.
    const i = hash.indexOf('#', 1)
    if (i > 0) hash = hash.slice(0, i)
    hash = hash.replace(/([?&])token=[^&#]*&?/, '$1').replace(/[?&]$/, '')
  } else hash = ''
  return loc.pathname + loc.search + hash
}

/** Reads the token once from the current address and clears it with history.replaceState. Browser only. */
export function takeTokenFromAddress(): string | null {
  if (!isBrowser()) return null
  const tok = readHashToken(window.location.hash)
  if (window.location.hash && /token=/.test(window.location.hash)) {
    try { window.history.replaceState(window.history.state, '', addressWithoutToken(window.location)) } catch { /* ignore */ }
  }
  return tok
}

/** Same rules as the API (8 to 72 characters), plus the confirm field. Returns field errors. */
export function checkNewPassword(pw: string, confirm: string): { password?: string; confirm?: string } {
  const e: { password?: string; confirm?: string } = {}
  if (pw.length < 8) e.password = 'Use at least 8 characters'
  else if (pw.length > 72) e.password = 'Use at most 72 characters'
  if (!e.password && confirm !== pw) e.confirm = 'The two passwords don’t match'
  return e
}

/** Whether `viewer` sees "Reset two-factor" on a team member. The API checks again. */
export function canResetStaffMfa(viewer: { id: string; role: string; canStaff: boolean }, target: { id: string; role: string; mfa_enabled?: boolean; active?: boolean }): boolean {
  if (!viewer.canStaff || !target.mfa_enabled) return false
  if (target.id === viewer.id || target.role === 'owner' || target.role === 'superadmin') return false
  if (target.role === 'admin' && viewer.role !== 'owner') return false
  return true
}

export interface SecurityState { require_mfa: boolean; mfa_enabled: boolean; team: Array<{ id: string; name: string; role: string; mfa_enabled: boolean }>; without_mfa: number }

/** Why the owner can't switch "Require two-factor for everyone" right now, or null if they can. */
export function requireSwitchBlocked(o: { isOwner: boolean; ownMfa: boolean; inSupport: boolean }): string | null {
  if (o.inSupport) return 'Support sessions can’t change this.'
  if (!o.isOwner) return 'Only the owner can change this.'
  if (!o.ownMfa) return 'Turn on two-factor sign-in for yourself first (above). Then you can ask everyone to use it.'
  return null
}

/** "2 people don’t have it yet: Rahul, Priya" */
export function withoutMfaText(sec: Pick<SecurityState, 'team' | 'without_mfa'>): string {
  const n = sec.without_mfa
  if (!n) return 'Everyone in your team has two-factor sign-in on.'
  const names = sec.team.filter((m) => !m.mfa_enabled).map((m) => m.name).slice(0, 5)
  const more = n > names.length ? ` and ${n - names.length} more` : ''
  return `${n} ${n === 1 ? 'person doesn’t' : 'people don’t'} have it yet${names.length ? `: ${names.join(', ')}${more}` : ''}.`
}

// ---- support reset of two-factor (super-admin) ----

export type ResetStatus = 'pending' | 'waiting' | 'done' | 'cancelled' | 'failed'
export interface MfaReset {
  id: string; status: ResetStatus; reason: string; sent_to: 'sms' | 'email' | string; code_attempts: number
  code_expires_at?: string | null; effective_at?: string | null; created_at: string; verified_at?: string | null
  completed_at?: string | null; cancelled_at?: string | null; cancelled_how?: string | null
  user_id: string; user_name: string; user_email: string; tenant_id?: string | null; tenant_name?: string | null
  requested_by: string; completed_by?: string | null
}

/** Which step a reset is on, for the admin page. */
export type ResetStep = 'enter_code' | 'code_ran_out' | 'waiting' | 'ready' | 'closed'
export function resetStep(r: Pick<MfaReset, 'status' | 'code_expires_at' | 'effective_at'>, now = Date.now()): ResetStep {
  if (r.status === 'pending') return r.code_expires_at && new Date(r.code_expires_at).getTime() <= now ? 'code_ran_out' : 'enter_code'
  if (r.status === 'waiting') return r.effective_at && new Date(r.effective_at).getTime() <= now ? 'ready' : 'waiting'
  return 'closed'
}

/** "23 hours 5 minutes" until `iso` (or "now"). */
export function timeLeft(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const ms = new Date(iso).getTime() - now
  if (Number.isNaN(ms)) return ''
  if (ms <= 0) return 'now'
  const mins = Math.ceil(ms / 60_000)
  const h = Math.floor(mins / 60), m = mins % 60
  const hs = h ? `${h} hour${h === 1 ? '' : 's'}` : ''
  const ms2 = m ? `${m} minute${m === 1 ? '' : 's'}` : ''
  return [hs, ms2].filter(Boolean).join(' ')
}

export const sentToText = (s: string) => (s === 'sms' ? 'a text message to the phone number on file' : 'the email address on file')

export const STATUS_LABEL: Record<ResetStatus, string> = {
  pending: 'Waiting for the code', waiting: 'Waiting period', done: 'Done', cancelled: 'Cancelled', failed: 'Closed',
}

/** The support reason the API accepts: 10 to 500 characters. */
export function reasonError(reason: string): string | null {
  const n = reason.trim().length
  if (n < 10) return 'Write how the person reached you and how you checked who they are (at least 10 characters).'
  if (n > 500) return 'Keep it under 500 characters.'
  return null
}
