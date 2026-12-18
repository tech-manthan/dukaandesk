import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Pager, type Contact } from '~/components/shared'
import { Button, Card, Empty, ErrorBox, Kpi, Loading, PageHeader, Segmented, Select, StatusChip } from '~/components/ui'
import { api, type Paged } from '~/lib/api'
import { fmtDate, inr } from '~/lib/format'

export const Route = createFileRoute('/_app/documents/')({ component: Documents })

export interface Doc {
  id: string; kind: 'quote' | 'invoice'; number: string; status: string; contact_id: string; issue_date: string; due_date?: string | null
  total_paise: number; paid_paise: number; taxable_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number; place_of_supply?: string; converted_from?: string | null
}
const LIMIT = 25

function Documents() {
  const navigate = useNavigate()
  const [kind, setKind] = useState<'all' | 'invoice' | 'quote'>('all')
  const [status, setStatus] = useState('')
  const [offset, setOffset] = useState(0)
  const q = { kind: kind === 'all' ? undefined : kind, status: status || undefined, limit: LIMIT, offset }
  const docs = useQuery({ queryKey: ['documents', q], queryFn: () => api.get<Paged<Doc>>('/documents', q), placeholderData: keepPreviousData })
  const contacts = useQuery({ queryKey: ['contacts', 'names'], queryFn: () => api.get<Paged<Contact>>('/contacts', { limit: 500 }), staleTime: 5 * 60_000 })
  const names = useMemo(() => new Map((contacts.data?.items ?? []).map((c) => [c.id, c.name])), [contacts.data])
  const items = docs.data?.items ?? []
  const inv = items.filter((d) => d.kind === 'invoice' && d.status !== 'cancelled')
  return (
    <>
      <PageHeader title="Quotes & invoices" sub="GST bills with CGST/SGST or IGST worked out for you."
        actions={<><Button onClick={() => navigate({ to: '/documents/new', search: { kind: 'quote' } })}>New quote</Button><Button variant="add" icon="plus" onClick={() => navigate({ to: '/documents/new', search: { kind: 'invoice' } })}>New invoice</Button></>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label="Invoiced (this page)" value={inr(inv.reduce((s, d) => s + d.total_paise, 0))} hint={`${inv.length} invoices`} />
        <Kpi label="Collected" value={inr(inv.reduce((s, d) => s + d.paid_paise, 0))} />
        <Kpi label="Still owed" value={inr(inv.reduce((s, d) => s + Math.max(0, d.total_paise - d.paid_paise), 0))} tone="bad" />
        <Kpi label="GST on these bills" value={inr(inv.reduce((s, d) => s + d.cgst_paise + d.sgst_paise + d.igst_paise, 0))} />
      </div>
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Segmented value={kind} onChange={(v) => { setKind(v); setOffset(0) }} label="Kind" options={[{ value: 'all', label: 'All' }, { value: 'invoice', label: 'Invoices' }, { value: 'quote', label: 'Quotes' }]} />
          <Select aria-label="Status" className="w-auto" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0) }}>
            <option value="">Status: any</option>
            {['draft', 'sent', 'accepted', 'rejected', 'issued', 'partial', 'paid', 'cancelled'].map((s) => <option key={s} value={s}>{s[0]!.toUpperCase() + s.slice(1)}</option>)}
          </Select>
        </div>
        {docs.isLoading ? <Loading /> : docs.error ? <div className="p-4"><ErrorBox error={docs.error} onRetry={() => docs.refetch()} /></div> : !items.length ? <Empty icon="invoice" title="No quotes or invoices yet" /> : (
          <table className="t">
            <thead><tr><th>Number</th><th>Customer</th><th>Kind</th><th>Date</th><th>Due</th><th>Status</th><th className="n">Total</th><th className="n">Paid</th></tr></thead>
            <tbody>{items.map((d) => (
              <tr key={d.id} className="clickable" onClick={() => navigate({ to: '/documents/$id', params: { id: d.id } })}>
                <td className="font-semibold">{d.number}</td><td>{names.get(d.contact_id) ?? '—'}</td><td className="capitalize">{d.kind}</td>
                <td>{fmtDate(d.issue_date)}</td><td>{fmtDate(d.due_date)}</td><td><StatusChip status={d.status} /></td>
                <td className="n">{inr(d.total_paise)}</td><td className="n">{d.kind === 'invoice' ? inr(d.paid_paise) : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {docs.data && <Pager offset={offset} limit={LIMIT} total={docs.data.total} onChange={setOffset} />}
      </Card>
    </>
  )
}
