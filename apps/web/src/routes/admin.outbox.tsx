import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Card, Empty, ErrorBox, Loading, PageHeader, Segmented, StatusChip } from '~/components/ui'
import { adminApi } from '~/lib/api'
import { fmtDateTime } from '~/lib/format'

export const Route = createFileRoute('/admin/outbox')({ component: Outbox })

interface Msg { id: string; channel: string; provider: string; recipient: string; body: string; status: string; error: string | null; template: string | null; tenant_name?: string; created_at: string }

function Outbox() {
  const [ch, setCh] = useState('')
  const list = useQuery({ queryKey: ['admin', 'outbox'], queryFn: () => adminApi.get<Msg[]>('/outbox', { limit: 200 }), refetchInterval: 15_000 })
  const rows = (list.data ?? []).filter((m) => !ch || m.channel === ch)
  return (
    <>
      <PageHeader title="Outbox" sub="Messages sent through the stand-in WhatsApp, SMS and email services. Nothing here reached a real phone."
        actions={<Segmented value={ch} onChange={setCh} label="Channel" options={[{ value: '', label: 'All' }, { value: 'whatsapp', label: 'WhatsApp' }, { value: 'sms', label: 'SMS' }, { value: 'email', label: 'Email' }]} />} />
      <Card pad={false}>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !rows.length ? <Empty icon="send" title="No messages" /> : (
          <table className="t"><thead><tr><th>When</th><th>Business</th><th>To</th><th>Channel</th><th>Message</th><th>Status</th></tr></thead>
            <tbody>{rows.map((m) => (
              <tr key={m.id}><td className="whitespace-nowrap">{fmtDateTime(m.created_at)}</td><td>{m.tenant_name ?? '—'}</td><td className="font-mono text-[12px]">{m.recipient}</td><td>{m.channel}</td>
                <td className="max-w-[520px] whitespace-pre-wrap text-[13px]">{m.body}{m.error && <div className="text-bad">{m.error}</div>}</td><td><StatusChip status={m.status} /></td></tr>
            ))}</tbody></table>
        )}
      </Card>
    </>
  )
}
