import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { KhataEntryForm } from '~/components/khata'
import { fmtPhone } from '~/components/shared'
import { Avatar, Button, Card, Empty, ErrorBox, Input, Loading, Notice, PageHeader, toast, toastError } from '~/components/ui'
import { api, isApiError, p } from '~/lib/api'
import { downloadCsv } from '~/lib/csv'
import { can } from '~/lib/flags'
import { fmtDate, inr } from '~/lib/format'

export const Route = createFileRoute('/_app/khata')({
  validateSearch: (s: Record<string, unknown>): { contact?: string } => ({ contact: typeof s.contact === 'string' && /^[0-9a-f-]{36}$/i.test(s.contact) ? s.contact : undefined }),
  component: Khata,
})

interface Balance { contact_id: string; name: string; phone: string | null; balance_paise: number; last_entry: string | null; earliest_due: string | null }
interface Ledger { balance_paise: number; entries: Array<{ id: string; kind: 'gave' | 'got'; amount_paise: number; note: string | null; entry_date: string; due_date: string | null; running_paise: number }> }

function Khata() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const search = Route.useSearch()
  const nav = Route.useNavigate()
  const [q, setQ] = useState('')
  const [add, setAdd] = useState<{ id: string; name: string } | null | 'new'>(null)
  const balances = useQuery({ queryKey: ['khata', 'balances'], queryFn: () => api.get<Balance[]>('/khata/balances') })
  const list = useMemo(() => (balances.data ?? []).filter((b) => !q || b.name.toLowerCase().includes(q.toLowerCase()) || (b.phone ?? '').includes(q)), [balances.data, q])
  const totalGet = (balances.data ?? []).filter((b) => b.balance_paise > 0).reduce((s, b) => s + b.balance_paise, 0)
  const sel = (balances.data ?? []).find((b) => b.contact_id === search.contact) ?? list[0]
  const ledger = useQuery({ queryKey: ['khata', 'ledger', sel?.contact_id], queryFn: () => api.get<Ledger>(p`/contacts/${sel!.contact_id}/khata`), enabled: !!sel, retry: false })
  const remind = useMutation({
    mutationFn: (id: string) => api.post(p`/contacts/${id}/khata/remind`, {}),
    onSuccess: () => toast('Reminder sent with a UPI link'), onError: toastError,
  })
  const del = useMutation({ mutationFn: (id: string) => api.del(p`/khata/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['khata'] }), onError: toastError })
  const canDelete = can(me.permissions, me.user.role, 'delete')
  const entries = ledger.data?.entries ?? []

  return (
    <>
      <PageHeader title="Khata ledger" sub="Credit for regular customers, with a running balance"
        actions={<><span className="text-[14px]">Total you will get <b className="money">{inr(totalGet)}</b></span><Button variant="add" icon="plus" onClick={() => setAdd('new')}>Add entry</Button></>} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[340px_1fr]">
        <Card pad={false}>
          <div className="p-3"><Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search khata" aria-label="Search khata" /></div>
          {balances.isLoading ? <Loading /> : balances.error ? <div className="p-3"><ErrorBox error={balances.error} /></div> : !list.length ? <Empty icon="khata" title="No khata yet" body="Add a credit entry for a customer to start." /> : (
            <ul className="m-0 list-none p-0">
              {list.map((b) => (
                <li key={b.contact_id}>
                  <button onClick={() => nav({ search: { contact: b.contact_id } })} aria-current={sel?.contact_id === b.contact_id}
                    className={`flex w-full items-center gap-3 border-t border-line px-3 py-2.5 text-left ${sel?.contact_id === b.contact_id ? 'bg-[#E8F5F3]' : 'hover:bg-[#F6F8F7]'}`}>
                    <Avatar name={b.name} size={32} />
                    <span className="flex-1"><span className="block font-semibold">{b.name}</span><span className="text-[12px] text-muted">{b.balance_paise >= 0 ? 'You will get' : 'You will give'}</span></span>
                    <span className={`money font-semibold ${b.balance_paise > 0 ? 'text-bad' : 'text-[#1E8E4E]'}`}>{inr(Math.abs(b.balance_paise))}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
        {!sel ? <Card><Empty icon="khata" title="Pick a customer" /></Card> : (
          <Card>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <Link to="/contacts/$id" params={{ id: sel.contact_id }} className="text-[18px] font-bold">{sel.name}</Link>
                <div className="text-[13px] text-muted">{fmtPhone(sel.phone)}{sel.earliest_due ? ` · oldest due ${fmtDate(sel.earliest_due)}` : ''}</div>
              </div>
              <div className="text-right"><div className="text-[13px] text-muted">{(ledger.data?.balance_paise ?? sel.balance_paise) >= 0 ? 'You will get' : 'You will give'}</div>
                <div className="money text-[24px] font-bold">{inr(Math.abs(ledger.data?.balance_paise ?? sel.balance_paise))}</div></div>
            </div>
            <div className="my-3 flex flex-wrap gap-2">
              <Button variant="danger" onClick={() => setAdd({ id: sel.contact_id, name: sel.name })}>Credit given</Button>
              <Button variant="primary" onClick={() => setAdd({ id: sel.contact_id, name: sel.name })}>Payment received</Button>
              <Button variant="whatsapp" icon="whatsapp" busy={remind.isPending} disabled={(ledger.data?.balance_paise ?? 0) <= 0} onClick={() => remind.mutate(sel.contact_id)}>Send reminder</Button>
              <Button icon="download" onClick={() => downloadCsv(`khata-${sel.name}.csv`, [['Date', 'Details', 'Credit given (₹)', 'Received (₹)', 'Balance (₹)'], ...entries.map((e) => [e.entry_date, e.note, e.kind === 'gave' ? e.amount_paise / 100 : '', e.kind === 'got' ? e.amount_paise / 100 : '', e.running_paise / 100])])}>Share statement</Button>
            </div>
            {ledger.isLoading ? <Loading /> : isApiError(ledger.error) && ledger.error.status === 404 ? <Notice tone="amber">This customer is looked after by someone else, so their ledger isn’t open to you.</Notice> : ledger.error ? <ErrorBox error={ledger.error} /> : (
              <table className="t"><thead><tr><th>Date</th><th>Details</th><th className="text-right">Credit given</th><th className="text-right">Received</th><th className="text-right">Balance</th>{canDelete && <th />}</tr></thead>
                <tbody>
                  {entries.map((e) => (
                    <tr key={e.id}><td>{fmtDate(e.entry_date)}</td><td>{e.note ?? (e.kind === 'gave' ? 'Credit' : 'Payment')}{e.due_date && <span className="text-[12px] text-muted"> · pay by {fmtDate(e.due_date)}</span>}</td>
                      <td className="money text-right text-bad">{e.kind === 'gave' ? inr(e.amount_paise) : ''}</td><td className="money text-right text-[#1E8E4E]">{e.kind === 'got' ? inr(e.amount_paise) : ''}</td>
                      <td className="money text-right font-semibold">{inr(e.running_paise)}</td>
                      {canDelete && <td><button className="text-[12px] text-muted hover:text-bad" onClick={() => confirm('Remove this entry?') && del.mutate(e.id)}>Remove</button></td>}</tr>
                  ))}
                </tbody></table>
            )}
          </Card>
        )}
      </div>
      <KhataEntryForm open={add !== null} onClose={() => setAdd(null)} contact={add && add !== 'new' ? add : undefined} />
    </>
  )
}
