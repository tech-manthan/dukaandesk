import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Button, Card, Check, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, PageHeader, StatusChip, Tabs, toast, toastError } from '~/components/ui'
import { adminApi, p } from '~/lib/api'
import { fmtDate, inr, paiseToInput, parseRupees } from '~/lib/format'

export const Route = createFileRoute('/admin/plans')({ component: Plans })

interface Plan { code: string; name: string; active: boolean; tenants: number; features: string[]; max_users: number; max_contacts: number; price_paise: number }
interface Sub { id: string; tenant_id: string; tenant_name?: string; plan_code?: string; amount_paise: number; status: string; period_start?: string; period_end?: string; due_date?: string; created_at: string }

function Plans() {
  const qc = useQueryClient()
  const plans = useQuery({ queryKey: ['admin', 'plans'], queryFn: () => adminApi.get<Plan[]>('/plans') })
  const flags = useQuery({ queryKey: ['admin', 'flags'], queryFn: () => adminApi.get<Array<{ key: string; name: string; platform: boolean }>>('/flags') })
  const overview = useQuery({ queryKey: ['admin', 'overview'], queryFn: () => adminApi.get<{ mrr_paise: number; by_status: Array<{ status: string; count: number }> }>('/overview') })
  const [tab, setTab] = useState<'due' | 'all'>('due')
  const subs = useQuery({ queryKey: ['admin', 'subs', tab], queryFn: () => adminApi.get<Sub[]>('/subscriptions', tab === 'due' ? { status: 'due' } : undefined) })
  const [edit, setEdit] = useState<Plan | null>(null)
  const mark = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'paid' | 'waived' }) => adminApi.post(p`/subscriptions/${id}/mark`, { status }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin', 'subs'] }); toast('Bill updated') }, onError: toastError,
  })
  const names = new Map((flags.data ?? []).map((f) => [f.key, f.name]))
  if (plans.isLoading) return <Loading />
  if (plans.error) return <ErrorBox error={plans.error} />
  return (
    <>
      <PageHeader title="Plans and billing" sub="What each plan turns on, and who is paying" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Kpi label="Monthly revenue" value={inr(overview.data?.mrr_paise ?? 0)} />
        <Kpi label="Trials" value={overview.data?.by_status.find((s) => s.status === 'trial')?.count ?? 0} />
        <Kpi label="Bills due" value={tab === 'due' ? subs.data?.length ?? 0 : '—'} />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {(plans.data ?? []).map((pl) => (
          <Card key={pl.code} title={<>{pl.name} <span className="text-[13px] font-normal text-muted">{pl.tenants} businesses</span></>} sub={`${inr(pl.price_paise)} a month + GST · ${pl.max_users} users · ${pl.max_contacts.toLocaleString('en-IN')} contacts`}>
            <ul className="m-0 columns-2 pl-4 text-[13px]">{pl.features.map((f) => <li key={f}>{names.get(f) ?? f}</li>)}</ul>
            <div className="mt-3 flex items-center gap-2"><Button small onClick={() => setEdit(pl)}>Edit plan</Button>{!pl.active && <StatusChip status="inactive" />}<Link to="/admin/flags" className="text-[13px]">See flags</Link></div>
          </Card>
        ))}
      </div>
      <Card title="Subscription bills" pad={false}>
        <div className="px-4"><Tabs value={tab} onChange={setTab} tabs={[{ value: 'due', label: 'Due' }, { value: 'all', label: 'All' }]} /></div>
        {subs.isLoading ? <Loading /> : !subs.data?.length ? <Empty icon="rupee" title="No bills here" /> : (
          <table className="t"><thead><tr><th>Business</th><th>Plan</th><th>Period</th><th className="text-right">Amount</th><th>Status</th><th /></tr></thead>
            <tbody>{subs.data.map((s) => (
              <tr key={s.id}>
                <td><Link to="/admin/businesses/$id" params={{ id: s.tenant_id }}>{s.tenant_name ?? 'Business'}</Link></td><td>{s.plan_code ?? '—'}</td>
                <td>{s.period_start ? `${fmtDate(s.period_start)} – ${fmtDate(s.period_end)}` : fmtDate(s.created_at)}</td>
                <td className="money text-right">{inr(s.amount_paise)}</td><td><StatusChip status={s.status} /></td>
                <td className="text-right">{s.status === 'due' && <><Button small onClick={() => mark.mutate({ id: s.id, status: 'paid' })}>Mark paid</Button> <Button small variant="ghost" onClick={() => confirm('Waive this bill?') && mark.mutate({ id: s.id, status: 'waived' })}>Waive</Button></>}</td>
              </tr>
            ))}</tbody></table>
        )}
      </Card>
      {edit && <PlanForm plan={edit} modules={(flags.data ?? []).filter((f) => !f.platform)} onClose={() => setEdit(null)} />}
    </>
  )
}

function PlanForm({ plan, modules, onClose }: { plan: Plan; modules: Array<{ key: string; name: string }>; onClose: () => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState(plan.name)
  const [price, setPrice] = useState(paiseToInput(plan.price_paise))
  const [users, setUsers] = useState(String(plan.max_users))
  const [contacts, setContacts] = useState(String(plan.max_contacts))
  const [features, setFeatures] = useState<string[]>(plan.features)
  const [active, setActive] = useState(plan.active)
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => adminApi.put(p`/plans/${plan.code}`, { name: name.trim(), price_paise: parseRupees(price), max_users: Number(users), max_contacts: Number(contacts), features, active }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin'] }); toast('Plan saved'); onClose() }, onError: toastError,
  })
  return (
    <Modal open onClose={onClose} wide title={`Edit ${plan.name}`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      if (!name.trim()) return setErr('Name the plan')
      if (parseRupees(price) === null) return setErr('Enter a price like 1499')
      if (!(Number.isInteger(Number(users)) && Number(users) >= 1)) return setErr('Users: a whole number, 1 or more')
      if (!(Number.isInteger(Number(contacts)) && Number(contacts) >= 1)) return setErr('Contacts: a whole number, 1 or more')
      if (plan.tenants > 0 && !confirm(`${plan.tenants} businesses are on this plan. Their modules change at once. Save?`)) return
      setErr(null); save.mutate()
    }}>Save plan</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} /></Field>
          <Field label="Price a month (₹)"><Input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" /></Field>
          <Field label="Most users"><Input value={users} onChange={(e) => setUsers(e.target.value)} inputMode="numeric" /></Field>
          <Field label="Most contacts"><Input value={contacts} onChange={(e) => setContacts(e.target.value)} inputMode="numeric" /></Field>
        </div>
        <Field label="Modules in this plan"><div className="grid grid-cols-2 gap-1 md:grid-cols-3">{modules.map((m) => <Check key={m.key} label={m.name} checked={features.includes(m.key)} onChange={(v) => setFeatures(v ? [...features, m.key] : features.filter((x) => x !== m.key))} />)}</div></Field>
        <Check label="Offered on the sign-up page" checked={active} onChange={setActive} />
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}
