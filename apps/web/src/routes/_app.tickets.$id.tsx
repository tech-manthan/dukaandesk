import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { useContactNames } from '~/components/names'
import { useStaff } from '~/components/shared'
import { Button, Card, Chip, ErrorBox, Field, Loading, PageHeader, Select, Textarea, toast, toastError } from '~/components/ui'
import { api, p } from '~/lib/api'
import { can } from '~/lib/flags'
import { fmtDateTime } from '~/lib/format'
import { PRIORITY_TONE, type Ticket } from '~/lib/domain'

export const Route = createFileRoute('/_app/tickets/$id')({ component: TicketView })

const STEPS = [['open', 'Received'], ['in_progress', 'In progress'], ['waiting', 'Waiting for part'], ['resolved', 'Fixed'], ['closed', 'Closed']] as const
interface Update { id: string; body: string; user_id: string | null; created_at: string }

function TicketView() {
  const { id } = Route.useParams()
  const me = useCurrentMe()
  const qc = useQueryClient()
  const nav = useNavigate()
  const staff = useStaff()
  const names = useContactNames()
  const t = useQuery({ queryKey: ['ticket', id], queryFn: () => api.get<Ticket & { updates: Update[] }>(p`/tickets/${id}`) })
  const [status, setStatus] = useState('')
  const [assignee, setAssignee] = useState('')
  const [priority, setPriority] = useState('')
  const [note, setNote] = useState('')
  useEffect(() => { if (t.data) { setStatus(t.data.status); setAssignee(t.data.assignee_id ?? ''); setPriority(t.data.priority) } }, [t.data])
  const save = useMutation({
    mutationFn: (over?: { status: string }) => api.patch(p`/tickets/${id}`, { status: over?.status ?? status, assignee_id: assignee || null, priority, note: note.trim() || undefined }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ticket', id] }); qc.invalidateQueries({ queryKey: ['tickets'] }); setNote(''); toast('Saved') }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/tickets/${id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['tickets'] }); nav({ to: '/tickets' }) }, onError: toastError })
  if (t.isLoading) return <Loading />
  if (t.error || !t.data) return <ErrorBox error={t.error} />
  const k = t.data
  const at = STEPS.findIndex(([s]) => s === k.status)
  const staffName = (uid: string | null) => staff.data?.find((s) => s.id === uid)?.name ?? 'Team'
  return (
    <>
      <PageHeader title={<span>#{k.number} · {k.subject}</span>}
        sub={<>{k.contact_id ? <Link to="/contacts/$id" params={{ id: k.contact_id }}>{names.get(k.contact_id) ?? 'Customer'}</Link> : 'No customer'} · raised {fmtDateTime(k.created_at)}</>}
        actions={<><Chip tone={PRIORITY_TONE[k.priority] ?? 'gray'}>{k.priority}</Chip><Link to="/tickets" className="text-[14px]">All tickets</Link></>} />
      <ol className="flex flex-wrap gap-2" aria-label="Progress">
        {STEPS.map(([s, label], i) => (
          <li key={s} className={`rounded-full px-3 py-1 text-[13px] font-semibold ${i <= at ? 'bg-[#0B6E69] text-white' : 'bg-[#EDF0EF] text-muted'}`}>{label}</li>
        ))}
      </ol>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_360px]">
        <Card title="Updates">
          {k.description && <p className="mt-0 whitespace-pre-wrap">{k.description}</p>}
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {k.updates.map((u) => (
              <li key={u.id} className="border-l-2 border-[#C9E9E4] pl-3">
                <div className="text-[12px] text-muted">{staffName(u.user_id)} · {fmtDateTime(u.created_at)}</div>
                <div className="whitespace-pre-wrap">{u.body}</div>
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Update ticket">
          <div className="flex flex-col gap-3">
            <Field label="Status"><Select value={status} onChange={(e) => setStatus(e.target.value)}>{STEPS.map(([s, l]) => <option key={s} value={s}>{l}</option>)}</Select></Field>
            <Field label="Assigned to"><Select value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">Unassigned</option>{(staff.data ?? []).filter((s) => s.active || s.id === assignee).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
            <Field label="Priority"><Select value={priority} onChange={(e) => setPriority(e.target.value)}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option></Select></Field>
            <Field label="Note" hint="A status change sends a WhatsApp update to the customer; the note is added to the ticket's history."><Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} /></Field>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" busy={save.isPending} onClick={() => save.mutate(undefined)}>Save</Button>
              {k.status !== 'closed' && <Button onClick={() => save.mutate({ status: 'closed' })}>Close ticket</Button>}
              {can(me.permissions, me.user.role, 'delete') && <Button variant="danger" className="ml-auto" onClick={() => confirm('Delete this ticket?') && del.mutate()}>Delete</Button>}
            </div>
          </div>
        </Card>
      </div>
    </>
  )
}
