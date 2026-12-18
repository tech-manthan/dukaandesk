import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactPicker, ScoreChip, fmtPhone, type Contact } from '~/components/shared'
import { Avatar, Button, Card, Chip, Empty, ErrorBox, Field, FlagChip, Input, Loading, Modal, Notice, PageHeader, Segmented, Select, Textarea, cx, toast, toastError, useDebounced } from '~/components/ui'
import { Icon } from '~/components/icons'
import { api, p, type Paged } from '~/lib/api'
import { isOn } from '~/lib/flags'
import { fmtDate, fmtTime, todayIST } from '~/lib/format'

interface Search { contact?: string; draft?: number; text?: string }
export const Route = createFileRoute('/_app/inbox')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    contact: typeof s.contact === 'string' && /^[0-9a-f-]{36}$/.test(s.contact) ? s.contact : undefined,
    draft: s.draft ? 1 : undefined,
    // A message drafted elsewhere (AI assistant) to start from; plain text, shown in a textarea only.
    text: typeof s.text === 'string' ? s.text.slice(0, 1000) : undefined,
  }),
  component: Inbox,
})

interface Chat { contact_id: string; name: string; phone?: string; whatsapp?: string | null; last_body: string; last_direction: 'in' | 'out'; last_at: string; unread: number }
interface Msg { id: string; body: string; direction: 'in' | 'out'; status?: string; template?: string | null; created_at: string }
interface Tpl { id: string; name: string; body: string; channel: string; language: string }

function Inbox() {
  const me = useCurrentMe()
  const { contact, draft, text: startText } = Route.useSearch()
  const navigate = useNavigate({ from: '/inbox' })
  const [filter, setFilter] = useState<'all' | 'unread'>('all')
  const [q, setQ] = useState('')
  const [tplOpen, setTplOpen] = useState(false)
  const [bcOpen, setBcOpen] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
  const chats = useQuery({ queryKey: ['inbox'], queryFn: () => api.get<Chat[]>('/inbox'), refetchInterval: 30_000 })
  const templates = useQuery({ queryKey: ['message-templates'], queryFn: () => api.get<Paged<Tpl>>('/message-templates') })
  const dq = useDebounced(q.trim().toLowerCase(), 150)
  const list = (chats.data ?? []).filter((c) => (filter === 'all' || c.unread > 0) && (!dq || c.name.toLowerCase().includes(dq) || (c.phone ?? '').includes(dq)))
  const unread = (chats.data ?? []).reduce((s, c) => s + (c.unread > 0 ? 1 : 0), 0)
  const select = (id: string) => navigate({ search: { contact: id } })

  return (
    <>
      <PageHeader title="WhatsApp inbox" sub={`Every chat is saved to the contact · ${unread} unread`}
        actions={<><Button onClick={() => setTplOpen(true)}>Templates</Button><Button onClick={() => setBcOpen(true)} icon="campaigns">Broadcast</Button><Button variant="whatsapp" icon="plus" onClick={() => setNewOpen(true)}>New chat</Button></>} />
      <div className="grid min-h-[560px] grid-cols-1 overflow-hidden rounded-[12px] border border-line bg-white lg:grid-cols-[300px_1fr_260px]">
        <div className="flex flex-col border-r border-line">
          <div className="flex flex-col gap-2 border-b border-line p-3">
            <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats" aria-label="Search chats" maxLength={80} />
            <Segmented small value={filter} onChange={setFilter} label="Filter chats" options={[{ value: 'all', label: 'All' }, { value: 'unread', label: `Unread ${unread}` }]} />
          </div>
          <div className="flex-1 overflow-y-auto">
            {chats.isLoading ? <Loading /> : chats.error ? <div className="p-3"><ErrorBox error={chats.error} /></div> : !list.length ? <Empty icon="whatsapp" title="No chats" /> : list.map((c) => (
              <button key={c.contact_id} type="button" onClick={() => select(c.contact_id)}
                className={cx('flex w-full items-start gap-2 border-b border-line px-3 py-2.5 text-left', contact === c.contact_id ? 'bg-[#E8F5F3]' : 'hover:bg-ground')}>
                <Avatar name={c.name} size={34} tone="teal" />
                <div className="min-w-0 flex-1">
                  <div className="flex justify-between gap-1"><span className="truncate text-[14px] font-semibold">{c.name}</span><span className="shrink-0 text-[12px] text-muted">{fmtDate(c.last_at) === fmtDate(todayIST()) ? fmtTime(c.last_at) : fmtDate(c.last_at)}</span></div>
                  <div className="flex justify-between gap-1"><span className="truncate text-[13px] text-muted">{c.last_direction === 'out' ? 'You: ' : ''}{c.last_body}</span>{c.unread > 0 && <span className="rounded-full bg-[#128C5E] px-1.5 text-[11px] font-bold text-white">{c.unread}</span>}</div>
                </div>
              </button>
            ))}
          </div>
        </div>
        {contact ? <Conversation key={contact} contactId={contact} templates={templates.data?.items ?? []} autoDraft={!!draft} startText={startText} aiOn={isOn(me.flags, 'ai_assistant')} /> : (
          <div className="flex items-center justify-center p-6"><Empty icon="whatsapp" title="Pick a chat" body="Messages you send and receive are saved on the contact's timeline." /></div>
        )}
        <aside className="hidden border-l border-line p-4 lg:block">
          {contact ? <ContactSide id={contact} /> : null}
          <div className="mt-6">
            <div className="text-[13px] font-semibold">Templates</div>
            <div className="text-[12px] text-muted">Approved by WhatsApp</div>
            <ul className="m-0 mt-2 flex flex-col gap-1 p-0">{(templates.data?.items ?? []).slice(0, 6).map((t) => <li key={t.id} className="flex list-none justify-between text-[13px]"><span>{t.name}</span><Chip small tone="green">Approved</Chip></li>)}</ul>
          </div>
          <div className="mt-6 rounded-[10px] bg-ground p-3 text-[13px]">
            <div className="font-semibold">Broadcast</div>
            <p className="m-0 mt-1 text-muted">Send one message to a tag, like all Wholesale customers. Replies come back to this inbox.</p>
            <Button small className="mt-2" onClick={() => setBcOpen(true)}>New broadcast</Button>
          </div>
        </aside>
      </div>
      <TemplatesModal open={tplOpen} onClose={() => setTplOpen(false)} templates={templates.data?.items ?? []} />
      <BroadcastModal open={bcOpen} onClose={() => setBcOpen(false)} />
      <Modal open={newOpen} onClose={() => setNewOpen(false)} title="New chat">
        <ContactPicker value={null} label="Who do you want to message?" onChange={(c) => { if (c) { setNewOpen(false); select(c.id) } }} />
      </Modal>
    </>
  )
}

