import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { useContactNames } from '~/components/names'
import { ContactPicker } from '~/components/shared'
import { Button, Card, Check, Chip, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, PageHeader, Select, Tabs, toast, toastError } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { can, isOn } from '~/lib/flags'
import { fmtDate, inr, paiseToInput, parseRupees, todayIST, addDays } from '~/lib/format'

export const Route = createFileRoute('/_app/renewals')({ component: Renewals })

interface Contract { id: string; contact_id: string; product_id: string | null; kind: string; title: string; start_date: string; end_date: string; amount_paise: number | null; remind_days_before: number | null; status: string; last_reminded_at: string | null; contact_name?: string; days_left?: number }
const KIND: Record<string, string> = { amc: 'AMC', warranty: 'Warranty', subscription: 'Subscription', insurance: 'Insurance', other: 'Other' }
const daysTo = (ymd: string) => Math.round((Date.parse(ymd) - Date.parse(todayIST())) / 864e5)

function Renewals() {
  const me = useCurrentMe()
  const names = useContactNames()
  const [tab, setTab] = useState<'all' | 'soon' | 'lapsed'>('all')
  const [edit, setEdit] = useState<Contract | 'new' | null>(null)
  const [renew, setRenew] = useState<Contract | null>(null)
  const list = useQuery({ queryKey: ['contracts'], queryFn: () => api.get<Paged<Contract>>('/contracts', { limit: 500 }) })
  const upcoming = useQuery({ queryKey: ['renewals', 'upcoming'], queryFn: () => api.get<Contract[]>('/renewals/upcoming', { days: 30 }) })
  const all = list.data?.items ?? []
  const soon = (upcoming.data ?? []).filter((c) => (c.days_left ?? 0) >= 0)
  const lapsed = all.filter((c) => c.status === 'expired' || (c.status === 'active' && daysTo(c.end_date) < 0))
  const month = todayIST().slice(0, 7)
  const renewed = all.filter((c) => c.status === 'active' && c.start_date.slice(0, 7) === month && all.some((o) => o.status === 'renewed' && o.title === c.title && o.contact_id === c.contact_id))
  const rows = tab === 'all' ? all : tab === 'soon' ? soon : lapsed
  const sum = (l: Contract[]) => l.reduce((s, c) => s + (c.amount_paise ?? 0), 0)

  return (
    <>
      <PageHeader title="AMC and renewals" sub="Warranties, service contracts and subscriptions, with reminders before they end"
        actions={<Button variant="add" icon="plus" onClick={() => setEdit('new')}>Add contract</Button>} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Kpi label="Ending in 30 days" value={soon.length} hint={`${inr(sum(soon))} to renew`} />
        <Kpi label="Renewed this month" value={renewed.length} hint={inr(sum(renewed))} tone="good" />
        <Kpi label="Lapsed" value={lapsed.length} hint={`${inr(sum(lapsed))} not renewed`} tone={lapsed.length ? 'bad' : undefined} />
      </div>
      <Card pad={false}>
        <div className="px-4 pt-3"><Tabs value={tab} onChange={setTab} tabs={[{ value: 'all', label: 'All', count: all.length }, { value: 'soon', label: 'Ending soon', count: soon.length }, { value: 'lapsed', label: 'Lapsed', count: lapsed.length }]} /></div>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !rows.length ? <Empty icon="renew" title="Nothing here" /> : (
          <table className="t"><thead><tr><th>Customer</th><th>Type</th><th>Covers</th><th>Start</th><th>Ends</th><th className="text-right">Value</th><th>Status</th><th>Reminders</th><th /></tr></thead>
            <tbody>{rows.map((c) => {
              const d = daysTo(c.end_date)
              const state = c.status !== 'active' ? <Chip tone={c.status === 'renewed' ? 'green' : 'gray'}>{c.status}</Chip>
                : d < 0 ? <Chip tone="red">Lapsed {-d} days</Chip> : d <= 30 ? <Chip tone="amber">Due in {d} days</Chip> : <Chip tone="green">Active</Chip>
              return (
                <tr key={c.id}>
                  <td><Link to="/contacts/$id" params={{ id: c.contact_id }}>{c.contact_name ?? names.get(c.contact_id) ?? 'Customer'}</Link></td>
                  <td>{KIND[c.kind] ?? c.kind}</td>
                  <td><button className="text-left hover:underline" onClick={() => setEdit(c)}>{c.title}</button></td>
                  <td>{fmtDate(c.start_date)}</td><td>{fmtDate(c.end_date)}</td>
                  <td className="money text-right">{c.amount_paise ? inr(c.amount_paise) : '—'}</td>
                  <td>{state}</td>
                  <td className="text-[13px] text-muted">{c.last_reminded_at ? `Reminder sent ${fmtDate(c.last_reminded_at)}` : c.remind_days_before ? `${c.remind_days_before} days before` : '—'}</td>
                  <td>{(c.status === 'active' || c.status === 'expired') && <Button small onClick={() => setRenew(c)}>Renew</Button>}</td>
                </tr>
              )
            })}</tbody></table>
        )}
      </Card>
      {edit && <ContractForm contract={edit === 'new' ? null : edit} canDelete={can(me.permissions, me.user.role, 'delete')} onClose={() => setEdit(null)} />}
      {renew && <RenewModal contract={renew} invoicing={isOn(me.flags, 'invoicing')} onClose={() => setRenew(null)} />}
    </>
  )
}

