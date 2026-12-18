import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { Avatar, Button, Card, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, PageHeader, Select, StatusChip, Tabs, toast, toastError } from '~/components/ui'
import { api, p } from '~/lib/api'
import { can } from '~/lib/flags'
import { fmtDate, fmtDateTime, inr, paiseToInput, parseRupees, relTime, todayIST } from '~/lib/format'
import { safeHttpUrl } from '~/lib/url'

export const Route = createFileRoute('/_app/payments')({ component: Payments })

interface Due { id: string; number: string; issue_date: string; due_date: string | null; total_paise: number; paid_paise: number; due_paise: number; last_reminded_at: string | null; days_overdue: number; contact_id: string; contact_name: string; phone?: string }
interface Pay { id: string; number?: string; contact_name?: string; contact_id: string; document_id?: string; amount_paise: number; method: string; status: string; paid_at?: string | null; created_at: string; link_url?: string | null }
type Tab = 'owed' | 'paid' | 'pending'

function Payments() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>('owed')
  const [record, setRecord] = useState<Due | null | 'pick'>(null)
  const [linkFor, setLinkFor] = useState<string>('')
  const [link, setLink] = useState<Pay | null>(null)
  const dues = useQuery({ queryKey: ['dues'], queryFn: () => api.get<Due[]>('/dues') })
  const paid = useQuery({ queryKey: ['payments', 'paid'], queryFn: () => api.get<Pay[]>('/payments', { status: 'paid' }) })
  const pending = useQuery({ queryKey: ['payments', 'pending'], queryFn: () => api.get<Pay[]>('/payments', { status: 'pending' }) })
  const refresh = () => { qc.invalidateQueries({ queryKey: ['dues'] }); qc.invalidateQueries({ queryKey: ['payments'] }); qc.invalidateQueries({ queryKey: ['documents'] }) }
  const remind = useMutation({ mutationFn: (ids?: string[]) => api.post<{ reminded: number }>('/dues/remind', ids ? { document_ids: ids } : {}), onSuccess: (r) => { toast(`${r.reminded} reminders sent on WhatsApp`); refresh() }, onError: toastError })
  const makeLink = useMutation({ mutationFn: (docId: string) => api.post<Pay>(p`/documents/${docId}/payment-link`, {}), onSuccess: (r) => { setLink(r); refresh() }, onError: toastError })
  const days = Number(me.tenant.settings?.dues_reminder_days ?? 3)
  const [remDays, setRemDays] = useState(String(days))
  const saveDays = useMutation({ mutationFn: () => api.patch('/settings', { settings: { dues_reminder_days: Number(remDays) } }), onSuccess: () => { toast('Reminder schedule saved'); qc.invalidateQueries({ queryKey: ['me'] }) }, onError: toastError })

  const d = dues.data ?? []
  const month = todayIST().slice(0, 7)
  const paidMonth = (paid.data ?? []).filter((x) => (x.paid_at ?? x.created_at).slice(0, 7) === month)
  const owed = d.reduce((s, x) => s + x.due_paise, 0)
  const over30 = d.filter((x) => x.days_overdue > 30)
  const upiShare = paidMonth.length ? Math.round((paidMonth.filter((x) => x.method === 'upi').length / paidMonth.length) * 100) : 0
  const partial = d.filter((x) => x.paid_paise > 0)
  const canSettings = can(me.permissions, me.user.role, 'settings')

  return (
    <>
      <PageHeader title="Payments and dues" sub="UPI links, part payments and reminders for money owed"
        actions={<><Button onClick={() => setRecord('pick')}>Record cash payment</Button><Button variant="primary" busy={remind.isPending} disabled={!d.some((x) => x.days_overdue > 0)} onClick={() => remind.mutate(undefined)}>Remind everyone overdue</Button></>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label="Received this month" value={inr(paidMonth.reduce((s, x) => s + x.amount_paise, 0))} hint={`${paidMonth.length} payments · ${upiShare}% by UPI`} />
        <Kpi label="Owed to you" value={inr(owed)} hint={`${new Set(d.map((x) => x.contact_id)).size} customers`} />
        <Kpi label="Over 30 days" value={inr(over30.reduce((s, x) => s + x.due_paise, 0))} tone={over30.length ? 'bad' : undefined} hint={`${new Set(over30.map((x) => x.contact_id)).size} customers`} />
        <Kpi label="Links waiting" value={pending.data?.length ?? 0} hint="UPI links not paid yet" />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_340px]">
        <Card pad={false}>
          <div className="px-4 pt-2"><Tabs<Tab> value={tab} onChange={setTab} tabs={[{ value: 'owed', label: 'Owed', count: d.length }, { value: 'paid', label: 'Paid this month', count: paidMonth.length }, { value: 'pending', label: 'Links waiting', count: pending.data?.length }]} /></div>
          {tab === 'owed' && (dues.isLoading ? <Loading /> : dues.error ? <div className="p-4"><ErrorBox error={dues.error} /></div> : !d.length ? <Empty icon="check" title="Nobody owes you" body="All invoices are paid." /> : (
            <div className="overflow-x-auto"><table className="t">
              <thead><tr><th>Customer · invoice</th><th className="n">Invoice total</th><th className="n">Paid</th><th className="n">Balance</th><th>Due date</th><th>Status</th><th>Last reminder</th><th /></tr></thead>
              <tbody>{d.map((x) => (
                <tr key={x.id}>
                  <td><div className="flex items-center gap-2"><Avatar name={x.contact_name} size={28} tone="teal" /><div><Link to="/contacts/$id" params={{ id: x.contact_id }} className="font-semibold text-[#121C1B]">{x.contact_name}</Link><div className="text-[12px]"><Link to="/documents/$id" params={{ id: x.id }}>{x.number}</Link></div></div></div></td>
                  <td className="n">{inr(x.total_paise)}</td><td className="n">{inr(x.paid_paise)}</td><td className="n font-semibold">{inr(x.due_paise)}</td>
                  <td>{fmtDate(x.due_date)}</td>
                  <td>{x.days_overdue > 0 ? <StatusChip status="overdue" /> : <StatusChip status={x.paid_paise ? 'partial' : 'due'} />}<div className="text-[12px] text-muted">{x.days_overdue > 0 ? `${x.days_overdue} days late` : x.due_date ? `due ${relTime(x.due_date + 'T23:59:00+05:30')}` : ''}</div></td>
                  <td className="text-muted">{x.last_reminded_at ? relTime(x.last_reminded_at) : '—'}</td>
                  <td><div className="flex gap-1"><Button small onClick={() => makeLink.mutate(x.id)}>Send link</Button><Button small variant="ghost" onClick={() => remind.mutate([x.id])}>Remind</Button><Button small variant="ghost" onClick={() => setRecord(x)}>Paid</Button></div></td>
                </tr>
              ))}</tbody>
            </table></div>
          ))}
          {tab !== 'owed' && <PayTable rows={tab === 'paid' ? paidMonth : pending.data ?? []} loading={tab === 'paid' ? paid.isLoading : pending.isLoading} />}
        </Card>
        <div className="flex flex-col gap-4">
          <Card title="New UPI payment link">
            <Field label="For invoice"><Select value={linkFor} onChange={(e) => setLinkFor(e.target.value)}><option value="">Pick an unpaid invoice</option>{d.map((x) => <option key={x.id} value={x.id}>{x.contact_name} · {x.number} · {inr(x.due_paise)}</option>)}</Select></Field>
            <p className="m-0 mt-2 text-[12px] text-muted">Works with any UPI app. Paid amounts mark the invoice and the khata automatically. Part payments are allowed.</p>
            <Button variant="primary" className="mt-3 w-full" disabled={!linkFor} busy={makeLink.isPending} onClick={() => makeLink.mutate(linkFor)}>Make link</Button>
          </Card>
          <Card title="Automatic reminders" sub="Polite WhatsApp messages, sent from your number">
            <Field label="Remind every … days after the due date"><Input type="number" min={1} max={30} value={remDays} onChange={(e) => setRemDays(e.target.value)} disabled={!canSettings} /></Field>
            {canSettings && <Button small className="mt-2" busy={saveDays.isPending} disabled={!(Number(remDays) >= 1 && Number(remDays) <= 30)} onClick={() => saveDays.mutate()}>Save</Button>}
          </Card>
          {partial.length > 0 && <Card title="Part paid"><ul className="m-0 flex flex-col gap-1 p-0 text-[13px]">{partial.map((x) => <li key={x.id} className="flex list-none justify-between"><span>{x.contact_name}</span><span className="money">{inr(x.paid_paise)} of {inr(x.total_paise)}</span></li>)}</ul></Card>}
        </div>
      </div>
      <RecordCash target={record} dues={d} onClose={() => setRecord(null)} onDone={refresh} />
      <Modal open={!!link} onClose={() => setLink(null)} title="Payment link ready">
        {link && <div className="flex flex-col gap-2 text-[14px]">
          <div>Amount <b>{inr(link.amount_paise)}</b></div>
          {safeHttpUrl(link.link_url) ? <a href={safeHttpUrl(link.link_url)!} target="_blank" rel="noopener noreferrer" className="break-all">{link.link_url}</a> : <span className="text-muted">No link returned</span>}
          {safeHttpUrl(link.link_url) && <Button small onClick={() => navigator.clipboard?.writeText(link.link_url!).then(() => toast('Link copied'))}>Copy link</Button>}
        </div>}
      </Modal>
    </>
  )
}

