import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactForm, Pager, ScoreChip, fileToBase64, fmtPhone, staffName, useStaff, type Contact } from '~/components/shared'
import { Avatar, Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, Notice, PageHeader, Select, Segmented, toast, toastError, useDebounced } from '~/components/ui'
import { api, type Paged } from '~/lib/api'
import { listWithCache } from '~/lib/desktop'
import { can, isOn } from '~/lib/flags'
import { relTime } from '~/lib/format'
import { downloadCsv } from '~/lib/csv'
import { saveBlob } from '~/lib/api'

interface Search { new?: number; type?: string; q?: string; tag?: string; owner?: string; offset?: number }
export const Route = createFileRoute('/_app/contacts/')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    new: s.new ? 1 : undefined,
    type: ['lead', 'customer', 'supplier'].includes(String(s.type)) ? String(s.type) : undefined,
    q: typeof s.q === 'string' ? s.q.slice(0, 100) : undefined,
    tag: typeof s.tag === 'string' ? s.tag.slice(0, 60) : undefined,
    owner: typeof s.owner === 'string' && /^[0-9a-f-]{36}$/.test(s.owner) ? s.owner : undefined,
    offset: Number.isInteger(Number(s.offset)) && Number(s.offset) > 0 ? Number(s.offset) : undefined,
  }),
  component: Contacts,
})

const LIMIT = 25

