import { createFileRoute, Outlet, useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { AdminShell } from '~/components/AdminShell'
import { Loading } from '~/components/ui'
import { onUnauthorized } from '~/lib/api'
import { auth } from '~/lib/auth'
import { useAuth } from '~/lib/session'

// Super-admin area. The role check here only picks what to show; every /api/admin call is
// checked by the API with the admin's own token (never the impersonation token).
export const Route = createFileRoute('/admin')({
  head: () => ({ meta: [{ title: 'Super-admin · DukaanDesk' }, { name: 'robots', content: 'noindex' }] }),
  component: AdminLayout,
})

function AdminLayout() {
  const a = useAuth()
  const nav = useNavigate()
  const qc = useQueryClient()
  useEffect(() => onUnauthorized(async () => { await auth.clear(); qc.clear(); nav({ to: '/login', search: { expired: 1 } }) }), [nav, qc])
  useEffect(() => {
    if (!a.ready) return
    if (!a.signedIn) nav({ to: '/login', search: { redirect: '/admin' }, replace: true })
    else if (!a.isSuperAdmin) nav({ to: '/dashboard', replace: true })
  }, [a.ready, a.signedIn, a.isSuperAdmin, nav])
  if (!a.ready || !a.signedIn || !a.isSuperAdmin) return <Loading />
  return <AdminShell><Outlet /></AdminShell>
}