function PayTable({ rows, loading }: { rows: Pay[]; loading: boolean }) {
  if (loading) return <Loading />
  if (!rows.length) return <Empty icon="rupee" title="Nothing here" />
  return (
    <table className="t"><thead><tr><th>Customer</th><th>Invoice</th><th>When</th><th>Method</th><th>Status</th><th className="n">Amount</th></tr></thead>
      <tbody>{rows.map((x) => <tr key={x.id}><td>{x.contact_name ?? '—'}</td><td>{x.document_id ? <Link to="/documents/$id" params={{ id: x.document_id }}>{x.number ?? 'Open'}</Link> : 'On account'}</td><td>{fmtDateTime(x.paid_at ?? x.created_at)}</td><td className="uppercase text-[12px] font-semibold">{x.method}</td><td><StatusChip status={x.status} /></td><td className="n">{inr(x.amount_paise)}</td></tr>)}</tbody></table>
  )
}

function RecordCash({ target, dues, onClose, onDone }: { target: Due | null | 'pick'; dues: Due[]; onClose: () => void; onDone: () => void }) {
  const [docId, setDocId] = useState('')
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState('cash')
  const [ref, setRef] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [last, setLast] = useState<unknown>(null)
  if (target !== last) { setLast(target); if (target && target !== 'pick') { setDocId(target.id); setAmount(paiseToInput(target.due_paise)) } else { setDocId(''); setAmount('') } setErr(null); setRef('') }
  const due = dues.find((x) => x.id === docId)
  const save = useMutation({
    mutationFn: () => api.post('/payments', { document_id: docId, contact_id: due!.contact_id, amount_paise: parseRupees(amount), method, reference: ref.trim() || undefined }),
    onSuccess: () => { toast('Payment recorded'); onDone(); onClose() }, onError: toastError,
  })
  return (
    <Modal open={!!target} onClose={onClose} title="Record a payment"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
        const a = parseRupees(amount)
        if (!due) return setErr('Pick the invoice')
        if (a === null || a <= 0) return setErr('Enter an amount above zero')
        if (a > due.due_paise) return setErr(`That's more than the ${inr(due.due_paise)} owed`)
        setErr(null); save.mutate()
      }}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <Field label="Invoice"><Select value={docId} onChange={(e) => { setDocId(e.target.value); const x = dues.find((y) => y.id === e.target.value); if (x) setAmount(paiseToInput(x.due_paise)) }}><option value="">Pick…</option>{dues.map((x) => <option key={x.id} value={x.id}>{x.contact_name} · {x.number} · {inr(x.due_paise)} owed</option>)}</Select></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount (₹)" error={err}><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" maxLength={14} /></Field>
          <Field label="Paid by"><Select value={method} onChange={(e) => setMethod(e.target.value)}><option value="cash">Cash</option><option value="upi">UPI</option><option value="bank">Bank transfer</option><option value="card">Card</option><option value="cheque">Cheque</option></Select></Field>
        </div>
        <Field label="Reference"><Input value={ref} onChange={(e) => setRef(e.target.value)} maxLength={80} /></Field>
      </div>
    </Modal>
  )
}
