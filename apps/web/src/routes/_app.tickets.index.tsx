import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { useContactNames } from '~/components/names'
import { ContactPicker, staffName, useStaff } from '~/components/shared'
import { Button, Card, Chip, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, PageHeader, Select, StatusChip, Tabs, Textarea, toast, toastError, useDebounced } from '~/components/ui'
import { api, type Paged } from '~/lib/api'
import { PRIORITY_TONE, type Ticket } from '~/lib/domain'
import { relTime, todayIST } from '~/lib/format'

const OPEN = ['open', 'in_progress', 'waiting']

export const Route = createFileRoute('/_app/tickets/')({
  validateSearch: (s: Record<string, unknown>): { new?: boolean; contact?: string } => ({
    new: s.new === true || s.new === 'true' || s.new === '1' ? true : undefined,
    contact: typeof s.contact === 'string' && /^[0-9a-f-]{36}$/i.test(s.contact) ? s.contact : undefined,
  }),
  component: Tickets,
})

function Tickets() {
  const me = useCurrentMe()
  const search = Route.useSearch()
  const nav = useNavigate()
  const [tab, setTab] = useState<'open' | 'mine' | 'closed'>('open')
  const [q, setQ] = useState('')
  const dq = useDebounced(q, 300)
  const staff = useStaff()
  const names = useContactNames()
  const list = useQuery({ queryKey: ['tickets', dq], queryFn: () => api.get<Paged<Ticket>>('/tickets', { limit: 500, q: dq || undefined }) })
  const all = list.data?.items ?? []
  const open = all.filter((t) => OPEN.includes(t.status))
  const rows = tab === 'open' ? open : tab === 'mine' ? all.filter((t) => t.assignee_id === me.user.id && OPEN.includes(t.status)) : all.filter((t) => !OPEN.includes(t.status))
  const today = todayIST()
  const fixedToday = all.filter((t) => t.resolved_at && new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(t.resolved_at)) === today)
  const avgH = (() => {
    const done = all.filter((t) => t.resolved_at)
    if (!done.length) return null
    const ms = done.reduce((s, t) => s + (new Date(t.resolved_at!).getTime() - new Date(t.created_at).getTime()), 0) / done.length
    return `${Math.floor(ms / 3.6e6)} h ${Math.round((ms % 3.6e6) / 6e4)} min`
  })()
  const close = () => nav({ to: '/tickets', search: {} })

  return (
    <>
      <PageHeader title="Support tickets" sub="Complaints and service requests, with WhatsApp updates to the customer"
        actions={<Button variant="add" icon="plus" onClick={() => nav({ to: '/tickets', search: { new: true } })}>New ticket</Button>} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Kpi label="Open tickets" value={open.length} hint={`${open.filter((t) => t.priority === 'high' || t.priority === 'urgent').length} high priority`} />
        <Kpi label="Fixed today" value={fixedToday.length} hint={avgH ? `Average ${avgH}` : undefined} />
        <Kpi label="Closed" value={all.length - open.length} />
      </div>
      <Card pad={false}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-3">
          <Tabs value={tab} onChange={setTab} tabs={[{ value: 'open', label: 'Open', count: open.length }, { value: 'mine', label: 'Mine' }, { value: 'closed', label: 'Closed' }]} />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tickets" aria-label="Search tickets" className="max-w-[260px]" />
        </div>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !rows.length ? <Empty icon="ticket" title="No tickets here" /> : (
          <table className="t"><thead><tr><th>Ticket</th><th>Customer</th><th>Problem</th><th>Priority</th><th>Assigned to</th><th>Status</th><th>Raised</th></tr></thead>
            <tbody>{rows.map((t) => (
              <tr key={t.id}>
                <td><Link to="/tickets/$id" params={{ id: t.id }} className="font-semibold">#{t.number}</Link></td>
                <td>{t.contact_id ? names.get(t.contact_id) ?? '—' : '—'}</td>
                <td>{t.subject}</td>
                <td><Chip tone={PRIORITY_TONE[t.priority] ?? 'gray'}>{t.priority}</Chip></td>
                <td>{t.assignee_id ? staffName(staff.data, t.assignee_id) : <span className="text-muted">Unassigned</span>}</td>
                <td><StatusChip status={t.status} /></td>
                <td className="text-muted">{relTime(t.created_at)}</td>
              </tr>
            ))}</tbody></table>
        )}
      </Card>
      {search.new && <NewTicket contactId={search.contact} onClose={close} />}
    </>
  )
}

function NewTicket({ contactId, onClose }: { contactId?: string; onClose: () => void }) {
  const qc = useQueryClient()
  const nav = useNavigate()
  const staff = useStaff()
  const names = useContactNames()
  const [who, setWho] = useState<{ id: string; name: string } | null>(contactId ? { id: contactId, name: names.get(contactId) ?? 'Selected contact' } : null)
  const [subject, setSubject] = useState('')
  const [desc, setDesc] = useState('')
  const [priority, setPriority] = useState('normal')
  const [assignee, setAssignee] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => api.post<Ticket>('/tickets', { contact_id: who?.id ?? null, subject: subject.trim(), description: desc.trim() || null, priority, assignee_id: assignee || null, status: 'open' }),
    onSuccess: (t) => { qc.invalidateQueries({ queryKey: ['tickets'] }); toast(`Ticket ${t.number} logged`); nav({ to: '/tickets/$id', params: { id: t.id } }) },
    onError: toastError,
  })
  return (
    <Modal open onClose={onClose} title="New ticket" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      if (subject.trim().length < 3) return setErr('Say what the problem is')
      setErr(null); save.mutate()
    }}>Log ticket</Button></>}>
      <div className="flex flex-col gap-3">
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} />
        <Field label="Problem" required error={err}><Input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} placeholder="Inverter not charging" /></Field>
        <Field label="Details"><Textarea value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={4000} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Priority"><Select value={priority} onChange={(e) => setPriority(e.target.value)}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option></Select></Field>
          <Field label="Assigned to"><Select value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">Unassigned</option>{(staff.data ?? []).filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        </div>
        <p className="m-0 text-[12px] text-muted">The customer gets the ticket number on WhatsApp.</p>
      </div>
    </Modal>
  )
}
