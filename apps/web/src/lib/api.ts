// Typed-enough client for the DukaanDesk Go API (see packages/shared/openapi.json).
import { API_BASE } from './config'
import { auth } from './auth'

export class ApiError extends Error {
  status: number
  code: string
  feature?: string
  constructor(status: number, code: string, message: string, feature?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.feature = feature
  }
}

export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError
export const isFeatureOff = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 403 && e.code === 'feature_off'
export const isUpgradeNeeded = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 402 && e.code === 'upgrade_needed'
/** The business now requires two-factor sign-in and this session has none: sign in again to set it up. */
export const isMfaSetupRequired = (e: unknown): e is ApiError => e instanceof ApiError && e.status === 401 && e.code === 'mfa_setup_required'
export const errorMessage = (e: unknown): string =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong'

/** Builds an API path, URL-encoding every interpolated value: p`/contacts/${id}/notes`. */
export function p(strings: TemplateStringsArray, ...vals: Array<string | number>): string {
  return strings.reduce((acc, s, i) => acc + s + (i < vals.length ? encodeURIComponent(String(vals[i])) : ''), '')
}

export type Query = Record<string, string | number | boolean | null | undefined>
export function qs(q?: Query): string {
  if (!q) return ''
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v))
  const s = u.toString()
  return s ? `?${s}` : ''
}

/** Which identity a call uses. business: the business session (the support session while in support);
 *  own: the signed-in person's own session (super-admin calls); none: public, never "sign in again". */
type TokenKind = 'business' | 'own' | 'none'
interface Opts { query?: Query; body?: unknown; token?: TokenKind; signal?: AbortSignal; base?: string }

let fetchImpl: typeof fetch | null = null
/** Tests can inject a fetch. */
export function __setFetchForTests(f: typeof fetch | null) { fetchImpl = f }

const unauthorizedListeners = new Set<(e: ApiError) => void>()
/** Called when a signed-in call answers 401 (the session ended: expired, password reset, or two-factor now required). */
export function onUnauthorized(l: (e: ApiError) => void) { unauthorizedListeners.add(l); return () => { unauthorizedListeners.delete(l) } }

/** Tells the app a session ended outside a normal API call (the desktop app's background sync got a 401). */
export function notifyUnauthorized(code = 'unauthorized') {
  const err = new ApiError(401, code, 'Please sign in again')
  unauthorizedListeners.forEach((l) => l(err))
}

function bearerFor(kind: TokenKind): string | null {
  if (kind === 'none') return null
  return kind === 'own' ? auth.ownToken() : auth.businessToken()
}

export function apiUrl(path: string, query?: Query, base = API_BASE): string {
  return `${base}/api${path}${qs(query)}`
}

const isWrite = (m: string) => m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS'

/** Fetches the CSRF token for this browser's cookie session again (after a reload, or a 403 csrf). */
export async function refreshCsrf(): Promise<string | null> {
  try {
    const r = await raw('GET', '/auth/csrf', { token: 'none' })
    if (!r.ok) return null
    const j = await r.json()
    const v = j && typeof j.csrf_token === 'string' ? j.csrf_token : null
    auth.setCsrf(v)
    return v
  } catch { return null }
}

async function raw(method: string, path: string, o: Opts): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const kind = o.token ?? 'business'
  const cookie = auth.mode() === 'cookie'
  if (cookie) {
    // The session is an httpOnly cookie; writes prove they come from this page with the CSRF token.
    if (kind === 'business' && auth.impersonation()) headers['X-DD-Support'] = '1'
    const c = auth.csrf()
    if (isWrite(method) && c) headers['X-CSRF-Token'] = c
  } else {
    const tok = bearerFor(kind)
    if (tok) headers.Authorization = `Bearer ${tok}`
  }
  let body: BodyInit | undefined
  if (o.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(o.body)
  }
  const f = fetchImpl ?? fetch
  return f(apiUrl(path, o.query, o.base), { method, headers, body, signal: o.signal, credentials: cookie ? 'include' : 'omit' })
}

