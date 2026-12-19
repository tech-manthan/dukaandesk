// Signed-in state: the session store (auth.ts) plus /api/me through react-query.
import { useQuery, type QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { adminApi, api, ApiError, isMfaSetupRequired, refreshCsrf } from './api'
import { auth, authVersion, tokenClaims } from './auth'
import { isBrowser } from './config'
import type { Flags, Permissions } from './flags'

export interface Tenant {
  id: string; name: string; slug: string; plan_code: string; industry: string; gstin?: string; state_code?: string
  address?: string; phone?: string; email?: string; branding?: Record<string, unknown>; settings?: Record<string, any>; status?: string
  /** The owner asks everyone in the business to use two-factor sign-in. */
  require_mfa?: boolean
}
export interface User { id: string; tenant_id?: string; branch_id?: string | null; name: string; email: string; phone?: string; role: string; permissions?: Permissions; language?: string }
export interface Feature { no: number; key: string; name: string; nameHi: string; description: string; dependsOn: string[]; platform?: boolean; v1?: boolean }
export interface Me {
  user: User; tenant: Tenant; flags: Flags; permissions: Permissions; impersonated_by?: string; trial_ends_at?: string | null; mfa_enabled?: boolean
  catalog?: { features: Feature[] }
}

export { tokenClaims } from './auth'
export const isExpired = (token: string | null, now = Date.now()) => {
  const { exp } = tokenClaims(token)
  return exp !== undefined && exp * 1000 < now
}

export function useAuth() {
  useSyncExternalStore(auth.subscribe, authVersion, () => 0)
  const imp = auth.impersonation()
  const role = auth.role()
  return { ready: auth.ready, signedIn: auth.signedIn(), role, isSuperAdmin: role === 'superadmin', impersonation: imp, mode: auth.mode() }
}

export function useMe() {
  const a = useAuth()
  const enabled = a.ready && a.signedIn && (!a.isSuperAdmin || !!a.impersonation)
  return useQuery<Me, ApiError>({
    queryKey: ['me', a.impersonation?.tenantId ?? 'own'],
    queryFn: () => api.get<Me>('/me'),
    enabled,
    staleTime: 60_000,
    retry: (n, e) => e.status === 0 && n < 2,
  })
}

export interface AdminMe { user: User; mfa_enabled: boolean }

/** The signed-in super-admin (GET /api/admin/me), shared by the admin pages. */
export function useAdminMe(enabled = true) {
  return useQuery<AdminMe, ApiError>({ queryKey: ['admin-me'], queryFn: () => adminApi.get<AdminMe>('/me'), enabled, staleTime: 60_000, retry: false })
}

let restoring: Promise<void> | null = null
/**
 * Loads the session once on the client. Desktop: the saved bearer token. Browser: asks the API whether
 * this browser has a session cookie (GET /auth/csrf, which also gives the CSRF token), then who it is.
 */
export function restoreSession(): Promise<void> {
  if (auth.ready || !isBrowser()) return Promise.resolve()
  if (restoring) return restoring
  restoring = (async () => {
    try {
      if (auth.mode() === 'bearer') { await auth.loadBearer(); return }
      const csrf = await refreshCsrf()
      if (!csrf) { auth.restored(null, null); return }
      // Not a secret: which kind of account signed in here last, so we ask the right endpoint first.
      const tryBusiness = async (): Promise<'yes' | 'no' | 'other'> => {
        try { auth.restored((await api.get<Me>('/me', undefined, { token: 'none' })).user, csrf); return 'yes' } catch (e) {
          const st = e instanceof ApiError ? e.status : -1
          if (st === 403) return 'other' // a super-admin (no business) — or not ours to judge here
          if (st === 401) { if (isMfaSetupRequired(e)) noteEndReason('mfa'); return 'no' }
          // Signed in, but /me failed for another reason (suspended, offline): let the app shell show it.
          auth.restored({ role: 'member' }, csrf); return 'yes'
        }
      }
      const tryAdmin = async (): Promise<'yes' | 'no' | 'other'> => {
        try { auth.restored((await api.get<AdminMe>('/admin/me', undefined, { token: 'none' })).user, csrf); return 'yes' } catch (e) {
          // The API answers 403 for both "not a super-admin" and a stale super-admin session.
          return e instanceof ApiError && (e.status === 403 || e.status === 401) ? 'other' : 'no'
        }
      }
      // Not a secret: which kind of account signed in here last, so we ask the right endpoint first.
      const first = auth.whoHint() === 'admin' ? tryAdmin : tryBusiness
      const second = first === tryAdmin ? tryBusiness : tryAdmin
      const r1 = await first()
      if (r1 === 'yes') return
      if (r1 === 'other' && (await second()) === 'yes') return
      auth.restored(null, null)
    } finally { restoring = null }
  })()
  return restoring
}

/** Signs out of this browser (clears the session and support cookies) or this desktop app.
 *  `ended`: the server already ended the session (a 401), so the desktop app keeps its queued
 *  offline changes for when the same person signs in again. */
export async function signOut(qc: QueryClient, opts: { ended?: boolean } = {}) {
  if (auth.mode() === 'cookie') await api.post('/auth/logout', {}, { token: 'none' }).catch(() => undefined)
  await auth.clear({ sessionEnded: !!opts.ended })
  qc.clear()
}

/** Why the last session ended, when the server said so (shown once on the sign-in page). */
export type EndReason = 'mfa'
let endReason: EndReason | null = null
export function noteEndReason(r: EndReason | null) { endReason = r }
/** Reads and forgets the reason. */
export function takeEndReason(): EndReason | null { const r = endReason; endReason = null; return r }

/** What the sign-in page should say after a session ended with this API error. */
export function endedSearch(e?: unknown): { expired?: 1; why?: 'mfa' } {
  return isMfaSetupRequired(e) ? { why: 'mfa' } : { expired: 1 }
}

/** Ends every session of this person on every device, then this one. */
export async function signOutEverywhere(qc: QueryClient) {
  await api.post('/auth/logout-all', {}, { token: 'own' })
  await signOut(qc)
}

/** Leaves a support session: the API clears the support cookie; the admin's own session stays. */
export async function exitSupport(qc: QueryClient) {
  if (auth.mode() === 'cookie') await api.post('/auth/support/exit', {}, { token: 'own' }).catch(() => undefined)
  auth.stopImpersonation()
  qc.clear()
}

/** Days left in the trial, or null when not on trial. */
export function trialDaysLeft(me: Pick<Me, 'trial_ends_at' | 'tenant'> | undefined, now = Date.now()): number | null {
  const end = me?.trial_ends_at
  if (!end || me?.tenant?.status !== 'trial') return null
  const ms = new Date(end).getTime() - now
  if (Number.isNaN(ms)) return null
  return Math.max(0, Math.ceil(ms / 86_400_000))
}
