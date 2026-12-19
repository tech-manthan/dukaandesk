// Web <-> desktop (Tauri) bridge. See docs/BUILD_BRIEF.md "Desktop bridge contract".
// In a normal browser every call here is a no-op (or not used); in Tauri the Rust side
// keeps an SQLite cache of list rows and a queue of changes made while offline.

export type SyncEntity = 'contacts' | 'deals' | 'tasks' | 'visits' | 'calls' | 'khata' | 'products'
export const SYNC_ENTITIES: SyncEntity[] = ['contacts', 'deals', 'tasks', 'visits', 'calls', 'khata', 'products']
export const isSyncEntity = (e: string): e is SyncEntity => (SYNC_ENTITIES as string[]).includes(e)

export interface OfflineStatus { online: boolean; pending: number; last_sync: string | null }
export interface QueuedOp { op_id: string; entity: SyncEntity; action: 'create' | 'update' | 'delete'; id?: string; data: Record<string, unknown> }
export interface SyncResult { pushed: number; pulled: number; errors: string[]; session_ended?: boolean; end_reason?: string }

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

let invokeOverride: Invoke | null = null
let tauriOverride: boolean | null = null

/** Tests swap in a fake `invoke` and force Tauri mode. */
export function __setDesktopForTests(opts: { invoke?: Invoke | null; tauri?: boolean | null }) {
  if ('invoke' in opts) invokeOverride = opts.invoke ?? null
  if ('tauri' in opts) tauriOverride = opts.tauri ?? null
  status = { online: true, pending: 0, last_sync: null }
}

export function isTauri(): boolean {
  if (tauriOverride !== null) return tauriOverride
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (invokeOverride) return invokeOverride<T>(cmd, args)
  const core = await import('@tauri-apps/api/core')
  return core.invoke<T>(cmd, args)
}

// ---- status store (drives the "pending changes / Sync now" indicator) ----
let status: OfflineStatus = { online: true, pending: 0, last_sync: null }
const listeners = new Set<() => void>()
const setStatus = (s: Partial<OfflineStatus>) => {
  status = { ...status, ...s }
  listeners.forEach((l) => l())
}
export const desktopStatus = {
  get: () => status,
  subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l) } },
}

/** A fetch that never reached the server (offline, DNS, refused). HTTP errors are not network errors. */
export function isNetworkError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false
  const err = e as { name?: string; code?: string; status?: number }
  return err.code === 'network' || err.name === 'TypeError' || (err.status === 0 && err.code !== 'aborted')
}

export const desktop = {
  async offlineStatus(): Promise<OfflineStatus> {
    if (!isTauri()) return status
    const s = await invoke<OfflineStatus>('offline_status')
    setStatus(s)
    return s
  },
  async cachePut(entity: string, rows: unknown[]): Promise<number> {
    if (!isTauri()) return 0
    return invoke<number>('cache_put', { entity, rows })
  },
  async cacheList<T = unknown>(entity: string, q: string | null = null): Promise<T[]> {
    if (!isTauri()) return []
    return invoke<T[]>('cache_list', { entity, q })
  },
  async queueOp(op: QueuedOp): Promise<number> {
    const pending = await invoke<number>('queue_op', { op })
    setStatus({ pending, online: false })
    return pending
  },
  async syncNow(apiBase: string, token: string): Promise<SyncResult> {
    const r = await invoke<SyncResult>('sync_now', { apiBase, token })
    await desktop.offlineStatus().catch(() => undefined)
    return r
  },
  async printHtml(html: string): Promise<void> {
    await invoke<null>('print_html', { html })
  },
  async saveToken(token: string | null): Promise<void> {
    if (!isTauri()) return
    await invoke<null>('save_token', { token })
  },
  async loadToken(): Promise<string | null> {
    if (!isTauri()) return null
    return (await invoke<string | null>('load_token')) ?? null
  },
  /** The server ended the session (401): forget the saved token but keep the offline copy and
   *  its queued changes (unlike saveToken(null), which wipes them). Returns changes still queued. */
  async endSession(): Promise<number> {
    if (!isTauri()) return 0
    const pending = await invoke<number>('end_session')
    setStatus({ pending: typeof pending === 'number' ? pending : status.pending })
    return pending
  },
}

const SYNC_EVENT = 'sync://status'
interface SyncEvent { source: string; online: boolean; pending: number; last_sync: string | null; session_ended?: boolean; end_reason?: string }

/**
 * Desktop only: follows the Rust side's sync status (background sync every minute). When a sync
 * finds the session ended, `onEnded` runs so the app can show the sign-in screen.
 */
export function watchDesktopSync(onEnded: (reason: string) => void): () => void {
  if (!isTauri()) return () => undefined
  let stop: (() => void) | null = null
  let dead = false
  import('@tauri-apps/api/event').then(({ listen }) => listen<SyncEvent>(SYNC_EVENT, (e) => {
    const p = e.payload
    if (p && typeof p === 'object') {
      setStatus({ online: !!p.online, pending: Number(p.pending) || 0, last_sync: p.last_sync ?? null })
      if (p.session_ended) onEnded(typeof p.end_reason === 'string' ? p.end_reason : 'unauthorized')
    }
  })).then((un) => { if (dead) un(); else stop = un }).catch(() => undefined)
  return () => { dead = true; stop?.() }
}

export interface ListResult<T> { items: T[]; total: number; offline?: boolean }

function itemsOf<T>(r: ListResult<T> | T[]): T[] {
  return Array.isArray(r) ? r : r.items ?? []
}

/**
 * Fetches a list. In the desktop app the rows are cached with cache_put; when the fetch fails
 * because the computer is offline, the cached rows are returned instead (offline: true).
 */
export async function listWithCache<T>(entity: string, fetcher: () => Promise<ListResult<T> | T[]>, q: string | null = null): Promise<ListResult<T>> {
  if (!isTauri()) {
    const r = await fetcher()
    return Array.isArray(r) ? { items: r, total: r.length } : r
  }
  try {
    const r = await fetcher()
    const items = itemsOf(r)
    if (items.length) desktop.cachePut(entity, items).catch(() => undefined)
    if (!status.online) setStatus({ online: true })
    return Array.isArray(r) ? { items: r, total: r.length } : r
  } catch (e) {
    if (!isNetworkError(e)) throw e
    setStatus({ online: false })
    const rows = await desktop.cacheList<T>(entity, q && q.trim() ? q.trim() : null)
    return { items: rows, total: rows.length, offline: true }
  }
}

export interface QueuedResult { queued: true; pending: number; op_id: string }
export const isQueued = (v: unknown): v is QueuedResult => !!v && typeof v === 'object' && (v as QueuedResult).queued === true

const uuid = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)

/**
 * Runs a write. In the desktop app, when the write can't reach the server, the change is queued with
 * queue_op (for the entities the sync API knows) and sent later by sync_now.
 */
export async function writeOrQueue<T>(
  entity: string,
  action: QueuedOp['action'],
  id: string | undefined,
  data: Record<string, unknown>,
  write: () => Promise<T>,
): Promise<T | QueuedResult> {
  if (!isTauri() || !isSyncEntity(entity)) return write()
  try {
    const r = await write()
    if (!status.online) setStatus({ online: true })
    return r
  } catch (e) {
    if (!isNetworkError(e)) throw e
    const op: QueuedOp = { op_id: uuid(), entity, action, data }
    if (id) op.id = id
    const pending = await desktop.queueOp(op)
    return { queued: true, pending, op_id: op.op_id }
  }
}
