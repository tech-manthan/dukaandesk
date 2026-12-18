import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Card, Empty, ErrorBox, Loading, PageHeader } from '~/components/ui'
import { adminApi } from '~/lib/api'
import { fmtDateTime } from '~/lib/format'

export const Route = createFileRoute('/admin/audit')({ component: Audit })

interface Row { id: number; action: string; entity: string | null; entity_id: string | null; user_name?: string | null; tenant_name?: string | null; meta: Record<string, unknown> | null; ip?: string | null; created_at: string }

function Audit() {
  const list = useQuery({ queryKey: ['admin', 'audit'], queryFn: () => adminApi.get<Row[]>('/audit-log', { limit: 200 }) })
  return (
    <>
      <PageHeader title="Audit log" sub="Super-admin actions and sign-ins across the platform" />
      <Card pad={false}>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !list.data?.length ? <Empty icon="shield" title="Nothing logged yet" /> : (
          <table className="t"><thead><tr><th>When</th><th>Who</th><th>Business</th><th>What</th><th>Details</th></tr></thead>
            <tbody>{list.data.map((r) => (
              <tr key={r.id}><td className="whitespace-nowrap">{fmtDateTime(r.created_at)}</td><td>{r.user_name ?? '—'}</td><td>{r.tenant_name ?? '—'}</td><td>{r.action.replace(/[._]/g, ' ')}</td>
                <td className="max-w-[420px] truncate font-mono text-[12px] text-muted" title={r.meta ? JSON.stringify(r.meta) : ''}>{r.meta ? JSON.stringify(r.meta) : ''}</td></tr>
            ))}</tbody></table>
        )}
      </Card>
    </>
  )
}