function ContractForm({ contract, onClose, canDelete }: { contract: Contract | null; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const names = useContactNames()
  const [who, setWho] = useState<{ id: string; name: string } | null>(contract ? { id: contract.contact_id, name: names.get(contract.contact_id) ?? 'Customer' } : null)
  const [f, setF] = useState({ kind: contract?.kind ?? 'amc', title: contract?.title ?? '', start: contract?.start_date ?? todayIST(), end: contract?.end_date ?? addDays(addDays(todayIST(), 0), 364), amount: paiseToInput(contract?.amount_paise), remind: String(contract?.remind_days_before ?? 30) })
  const [errs, setErrs] = useState<Record<string, string>>({})
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value })
  const save = useMutation({
    mutationFn: () => {
      const data = { contact_id: who!.id, kind: f.kind, title: f.title.trim(), start_date: f.start, end_date: f.end, amount_paise: parseRupees(f.amount) ?? 0, remind_days_before: Number(f.remind) }
      return contract ? api.patch(p`/contracts/${contract.id}`, data) : api.post('/contracts', { ...data, status: 'active' })
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['contracts'] }); qc.invalidateQueries({ queryKey: ['renewals'] }); toast('Saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/contracts/${contract!.id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['contracts'] }); onClose() }, onError: toastError })
  function submit() {
    const e: Record<string, string> = {}
    if (!who) e.who = 'Pick the customer'
    if (!f.title.trim()) e.title = 'Say what it covers'
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.start)) e.start = 'Pick a date'
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.end) || f.end < f.start) e.end = 'End must be after start'
    if (f.amount && parseRupees(f.amount) === null) e.amount = 'Enter an amount like 3600'
    const r = Number(f.remind); if (!Number.isInteger(r) || r < 0 || r > 365) e.remind = '0 to 365 days'
    setErrs(e); if (!Object.keys(e).length) save.mutate()
  }
  return (
    <Modal open onClose={onClose} title={contract ? 'Edit contract' : 'Add contract'}
      footer={<>{contract && canDelete && <Button variant="danger" className="mr-auto" onClick={() => confirm('Delete this contract?') && del.mutate()}>Delete</Button>}<Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} error={errs.who} required />
        <div className="grid grid-cols-2 gap-3">
          <Field label="Type"><Select value={f.kind} onChange={set('kind')}>{Object.entries(KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
          <Field label="Covers" required error={errs.title}><Input value={f.title} onChange={set('title')} maxLength={200} placeholder="12 UPS units" /></Field>
          <Field label="Start" error={errs.start}><Input type="date" value={f.start} onChange={set('start')} /></Field>
          <Field label="Ends" error={errs.end}><Input type="date" value={f.end} onChange={set('end')} /></Field>
          <Field label="Value (₹)" error={errs.amount}><Input value={f.amount} onChange={set('amount')} inputMode="decimal" /></Field>
          <Field label="Remind days before" error={errs.remind}><Input value={f.remind} onChange={set('remind')} inputMode="numeric" /></Field>
        </div>
      </div>
    </Modal>
  )
}

function RenewModal({ contract, invoicing, onClose }: { contract: Contract; invoicing: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [months, setMonths] = useState('12')
  const [amount, setAmount] = useState(paiseToInput(contract.amount_paise))
  const [invoice, setInvoice] = useState(invoicing)
  const [gst, setGst] = useState('18')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => api.post<{ contract: Contract; invoice?: { id: string; number: string } }>(p`/contracts/${contract.id}/renew`, { months: Number(months), amount_paise: parseRupees(amount) ?? 0, invoice, gst_rate: Number(gst) }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['contracts'] }); qc.invalidateQueries({ queryKey: ['renewals'] }); toast(r.invoice ? `Renewed. Invoice ${r.invoice.number} raised` : `Renewed till ${fmtDate(r.contract.end_date)}`); onClose() },
    onError: toastError,
  })
  return (
    <Modal open onClose={onClose} title={`Renew · ${contract.title}`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      const m = Number(months)
      if (!Number.isInteger(m) || m < 1 || m > 60) return setErr('1 to 60 months')
      if (amount && parseRupees(amount) === null) return setErr('Enter an amount like 3600')
      setErr(null); save.mutate()
    }}>Renew</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="For how many months"><Input value={months} onChange={(e) => setMonths(e.target.value)} inputMode="numeric" /></Field>
          <Field label="Amount (₹)"><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" /></Field>
        </div>
        {invoicing && <Check label="Raise the renewal invoice" checked={invoice} onChange={setInvoice} />}
        {invoicing && invoice && <Field label="GST rate"><Select value={gst} onChange={(e) => setGst(e.target.value)}>{[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}</Select></Field>}
        {err && <div className="text-[13px] text-bad">{err}</div>}
        <p className="m-0 text-[12px] text-muted">The new term starts the day after {fmtDate(contract.end_date)}.</p>
      </div>
    </Modal>
  )
}
