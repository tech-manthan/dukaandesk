import { createFileRoute, Outlet, useNavigate, useRouterState } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { AppShell } from '~/components/AppShell'
import { ErrorBox, Loading } from '~/components/ui'
import { notifyUnauthorized, onUnauthorized } from '~/lib/api'
import { auth } from '~/lib/auth'
import { watchDesktopSync } from '~/lib/desktop'
import { endedSearch, exitSupport, signOut, takeEndReason, useAuth, useMe } from '~/lib/session'

export const Route = createFileRoute('/_app')({ component: AppLayout })

function AppLayout() {
  const a = useAuth()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const href = useRouterState({ select: (s) => s.location.href })
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const me = useMe()

  useEffect(() => {
    let busy = false // several calls can fail at once; handle the first one
    const off = onUnauthorized(async (e) => {
      if (busy) return
      busy = true
      try {
        // A support session that ended (1 hour) drops back to the admin's own pages; otherwise sign in again.
        if (auth.impersonation()) { await exitSupport(qc); navigate({ to: '/admin' }); return }
        // The server ended it (expired, password reset, or two-factor now required): the desktop app keeps queued offline changes.
        await signOut(qc, { ended: true }); navigate({ to: '/login', search: endedSearch(e) })
      } finally { busy = false }
    })
    // Desktop: the minute-by-minute background sync can be the first to hear that the session ended.
    const unwatch = watchDesktopSync((reason) => notifyUnauthorized(reason))
    return () => { off(); unwatch() }
  }, [navigate, qc])

  useEffect(() => {
    if (!a.ready) return
    // Only from a business page: while the move to /login is under way this layout can still see the
    // new location, and redirecting again would nest ?redirect= forever.
    if (!a.signedIn) { if (!/^\/(login|signup)\b/.test(pathname)) navigate({ to: '/login', search: { redirect: href, ...(takeEndReason() === 'mfa' ? { why: 'mfa' as const } : {}) }, replace: true }) }
    else if (a.isSuperAdmin && !a.impersonation) navigate({ to: '/admin', replace: true })
  }, [a.ready, a.signedIn, a.isSuperAdmin, a.impersonation, href, pathname, navigate])

  if (!a.ready || !a.signedIn || (a.isSuperAdmin && !a.impersonation) || me.isPending) return <Loading />
  if (me.error) return <div className="mx-auto mt-16 max-w-[560px]"><ErrorBox error={me.error} onRetry={() => me.refetch()} /></div>
  return <AppShell me={me.data}><Outlet /></AppShell>
}
