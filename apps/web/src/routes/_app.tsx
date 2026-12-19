import { createFileRoute, Outlet, useNavigate, useRouterState } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { AppShell } from '~/components/AppShell'
import { ErrorBox, Loading } from '~/components/ui'
import { onUnauthorized } from '~/lib/api'
import { auth } from '~/lib/auth'
import { exitSupport, signOut, useAuth, useMe } from '~/lib/session'

export const Route = createFileRoute('/_app')({ component: AppLayout })

function AppLayout() {
  const a = useAuth()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const href = useRouterState({ select: (s) => s.location.href })
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const me = useMe()

  useEffect(() => onUnauthorized(async () => {
    // A support session that ended (1 hour) drops back to the admin's own pages; otherwise sign in again.
    if (auth.impersonation()) { await exitSupport(qc); navigate({ to: '/admin' }); return }
    await signOut(qc); navigate({ to: '/login', search: { expired: 1 } })
  }), [navigate, qc])

  useEffect(() => {
    if (!a.ready) return
    // Only from a business page: while the move to /login is under way this layout can still see the
    // new location, and redirecting again would nest ?redirect= forever.
    if (!a.signedIn) { if (!/^\/(login|signup)\b/.test(pathname)) navigate({ to: '/login', search: { redirect: href }, replace: true }) }
    else if (a.isSuperAdmin && !a.impersonation) navigate({ to: '/admin', replace: true })
  }, [a.ready, a.signedIn, a.isSuperAdmin, a.impersonation, href, pathname, navigate])

  if (!a.ready || !a.signedIn || (a.isSuperAdmin && !a.impersonation) || me.isPending) return <Loading />
  if (me.error) return <div className="mx-auto mt-16 max-w-[560px]"><ErrorBox error={me.error} onRetry={() => me.refetch()} /></div>
  return <AppShell me={me.data}><Outlet /></AppShell>
}
