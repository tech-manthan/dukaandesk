// Where the session token lives.
//
// Browser: the token is kept in memory and in sessionStorage (one tab, cleared when the tab closes).
// Only when the person ticks "Remember me" is it also written to localStorage, so it survives a
// browser restart on their own computer. We never write it anywhere else and never log it.
// Desktop (Tauri): the token goes to the OS keychain / app data dir through save_token/load_token
// (see desktop.ts); web storage is not used for it.
// Super-admin impersonation: the short-lived impersonation token is kept apart from the admin's own
// token (memory + sessionStorage only), so "Exit" simply drops it and the admin session is untouched.

import { isBrowser } from './config'
import { isTauri, desktop } from './desktop'

const KEY = 'dd.session'
const IMP_KEY = 'dd.impersonation'

export interface Impersonation { token: string; tenantId: string; tenantName: string; reason: string; startedAt: string }

type Listener = () => void
let token: string | null = null
let remember = false
let imp: Impersonation | null = null
let ready = false
const listeners = new Set<Listener>()
const emit = () => listeners.forEach((l) => l())

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn() } catch { return fallback }
}

/** Load the saved session once on the client. */
export async function initAuth(): Promise<void> {
  if (ready || !isBrowser()) return
  if (isTauri()) {
    token = await desktop.loadToken().catch(() => null)
  } else {
    const s = safe(() => window.sessionStorage.getItem(KEY), null)
    const l = safe(() => window.localStorage.getItem(KEY), null)
    token = s || l
    remember = !s && !!l
  }
  const raw = safe(() => window.sessionStorage.getItem(IMP_KEY), null)
  if (raw) imp = safe(() => JSON.parse(raw) as Impersonation, null)
  ready = true
  emit()
}

export const auth = {
  get ready() { return ready },
  /** Token for business API calls: the impersonation token while impersonating, else the session token. */
  businessToken(): string | null { return imp?.token ?? token },
  /** The signed-in person's own token (super-admin calls always use this one). */
  ownToken(): string | null { return token },
  impersonation(): Impersonation | null { return imp },
  async setSession(t: string, rememberMe: boolean) {
    token = t
    remember = rememberMe
    if (isBrowser()) {
      if (isTauri()) {
        await desktop.saveToken(t).catch(() => undefined)
      } else {
        safe(() => window.sessionStorage.setItem(KEY, t), undefined)
        if (rememberMe) safe(() => window.localStorage.setItem(KEY, t), undefined)
        else safe(() => window.localStorage.removeItem(KEY), undefined)
      }
    }
    emit()
  },
  async clear() {
    token = null
    remember = false
    imp = null
    if (isBrowser()) {
      safe(() => window.sessionStorage.removeItem(KEY), undefined)
      safe(() => window.localStorage.removeItem(KEY), undefined)
      safe(() => window.sessionStorage.removeItem(IMP_KEY), undefined)
      if (isTauri()) await desktop.saveToken(null).catch(() => undefined)
    }
    emit()
  },
  startImpersonation(v: Impersonation) {
    imp = v
    if (isBrowser()) safe(() => window.sessionStorage.setItem(IMP_KEY, JSON.stringify(v)), undefined)
    emit()
  },
  stopImpersonation() {
    imp = null
    if (isBrowser()) safe(() => window.sessionStorage.removeItem(IMP_KEY), undefined)
    emit()
  },
  remembered() { return remember },
  subscribe(l: Listener) { listeners.add(l); return () => { listeners.delete(l) } },
}

/** Version counter for useSyncExternalStore. */
let version = 0
auth.subscribe(() => { version++ })
export const authVersion = () => version
