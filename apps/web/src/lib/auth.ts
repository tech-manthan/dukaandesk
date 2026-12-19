// Who is signed in, and how requests prove it.
//
// Browser ("cookie" mode): the session is an httpOnly cookie set by the API (dd_session, path /api),
// so page scripts never see a session token and nothing secret is written to web storage. Writes
// carry the CSRF token (X-CSRF-Token), which we keep only in memory: it comes with the sign-in
// answer, and after a page reload we fetch it again with GET /api/auth/csrf.
// Super-admin support ("impersonation") is a separate httpOnly cookie (dd_support); business calls
// made during support send X-DD-Support: 1. Only the non-secret banner details (business name,
// reason, start time) are kept in sessionStorage so the banner survives a reload of this tab.
//
// Desktop (Tauri, "bearer" mode): the API hands out a bearer token, kept in the OS keychain / app
// data dir through save_token/load_token (desktop.ts), never in web storage. A support token, if
// any, is kept in memory only.

import { isBrowser } from './config'
import { isTauri, desktop } from './desktop'

export type AuthMode = 'cookie' | 'bearer'

/** Banner details of a support session. `token` exists only in bearer (desktop) mode, in memory. */
export interface Impersonation { tenantId: string; tenantName: string; reason: string; startedAt: string; token?: string }

export interface SignedInUser { id?: string; role: string; name?: string; email?: string; tenant_id?: string | null }

/** What any sign-in answer may carry (login, verify, 2FA enable, change password, sign-up). */
export interface SessionAnswer { user?: SignedInUser; token?: string; csrf_token?: string; session?: string }

const SUPPORT_KEY = 'dd.support'
// Not a secret: only which kind of account was signed in, so a reload asks /admin/me or /me first.
const WHO_KEY = 'dd.who'

type Listener = () => void
let token: string | null = null // bearer mode only
let csrf: string | null = null // cookie mode only, memory only
let user: SignedInUser | null = null
let remember = false
let imp: Impersonation | null = null
let ready = false
const listeners = new Set<Listener>()
const emit = () => listeners.forEach((l) => l())

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn() } catch { return fallback }
}

/** Role and expiry from a bearer token's payload (desktop only). This only picks a landing page; the API decides access. */
export function tokenClaims(t: string | null): { role?: string; exp?: number; tid?: string; uid?: string } {
  if (!t) return {}
  try {
    const part = t.split('.')[1]
    if (!part) return {}
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))
    const c = JSON.parse(json)
    return {
      role: typeof c.role === 'string' ? c.role : undefined, exp: typeof c.exp === 'number' ? c.exp : undefined,
      tid: typeof c.tid === 'string' ? c.tid : undefined, uid: typeof c.uid === 'string' ? c.uid : undefined,
    }
  } catch { return {} }
}

function saveSupportMeta(v: Impersonation | null) {
  if (!isBrowser()) return
  if (!v) { safe(() => window.sessionStorage.removeItem(SUPPORT_KEY), undefined); return }
  const { token: _never, ...meta } = v // the token itself is never stored
  safe(() => window.sessionStorage.setItem(SUPPORT_KEY, JSON.stringify(meta)), undefined)
}
function readSupportMeta(): Impersonation | null {
  if (!isBrowser()) return null
  const raw = safe(() => window.sessionStorage.getItem(SUPPORT_KEY), null)
  if (!raw) return null
  const v = safe(() => JSON.parse(raw) as Partial<Impersonation>, null)
  if (!v || typeof v.tenantId !== 'string' || typeof v.tenantName !== 'string') return null
  return { tenantId: v.tenantId, tenantName: v.tenantName, reason: String(v.reason ?? ''), startedAt: String(v.startedAt ?? '') }
}
function setWho(role: string | null) {
  if (!isBrowser()) return
  if (role) safe(() => window.localStorage.setItem(WHO_KEY, role === 'superadmin' ? 'admin' : 'business'), undefined)
  else safe(() => window.localStorage.removeItem(WHO_KEY), undefined)
}

