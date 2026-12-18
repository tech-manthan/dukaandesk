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

type TokenKind = 'business' | 'own' | 'none'
interface Opts { query?: Query; body?: unknown; token?: TokenKind; signal?: AbortSignal; base?: string }

let fetchImpl: typeof fetch | null = null
/** Tests can inject a fetch. */
export function __setFetchForTests(f: typeof fetch | null) { fetchImpl = f }

const unauthorizedListeners = new Set<() => void>()
export function onUnauthorized(l: () => void) { unauthorizedListeners.add(l); return () => { unauthorizedListeners.delete(l) } }

function tokenFor(kind: TokenKind): string | null {
  if (kind === 'none') return null
  return kind === 'own' ? auth.ownToken() : auth.businessToken()
}

export function apiUrl(path: string, query?: Query, base = API_BASE): string {
  return `${base}/api${path}${qs(query)}`
}

async function send(method: string, path: string, o: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const tok = tokenFor(o.token ?? 'business')
  if (tok) headers.Authorization = `Bearer ${tok}`
  let body: BodyInit | undefined
  if (o.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(o.body)
  }
  const f = fetchImpl ?? fetch
  let res: Response
  try {
    res = await f(apiUrl(path, o.query, o.base), { method, headers, body, signal: o.signal })
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw new ApiError(0, 'aborted', 'Cancelled')
    throw new ApiError(0, 'network', "Can't reach DukaanDesk. Check your internet connection.")
  }
  if (!res.ok) {
    let code = 'http_' + res.status
    let message = res.statusText || 'Request failed'
    let feature: string | undefined
    try {
      const j = await res.json()
      if (j && typeof j === 'object') {
        code = j.error || code
        message = j.message || message
        feature = j.feature
      }
    } catch { /* not JSON */ }
    if (res.status === 401 && (o.token ?? 'business') !== 'none') unauthorizedListeners.forEach((l) => l())
    throw new ApiError(res.status, code, message, feature)
  }
  return res
}

async function json<T>(method: string, path: string, o?: Opts): Promise<T> {
  const res = await send(method, path, o)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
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

/** Super-admin calls always go with the admin's own token, never an impersonation token. */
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
