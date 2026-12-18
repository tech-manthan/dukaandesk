import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { TaskForm, type Task } from '~/components/forms'
import { staffName, useStaff, type Contact } from '~/components/shared'
import { Button, Card, Chip, Empty, ErrorBox, Loading, PageHeader, Segmented, Tabs, toast, toastError } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { isQueued, listWithCache, writeOrQueue } from '~/lib/desktop'
import { addDays, fmtDate, fmtTime, todayIST } from '~/lib/format'

export const Route = createFileRoute('/_app/followups')({ component: Followups })

type Bucket = 'today' | 'overdue' | 'upcoming' | 'done'
const istDay = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso))

/** Splits open tasks into overdue (an earlier day), today and upcoming, by the India date. */
export function bucketTasks<T extends { due_at: string; status: string }>(tasks: T[], now = new Date()) {
  const today = todayIST(now)
  const out = { overdue: [] as T[], today: [] as T[], upcoming: [] as T[] }
  for (const t of tasks) {
    if (t.status !== 'open') continue
    const day = istDay(t.due_at)
    ;(day < today ? out.overdue : day === today ? out.today : out.upcoming).push(t)
  }
  return out
}

function Followups() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const staff = useStaff()
  const [who, setWho] = useState<'mine' | 'team'>('mine')
  const [tab, setTab] = useState<Bucket>('today')
  const [day, setDay] = useState<string | null>(null)
  const [form, setForm] = useState<{ task?: Task } | null>(null)
  const assignee = who === 'mine' ? me.user.id : undefined
  const open = useQuery({ queryKey: ['tasks', 'open', assignee], queryFn: () => listWithCache<Task>('tasks', () => api.get<Paged<Task>>('/tasks', { status: 'open', assignee_id: assignee, limit: 500 })) })
  const done = useQuery({ queryKey: ['tasks', 'done', assignee], queryFn: () => api.get<Paged<Task>>('/tasks', { status: 'done', assignee_id: assignee, limit: 50 }), enabled: tab === 'done' })
  const contacts = useQuery({ queryKey: ['contacts', 'names'], queryFn: () => api.get<Paged<Contact>>('/contacts', { limit: 500 }), staleTime: 5 * 60_000 })
  const names = useMemo(() => new Map((contacts.data?.items ?? []).map((c) => [c.id, c.name])), [contacts.data])
  const markDone = useMutation({
    mutationFn: (t: Task) => writeOrQueue('tasks', 'update', t.id, { status: 'done' }, () => api.post(p`/tasks/${t.id}/done`, {})),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['tasks'] }); qc.invalidateQueries({ queryKey: ['tasks-today'] }); toast(isQueued(r) ? 'Marked done offline' : 'Done') },
    onError: toastError,
  })
  const b = bucketTasks(open.data?.items ?? [])
  const today = todayIST()
  const week = Array.from({ length: 7 }, (_, i) => addDays(today, i - 3))
  const perDay = (d: string) => (open.data?.items ?? []).filter((t) => istDay(t.due_at) === d).length
  const rows = day ? (open.data?.items ?? []).filter((t) => istDay(t.due_at) === day) : tab === 'done' ? (done.data?.items ?? []) : b[tab as Exclude<Bucket, 'done'>]

  return (
    <>
      <PageHeader title="Follow-ups and reminders" sub={`${b.today.length} today · ${b.overdue.length} overdue`}
        actions={<><Segmented value={who} onChange={setWho} label="Whose" options={[{ value: 'mine', label: 'Mine' }, { value: 'team', label: 'Team' }]} /><Button variant="add" icon="plus" onClick={() => setForm({})}>Add follow-up</Button></>} />
      <div className="grid grid-cols-7 gap-2">
        {week.map((d) => {
          const dt = new Date(d + 'T00:00:00Z')
          const n = perDay(d)
          return (
            <button key={d} type="button" onClick={() => setDay(day === d ? null : d)} aria-pressed={day === d}
              className={`rounded-[10px] border px-2 py-2 text-left ${day === d ? 'border-[#0B6E69] bg-[#E8F5F3]' : d === today ? 'border-[#F5A524] bg-white' : 'border-line bg-white'}`}>
              <div className="text-[13px] font-semibold">{new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt)}</div>
              <div className="text-[12px] text-muted">{n} {n === 1 ? 'task' : 'tasks'}</div>
            </button>
          )
        })}
      </div>
      <Card pad={false}>
        <div className="px-4 pt-2">
          <Tabs<Bucket> value={day ? ('' as Bucket) : tab} onChange={(v) => { setDay(null); setTab(v) }} tabs={[
            { value: 'today', label: 'Today', count: b.today.length }, { value: 'overdue', label: 'Overdue', count: b.overdue.length },
            { value: 'upcoming', label: 'Upcoming', count: b.upcoming.length }, { value: 'done', label: 'Done' }]} />
        </div>
        {open.isLoading ? <Loading /> : open.error ? <div className="p-4"><ErrorBox error={open.error} onRetry={() => open.refetch()} /></div> : !rows.length ? <Empty icon="check" title={tab === 'overdue' ? 'Nothing overdue' : 'Nothing here'} /> : (
          <table className="t">
            <thead><tr><th className="w-8" /><th>Task</th><th>Contact</th><th>Due</th><th>Owner</th><th>Remind by</th><th /></tr></thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id}>
                  <td>{t.status === 'open' && <input type="checkbox" className="h-4 w-4 accent-[#0B6E69]" aria-label={`Mark done: ${t.title}`} disabled={markDone.isPending} onChange={() => markDone.mutate(t)} />}</td>
                  <td className={t.status === 'done' ? 'text-muted line-through' : 'font-semibold'}>{t.title}</td>
                  <td>{t.contact_id ? <Link to="/contacts/$id" params={{ id: t.contact_id }}>{t.contact_name ?? names.get(t.contact_id) ?? 'Open'}</Link> : '—'}</td>
                  <td className={b.overdue.includes(t) ? 'text-bad' : ''}>{istDay(t.due_at) === today ? fmtTime(t.due_at) : `${fmtDate(t.due_at)} ${fmtTime(t.due_at)}`}</td>
                  <td>{staffName(staff.data, t.assignee_id)}</td>
                  <td><div className="flex gap-1">{(t.remind_via ?? []).map((r) => <Chip key={r} small tone={r === 'whatsapp' ? 'green' : 'gray'}>{r === 'whatsapp' ? 'WhatsApp' : r === 'app' ? 'App' : r}</Chip>)}</div></td>
                  <td>{t.status === 'open' && <button type="button" className="text-[13px] font-semibold text-[#0B6E69]" onClick={() => setForm({ task: t })}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <TaskForm open={!!form} onClose={() => setForm(null)} task={form?.task} />
    </>
  )
}
