import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Card, Chip, ErrorBox, Loading, PageHeader } from '~/components/ui'
import { signOut, useAdminMe } from '~/lib/session'

// The super-admin's own sign-in. Two-factor sign-in is required for super-admins (set up at first sign-in).
export const Route = createFileRoute('/admin/security')({ component: AdminSecurity })

function AdminSecurity() {
  const me = useAdminMe()
  const qc = useQueryClient()
  const nav = useNavigate()
  if (me.isPending) return <Loading />
  if (me.error) return <ErrorBox error={me.error} onRetry={() => me.refetch()} />
  return (
    <>
      <PageHeader title="My sign-in" sub={`${me.data.user.name} · ${me.data.user.email}`} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title="Two-factor sign-in" actions={me.data.mfa_enabled ? <Chip tone="green">On</Chip> : <Chip tone="red">Off</Chip>}>
          <p className="m-0 text-[14px]">Super-admin accounts always need a code from the authenticator app, or one of the recovery codes saved at set-up. It can’t be turned off.</p>
        </Card>
        <Card title="This browser">
          <p className="mt-0 text-[14px]">Sign out here when you are done, especially on a shared computer.</p>
          <Button icon="logout" onClick={async () => { await signOut(qc); nav({ to: '/login' }) }}>Sign out</Button>
        </Card>
      </div>
    </>
  )
}
