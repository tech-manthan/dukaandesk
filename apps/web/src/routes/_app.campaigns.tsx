import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import type { Contact } from '~/components/shared'
import { Button, Card, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, Notice, PageHeader, Segmented, Select, StatusChip, Textarea, Toggle, toast, toastError, useDebounced } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { can } from '~/lib/flags'
import { fmtDateTime, fromLocalInput, toLocalInput } from '~/lib/format'

export const Route = createFileRoute('/_app/campaigns')({ component: Campaigns })

type Channel = 'whatsapp' | 'sms' | 'email'
type Kind = 'custom' | 'festival' | 'birthday' | 'anniversary'
interface Audience { tags?: string[]; type?: string; city?: string }
export interface Campaign { id: string; name: string; channel: Channel; kind: Kind; audience: Audience | null; body: string; scheduled_at: string | null; status: string; sent_at: string | null; stats: { audience?: number; sent?: number; failed?: number; last_day?: string } | null }

/** Fills {{name}} and {{business}} the way the API does, for the preview only (rendered as text, never HTML). */
export function previewBody(body: string, vars: Record<string, string>) {
  return body.replace(/\{\{\s*([a-zA-Z_.]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '')
}
const CH: Record<Channel, string> = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email' }

function Campaigns() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['campaigns'], queryFn: () => api.get<Paged<Campaign>>('/campaigns', { limit: 200 }) })
  const [edit, setEdit] = useState<Campaign | 'new' | null>(null)
  const canSend = can(me.permissions, me.user.role, 'view_all')
  const items = list.data?.items ?? []
  const month = new Date().toISOString().slice(0, 7)
  const sentMonth = items.filter((c) => c.sent_at?.startsWith(month)).reduce((s, c) => s + (c.stats?.sent ?? 0), 0)
  const failed = items.reduce((s, c) => s + (c.stats?.failed ?? 0), 0)
  const greet = (kind: Kind) => items.find((c) => c.kind === kind)

  const send = useMutation({
    mutationFn: (c: Campaign) => api.post<{ audience: number; sent: number; failed: number }>(p`/campaigns/${c.id}/send`, {}),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['campaigns'] }); toast(`Sent to ${r.sent} of ${r.audience}${r.failed ? `, ${r.failed} failed` : ''}`) }, onError: toastError,
  })
  const toggle = useMutation({
    mutationFn: ({ c, on }: { c: Campaign; on: boolean }) => api.patch(p`/campaigns/${c.id}`, { status: on ? 'active' : 'cancelled' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['campaigns'] }), onError: toastError,
  })
  const createGreeting = useMutation({
    mutationFn: (kind: 'birthday' | 'anniversary') => api.post('/campaigns', {
      name: kind === 'birthday' ? 'Birthday wishes' : 'Anniversary wishes', kind, channel: 'whatsapp', status: 'active', audience: {},
      body: kind === 'birthday' ? 'Happy birthday {{name}}! Best wishes from {{business}}.' : 'Happy anniversary {{name}}! Thank you for being with {{business}}.',
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['campaigns'] }); toast('Turned on') }, onError: toastError,
  })

  return (
    <>
      <PageHeader title="Campaigns" sub="Festival offers, wishes and reminders by WhatsApp, SMS or email"
        actions={<Button variant="add" icon="plus" onClick={() => setEdit('new')}>New campaign</Button>} />
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Kpi label="Sent this month" value={sentMonth.toLocaleString('en-IN')} />
        <Kpi label="Campaigns" value={items.length} hint={`${items.filter((c) => c.status === 'scheduled').length} scheduled`} />
        <Kpi label="Automatic wishes on" value={items.filter((c) => (c.kind === 'birthday' || c.kind === 'anniversary') && c.status === 'active').length} />
        <Kpi label="Failed sends" value={failed} tone={failed ? 'bad' : undefined} hint="People who opted out are skipped" />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_320px]">
        <Card title="All campaigns" pad={false}>
          {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : !items.length ? <Empty icon="campaigns" title="No campaigns yet" action={<Button variant="primary" onClick={() => setEdit('new')}>New campaign</Button>} /> : (
            <table className="t"><thead><tr><th>Campaign</th><th>Channel</th><th>When</th><th>Sent to</th><th>Status</th><th /></tr></thead>
              <tbody>{items.map((c) => (
                <tr key={c.id}>
                  <td><button className="font-semibold text-left hover:underline" onClick={() => setEdit(c)}>{c.name}</button><div className="text-[12px] text-muted">{c.kind === 'custom' ? 'Offer' : c.kind}</div></td>
                  <td>{CH[c.channel] ?? c.channel}</td>
                  <td>{c.kind === 'birthday' || c.kind === 'anniversary' ? 'Runs every day' : c.sent_at ? `Sent ${fmtDateTime(c.sent_at)}` : c.scheduled_at ? `Scheduled ${fmtDateTime(c.scheduled_at)}` : 'Draft'}</td>
                  <td className="money">{c.stats?.sent ?? '—'}</td>
                  <td><StatusChip status={c.status} /></td>
                  <td className="text-right">{canSend && c.kind !== 'birthday' && c.kind !== 'anniversary' && c.status !== 'sent' && (
                    <Button small variant="whatsapp" icon="send" busy={send.isPending && send.variables?.id === c.id} onClick={() => { if (confirm(`Send "${c.name}" now to its audience?`)) send.mutate(c) }}>Send now</Button>)}</td>
                </tr>
              ))}</tbody></table>
          )}
        </Card>
        <Card title="Automatic wishes" sub="Sent on the day, from the contact's birthday or anniversary">
          {(['birthday', 'anniversary'] as const).map((k) => {
            const c = greet(k)
            return (
              <div key={k} className="flex items-center justify-between border-b border-line py-3 last:border-0">
                <div><div className="font-semibold">{k === 'birthday' ? 'Birthday wishes' : 'Anniversary wishes'}</div>{c && <div className="text-[12px] text-muted line-clamp-1">{c.body}</div>}</div>
                <Toggle label={k} on={c?.status === 'active'} onChange={(on) => c ? toggle.mutate({ c, on }) : on && createGreeting.mutate(k)} />
              </div>
            )
          })}
          <p className="m-0 mt-2 text-[12px] text-muted">Messages go through a stand-in WhatsApp/SMS service in this build; nothing reaches real phones.</p>
        </Card>
      </div>
      {edit && <CampaignForm campaign={edit === 'new' ? null : edit} business={me.tenant.name} onClose={() => setEdit(null)} canDelete={can(me.permissions, me.user.role, 'delete')} />}
    </>
  )
}

