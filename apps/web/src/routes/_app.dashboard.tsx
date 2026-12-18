import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useBranch, useCurrentMe } from '~/components/AppShell'
import { Bar, Button, Card, Chip, ErrorBox, FlagChip, Kpi, Loading, PageHeader, Segmented } from '~/components/ui'
import { Icon } from '~/components/icons'
import { api } from '~/lib/api'
import { addDays, fmtTime, inr, inrShort, todayIST } from '~/lib/format'
import { can, isOn } from '~/lib/flags'
import { useI18n } from '~/lib/i18n'
import { downloadCsv } from '~/lib/csv'

export const Route = createFileRoute('/_app/dashboard')({ component: Dashboard })

interface Dash {
  from: string; to: string
  contacts: { total: number; leads: number; customers: number; new_in_range: number }
  pipeline: { open_count: number; open_value_paise: number; won_count: number; won_value_paise: number; lost_count: number }
  by_stage: Array<{ stage: string; count: number; value_paise: number }> | null
  sources: Array<{ source: string; count: number; won: number; conversion_pct: number }> | null
  sales_by_person: Array<{ id: string; name: string; target_paise: number; won_value_paise: number; won_count: number; open_count: number }> | null
  dues: { outstanding_paise: number; invoices: number; overdue_paise: number } | null
  invoiced: { total_paise: number; count: number } | null
  khata_outstanding_paise: number | null
  today_cash: { in_paise: number; out_paise: number } | null
  my_followups: { overdue: number; today: number } | null
  hot_leads: Array<{ id: string; name: string; phone: string; score: number }> | null
}
interface Due { id: string; number: string; due_paise: number; days_overdue: number; contact_name: string; contact_id: string }
type Range = 'today' | 'month' | 'quarter'

function rangeDates(r: Range): { from: string; to: string } {
  const to = todayIST()
  if (r === 'today') return { from: to, to }
  if (r === 'month') return { from: to.slice(0, 8) + '01', to }
  return { from: addDays(to, -89), to }
}
const greet = () => {
  const h = Number(new Intl.DateTimeFormat('en-IN', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }).format(new Date()))
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'
}

