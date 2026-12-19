import { createFileRoute, Outlet, useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { AdminShell } from '~/components/AdminShell'
import { Loading } from '~/components/ui'
import { onUnauthorized } from '~/lib/api'
import { endedSearch, signOut, useAdminMe, useAuth } from '~/lib/session'

// Super-admin area. The role check here only picks what to show; every /api/admin call is
// checked by the API with the admin's own session (never the support session).

export const Route = createFileRoute('/admin')({
  head: () => ({ meta: [{ title: 'Super-admin · DukaanDesk' }, { name: 'robots', content: 'noindex' }] }),
  component: AdminLayout,
})

function AdminLayout() {
  const a = useAuth()
  const nav = useNavigate()
  const qc = useQueryClient()
  const me = useAdminMe(a.ready && a.signedIn && a.isSuperAdmin)
  useEffect(() => onUnauthorized(async (e) => { await signOut(qc, { ended: true }); nav({ to: '/login', search: endedSearch(e) }) }), [nav, qc])
  // The API answers a stale super-admin session with 403 on admin routes, so that also means "sign in again".
  useEffect(() => {
    if (me.error && (me.error.status === 401 || me.error.status === 403)) signOut(qc).then(() => nav({ to: '/login', search: { expired: 1 } }))
  }, [me.error, nav, qc])
  useEffect(() => {
    if (!a.ready) return
    if (!a.signedIn) nav({ to: '/login', search: { redirect: '/admin' }, replace: true })
    else if (!a.isSuperAdmin) nav({ to: '/dashboard', replace: true })
  }, [a.ready, a.signedIn, a.isSuperAdmin, nav])
  if (!a.ready || !a.signedIn || !a.isSuperAdmin || me.isPending) return <Loading />
  return <AdminShell><Outlet /></AdminShell>
}
