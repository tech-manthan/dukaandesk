import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useEffect } from 'react'
import { Loading } from '~/components/ui'
import { useAuth } from '~/lib/session'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  const a = useAuth()
  const navigate = useNavigate()
  useEffect(() => {
    if (!a.ready) return
    navigate({ to: !a.signedIn ? '/login' : a.isSuperAdmin && !a.impersonation ? '/admin' : '/dashboard', replace: true })
  }, [a.ready, a.signedIn, a.isSuperAdmin, a.impersonation, navigate])
  return <Loading />
}
