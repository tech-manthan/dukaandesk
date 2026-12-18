import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { Button, Card, Check, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, Notice, PageHeader, toast, toastError } from '~/components/ui'
import { api, p, saveBlob, type Paged } from '~/lib/api'
import { publicWebBase } from '~/lib/config'
import { can } from '~/lib/flags'
import { addDays, fmtDateTime, todayIST } from '~/lib/format'

export const Route = createFileRoute('/_app/integrations')({ component: Integrations })

interface Provider { key: string; name: string; kind: 'leads' | 'accounting' | 'contacts'; connected: boolean; webhook_url?: string; webhook_key?: string; last_sync_at?: string | null; config?: Record<string, unknown> }
interface WebForm { id: string; name: string; active: boolean; fields: Array<{ key: string; label: string; required?: boolean }>; default_tags: string[]; public_key: string }
const BLURB: Record<string, string> = {
  indiamart: 'New buy leads come in as leads, with the product they asked about', justdial: 'Enquiries come in as leads',
  website: 'Any website or ads tool can send leads to this address', tally: 'Send invoices to Tally Prime as sales vouchers (XML export)',
  zoho: 'Export invoices as a Zoho Books import file', google_contacts: 'Import a vCard (.vcf) file from Google Contacts on the Contacts page',
}

/** The HTML snippet a business pastes on its website. Shown as text only; the key is URL-encoded. */
export function embedSnippet(base: string, key: string) {
  return `<iframe src="${base}/f/${encodeURIComponent(key)}/embed" title="Enquiry form" style="width:100%;max-width:480px;height:520px;border:0" loading="lazy"></iframe>`
}

function Integrations() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const canSet = can(me.permissions, me.user.role, 'settings')
  const list = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<Provider[]>('/integrations') })
  const forms = useQuery({ queryKey: ['web-forms'], queryFn: () => api.get<Paged<WebForm>>('/web-forms') })
  const [q, setQ] = useState('')
  const [form, setForm] = useState<WebForm | 'new' | null>(null)
  const [exp, setExp] = useState<'tally' | 'zoho' | null>(null)
  const put = useMutation({
    mutationFn: ({ key, enabled }: { key: string; enabled: boolean }) => api.put(p`/integrations/${key}`, { enabled, config: {} }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['integrations'] }) }, onError: toastError,
  })
  const rotate = useMutation({
    mutationFn: (key: string) => api.post(p`/integrations/${key}/rotate-key`, {}),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['integrations'] }); toast('New address made. Update it in the other tool.') }, onError: toastError,
  })
  const rows = (list.data ?? []).filter((x) => !q || x.name.toLowerCase().includes(q.toLowerCase()))
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast('Copied'), () => toast('Copy failed'))
  const base = publicWebBase()

  return (
    <>
      <PageHeader title="Integrations" sub="Connect the tools you already use" actions={<Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search integrations" aria-label="Search integrations" className="w-[240px]" />} />
      {list.isLoading ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {rows.map((x) => (
            <Card key={x.key} title={<span className="flex items-center gap-2">{x.name} {x.connected ? <Chip tone="green" small>Connected</Chip> : <Chip tone="gray" small>Not connected</Chip>}</span>}>
              <p className="mt-0 text-[14px] text-muted">{BLURB[x.key] ?? ''}</p>
              {x.connected && x.kind === 'leads' && x.webhook_url && (
                <Field label="Webhook address" hint="Paste this in the other tool. Keep it private: anyone with it can add leads.">
                  <div className="flex gap-2"><Input readOnly value={x.webhook_url} className="font-mono text-[12px]" onFocus={(e) => e.currentTarget.select()} /><Button small onClick={() => copy(x.webhook_url!)}>Copy</Button></div>
                </Field>
              )}
              {x.last_sync_at && <div className="text-[12px] text-muted">Last sync {fmtDateTime(x.last_sync_at)}</div>}
              <div className="mt-3 flex flex-wrap gap-2">
                {canSet && <Button small variant={x.connected ? 'secondary' : 'primary'} busy={put.isPending && put.variables?.key === x.key} onClick={() => put.mutate({ key: x.key, enabled: !x.connected })}>{x.connected ? 'Disconnect' : 'Connect'}</Button>}
                {canSet && x.connected && x.kind === 'leads' && <Button small onClick={() => confirm('Make a new address? The old one stops working.') && rotate.mutate(x.key)}>New address</Button>}
                {(x.key === 'tally' || x.key === 'zoho') && <Button small icon="download" onClick={() => setExp(x.key as 'tally' | 'zoho')}>Export</Button>}
              </div>
            </Card>
          ))}
        </div>
      )}
      <Notice tone="teal">IndiaMART, JustDial and website leads arrive through the webhook address. No outside service is called by this build; real API keys live in the server’s environment, never in the browser.</Notice>
      <Card title="Website forms" sub="Put a form on your website, leads land here" actions={<Button variant="add" icon="plus" onClick={() => setForm('new')}>New form</Button>} pad={false}>
        {forms.isLoading ? <Loading /> : !forms.data?.items.length ? <Empty icon="plug" title="No forms yet" /> : (
          <table className="t"><thead><tr><th>Form</th><th>Fields</th><th>Link</th><th>Status</th><th /></tr></thead>
            <tbody>{forms.data.items.map((f) => {
              const url = `${base}/f/${encodeURIComponent(f.public_key)}`
              return (
                <tr key={f.id}>
                  <td className="font-semibold">{f.name}</td><td className="text-[13px]">{f.fields.map((x) => x.label).join(', ')}</td>
                  <td><a href={url} target="_blank" rel="noopener noreferrer" className="font-mono text-[12px]">{url}</a></td>
                  <td>{f.active ? <Chip tone="green" small>Live</Chip> : <Chip tone="gray" small>Off</Chip>}</td>
                  <td className="text-right"><Button small onClick={() => copy(embedSnippet(base, f.public_key))}>Copy embed code</Button> <Button small onClick={() => setForm(f)}>Edit</Button></td>
                </tr>
              )
            })}</tbody></table>
        )}
      </Card>
      {form && <FormEditor form={form === 'new' ? null : form} canDelete={can(me.permissions, me.user.role, 'delete')} onClose={() => setForm(null)} />}
      {exp && <ExportModal kind={exp} onClose={() => setExp(null)} />}
    </>
  )
}

