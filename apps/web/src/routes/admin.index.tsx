import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Chip, Empty, ErrorBox, Input, Kpi, Loading, PageHeader, Segmented, Select, StatusChip, useDebounced, Card } from '~/components/ui'
import { adminApi } from '~/lib/api'
import { inr, relTime, titleCase } from '~/lib/format'

export const Route = createFileRoute('/admin/')({ component: Businesses })

export interface AdminTenant { id: string; name: string; slug: string; plan_code: string; status: string; industry: string; state_code: string; users: number; contacts: number; invoices: number; created_at: string; last_active: string | null; trial_ends_at: string | null }
interface Plan { code: string; name: string; price_paise: number }

function Businesses() {
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('')
  const [plan, setPlan] = useState('')
  const [sort, setSort] = useState<'active' | 'new'>('active')
  const dq = useDebounced(q, 300)
  const list = useQuery({ queryKey: ['admin', 'tenants', dq, status, plan], queryFn: () => adminApi.get<AdminTenant[]>('/tenants', { q: dq || undefined, status: status || undefined, plan: plan || undefined }) })
  const all = useQuery({ queryKey: ['admin', 'tenants', 'all'], queryFn: () => adminApi.get<AdminTenant[]>('/tenants') })
  const plans = useQuery({ queryKey: ['admin', 'plans'], queryFn: () => adminApi.get<Plan[]>('/plans') })
  const overview = useQuery({ queryKey: ['admin', 'overview'], queryFn: () => adminApi.get<{ mrr_paise: number }>('/overview') })
  const price = (code: string) => plans.data?.find((p) => p.code === code)?.price_paise ?? 0
  const rows = [...(list.data ?? [])].sort((a, b) => sort === 'new' ? b.created_at.localeCompare(a.created_at) : (b.last_active ?? '').localeCompare(a.last_active ?? ''))
  const everyone = all.data ?? []
  const month = new Date().toISOString().slice(0, 7)
  return (
    <>
      <PageHeader title="Businesses" sub="Every business on DukaanDesk. Open one to see or change its features." />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label="Businesses" value={everyone.length} hint={`+${everyone.filter((t) => t.created_at.startsWith(month)).length} this month`} />
        <Kpi label="Paying" value={everyone.filter((t) => t.status === 'active').length} />
        <Kpi label="Monthly revenue" value={inr(overview.data?.mrr_paise ?? 0)} hint="From plan prices" />
        <Kpi label="On trial" value={everyone.filter((t) => t.status === 'trial').length} />
      </div>
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-3 p-4">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search business, slug or phone" aria-label="Search businesses" className="max-w-[280px]" />
          <Segmented value={status} onChange={setStatus} label="Status" options={[{ value: '', label: 'All' }, { value: 'trial', label: 'Trials' }, { value: 'active', label: 'Active' }, { value: 'suspended', label: 'Suspended' }]} />
          <Select aria-label="Plan" value={plan} onChange={(e) => setPlan(e.target.value)}><option value="">All plans</option>{(plans.data ?? []).map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select>
          <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as 'active' | 'new')}><option value="active">Sort: last active</option><option value="new">Newest first</option></Select>
        </div>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !rows.length ? <Empty icon="staff" title="No businesses match" /> : (
          <table className="t"><thead><tr><th>Business</th><th>Industry</th><th>Plan</th><th>Users</th><th>Contacts</th><th>Status</th><th className="text-right">Monthly</th><th>Last active</th></tr></thead>
            <tbody>{rows.map((t) => (
              <tr key={t.id}>
                <td><Link to="/admin/businesses/$id" params={{ id: t.id }} className="font-semibold">{t.name}</Link><div className="text-[12px] text-muted">{t.slug}</div></td>
                <td>{titleCase(t.industry ?? '')}</td><td><Chip tone="teal" small>{t.plan_code}</Chip></td><td>{t.users}</td><td>{t.contacts}</td>
                <td><StatusChip status={t.status} />{t.status === 'trial' && t.trial_ends_at && <div className="text-[12px] text-muted">ends {relTime(t.trial_ends_at)}</div>}</td>
                <td className="money text-right">{t.status === 'active' ? inr(price(t.plan_code)) : inr(0)}</td>
                <td className="text-muted">{t.last_active ? relTime(t.last_active) : '—'}</td>
              </tr>
            ))}</tbody></table>
        )}
      </Card>
    </>
  )
}
