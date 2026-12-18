import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Bar, Button, Card, ErrorBox, Kpi, Loading, PageHeader } from '~/components/ui'
import { adminApi } from '~/lib/api'
import { downloadCsv } from '~/lib/csv'
import { inr } from '~/lib/format'

export const Route = createFileRoute('/admin/usage')({ component: Usage })

interface Overview {
  by_plan: Array<{ plan_code: string; count: number }>; by_status: Array<{ status: string; count: number }>
  feature_usage: Array<{ key: string; name: string; of: number; tenants_on: number }>; mrr_paise: number
  signups_30d: Array<{ day: string; count: number }>; totals: { users: number; tenants: number; contacts: number; invoices: number; messages_7d: number }
}

function Usage() {
  const o = useQuery({ queryKey: ['admin', 'overview'], queryFn: () => adminApi.get<Overview>('/overview') })
  if (o.isLoading) return <Loading />
  if (o.error || !o.data) return <ErrorBox error={o.error} />
  const d = o.data
  const maxSign = Math.max(1, ...d.signups_30d.map((s) => s.count))
  return (
    <>
      <PageHeader title="Usage" sub="How businesses use DukaanDesk"
        actions={<Button icon="download" onClick={() => downloadCsv('module-usage.csv', [['Module', 'Businesses with it on', 'Of'], ...d.feature_usage.map((f) => [f.name, f.tenants_on, f.of])])}>Export CSV</Button>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-5">
        <Kpi label="Businesses" value={d.totals.tenants} /><Kpi label="People" value={d.totals.users} /><Kpi label="Contacts" value={d.totals.contacts.toLocaleString('en-IN')} />
        <Kpi label="Invoices" value={d.totals.invoices.toLocaleString('en-IN')} /><Kpi label="Messages (7 days)" value={d.totals.messages_7d.toLocaleString('en-IN')} />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title="Modules switched on" pad={false}>
          <table className="t"><tbody>{d.feature_usage.map((f) => (
            <tr key={f.key}><td className="w-[40%]">{f.name}</td><td><Bar value={f.tenants_on} max={f.of} /></td><td className="text-right text-muted">{f.tenants_on} / {f.of}</td></tr>
          ))}</tbody></table>
        </Card>
        <div className="flex flex-col gap-4">
          <Card title="Sign-ups, last 30 days">
            {!d.signups_30d.length ? <div className="text-muted">None</div> : (
              <div className="flex h-[140px] items-end gap-1" role="img" aria-label="Sign-ups per day">
                {d.signups_30d.map((s) => <div key={s.day} title={`${s.day}: ${s.count}`} className="flex-1 rounded-t bg-[#0B6E69]" style={{ height: `${(s.count / maxSign) * 100}%`, minWidth: 6 }} />)}
              </div>
            )}
          </Card>
          <Card title="By plan and status">
            <div className="grid grid-cols-2 gap-4 text-[14px]">
              <ul className="m-0 list-none p-0">{d.by_plan.map((x) => <li key={x.plan_code} className="flex justify-between"><span className="capitalize">{x.plan_code}</span><b>{x.count}</b></li>)}</ul>
              <ul className="m-0 list-none p-0">{d.by_status.map((x) => <li key={x.status} className="flex justify-between"><span className="capitalize">{x.status}</span><b>{x.count}</b></li>)}</ul>
            </div>
            <div className="mt-3 text-[14px]">Monthly revenue: <b>{inr(d.mrr_paise)}</b></div>
          </Card>
        </div>
      </div>
    </>
  )
}