function ExportModal({ kind, onClose }: { kind: 'tally' | 'zoho'; onClose: () => void }) {
  const [from, setFrom] = useState(addDays(todayIST(), -30))
  const [to, setTo] = useState(todayIST())
  const [busy, setBusy] = useState(false)
  async function go() {
    if (!(from <= to)) return toast('The start date must be before the end date')
    setBusy(true)
    try {
      const r = await api.blob(kind === 'tally' ? '/exports/tally' : '/exports/zoho-invoices', { from, to })
      saveBlob(r.blob, r.filename ?? (kind === 'tally' ? `tally-${from}-${to}.xml` : `zoho-invoices-${from}-${to}.csv`))
      onClose()
    } catch (e) { toastError(e) } finally { setBusy(false) }
  }
  return (
    <Modal open onClose={onClose} title={kind === 'tally' ? 'Export to Tally Prime' : 'Export for Zoho Books'} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={go}>Download</Button></>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      <p className="mb-0 text-[13px] text-muted">{kind === 'tally' ? 'Import the XML in Tally: Gateway → Import → Vouchers.' : 'Import the CSV in Zoho Books: Sales → Invoices → Import.'}</p>
    </Modal>
  )
}

function FormEditor({ form, onClose, canDelete }: { form: WebForm | null; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const [name, setName] = useState(form?.name ?? 'Website enquiry')
  const [fields, setFields] = useState(form?.fields ?? [{ key: 'name', label: 'Name', required: true }, { key: 'phone', label: 'Phone', required: true }, { key: 'notes', label: 'What are you looking for?' }])
  const [tags, setTags] = useState((form?.default_tags ?? ['website']).join(', '))
  const [active, setActive] = useState(form?.active ?? true)
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => {
      const d = { name: name.trim(), fields: fields.map((f) => ({ key: f.key, label: f.label.trim(), required: !!f.required })), default_tags: tags.split(',').map((t) => t.trim()).filter(Boolean), active }
      return form ? api.patch(p`/web-forms/${form.id}`, d) : api.post('/web-forms', d)
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['web-forms'] }); toast('Form saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/web-forms/${form!.id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['web-forms'] }); onClose() }, onError: toastError })
  const STD = [['name', 'Name'], ['phone', 'Phone'], ['email', 'Email'], ['city', 'City'], ['company', 'Company'], ['notes', 'Message']]
  return (
    <Modal open onClose={onClose} title={form ? 'Edit form' : 'New website form'}
      footer={<>{form && canDelete && <Button variant="danger" className="mr-auto" onClick={() => confirm('Delete this form? Its link stops working.') && del.mutate()}>Delete</Button>}<Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
        if (!name.trim()) return setErr('Name the form')
        if (!fields.some((f) => f.key === 'phone' || f.key === 'email')) return setErr('Ask for a phone or an email so you can reply')
        if (fields.some((f) => !f.label.trim() || !/^[a-z][a-z0-9_]{0,39}$/.test(f.key))) return setErr('Every field needs a label and a key like interest')
        setErr(null); save.mutate()
      }}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <Field label="Form name"><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></Field>
        <div className="flex flex-col gap-2">
          {fields.map((f, i) => (
            <div key={i} className="grid grid-cols-[1fr_140px_auto_auto] items-center gap-2">
              <Input aria-label="Label" value={f.label} onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} maxLength={80} />
              <Input aria-label="Key" value={f.key} onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} maxLength={40} className="font-mono text-[12px]" />
              <Check label="Required" checked={!!f.required} onChange={(v) => setFields(fields.map((x, j) => (j === i ? { ...x, required: v } : x)))} />
              <Button small variant="ghost" icon="x" aria-label="Remove field" onClick={() => setFields(fields.filter((_, j) => j !== i))} />
            </div>
          ))}
          <div className="flex flex-wrap gap-1">{STD.filter(([k]) => !fields.some((f) => f.key === k)).map(([k, l]) => <Button key={k} small onClick={() => setFields([...fields, { key: k, label: l }])}>+ {l}</Button>)}
            <Button small onClick={() => setFields([...fields, { key: `field_${fields.length + 1}`, label: '' }])}>+ Other</Button></div>
        </div>
        <Field label="Tags added to each lead"><Input value={tags} onChange={(e) => setTags(e.target.value)} maxLength={200} /></Field>
        <Check label="Live" checked={active} onChange={setActive} />
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}
