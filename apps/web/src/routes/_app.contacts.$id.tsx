import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactForm, ScoreChip, fmtPhone, staffName, useStaff, type Contact } from '~/components/shared'
import { DealForm, TaskForm, usePipelines, type Deal, type Task } from '~/components/forms'
import { KhataEntryForm } from '~/components/khata'
import { Avatar, Button, Card, Chip, Empty, ErrorBox, FlagChip, Loading, Modal, Notice, Segmented, Stat, StatusChip, Tabs, Textarea, toast, toastError } from '~/components/ui'
import { Icon } from '~/components/icons'
import { api, p, type Paged } from '~/lib/api'
import { can, isOn } from '~/lib/flags'
import { fmtDate, fmtDateTime, inr, titleCase } from '~/lib/format'

export const Route = createFileRoute('/_app/contacts/$id')({ component: ContactDetail })

interface Activity { id: string; type: string; body: string; meta?: Record<string, unknown>; user_name?: string | null; created_at: string }
type Tab = 'activity' | 'deals' | 'invoices' | 'khata' | 'loyalty' | 'tickets'

function ContactDetail() {
  const { id } = Route.useParams()
  const me = useCurrentMe()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const staff = useStaff()
  const pipes = usePipelines()
  const [tab, setTab] = useState<Tab>('activity')
  const [filter, setFilter] = useState('all')
  const [editing, setEditing] = useState(false)
  const [noting, setNoting] = useState(false)
  const [tasking, setTasking] = useState(false)
  const [dealing, setDealing] = useState(false)
  const [khataOpen, setKhataOpen] = useState(false)
  const [confirmDel, setConfirmDel] = useState(false)
  const f = me.flags
  const c = useQuery({ queryKey: ['contact', id], queryFn: () => api.get<Contact>(p`/contacts/${id}`) })
  const timeline = useQuery({ queryKey: ['contact', id, 'timeline'], queryFn: () => api.get<Activity[]>(p`/contacts/${id}/timeline`) })
  const deals = useQuery({ queryKey: ['contact', id, 'deals'], queryFn: () => api.get<Paged<Deal>>('/deals', { contact_id: id }), enabled: isOn(f, 'pipeline') })
  const docs = useQuery({ queryKey: ['contact', id, 'docs'], queryFn: () => api.get<Paged<any>>('/documents', { contact_id: id }), enabled: isOn(f, 'invoicing') })
  const khata = useQuery({ queryKey: ['contact', id, 'khata'], queryFn: () => api.get<{ entries: any[]; balance_paise: number }>(p`/contacts/${id}/khata`), enabled: isOn(f, 'khata') })
  const loyalty = useQuery({ queryKey: ['contact', id, 'loyalty'], queryFn: () => api.get<any>(p`/contacts/${id}/loyalty`), enabled: isOn(f, 'loyalty') })
  const contracts = useQuery({ queryKey: ['contact', id, 'contracts'], queryFn: () => api.get<Paged<any>>('/contracts', { contact_id: id }), enabled: isOn(f, 'renewals') })
  const tasks = useQuery({ queryKey: ['contact', id, 'tasks'], queryFn: () => api.get<Paged<Task>>('/tasks', { contact_id: id, status: 'open' }), enabled: isOn(f, 'followups') })
  const tickets = useQuery({ queryKey: ['contact', id, 'tickets'], queryFn: () => api.get<Paged<any>>('/tickets', { contact_id: id }), enabled: isOn(f, 'tickets') })
  const summary = useMutation({ mutationFn: () => api.post<{ text: string }>('/ai/summary', { contact_id: id, language: me.user.language || 'en' }), onError: toastError })
  const call = useMutation({
    mutationFn: () => api.post<{ tel: string }>(p`/contacts/${id}/call`, {}),
    onSuccess: (r) => { if (typeof r.tel === 'string' && /^tel:\+?\d{6,15}$/.test(r.tel)) window.location.href = r.tel; qc.invalidateQueries({ queryKey: ['contact', id, 'timeline'] }) },
    onError: toastError,
  })
  const convert = useMutation({ mutationFn: () => api.post(p`/contacts/${id}/convert`, {}), onSuccess: () => { toast('Now a customer'); qc.invalidateQueries({ queryKey: ['contact', id] }) }, onError: toastError })
  const del = useMutation({ mutationFn: () => api.del(p`/contacts/${id}`), onSuccess: () => { toast('Contact deleted'); qc.invalidateQueries({ queryKey: ['contacts'] }); navigate({ to: '/contacts' }) }, onError: toastError })
  const [newLink, setNewLink] = useState<string | null>(null)
  // The old link stops working as soon as a new one is made.
  const portalLink = useMutation({
    mutationFn: (send: boolean) => api.post<{ url: string; sent: boolean }>(p`/contacts/${id}/portal-link`, { send }).then((r) => ({ ...r, send })),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['contact', id] })
      if (r.send) { toast(r.sent ? 'Customer page link sent to their phone' : 'New link made, but it couldn’t be sent. Copy it instead.', r.sent ? 'ok' : 'bad'); if (!r.sent) setNewLink(r.url); return }
      setNewLink(r.url)
      navigator.clipboard?.writeText(r.url).then(() => toast('New link copied'), () => toast('New link made'))
    },
    onError: toastError,
  })
  const remind = useMutation({ mutationFn: () => api.post(p`/contacts/${id}/khata/remind`, {}), onSuccess: () => toast('Reminder sent on WhatsApp'), onError: toastError })

  if (c.isLoading) return <Loading />
  if (c.error) return <ErrorBox error={c.error} onRetry={() => c.refetch()} />
  const ct = c.data!
  const stages = pipes.data?.items.find((x) => x.is_default)?.stages ?? pipes.data?.items[0]?.stages ?? []
  const openDeal = deals.data?.items.find((d) => d.status === 'open' && !['won', 'lost'].includes(d.stage))
  const fields: Array<{ key: string; label: string }> = me.tenant.settings?.custom_fields ?? []
  const acts = (timeline.data ?? []).filter((a) => filter === 'all' || (filter === 'calls' ? a.type === 'call' : filter === 'chats' ? a.type.startsWith('whatsapp') || a.type === 'message' : filter === 'visits' ? a.type === 'visit' : a.type === 'note'))
  const portal = ct.portal_token && isOn(f, 'customer_portal') ? `${window.location.origin}${import.meta.env.VITE_SPA === '1' ? '/#' : ''}/portal/${encodeURIComponent(ct.portal_token)}` : null

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to="/contacts" className="text-[13px] font-semibold">← Contacts</Link>
          <h1 className="m-0 text-[26px] font-semibold">{ct.name}</h1>
          <p className="m-0 text-[14px] text-muted">{titleCase(ct.type)}{ct.city ? ` in ${ct.city}` : ''}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon="settings" onClick={() => setEditing(true)}>Edit</Button>
          <Button onClick={() => setNoting(true)}>Add note</Button>
          {isOn(f, 'followups') && <Button variant="add" icon="plus" onClick={() => setTasking(true)}>New follow-up</Button>}
          {can(me.permissions, me.user.role, 'delete') && <Button variant="danger" onClick={() => setConfirmDel(true)}>Delete</Button>}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[320px_1fr_300px]">
        <div className="flex flex-col gap-4">
          <Card>
            <div className="flex items-center gap-3">
              <Avatar name={ct.name} size={48} tone="teal" />
              <div><div className="text-[17px] font-semibold">{ct.name}</div><div className="text-[13px] text-muted">{ct.company || titleCase(ct.type)}</div></div>
            </div>
            <div className="mt-2 flex flex-wrap gap-1">{isOn(f, 'lead_scoring') && <ScoreChip score={ct.score} />}{ct.tags.map((t) => <Chip key={t}>{t}</Chip>)}{ct.source && <Chip tone="teal">{ct.source}</Chip>}</div>
            <div className="mt-3 flex flex-wrap gap-2">
              {ct.phone && (isOn(f, 'calls') ? <Button small icon="phone" busy={call.isPending} onClick={() => call.mutate()}>Call</Button> : <a className="inline-flex items-center gap-1 rounded-[8px] border border-[#D0D7D6] px-3 py-1.5 text-[13px] font-semibold no-underline" href={`tel:${encodeURIComponent(ct.phone)}`}>Call</a>)}
              {isOn(f, 'whatsapp') && <Button small variant="whatsapp" icon="whatsapp" onClick={() => navigate({ to: '/inbox', search: { contact: id } })}>WhatsApp</Button>}
              {isOn(f, 'invoicing') && <Button small icon="invoice" onClick={() => navigate({ to: '/documents/new', search: { kind: 'quote', contact: id } })}>Quote</Button>}
              {ct.type === 'lead' && <Button small variant="ghost" busy={convert.isPending} onClick={() => convert.mutate()}>Make customer</Button>}
            </div>
            <dl className="mt-3 grid grid-cols-[100px_1fr] gap-y-1.5 text-[14px]">
              <dt className="text-muted">Phone</dt><dd className="m-0 money">{fmtPhone(ct.phone)}</dd>
              {ct.email && <><dt className="text-muted">Email</dt><dd className="m-0 break-all">{ct.email}</dd></>}
              <dt className="text-muted">City</dt><dd className="m-0">{[ct.city, ct.address].filter(Boolean).join(', ') || '—'}</dd>
              {ct.gstin && <><dt className="text-muted">GSTIN</dt><dd className="m-0">{ct.gstin}</dd></>}
              <dt className="text-muted">Owner</dt><dd className="m-0">{staffName(staff.data, ct.owner_id)}</dd>
              <dt className="text-muted">Since</dt><dd className="m-0">{fmtDate(ct.created_at)}</dd>
              {ct.birthday && <><dt className="text-muted">Birthday</dt><dd className="m-0">{fmtDate(ct.birthday)}</dd></>}
              {ct.budget_paise ? <><dt className="text-muted">Budget</dt><dd className="m-0">{inr(ct.budget_paise)}</dd></> : null}
            </dl>
            {isOn(f, 'customer_portal') && (
              <div className="mt-3 rounded-[8px] bg-ground p-2 text-[12px]" data-testid="portal-link-box">
                <div className="font-semibold">Customer page</div>
                {(newLink ?? portal) ? <>
                  <div className="break-all text-muted">{newLink ?? portal}</div>
                  {!newLink && ct.portal_token_expires_at && (new Date(ct.portal_token_expires_at).getTime() < Date.now()
                    ? <div className="font-semibold text-bad">This link has expired. Send a new one.</div>
                    : <div className="text-muted">Works till {fmtDate(ct.portal_token_expires_at)}</div>)}
                  <button type="button" className="mt-1 font-semibold text-[#0B6E69]" onClick={() => navigator.clipboard?.writeText((newLink ?? portal)!).then(() => toast('Link copied'))}>Copy link</button>
                </> : <div className="text-muted">No link yet.</div>}
                <div className="mt-2 flex flex-wrap gap-2">
                  {ct.phone && <Button small icon="send" busy={portalLink.isPending && portalLink.variables === true} onClick={() => portalLink.mutate(true)}>Send customer page link</Button>}
                  <Button small busy={portalLink.isPending && portalLink.variables === false} onClick={() => portalLink.mutate(false)}>Make new link</Button>
                </div>
              </div>
            )}
          </Card>
          {fields.length > 0 && (
            <Card title="Custom fields">
              <dl className="grid grid-cols-[120px_1fr] gap-y-1.5 text-[14px]">
                {fields.map((cf) => <div key={cf.key} className="contents"><dt className="text-muted">{cf.label}</dt><dd className="m-0">{String(ct.custom?.[cf.key] ?? '—') || '—'}</dd></div>)}
              </dl>
            </Card>
          )}
          {isOn(f, 'ai_assistant') && (
            <Card title="Summary of this customer" actions={<FlagChip no={15} name="AI assistant" />}>
              {summary.data ? <p className="m-0 whitespace-pre-wrap text-[14px]">{summary.data.text}</p> : <p className="m-0 text-[13px] text-muted">Get a short summary of what this customer buys, pays and needs next.</p>}
              <div className="mt-2 flex gap-2">
                <Button small busy={summary.isPending} icon="sparkle" onClick={() => summary.mutate()}>{summary.data ? 'Refresh' : 'Summarise'}</Button>
                {isOn(f, 'whatsapp') && <Button small onClick={() => navigate({ to: '/inbox', search: { contact: id, draft: 1 } })}>Draft WhatsApp</Button>}
              </div>
            </Card>
          )}
        </div>

        <Card pad={false}>
          <div className="px-4 pt-3">
            <Tabs<Tab> value={tab} onChange={setTab} tabs={[
              { value: 'activity', label: 'Activity' },
              ...(isOn(f, 'pipeline') ? [{ value: 'deals' as Tab, label: 'Deals', count: deals.data?.total }] : []),
              ...(isOn(f, 'invoicing') ? [{ value: 'invoices' as Tab, label: 'Quotes & invoices', count: docs.data?.total }] : []),
              ...(isOn(f, 'khata') ? [{ value: 'khata' as Tab, label: 'Khata' }] : []),
              ...(isOn(f, 'loyalty') ? [{ value: 'loyalty' as Tab, label: 'Loyalty' }] : []),
              ...(isOn(f, 'tickets') ? [{ value: 'tickets' as Tab, label: 'Tickets', count: tickets.data?.total }] : []),
            ]} />
          </div>
          <div className="p-4">
            {tab === 'activity' && (<>
              <Segmented small value={filter} onChange={setFilter} label="Activity type" options={[{ value: 'all', label: 'All' }, { value: 'calls', label: 'Calls' }, { value: 'chats', label: 'Chats' }, { value: 'visits', label: 'Visits' }, { value: 'notes', label: 'Notes' }]} />
              {timeline.isLoading ? <Loading /> : !acts.length ? <Empty icon="followups" title="Nothing here yet" /> : (
                <ol className="m-0 mt-3 flex flex-col gap-3 p-0">
                  {acts.map((a) => (
                    <li key={a.id} className="list-none border-l-2 border-[#C9E9E4] pl-3">
                      <div className="flex justify-between gap-2 text-[13px]"><span className="font-semibold capitalize">{a.type.replace(/_/g, ' ')}{a.user_name ? ` · ${a.user_name}` : ''}</span><span className="text-muted">{fmtDateTime(a.created_at)}</span></div>
                      <div className="whitespace-pre-wrap text-[14px]">{a.body}</div>
                    </li>
                  ))}
                </ol>
              )}
            </>)}
            {tab === 'deals' && (<>
              <div className="mb-2 flex justify-end"><Button small variant="add" icon="plus" onClick={() => setDealing(true)}>New deal</Button></div>
              {!deals.data?.items.length ? <Empty icon="pipeline" title="No deals" /> : (
                <table className="t"><thead><tr><th>Deal</th><th>Stage</th><th className="n">Value</th><th>Expected close</th></tr></thead>
                  <tbody>{deals.data.items.map((d) => <tr key={d.id}><td>{d.title}</td><td><StatusChip status={stages.find((s) => s.key === d.stage)?.name ?? d.stage} /></td><td className="n">{inr(d.value_paise)}</td><td>{fmtDate(d.expected_close)}</td></tr>)}</tbody></table>
              )}
            </>)}
            {tab === 'invoices' && (<>
              <div className="mb-2 flex justify-end gap-2">
                <Button small onClick={() => navigate({ to: '/documents/new', search: { kind: 'quote', contact: id } })}>New quote</Button>
                <Button small variant="add" icon="plus" onClick={() => navigate({ to: '/documents/new', search: { kind: 'invoice', contact: id } })}>New invoice</Button>
              </div>
              {!docs.data?.items.length ? <Empty icon="invoice" title="No quotes or invoices" /> : (
                <table className="t"><thead><tr><th>Number</th><th>Kind</th><th>Date</th><th>Status</th><th className="n">Total</th></tr></thead>
                  <tbody>{docs.data.items.map((d) => <tr key={d.id} className="clickable" onClick={() => navigate({ to: '/documents/$id', params: { id: d.id } })}><td className="font-semibold">{d.number}</td><td className="capitalize">{d.kind}</td><td>{fmtDate(d.issue_date)}</td><td><StatusChip status={d.status} /></td><td className="n">{inr(d.total_paise)}</td></tr>)}</tbody></table>
              )}
            </>)}
            {tab === 'khata' && (<>
              <div className="mb-3 flex items-center justify-between">
                <Stat label={(khata.data?.balance_paise ?? 0) >= 0 ? 'Owes you' : 'You owe'} value={inr(Math.abs(khata.data?.balance_paise ?? 0))} />
                <div className="flex gap-2">
                  {(khata.data?.balance_paise ?? 0) > 0 && <Button small variant="whatsapp" busy={remind.isPending} onClick={() => remind.mutate()}>Remind on WhatsApp</Button>}
                  <Button small variant="add" icon="plus" onClick={() => setKhataOpen(true)}>Add entry</Button>
                </div>
              </div>
              {!khata.data?.entries.length ? <Empty icon="khata" title="No khata entries" /> : (
                <table className="t"><thead><tr><th>Date</th><th>Note</th><th className="n">You gave</th><th className="n">You got</th><th className="n">Balance</th></tr></thead>
                  <tbody>{khata.data.entries.map((e) => <tr key={e.id}><td>{fmtDate(e.entry_date)}</td><td>{e.note || '—'}</td><td className="n text-bad">{e.kind === 'gave' ? inr(e.amount_paise) : ''}</td><td className="n text-ok">{e.kind === 'got' ? inr(e.amount_paise) : ''}</td><td className="n">{inr(e.running_paise)}</td></tr>)}</tbody></table>
              )}
            </>)}
            {tab === 'loyalty' && loyalty.data && (
              <div className="flex flex-col gap-3">
                <div className="flex gap-6"><Stat label="Points" value={loyalty.data.points} /><Stat label="Worth" value={inr(loyalty.data.points * loyalty.data.point_value_paise)} /><Stat label="Referral code" value={loyalty.data.referral_code ?? '—'} /><Stat label="Referrals" value={loyalty.data.referrals?.length ?? 0} /></div>
                <table className="t"><thead><tr><th>Date</th><th>Reason</th><th className="n">Points</th></tr></thead>
                  <tbody>{(loyalty.data.history ?? []).map((h: any) => <tr key={h.id}><td>{fmtDate(h.created_at)}</td><td>{h.reason}</td><td className={`n ${h.points < 0 ? 'text-bad' : 'text-ok'}`}>{h.points > 0 ? '+' : ''}{h.points}</td></tr>)}</tbody></table>
              </div>
            )}
            {tab === 'tickets' && (!tickets.data?.items.length ? <Empty icon="ticket" title="No tickets" /> : (
              <table className="t"><thead><tr><th>Subject</th><th>Priority</th><th>Status</th><th>Updated</th></tr></thead>
                <tbody>{tickets.data.items.map((t) => <tr key={t.id} className="clickable" onClick={() => navigate({ to: '/tickets/$id', params: { id: t.id } })}><td>{t.subject}</td><td><StatusChip status={t.priority} /></td><td><StatusChip status={t.status} /></td><td>{fmtDate(t.updated_at)}</td></tr>)}</tbody></table>
            ))}
          </div>
        </Card>

        <div className="flex flex-col gap-4">
          {isOn(f, 'pipeline') && (
            <Card title="Open deal">
              {openDeal ? (<>
                <div className="font-display text-[24px] font-semibold">{inr(openDeal.value_paise)}</div>
                <div className="text-[14px]">{openDeal.title}</div>
                <div className="mt-1 flex gap-2 text-[13px]"><Chip tone="teal">{stages.find((s) => s.key === openDeal.stage)?.name ?? openDeal.stage}</Chip>{openDeal.expected_close && <span className="text-muted">Expected close {fmtDate(openDeal.expected_close)}</span>}</div>
              </>) : <p className="m-0 text-[13px] text-muted">No open deal. <button type="button" className="font-semibold text-[#0B6E69]" onClick={() => setDealing(true)}>Start one</button></p>}
            </Card>
          )}
          {isOn(f, 'khata') && (
            <Card title="Money" actions={<FlagChip no={24} name="Khata" />}>
              <div className="text-[13px] text-muted">Open khata</div>
              <div className={`font-display text-[22px] font-semibold ${(khata.data?.balance_paise ?? 0) > 0 ? 'text-bad' : ''}`}>{(khata.data?.balance_paise ?? 0) >= 0 ? 'Owes you' : 'You owe'} {inr(Math.abs(khata.data?.balance_paise ?? 0))}</div>
              {isOn(f, 'invoicing') && <div className="mt-1 text-[13px] text-muted">{docs.data?.items.filter((d) => d.kind === 'invoice' && ['issued', 'partial', 'overdue'].includes(d.status)).length ?? 0} unpaid invoices</div>}
            </Card>
          )}
          {isOn(f, 'renewals') && (
            <Card title="AMC and warranties">
              {!contracts.data?.items.length ? <p className="m-0 text-[13px] text-muted">None.</p> : contracts.data.items.map((k) => (
                <div key={k.id} className="flex justify-between py-1 text-[14px]"><span>{k.title}</span><span className="text-muted">Till {fmtDate(k.end_date)}</span></div>
              ))}
            </Card>
          )}
          {isOn(f, 'followups') && (
            <Card title="Next follow-up">
              {!tasks.data?.items.length ? <p className="m-0 text-[13px] text-muted">Nothing planned.</p> : tasks.data.items.slice(0, 3).map((t) => (
                <div key={t.id} className="py-1"><div className="text-[14px] font-semibold">{t.title}</div><div className="text-[12px] text-muted">{fmtDateTime(t.due_at)} · {staffName(staff.data, t.assignee_id)}{t.remind_via?.includes('whatsapp') ? ' · reminder on WhatsApp' : ''}</div></div>
              ))}
            </Card>
          )}
        </div>
      </div>

      <ContactForm open={editing} onClose={() => setEditing(false)} contact={ct} />
      <NoteModal open={noting} onClose={() => setNoting(false)} contactId={id} />
      {isOn(f, 'followups') && <TaskForm open={tasking} onClose={() => setTasking(false)} contact={{ id, name: ct.name }} />}
      {isOn(f, 'pipeline') && <DealForm open={dealing} onClose={() => setDealing(false)} stages={stages} contact={{ id, name: ct.name }} />}
      {isOn(f, 'khata') && <KhataEntryForm open={khataOpen} onClose={() => setKhataOpen(false)} contact={{ id, name: ct.name }} />}
      <Modal open={confirmDel} onClose={() => setConfirmDel(false)} title="Delete this contact?"
        footer={<><Button onClick={() => setConfirmDel(false)}>Keep</Button><Button variant="danger" busy={del.isPending} onClick={() => del.mutate()}>Delete {ct.name}</Button></>}>
        <Notice tone="red">{ct.name} will be removed from your contacts. Their invoices and payments stay in your books.</Notice>
      </Modal>
    </>
  )
}

function NoteModal({ open, onClose, contactId }: { open: boolean; onClose: () => void; contactId: string }) {
  const qc = useQueryClient()
  const [body, setBody] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const add = useMutation({
    mutationFn: () => api.post(p`/contacts/${contactId}/notes`, { body: body.trim() }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['contact', contactId, 'timeline'] }); toast('Note added'); setBody(''); onClose() },
    onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Add a note"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={add.isPending} onClick={() => { if (body.trim().length < 2) setErr('Write a note'); else { setErr(null); add.mutate() } }}>Add note</Button></>}>
      <Textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={4000} placeholder="What happened?" aria-label="Note" />
      {err && <div className="mt-1 text-[12px] text-bad">{err}</div>}
    </Modal>
  )
}