function Dashboard() {
  const me = useCurrentMe()
  const { t } = useI18n()
  const [range, setRange] = useState<Range>('month')
  const [branch] = useBranch()
  const { from, to } = rangeDates(range)
  // The API's default range ends on the UTC date, which misses bills issued after midnight in India, so we always send dates.
  const q = useQuery({ queryKey: ['dashboard', range, branch, from], queryFn: () => api.get<Dash>('/reports/dashboard', { from, to, branch_id: branch || undefined }) })
  const dues = useQuery({ queryKey: ['dues'], queryFn: () => api.get<Due[]>('/dues'), enabled: isOn(me.flags, 'payments') })
  const tasks = useQuery({ queryKey: ['tasks-today'], queryFn: () => api.get<any[]>('/tasks/today'), enabled: isOn(me.flags, 'followups') })
  const hot = useQuery({ queryKey: ['hot-leads'], queryFn: () => api.get<any[]>('/leads/hot'), enabled: isOn(me.flags, 'lead_scoring') })
  const branches = useQuery({ queryKey: ['report-branches', from], queryFn: () => api.get<any[]>('/reports/branches', { from, to }), enabled: isOn(me.flags, 'multi_branch') && can(me.permissions, me.user.role, 'reports') })

  const d = q.data
  const dueList = dues.data ?? []
  const buckets = [
    { label: 'Not yet due', v: dueList.filter((x) => x.days_overdue <= 0).reduce((s, x) => s + x.due_paise, 0) },
    { label: '1 to 30 days', v: dueList.filter((x) => x.days_overdue >= 1 && x.days_overdue <= 30).reduce((s, x) => s + x.due_paise, 0) },
    { label: '31 to 60 days', v: dueList.filter((x) => x.days_overdue > 30 && x.days_overdue <= 60).reduce((s, x) => s + x.due_paise, 0) },
    { label: 'Over 60 days', v: dueList.filter((x) => x.days_overdue > 60).reduce((s, x) => s + x.due_paise, 0) },
  ]
  const owed = dueList.reduce((s, x) => s + x.due_paise, 0)
  const over30 = buckets[2]!.v + buckets[3]!.v
  const customersOwing = new Set(dueList.map((x) => x.contact_id)).size
  const people = d?.sales_by_person ?? []
  const maxPerson = Math.max(1, ...people.map((p) => p.won_value_paise))
  const sources = d?.sources ?? []
  const maxSource = Math.max(1, ...sources.map((s) => s.count))
  const hotLeads = (d?.hot_leads ?? hot.data ?? []).slice(0, 4)
  const winRate = d && d.contacts.new_in_range ? Math.round((d.pipeline.won_count / d.contacts.new_in_range) * 1000) / 10 : 0

  function exportCsv() {
    if (!d) return
    downloadCsv(`dashboard-${from}-to-${to}.csv`, [
      ['Metric', 'Value'],
      ['From', d.from], ['To', d.to],
      ['Invoiced (₹)', String((d.invoiced?.total_paise ?? 0) / 100)], ['Invoices', String(d.invoiced?.count ?? 0)],
      ['New contacts', String(d.contacts.new_in_range)], ['Deals won', String(d.pipeline.won_count)], ['Won value (₹)', String(d.pipeline.won_value_paise / 100)],
      ['Open deals', String(d.pipeline.open_count)], ['Open value (₹)', String(d.pipeline.open_value_paise / 100)], ['Money owed (₹)', String(owed / 100)],
      [], ['Person', 'Won (₹)', 'Target (₹)', 'Won deals', 'Open deals'],
      ...people.map((p) => [p.name, String(p.won_value_paise / 100), String(p.target_paise / 100), String(p.won_count), String(p.open_count)]),
    ])
  }

  return (
    <>
      <PageHeader title={`${greet()}, ${me.user.name.split(' ')[0]}`}
        sub={`${new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(new Date())} · ${branch ? 'One branch' : 'All branches'}`}
        actions={<>
          <Segmented<Range> label="Period" value={range} onChange={setRange} options={[{ value: 'today', label: 'Today' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }]} />
          <Button icon="download" onClick={exportCsv} disabled={!d}>{t('action.export')}</Button>
          {isOn(me.flags, 'contacts') && <Link to="/contacts" search={{ new: 1 }} className="inline-flex items-center gap-1.5 rounded-[8px] bg-[#F5A524] px-4 py-[9px] text-[14px] font-semibold text-[#121C1B] no-underline hover:bg-[#E08A0B] hover:text-[#121C1B]"><Icon name="plus" size={16} />{t('action.addlead')}</Link>}
        </>} />
      {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} onRetry={() => q.refetch()} /> : d && (
        <>
          <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
            <Kpi label={range === 'today' ? 'Sales today' : range === 'month' ? 'Sales this month' : 'Sales this quarter'} value={inr(d.invoiced?.total_paise ?? 0)} hint={`${d.invoiced?.count ?? 0} invoices`} />
            <Kpi label="New leads" value={d.contacts.new_in_range} hint={`${d.contacts.leads} leads · ${d.contacts.customers} customers in all`} />
            <Kpi label="Leads won" value={`${winRate}%`} hint={`${d.pipeline.won_count} of ${d.contacts.new_in_range} converted · ${inrShort(d.pipeline.won_value_paise)}`} />
            <Kpi label="Money owed" value={inr(owed)} tone={over30 ? 'bad' : undefined} hint={`${customersOwing} customers · ${inr(over30)} over 30 days`} />
          </div>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card title="Sales by person" sub={`${d.from} to ${d.to}${branch ? '' : ', all branches'}`}>
              {!people.length ? <p className="text-muted text-[13px]">No salespeople yet.</p> : (
                <div className="flex flex-col gap-2.5">
                  {people.map((p) => (
                    <div key={p.id}>
                      <div className="flex justify-between text-[13px]"><span>{p.name}</span><span className="font-semibold money">{inrShort(p.won_value_paise)}</span></div>
                      <Bar value={p.won_value_paise} max={maxPerson} />
                    </div>
                  ))}
                </div>
              )}
            </Card>
            <Card title="Where leads come from" sub={`${sources.reduce((s, x) => s + x.count, 0)} leads in this period`}>
              {!sources.length ? <p className="text-muted text-[13px]">No leads in this period.</p> : (
                <div className="flex flex-col gap-2.5">
                  {sources.map((s) => (
                    <div key={s.source}>
                      <div className="flex justify-between text-[13px]"><span className="capitalize">{s.source.replace(/_/g, ' ')}</span><span><b>{s.count}</b> <span className="text-muted">· {s.conversion_pct}% won</span></span></div>
                      <Bar value={s.count} max={maxSource} tone="marigold" />
                    </div>
                  ))}
                </div>
              )}
            </Card>
            <Card title="What to do next" actions={isOn(me.flags, 'ai_assistant') ? <FlagChip no={15} name="AI assistant" /> : undefined}>
              <div className="flex flex-col gap-3 text-[14px]">
                {hotLeads.map((h) => (
                  <div key={h.id} className="flex items-start justify-between gap-2">
                    <span><b>{h.name}</b> is a hot lead (score {h.score}). Call while they're interested.</span>
                    <Link to="/contacts/$id" params={{ id: h.id }} className="shrink-0 text-[13px] font-semibold">Open</Link>
                  </div>
                ))}
                {dueList.filter((x) => x.days_overdue > 0).slice(0, 2).map((x) => (
                  <div key={x.id} className="flex items-start justify-between gap-2">
                    <span><b>{x.contact_name}</b> owes {inr(x.due_paise)} for {x.days_overdue} days.</span>
                    <Link to="/payments" className="shrink-0 text-[13px] font-semibold">Remind</Link>
                  </div>
                ))}
                {(d.my_followups?.overdue ?? 0) > 0 && (
                  <div className="flex items-start justify-between gap-2"><span>{d.my_followups!.overdue} follow-ups are overdue.</span><Link to="/followups" className="shrink-0 text-[13px] font-semibold">See them</Link></div>
                )}
                {!hotLeads.length && !dueList.some((x) => x.days_overdue > 0) && !(d.my_followups?.overdue) && <p className="m-0 text-muted text-[13px]">You're all caught up.</p>}
                {isOn(me.flags, 'ai_assistant') && <Link to="/assistant" className="text-[13px] font-semibold">Ask the AI assistant</Link>}
              </div>
            </Card>
            {isOn(me.flags, 'payments') && (
              <Card title="Dues by age" sub={`${inr(owed)} owed`}>
                <div className="flex flex-col gap-2.5">
                  {buckets.map((b, i) => (
                    <div key={b.label}>
                      <div className="flex justify-between text-[13px]"><span>{b.label}</span><span className="font-semibold money">{inr(b.v)}</span></div>
                      <Bar value={b.v} max={Math.max(1, owed)} tone={i >= 2 ? 'red' : i === 1 ? 'marigold' : 'teal'} />
                    </div>
                  ))}
                </div>
              </Card>
            )}
            {isOn(me.flags, 'followups') && (
              <Card title="Today's follow-ups" actions={<Link to="/followups" className="text-[13px] font-semibold">See all</Link>}>
                {!tasks.data?.length ? <p className="m-0 text-[13px] text-muted">Nothing due today{d.my_followups?.today ? ` for you · ${d.my_followups.today} on your team's list` : ''}.</p> : (
                  <ul className="m-0 flex flex-col gap-2 p-0">
                    {tasks.data.slice(0, 6).map((tk) => (
                      <li key={tk.id} className="flex list-none justify-between gap-2 text-[14px]">
                        <span>{tk.contact_name ? <b>{tk.contact_name} · </b> : null}{tk.title}</span>
                        <span className="shrink-0 text-muted">{fmtTime(tk.due_at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            )}
            {isOn(me.flags, 'multi_branch') && (
              <Card title="Branches" actions={<FlagChip no={28} name="Multi-branch" />} pad={false}>
                <table className="t">
                  <thead><tr><th>Branch</th><th className="n">Sales</th><th className="n">Owed</th></tr></thead>
                  <tbody>{(branches.data ?? []).map((b) => <tr key={b.id}><td>{b.name}</td><td className="n">{inr(b.sales_paise)}</td><td className="n">{inr(b.dues_paise)}</td></tr>)}</tbody>
                </table>
              </Card>
            )}
          </div>
          <Card title="Targets this month">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {people.filter((p) => p.target_paise > 0).map((p) => {
                const pct = Math.round((p.won_value_paise / p.target_paise) * 100)
                return (
                  <div key={p.id}>
                    <div className="flex justify-between text-[13px]"><span>{p.name} · {inrShort(p.won_value_paise)} of {inrShort(p.target_paise)}</span><Chip tone={pct >= 80 ? 'green' : pct >= 50 ? 'amber' : 'gray'}>{pct}%</Chip></div>
                    <Bar value={p.won_value_paise} max={p.target_paise} />
                  </div>
                )
              })}
              {!people.some((p) => p.target_paise > 0) && <p className="m-0 text-[13px] text-muted">Set targets in Staff & roles.</p>}
            </div>
          </Card>
          <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
            <Kpi label="Pipeline value" value={inrShort(d.pipeline.open_value_paise)} hint={`${d.pipeline.open_count} open deals`} />
            <Kpi label="Today's cash" value={d.today_cash ? inr(d.today_cash.in_paise - d.today_cash.out_paise) : '—'} hint={d.today_cash ? `${inr(d.today_cash.in_paise)} in · ${inr(d.today_cash.out_paise)} out` : 'Not available'} />
            <Kpi label="Khata outstanding" value={d.khata_outstanding_paise === null ? '—' : inr(d.khata_outstanding_paise)} hint="Customers who owe you" />
            <Kpi label="Contacts" value={d.contacts.total} hint={`${d.contacts.leads} leads · ${d.contacts.customers} customers`} />
          </div>
        </>
      )}
    </>
  )
}