function Conversation({ contactId, templates, autoDraft, aiOn, startText }: { contactId: string; templates: Tpl[]; autoDraft: boolean; aiOn: boolean; startText?: string }) {
  const qc = useQueryClient()
  const [text, setText] = useState(startText ?? '')
  const [tpl, setTpl] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const contact = useQuery({ queryKey: ['contact', contactId], queryFn: () => api.get<Contact>(p`/contacts/${contactId}`) })
  const msgs = useQuery({ queryKey: ['messages', contactId], queryFn: () => api.get<Msg[]>(p`/contacts/${contactId}/messages`), refetchInterval: 15_000 })
  const suggest = useMutation({ mutationFn: () => api.post<{ text: string }>('/ai/reply', { contact_id: contactId, language: 'en' }), onError: toastError })
  const send = useMutation({
    mutationFn: (b: { body?: string; template_id?: string }) => api.post(p`/contacts/${contactId}/messages`, b),
    onSuccess: () => { setText(''); setTpl(''); qc.invalidateQueries({ queryKey: ['messages', contactId] }); qc.invalidateQueries({ queryKey: ['inbox'] }) },
    onError: toastError,
  })
  useEffect(() => { if (autoDraft && aiOn) suggest.mutate() }, [])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (suggest.data?.text && !text) setText(suggest.data.text) }, [suggest.data])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [msgs.data?.length])
  const ordered = [...(msgs.data ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at))
  const c = contact.data
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        <Avatar name={c?.name ?? '?'} size={34} tone="teal" />
        <div><div className="text-[15px] font-semibold">{c?.name ?? '…'}{c?.company ? ` · ${c.company}` : ''}</div><div className="text-[12px] text-muted">{fmtPhone(c?.whatsapp || c?.phone)} · every chat saved to the contact</div></div>
      </div>
      <div className="flex-1 overflow-y-auto bg-[#F3EFE7] px-4 py-3" style={{ maxHeight: 440 }}>
        {msgs.isLoading ? <Loading /> : !ordered.length ? <div className="py-10 text-center text-[13px] text-muted">No messages yet. Say namaste!</div> : ordered.map((m, i) => {
          const day = fmtDate(m.created_at)
          const showDay = i === 0 || fmtDate(ordered[i - 1]!.created_at) !== day
          return (
            <div key={m.id}>
              {showDay && <div className="my-2 text-center"><span className="rounded-full bg-white px-2 py-0.5 text-[11px] text-muted">{day}</span></div>}
              <div className={cx('my-1 flex', m.direction === 'out' ? 'justify-end' : 'justify-start')}>
                <div className={cx('max-w-[75%] whitespace-pre-wrap break-words rounded-[10px] px-3 py-1.5 text-[14px] shadow-sm', m.direction === 'out' ? 'bg-[#D9FDD3]' : 'bg-white')}>
                  {m.body}
                  <div className="mt-0.5 text-right text-[11px] text-muted">{fmtTime(m.created_at)}{m.direction === 'out' ? (m.status === 'read' ? ' ✓✓' : m.status === 'delivered' ? ' ✓✓' : m.status === 'failed' ? ' · failed' : ' ✓') : ''}</div>
                </div>
              </div>
            </div>
          )
        })}
        <div ref={end} />
      </div>
      {aiOn && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2 text-[13px]">
          <span className="text-muted">Suggested reply</span><FlagChip no={15} name="AI" />
          {suggest.data?.text ? <button type="button" className="rounded-full border border-line bg-white px-3 py-1 text-left" onClick={() => setText(suggest.data!.text)}>{suggest.data.text}</button>
            : <Button small busy={suggest.isPending} icon="sparkle" onClick={() => suggest.mutate()}>Suggest</Button>}
        </div>
      )}
      <form className="flex items-end gap-2 border-t border-line p-3" onSubmit={(e) => { e.preventDefault(); if (tpl) send.mutate({ template_id: tpl }); else if (text.trim()) send.mutate({ body: text.trim() }) }}>
        <Select aria-label="Template" value={tpl} onChange={(e) => setTpl(e.target.value)} className="w-[150px]"><option value="">Template…</option>{templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>
        {tpl ? <div className="flex-1 rounded-[8px] bg-ground px-3 py-2 text-[13px] text-muted">{templates.find((t) => t.id === tpl)?.body}</div>
          : <Textarea aria-label="Message" value={text} onChange={(e) => setText(e.target.value)} maxLength={4096} className="min-h-[42px] flex-1" placeholder="Type a message"
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (text.trim()) send.mutate({ body: text.trim() }) } }} />}
        <Button type="submit" variant="whatsapp" busy={send.isPending} disabled={!tpl && !text.trim()} aria-label="Send"><Icon name="send" size={16} /></Button>
      </form>
    </div>
  )
}