function CampaignForm({ campaign, business, onClose, canDelete }: { campaign: Campaign | null; business: string; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const [channel, setChannel] = useState<Channel>(campaign?.channel ?? 'whatsapp')
  const [kind, setKind] = useState<Kind>(campaign?.kind ?? 'custom')
  const [name, setName] = useState(campaign?.name ?? '')
  const [body, setBody] = useState(campaign?.body ?? 'Namaste {{name}} ji! ')
  const [type, setType] = useState(campaign?.audience?.type ?? 'customer')
  const [tag, setTag] = useState(campaign?.audience?.tags?.[0] ?? '')
  const [city, setCity] = useState(campaign?.audience?.city ?? '')
  const [when, setWhen] = useState(toLocalInput(campaign?.scheduled_at))
  const [errs, setErrs] = useState<Record<string, string>>({})
  const contacts = useQuery({ queryKey: ['contacts', 'names'], queryFn: () => api.get<Paged<Contact>>('/contacts', { limit: 500 }), staleTime: 5 * 60_000 })
  const templates = useQuery({ queryKey: ['message-templates'], queryFn: () => api.get<Paged<{ id: string; name: string; body: string; channel: string }>>('/message-templates') })
  const tags = useMemo(() => [...new Set((contacts.data?.items ?? []).flatMap((c) => c.tags ?? []))].sort(), [contacts.data])
  const audience: Audience = useMemo(() => ({ ...(type ? { type } : {}), ...(tag ? { tags: [tag] } : {}), ...(city.trim() ? { city: city.trim() } : {}) }), [type, tag, city])
  const debAud = useDebounced(JSON.stringify(audience), 300)
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    api.post<{ count: number }>('/campaigns/preview-audience', JSON.parse(debAud)).then((r) => live && setCount(r.count)).catch(() => live && setCount(null))
    return () => { live = false }
  }, [debAud])
  const greeting = kind === 'birthday' || kind === 'anniversary'

  const save = useMutation({
    mutationFn: (status: string) => {
      const data = { name: name.trim(), channel, kind, body: body.trim(), audience: greeting ? {} : audience, scheduled_at: status === 'scheduled' ? fromLocalInput(when) : null, status }
      return campaign ? api.patch(p`/campaigns/${campaign.id}`, data) : api.post('/campaigns', data)
    },
    onSuccess: (_r, status) => { qc.invalidateQueries({ queryKey: ['campaigns'] }); toast(status === 'scheduled' ? 'Scheduled' : 'Saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/campaigns/${campaign!.id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['campaigns'] }); onClose() }, onError: toastError })
  function submit(status: string) {
    const e: Record<string, string> = {}
    if (!name.trim()) e.name = 'Give it a name'
    if (body.trim().length < 5) e.body = 'Write the message'
    if (body.length > 1000) e.body = 'Keep it under 1,000 characters'
    if (status === 'scheduled') {
      const at = fromLocalInput(when)
      if (!at) e.when = 'Pick a date and time'
      else if (new Date(at).getTime() < Date.now()) e.when = 'Pick a time in the future'
    }
    setErrs(e)
    if (!Object.keys(e).length) save.mutate(status)
  }

  return (
    <Modal open onClose={onClose} wide title={campaign ? 'Edit campaign' : 'New campaign'}
      footer={<>
        {campaign && canDelete && <Button variant="danger" className="mr-auto" busy={del.isPending} onClick={() => confirm('Delete this campaign?') && del.mutate()}>Delete</Button>}
        <Button onClick={onClose}>Cancel</Button>
        {greeting ? <Button variant="primary" busy={save.isPending} onClick={() => submit('active')}>Turn on</Button> : <>
          <Button busy={save.isPending} onClick={() => submit('draft')}>Save draft</Button>
          <Button variant="primary" busy={save.isPending} onClick={() => submit('scheduled')}>Schedule</Button>
        </>}
      </>}>
      <div className="grid grid-cols-1 gap-5 md:grid-cols-[1fr_280px]">
        <div className="flex flex-col gap-3">
          <Segmented value={channel} onChange={setChannel} label="Channel" options={[{ value: 'whatsapp', label: 'WhatsApp' }, { value: 'sms', label: 'SMS' }, { value: 'email', label: 'Email' }]} />
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name" error={errs.name} required><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="New Year battery exchange" /></Field>
            <Field label="Kind"><Select value={kind} onChange={(e) => setKind(e.target.value as Kind)}><option value="custom">Offer</option><option value="festival">Festival</option><option value="birthday">Birthday wishes</option><option value="anniversary">Anniversary wishes</option></Select></Field>
          </div>
          {!greeting && <>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Send to"><Select value={type} onChange={(e) => setType(e.target.value)}><option value="customer">Customers</option><option value="lead">Leads</option><option value="supplier">Suppliers</option><option value="">Everyone</option></Select></Field>
              <Field label="Tag"><Select value={tag} onChange={(e) => setTag(e.target.value)}><option value="">Any tag</option>{tags.map((t) => <option key={t} value={t}>{t}</option>)}</Select></Field>
              <Field label="City"><Input value={city} onChange={(e) => setCity(e.target.value)} maxLength={60} /></Field>
            </div>
            <div className="text-[13px] text-muted">{count === null ? 'Counting…' : `${count.toLocaleString('en-IN')} contacts`}</div>
            <Field label="When (for Schedule)" error={errs.when}><Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
          </>}
          {!!templates.data?.items.length && (
            <Field label="Template"><Select value="" onChange={(e) => { const t = templates.data!.items.find((x) => x.id === e.target.value); if (t) setBody(t.body) }}><option value="">Pick a template…</option>{templates.data.items.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</Select></Field>
          )}
          <Field label="Message" error={errs.body} hint="{{name}} is filled in for each person, {{business}} with your shop name. People who opted out are skipped.">
            <Textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} maxLength={1000} />
          </Field>
        </div>
        <div>
          <div className="mb-2 text-[13px] font-semibold text-muted">Preview as the customer sees it</div>
          <div className="rounded-[12px] bg-[#E5DDD5] p-3">
            <div className="whitespace-pre-wrap rounded-[8px] bg-white p-3 text-[14px] shadow-sm">{previewBody(body, { name: 'Suresh', business })}</div>
          </div>
          {campaign?.stats?.sent != null && <Notice tone="green">Last send reached {campaign.stats.sent} of {campaign.stats.audience ?? '?'} people.</Notice>}
        </div>
      </div>
    </Modal>
  )
}