async function readError(res: Response): Promise<ApiError> {
  let code = 'http_' + res.status
  let message = res.statusText || 'Request failed'
  let feature: string | undefined
  try {
    const j = await res.clone().json()
    if (j && typeof j === 'object') {
      code = j.error || code
      message = j.message || message
      feature = j.feature
    }
  } catch { /* not JSON */ }
  return new ApiError(res.status, code, message, feature)
}

async function send(method: string, path: string, o: Opts = {}): Promise<Response> {
  let res: Response
  const go = async () => {
    try {
      return await raw(method, path, o)
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw new ApiError(0, 'aborted', 'Cancelled')
      throw new ApiError(0, 'network', "Can't reach DukaanDesk. Check your internet connection.")
    }
  }
  res = await go()
  if (!res.ok) {
    let err = await readError(res)
    // The CSRF token went stale (another tab signed in again, or the page was reloaded): get it once more and retry once.
    if (err.status === 403 && err.code === 'csrf' && auth.mode() === 'cookie' && isWrite(method)) {
      if (await refreshCsrf()) {
        res = await go()
        if (res.ok) return res
        err = await readError(res)
      }
    }
    if (err.status === 401 && (o.token ?? 'business') !== 'none') unauthorizedListeners.forEach((l) => l(err))
    throw err
  }
  return res
}

async function json<T>(method: string, path: string, o?: Opts): Promise<T> {
  const res = await send(method, path, o)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  const out = (text ? JSON.parse(text) : undefined) as T
  // A fresh cookie session (2FA on, password changed) comes with a new CSRF token.
  if (auth.mode() === 'cookie' && out && typeof out === 'object' && typeof (out as { csrf_token?: unknown }).csrf_token === 'string') auth.setCsrf((out as unknown as { csrf_token: string }).csrf_token)
  return out
}

export const api = {
  get: <T = any>(path: string, query?: Query, o?: Omit<Opts, 'query'>) => json<T>('GET', path, { ...o, query }),
  post: <T = any>(path: string, body?: unknown, o?: Opts) => json<T>('POST', path, { ...o, body: body ?? {} }),
  put: <T = any>(path: string, body?: unknown, o?: Opts) => json<T>('PUT', path, { ...o, body: body ?? {} }),
  patch: <T = any>(path: string, body?: unknown, o?: Opts) => json<T>('PATCH', path, { ...o, body: body ?? {} }),
  del: <T = any>(path: string, o?: Opts) => json<T>('DELETE', path, o),
  /** HTML or other text (invoice print view). */
  text: async (path: string, o?: Opts) => (await send('GET', path, o)).text(),
  /** Files to save (CSV, XML, backups). */
  blob: async (path: string, query?: Query, o?: Opts) => {
    const res = await send('GET', path, { ...o, query })
    const cd = res.headers.get('Content-Disposition') || ''
    const m = /filename="?([^";]+)"?/i.exec(cd)
    return { blob: await res.blob(), filename: m?.[1] }
  },
}

/** Super-admin calls always go with the admin's own session, never the support session. */
export const adminApi = {
  get: <T = any>(path: string, query?: Query) => api.get<T>('/admin' + path, query, { token: 'own' }),
  post: <T = any>(path: string, body?: unknown) => api.post<T>('/admin' + path, body, { token: 'own' }),
  put: <T = any>(path: string, body?: unknown) => api.put<T>('/admin' + path, body, { token: 'own' }),
  patch: <T = any>(path: string, body?: unknown) => api.patch<T>('/admin' + path, body, { token: 'own' }),
}

/** Public (no sign-in) calls. */
export const publicApi = {
  get: <T = any>(path: string, query?: Query) => api.get<T>('/public' + path, query, { token: 'none' }),
  post: <T = any>(path: string, body?: unknown) => api.post<T>('/public' + path, body, { token: 'none' }),
  text: (path: string) => api.text('/public' + path, { token: 'none' }),
}

/** Saves a downloaded file without navigating (no token in URLs). */
export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

export interface Paged<T> { items: T[]; total: number; limit: number; offset: number }