function ContactSide({ id }: { id: string }) {
  const me = useCurrentMe()
  const c = useQuery({ queryKey: ['contact', id], queryFn: () => api.get<Contact>(p`/contacts/${id}`) })
  const k = useQuery({ queryKey: ['contact', id, 'khata'], queryFn: () => api.get<{ balance_paise: number }>(p`/contacts/${id}/khata`), enabled: isOn(me.flags, 'khata') })
  if (!c.data) return null
  return (
    <div className="flex flex-col gap-2 text-[14px]">
      <div className="text-[13px] font-semibold">Contact</div>
      {isOn(me.flags, 'lead_scoring') && <div className="flex justify-between"><span className="text-muted">Score</span><ScoreChip score={c.data.score} /></div>}
      {k.data && <div className="flex justify-between"><span className="text-muted">Owes</span><b className="money">₹{(k.data.balance_paise / 100).toLocaleString('en-IN')}</b></div>}
      <div className="flex justify-between"><span className="text-muted">Type</span><span className="capitalize">{c.data.type}</span></div>
      <Link to="/contacts/$id" params={{ id }} className="font-semibold">Open contact</Link>
    </div>
  )
}

function TemplatesModal({ open, onClose, templates }: { open: boolean; onClose: () => void; templates: Tpl[] }) {
  const qc = useQueryClient()
  const [edit, setEdit] = useState<Partial<Tpl> | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (t: Partial<Tpl>) => {
      const body = { name: t.name!.trim(), body: t.body!.trim(), channel: 'whatsapp', language: t.language || 'en' }
      return t.id ? api.patch(p`/message-templates/${t.id}`, body) : api.post('/message-templates', body)
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['message-templates'] }); setEdit(null); toast('Template saved') },
    onError: toastError,
  })
  const del = useMutation({ mutationFn: (id: string) => api.del(p`/message-templates/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['message-templates'] }), onError: toastError })
  return (
    <Modal open={open} onClose={onClose} title="Message templates" wide>
      {edit ? (
        <div className="flex flex-col gap-3">
          <Field label="Name" required><Input value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={60} /></Field>
          <Field label="Message" required hint="Use {{name}}, {{business}}, {{amount}}, {{link}} to fill in details"><Textarea value={edit.body ?? ''} onChange={(e) => setEdit({ ...edit, body: e.target.value })} maxLength={1024} /></Field>
          <Field label="Language"><Select value={edit.language ?? 'en'} onChange={(e) => setEdit({ ...edit, language: e.target.value })}><option value="en">English</option><option value="hi">Hindi</option></Select></Field>
          {err && <div className="text-[13px] text-bad">{err}</div>}
          <div className="flex justify-end gap-2"><Button onClick={() => setEdit(null)}>Back</Button><Button variant="primary" busy={save.isPending} onClick={() => { if (!edit.name?.trim() || !edit.body?.trim()) setErr('Name and message are needed'); else { setErr(null); save.mutate(edit) } }}>Save</Button></div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {templates.map((t) => (
            <div key={t.id} className="flex items-start justify-between gap-3 rounded-[8px] border border-line p-3">
              <div><div className="font-semibold">{t.name} <Chip small>{t.language}</Chip></div><div className="whitespace-pre-wrap text-[13px] text-muted">{t.body}</div></div>
              <div className="flex shrink-0 gap-1"><Button small onClick={() => setEdit(t)}>Edit</Button><Button small variant="danger" onClick={() => del.mutate(t.id)}>Delete</Button></div>
            </div>
          ))}
          <div><Button variant="add" icon="plus" onClick={() => setEdit({ language: 'en' })}>New template</Button></div>
        </div>
      )}
    </Modal>
  )
}

function BroadcastModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [body, setBody] = useState('')
  const [tags, setTags] = useState('')
  const [type, setType] = useState('customer')
  const [err, setErr] = useState<string | null>(null)
  const tagList = tags.split(',').map((t) => t.trim()).filter(Boolean)
  const preview = useQuery({ queryKey: ['audience', type, tagList.join(',')], queryFn: () => api.post<{ count: number }>('/campaigns/preview-audience', { type, tags: tagList }), enabled: open })
  const send = useMutation({
    mutationFn: () => api.post<any>('/broadcasts', { body: body.trim(), tags: tagList, type }),
    onSuccess: (r) => { toast(`Broadcast sent to ${r?.sent ?? r?.count ?? preview.data?.count ?? 'your'} contacts`); setBody(''); onClose() },
    onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Broadcast on WhatsApp"
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="whatsapp" busy={send.isPending} onClick={() => { if (body.trim().length < 3) setErr('Write the message'); else { setErr(null); send.mutate() } }}>Send to {preview.data?.count ?? '…'} contacts</Button></>}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Send to"><Select value={type} onChange={(e) => setType(e.target.value)}><option value="customer">Customers</option><option value="lead">Leads</option><option value="">Everyone</option></Select></Field>
          <Field label="With tags" hint="Comma separated, optional"><Input value={tags} onChange={(e) => setTags(e.target.value)} maxLength={200} /></Field>
        </div>
        <Field label="Message" error={err}><Textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={1024} placeholder="Namaste {{name}}, …" /></Field>
        <Notice tone="amber">This build sends through a stand-in WhatsApp service: messages are recorded in the outbox, not delivered to real phones.</Notice>
      </div>
    </Modal>
  )
}