export const auth = {
  get ready() { return ready },
  /** Browser: cookie sessions. Desktop (Tauri): bearer tokens. */
  mode(): AuthMode { return isTauri() ? 'bearer' : 'cookie' },
  user(): SignedInUser | null { return user },
  signedIn(): boolean { return !!user },
  role(): string | undefined { return user?.role },
  csrf(): string | null { return csrf },
  setCsrf(v: string | null) { csrf = v },
  /** Bearer token for business calls (the support token while in support). Desktop only. */
  businessToken(): string | null { return auth.mode() === 'bearer' ? (imp?.token ?? token) : null },
  /** The signed-in person's own bearer token (super-admin calls always use this one). Desktop only. */
  ownToken(): string | null { return auth.mode() === 'bearer' ? token : null },
  impersonation(): Impersonation | null { return imp },
  /** Which account kind was signed in last in this browser (not a secret). */
  whoHint(): 'admin' | 'business' | null {
    if (!isBrowser()) return null
    const v = safe(() => window.localStorage.getItem(WHO_KEY), null)
    return v === 'admin' || v === 'business' ? v : null
  },
  /** Takes in a sign-in answer: a cookie session (csrf_token) or a bearer token. */
  async adopt(a: SessionAnswer, rememberMe = remember) {
    remember = rememberMe
    if (auth.mode() === 'bearer') {
      if (a.token) {
        token = a.token
        if (isBrowser()) await desktop.saveToken(a.token).catch(() => undefined)
      }
      const role = a.user?.role ?? tokenClaims(token).role
      if (token && role) user = { ...(user ?? {}), ...(a.user ?? {}), role }
    } else {
      if (a.csrf_token) csrf = a.csrf_token
      if (a.user?.role) user = { ...a.user }
    }
    if (user) setWho(user.role)
    ready = true
    emit()
  },
  /** Marks the browser session as restored after a reload (cookie mode). */
  restored(u: SignedInUser | null, csrfToken: string | null) {
    user = u
    csrf = u ? csrfToken : null
    if (u) { imp = auth.mode() === 'cookie' ? readSupportMeta() : null; setWho(u.role) } else { imp = null; saveSupportMeta(null) }
    ready = true
    emit()
  },
  /** Desktop: load the saved bearer token. */
  async loadBearer() {
    token = await desktop.loadToken().catch(() => null)
    const c = tokenClaims(token)
    const expired = c.exp !== undefined && c.exp * 1000 < Date.now()
    if (!token || expired || !c.role) { token = null; user = null } else user = { role: c.role, id: c.uid, tenant_id: c.tid ?? null }
    imp = null
    ready = true
    emit()
  },
  /** Forgets the session. `sessionEnded`: the server ended it (401), not the person; the desktop
   *  app then keeps its offline copy and queued changes for when the same person signs in again. */
  async clear(opts: { sessionEnded?: boolean } = {}) {
    token = null
    csrf = null
    user = null
    remember = false
    imp = null
    if (isBrowser()) {
      saveSupportMeta(null)
      setWho(null)
      if (isTauri()) await (opts.sessionEnded ? desktop.endSession() : desktop.saveToken(null)).catch(() => undefined)
    }
    emit()
  },
  /** Forget everything and mark the store as not loaded (tests, and a fresh restore). */
  __reset() { token = null; csrf = null; user = null; imp = null; remember = false; ready = false; emit() },
  startImpersonation(v: Impersonation) {
    imp = auth.mode() === 'bearer' ? v : { ...v, token: undefined }
    if (auth.mode() === 'cookie') saveSupportMeta(imp)
    emit()
  },
  stopImpersonation() {
    imp = null
    saveSupportMeta(null)
    emit()
  },
  remembered() { return remember },
  subscribe(l: Listener) { listeners.add(l); return () => { listeners.delete(l) } },
}

/** Version counter for useSyncExternalStore. */
let version = 0
auth.subscribe(() => { version++ })
export const authVersion = () => version
