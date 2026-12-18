// Signed-in state: the token store (auth.ts) plus /api/me through react-query.
import { useQuery, type QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { api, ApiError } from './api'
import { auth, authVersion } from './auth'
import type { Flags, Permissions } from './flags'

export interface Tenant {
  id: string; name: string; slug: string; plan_code: string; industry: string; gstin?: string; state_code?: string
  address?: string; phone?: string; email?: string; branding?: Record<string, unknown>; settings?: Record<string, any>; status?: string
}
export interface User { id: string; tenant_id?: string; branch_id?: string | null; name: string; email: string; phone?: string; role: string; permissions?: Permissions; language?: string }
export interface Feature { no: number; key: string; name: string; nameHi: string; description: string; dependsOn: string[]; platform?: boolean; v1?: boolean }
export interface Me {
  user: User; tenant: Tenant; flags: Flags; permissions: Permissions; impersonated_by?: string; trial_ends_at?: string | null
  catalog?: { features: Feature[] }
}

/** Reads the role and expiry from the token's payload. This only picks a landing page; the API decides access. */
export function tokenClaims(token: string | null): { role?: string; exp?: number; tid?: string } {
  if (!token) return {}
  try {
    const part = token.split('.')[1]
    if (!part) return {}
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))
    const c = JSON.parse(json)
    return { role: typeof c.role === 'string' ? c.role : undefined, exp: typeof c.exp === 'number' ? c.exp : undefined, tid: typeof c.tid === 'string' ? c.tid : undefined }
  } catch { return {} }
}
export const isExpired = (token: string | null, now = Date.now()) => {
  const { exp } = tokenClaims(token)
  return exp !== undefined && exp * 1000 < now
}

export function useAuth() {
  useSyncExternalStore(auth.subscribe, authVersion, () => 0)
  const own = auth.ownToken()
  const imp = auth.impersonation()
  const role = tokenClaims(own).role
  return { ready: auth.ready, signedIn: !!own, token: auth.businessToken(), role, isSuperAdmin: role === 'superadmin', impersonation: imp }
}

export function useMe() {
  const a = useAuth()
  const enabled = a.ready && !!a.token && (!a.isSuperAdmin || !!a.impersonation)
  return useQuery<Me, ApiError>({
    queryKey: ['me', a.impersonation?.tenantId ?? 'own'],
    queryFn: () => api.get<Me>('/me'),
    enabled,
    staleTime: 60_000,
    retry: (n, e) => e.status === 0 && n < 2,
  })
}

/** Days left in the trial, or null when not on trial. */
export function trialDaysLeft(me: Pick<Me, 'trial_ends_at' | 'tenant'> | undefined, now = Date.now()): number | null {
  const end = me?.trial_ends_at
  if (!end || me?.tenant?.status !== 'trial') return null
  const ms = new Date(end).getTime() - now
  if (Number.isNaN(ms)) return null
  return Math.max(0, Math.ceil(ms / 86_400_000))
}

export async function signOut(qc: QueryClient) {
  await auth.clear()
  qc.clear()
}