function Contacts() {
  const me = useCurrentMe()
  const s = Route.useSearch()
  const navigate = useNavigate({ from: '/contacts/' })
  const staff = useStaff()
  const [q, setQ] = useState(s.q ?? '')
  const dq = useDebounced(q.trim(), 300)
  const [adding, setAdding] = useState(!!s.new)
  const [importing, setImporting] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [dupes, setDupes] = useState(false)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const offset = s.offset ?? 0
  const query = { q: dq || undefined, type: s.type, tags: s.tag, owner_id: s.owner, limit: LIMIT, offset }
  const list = useQuery({
    queryKey: ['contacts', query], placeholderData: keepPreviousData,
    queryFn: () => listWithCache<Contact>('contacts', () => api.get<Paged<Contact>>('/contacts', query), dq || null),
  })
  const counts = useQuery({
    queryKey: ['contacts', 'counts'],
    queryFn: async () => {
      const [all, cu, le] = await Promise.all([api.get<Paged<Contact>>('/contacts', { limit: 1 }), api.get<Paged<Contact>>('/contacts', { limit: 1, type: 'customer' }), api.get<Paged<Contact>>('/contacts', { limit: 1, type: 'lead' })])
      return { all: all.total, customer: cu.total, lead: le.total }
    },
  })
  const allTags = [...new Set((list.data?.items ?? []).flatMap((c) => c.tags ?? []))].sort()
  const setSearch = (patch: Partial<Search>) => navigate({ search: (prev: Search) => ({ ...prev, ...patch, offset: patch.offset }) })
  const items = list.data?.items ?? []

  async function exportAll() {
    try { const { blob, filename } = await api.blob('/exports/contacts.csv'); saveBlob(blob, filename ?? 'contacts.csv') } catch (e) { toastError(e) }
  }
  function exportSelected() {
    const rows = items.filter((c) => sel.has(c.id))
    downloadCsv('contacts-selected.csv', [['Name', 'Type', 'Phone', 'Email', 'City', 'Tags', 'Score'], ...rows.map((c) => [c.name, c.type, c.phone, c.email, c.city, (c.tags ?? []).join('; '), c.score])])
  }

  return (
    <>
      <PageHeader title="Contacts" sub="Everyone you sell to or buy from, in one list."
        actions={<>
          {can(me.permissions, me.user.role, 'export') && <Button icon="download" onClick={exportAll}>Export</Button>}
          <Button icon="upload" onClick={() => setImporting(true)}>Import</Button>
          {isOn(me.flags, 'card_scanner') && <Button icon="card" onClick={() => setScanning(true)}>Scan cards</Button>}
          <Button variant="add" icon="plus" onClick={() => setAdding(true)}>Add contact</Button>
        </>} />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Input type="search" value={q} onChange={(e) => { setQ(e.target.value); if (offset) setSearch({ offset: undefined }) }} placeholder={`Search ${counts.data?.all?.toLocaleString('en-IN') ?? ''} contacts`} className="max-w-[280px]" maxLength={100} aria-label="Search contacts" />
          <Segmented value={s.type ?? 'all'} label="Type" onChange={(v) => setSearch({ type: v === 'all' ? undefined : v, offset: undefined })} options={[
            { value: 'all', label: `All ${counts.data?.all ?? ''}` }, { value: 'customer', label: `Customers ${counts.data?.customer ?? ''}` }, { value: 'lead', label: `Leads ${counts.data?.lead ?? ''}` }, { value: 'supplier', label: 'Suppliers' }]} />
          <Select aria-label="Tag" value={s.tag ?? ''} onChange={(e) => setSearch({ tag: e.target.value || undefined, offset: undefined })} className="w-auto">
            <option value="">Tag: any</option>{[...new Set([...allTags, ...(s.tag ? [s.tag] : [])])].map((t) => <option key={t} value={t}>{t}</option>)}
          </Select>
          <Select aria-label="Owner" value={s.owner ?? ''} onChange={(e) => setSearch({ owner: e.target.value || undefined, offset: undefined })} className="w-auto">
            <option value="">Owner: anyone</option>{(staff.data ?? []).map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
          </Select>
          <Button small onClick={() => setDupes(true)}>Find duplicates</Button>
          {sel.size > 0 && <Button small onClick={exportSelected}>Export {sel.size} selected</Button>}
          {list.data?.offline && <Chip tone="amber">Offline · saved copy</Chip>}
        </div>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} onRetry={() => list.refetch()} /></div> : !items.length ? (
          <Empty icon="contacts" title="No contacts found" body={dq || s.tag || s.type ? 'Try a different search or filter.' : 'Add your first customer or import a list.'} />
        ) : (
          <div className="overflow-x-auto">
            <table className="t">
              <thead><tr>
                <th className="w-8"><input type="checkbox" aria-label="Select all" className="accent-[#0B6E69]" checked={sel.size === items.length} onChange={(e) => setSel(e.target.checked ? new Set(items.map((c) => c.id)) : new Set())} /></th>
                <th>Name</th><th>Phone</th><th>City</th><th>Tags</th><th>Owner</th><th>Score</th><th>Last contact</th>
              </tr></thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id} className="clickable" onClick={() => navigate({ to: '/contacts/$id', params: { id: c.id } })}>
                    <td onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Select ${c.name}`} className="accent-[#0B6E69]" checked={sel.has(c.id)} onChange={(e) => { const n = new Set(sel); e.target.checked ? n.add(c.id) : n.delete(c.id); setSel(n) }} /></td>
                    <td><div className="flex items-center gap-2"><Avatar name={c.name} size={30} tone="teal" /><div><div className="font-semibold">{c.name}</div><div className="text-[12px] text-muted">{c.company || (c.type === 'lead' ? 'Lead' : c.type === 'supplier' ? 'Supplier' : 'Customer')}</div></div></div></td>
                    <td className="money">{fmtPhone(c.phone)}</td>
                    <td>{c.city || '—'}</td>
                    <td><div className="flex flex-wrap gap-1">{(c.tags ?? []).slice(0, 3).map((t) => <Chip key={t} small>{t}</Chip>)}{c.source && <Chip small tone="teal">{c.source}</Chip>}</div></td>
                    <td>{staffName(staff.data, c.owner_id)}</td>
                    <td><ScoreChip score={c.score} /></td>
                    <td className="text-muted">{c.last_contacted_at ? relTime(c.last_contacted_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.data && <Pager offset={offset} limit={LIMIT} total={list.data.total} onChange={(o) => setSearch({ offset: o || undefined })} />}
      </Card>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card title="Bring contacts in" sub="Three ways to add many at once">
          <ul className="m-0 flex flex-col gap-2 p-0 text-[14px]">
            <li className="flex list-none items-center justify-between"><span><b>Import from Excel or CSV</b><br /><span className="text-muted text-[13px]">Match columns, skip duplicates by phone</span></span><Button small onClick={() => setImporting(true)}>Import</Button></li>
            <li className="flex list-none items-center justify-between"><span><b>Phone contacts</b><br /><span className="text-muted text-[13px]">Export a vCard (.vcf) from your phone and import it here</span></span><Button small onClick={() => setImporting(true)}>Import vCard</Button></li>
            {isOn(me.flags, 'card_scanner') && <li className="flex list-none items-center justify-between"><span><b>Visiting cards</b><br /><span className="text-muted text-[13px]">Upload a photo of a card · F18</span></span><Button small onClick={() => setScanning(true)}>Scan</Button></li>}
          </ul>
        </Card>
        <Card title={`Custom fields for ${me.tenant.name}`} actions={can(me.permissions, me.user.role, 'settings') ? <Button small onClick={() => navigate({ to: '/settings', search: { tab: 'fields' } })}>Edit fields</Button> : undefined}>
          <div className="flex flex-wrap gap-1.5">
            {['GSTIN', 'Birthday', 'Anniversary', ...((me.tenant.settings?.custom_fields ?? []) as Array<{ label: string }>).map((f) => f.label)].map((l) => <Chip key={l}>{l}</Chip>)}
          </div>
        </Card>
      </div>
      <ContactForm open={adding} onClose={() => { setAdding(false); if (s.new) setSearch({ new: undefined }) }} onSaved={(c) => navigate({ to: '/contacts/$id', params: { id: c.id } })} />
      <ImportModal open={importing} onClose={() => setImporting(false)} />
      {isOn(me.flags, 'card_scanner') && <ScanModal open={scanning} onClose={() => setScanning(false)} />}
      <DuplicatesModal open={dupes} onClose={() => setDupes(false)} />
    </>
  )
}

function ImportModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [file, setFile] = useState<File | null>(null)
  const [tags, setTags] = useState('')
  const [type, setType] = useState('customer')
  const [err, setErr] = useState<string | null>(null)
  const [result, setResult] = useState<{ created: number; skipped_duplicates_or_blank: number; errors: string[] } | null>(null)
  const imp = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error('Choose a file')
      const data = await file.text()
      const format = /\.vcf$/i.test(file.name) || data.startsWith('BEGIN:VCARD') ? 'vcf' : 'csv'
      return api.post<{ created: number; skipped_duplicates_or_blank: number; errors: string[] }>('/contacts/import', { format, data, type, tags: tags.split(',').map((t) => t.trim()).filter(Boolean) })
    },
    onSuccess: (r) => { setResult(r); qc.invalidateQueries({ queryKey: ['contacts'] }); toast(`${r.created} contacts imported`) },
    onError: toastError,
  })
  function pick(f: File | null) {
    setErr(null); setResult(null)
    if (f && f.size > 5 * 1024 * 1024) { setErr('That file is over 5 MB. Split it into smaller files.'); setFile(null); return }
    if (f && !/\.(csv|vcf|txt)$/i.test(f.name)) { setErr('Choose a .csv or .vcf file. In Excel use File → Save as → CSV.'); setFile(null); return }
    setFile(f)
  }
  return (
    <Modal open={open} onClose={() => { onClose(); setFile(null); setResult(null) }} title="Import contacts"
      footer={<><Button onClick={onClose}>Close</Button><Button variant="primary" busy={imp.isPending} disabled={!file} onClick={() => imp.mutate()}>Import</Button></>}>
      <div className="flex flex-col gap-3">
        <p className="m-0 text-[14px] text-muted">CSV with a header row: <code>name, phone, email, city, tags…</code> or a phone vCard (.vcf). Rows with a phone already in DukaanDesk are skipped.</p>
        <Field label="File" error={err}><input type="file" accept=".csv,.vcf,.txt,text/csv,text/vcard" onChange={(e) => pick(e.target.files?.[0] ?? null)} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Add as"><Select value={type} onChange={(e) => setType(e.target.value)}><option value="customer">Customers</option><option value="lead">Leads</option><option value="supplier">Suppliers</option></Select></Field>
          <Field label="Tags for everyone" hint="Optional, comma separated"><Input value={tags} onChange={(e) => setTags(e.target.value)} maxLength={200} /></Field>
        </div>
        {result && (
          <Notice tone={result.errors.length ? 'amber' : 'green'}>
            {result.created} added · {result.skipped_duplicates_or_blank} skipped (duplicate or blank)
            {result.errors.length > 0 && <ul className="m-0 mt-1 pl-4">{result.errors.slice(0, 5).map((e, i) => <li key={i}>{e}</li>)}</ul>}
          </Notice>
        )}
      </div>
    </Modal>
  )
}

function ScanModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [file, setFile] = useState<File | null>(null)
  const [hint, setHint] = useState('')
  const [preview, setPreview] = useState<Record<string, any> | null>(null)
  const scan = useMutation({
    mutationFn: async (save: boolean) => {
      if (!file) throw new Error('Choose a photo of the card')
      if (file.size > 4 * 1024 * 1024) throw new Error('Photo is over 4 MB')
      const image_base64 = await fileToBase64(file)
      return api.post<any>('/card-scan', { image_base64, mime: file.type || 'image/jpeg', preview: !save, text_hint: hint || undefined })
    },
    onSuccess: (r, save) => {
      if (!save) { setPreview(r?.fields ?? r?.contact ?? r); return }
      qc.invalidateQueries({ queryKey: ['contacts'] })
      toast('Contact added from card')
      const id = r?.contact?.id ?? r?.id
      onClose()
      if (id) navigate({ to: '/contacts/$id', params: { id } })
    },
    onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Scan a visiting card"
      footer={<><Button onClick={onClose}>Cancel</Button><Button disabled={!file} busy={scan.isPending} onClick={() => scan.mutate(false)}>Read card</Button><Button variant="primary" disabled={!file} busy={scan.isPending} onClick={() => scan.mutate(true)}>Add contact</Button></>}>
      <div className="flex flex-col gap-3">
        <Field label="Card photo"><input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null) }} /></Field>
        <Field label="Text on the card (optional)" hint="Helps the reader when the photo is blurry"><Input value={hint} onChange={(e) => setHint(e.target.value)} maxLength={300} /></Field>
        {preview && (
          <div className="rounded-[10px] border border-line p-3 text-[14px]">
            {Object.entries(preview).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => <div key={k}><span className="text-muted capitalize">{k.replace(/_/g, ' ')}:</span> {String(v)}</div>)}
          </div>
        )}
        <p className="m-0 text-[12px] text-muted">The card reader in this build is a stand-in service; check the details before saving.</p>
      </div>
    </Modal>
  )
}

function DuplicatesModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['contacts', 'duplicates'], queryFn: () => api.get<any[]>('/contacts/duplicates'), enabled: open })
  return (
    <Modal open={open} onClose={onClose} title="Contacts that share a phone number">
      {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : !q.data?.length ? <Empty icon="check" title="No duplicates" body="Every phone number is used once." /> : (
        <ul className="m-0 flex flex-col gap-2 p-0">
          {q.data.map((d, i) => (
            <li key={i} className="list-none rounded-[8px] border border-line p-2 text-[14px]">
              <div className="font-semibold">{fmtPhone(d.phone)}</div>
              <div className="flex flex-wrap gap-2">{(d.contacts ?? d.ids ?? []).map((c: any) => typeof c === 'string'
                ? <button key={c} type="button" className="text-[13px] font-semibold text-[#0B6E69]" onClick={() => { onClose(); navigate({ to: '/contacts/$id', params: { id: c } }) }}>Open</button>
                : <button key={c.id} type="button" className="text-[13px] font-semibold text-[#0B6E69]" onClick={() => { onClose(); navigate({ to: '/contacts/$id', params: { id: c.id } }) }}>{c.name}</button>)}</div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}
