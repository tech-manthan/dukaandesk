// Pieces several pages use: staff list, contact picker, contact form, score chip, pagination.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { STATE_CODES, isValidGSTIN } from '@dukaandesk/shared'
import { api, p, type Paged } from '~/lib/api'
import { isQueued, writeOrQueue, listWithCache } from '~/lib/desktop'
import { isEmail, isPhone10, isPincode, normPhone, paiseToInput, parseRupees } from '~/lib/format'
import { Button, Chip, Field, Input, Modal, Select, Textarea, toast, toastError, useDebounced } from './ui'
import { useCurrentMe } from './AppShell'

export interface Staff { id: string; name: string; role: string; email: string; phone?: string; active: boolean; branch_id?: string | null; permissions?: Record<string, boolean>; target_paise?: number; last_login_at?: string | null; mfa_enabled?: boolean }
export function useStaff() {
  return useQuery({ queryKey: ['staff'], queryFn: () => api.get<Staff[]>('/staff'), staleTime: 5 * 60_000 })
}
export function staffName(list: Staff[] | undefined, id: string | null | undefined) {
  if (!id) return '—'
  return list?.find((s) => s.id === id)?.name ?? '—'
}

export interface Contact {
  id: string; type: 'lead' | 'customer' | 'supplier'; name: string; company?: string | null; phone?: string | null; email?: string | null
  whatsapp?: string | null; gstin?: string | null; state_code?: string | null; address?: string | null; city?: string | null; pincode?: string | null
  tags: string[]; source?: string | null; birthday?: string | null; anniversary?: string | null; budget_paise?: number | null
  custom?: Record<string, unknown>; notes?: string | null; owner_id?: string | null; branch_id?: string | null; referred_by?: string | null
  score?: number; loyalty_points?: number; referral_code?: string | null; portal_token?: string | null; portal_token_expires_at?: string | null; created_at?: string; last_contacted_at?: string | null
}

export function ScoreChip({ score }: { score?: number | null }) {
  const s = score ?? 0
  return <Chip tone={s >= 70 ? 'red' : s >= 40 ? 'amber' : 'gray'}>{s} {s >= 70 ? 'Hot' : s >= 40 ? 'Warm' : 'Cold'}</Chip>
}

export const fmtPhone = (ph?: string | null) => {
  if (!ph) return '—'
  const d = normPhone(ph)
  return d.length === 10 ? `${d.slice(0, 5)} ${d.slice(5)}` : ph
}

/** Search-as-you-type contact chooser. */
export function ContactPicker({ value, onChange, label = 'Customer', error, required, type }: {
  value: { id: string; name: string } | null; onChange: (c: Contact | null) => void; label?: string; error?: string; required?: boolean; type?: string
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const dq = useDebounced(q.trim(), 250)
  const res = useQuery({
    queryKey: ['contact-pick', dq, type], enabled: open,
    queryFn: () => listWithCache<Contact>('contacts', () => api.get<Paged<Contact>>('/contacts', { q: dq || undefined, type, limit: 8 }), dq || null),
  })
  if (value) {
    return (
      <Field label={label} required={required} error={error}>
        <div className="flex items-center justify-between rounded-[8px] border border-[#D0D7D6] bg-[#F6F8F7] px-3 py-2 text-[14px]">
          <span className="font-semibold">{value.name}</span>
          <button type="button" className="text-[13px] font-semibold text-[#0B6E69]" onClick={() => onChange(null)}>Change</button>
        </div>
      </Field>
    )
  }
  return (
    <Field label={label} required={required} error={error}>
      <div className="relative">
        <Input value={q} onChange={(e) => { setQ(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
          placeholder="Search by name or phone" maxLength={80} />
        {open && (
          <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[240px] overflow-y-auto rounded-[8px] border border-line bg-white shadow-lg">
            {res.isLoading && <div className="px-3 py-2 text-[13px] text-muted">Searching…</div>}
            {res.data?.items.length === 0 && <div className="px-3 py-2 text-[13px] text-muted">No contacts match.</div>}
            {res.data?.items.map((c) => (
              <button key={c.id} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(c); setQ(''); setOpen(false) }}
                className="block w-full px-3 py-1.5 text-left hover:bg-ground">
                <div className="text-[14px] font-semibold">{c.name}</div>
                <div className="text-[12px] text-muted">{c.type} · {fmtPhone(c.phone)}</div>
              </button>
            ))}
          </div>
        )}
      </div>
    </Field>
  )
}

const blankContact = { type: 'lead', name: '', company: '', phone: '', email: '', whatsapp: '', gstin: '', state_code: '', address: '', city: '', pincode: '', tags: '', source: '', birthday: '', anniversary: '', budget: '', notes: '', owner_id: '' }
type CF = typeof blankContact & { custom: Record<string, string> }

export function validateContact(f: Pick<CF, 'name' | 'phone' | 'email' | 'gstin' | 'pincode' | 'whatsapp' | 'budget'>): Record<string, string> {
  const e: Record<string, string> = {}
  if (f.name.trim().length < 2) e.name = 'Enter a name'
  if (f.phone && !isPhone10(f.phone)) e.phone = 'Enter a 10-digit mobile number'
  if (f.whatsapp && !isPhone10(f.whatsapp)) e.whatsapp = 'Enter a 10-digit WhatsApp number'
  if (f.email && !isEmail(f.email.trim())) e.email = 'Enter a valid email'
  if (f.gstin && !isValidGSTIN(f.gstin.trim().toUpperCase())) e.gstin = "That GSTIN doesn't look right"
  if (f.pincode && !isPincode(f.pincode.trim())) e.pincode = 'Enter a 6-digit PIN code'
  if (f.budget && parseRupees(f.budget) === null) e.budget = 'Enter an amount in rupees'
  return e
}

/** Add or edit a contact. Works offline in the desktop app (the change is queued). */
export function ContactForm({ open, onClose, contact, onSaved, defaultType = 'lead' }: {
  open: boolean; onClose: () => void; contact?: Contact; onSaved?: (c: Contact) => void; defaultType?: string
}) {
  const me = useCurrentMe()
  const staff = useStaff()
  const qc = useQueryClient()
  const fields: Array<{ key: string; label: string; type: string; options?: string[] }> = Array.isArray(me.tenant.settings?.custom_fields) ? me.tenant.settings!.custom_fields : []
  const init = (): CF => contact ? {
    type: contact.type, name: contact.name ?? '', company: contact.company ?? '', phone: contact.phone ? normPhone(contact.phone) : '', email: contact.email ?? '',
    whatsapp: contact.whatsapp ? normPhone(contact.whatsapp) : '', gstin: contact.gstin ?? '', state_code: contact.state_code ?? '', address: contact.address ?? '', city: contact.city ?? '',
    pincode: contact.pincode ?? '', tags: (contact.tags ?? []).join(', '), source: contact.source ?? '', birthday: contact.birthday?.slice(0, 10) ?? '',
    anniversary: contact.anniversary?.slice(0, 10) ?? '', budget: paiseToInput(contact.budget_paise), notes: contact.notes ?? '', owner_id: contact.owner_id ?? '',
    custom: Object.fromEntries(Object.entries(contact.custom ?? {}).map(([k, v]) => [k, String(v ?? '')])),
  } : { ...blankContact, type: defaultType, custom: {} }
  const [f, setF] = useState<CF>(init)
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [lastOpen, setLastOpen] = useState(false)
  if (open !== lastOpen) { setLastOpen(open); if (open) { setF(init()); setErrs({}) } }
  const set = (k: keyof CF) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }))

  const save = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = {
        type: f.type, name: f.name.trim(), company: f.company.trim() || null, phone: f.phone ? normPhone(f.phone) : null, email: f.email.trim() || null,
        whatsapp: f.whatsapp ? normPhone(f.whatsapp) : null, gstin: f.gstin.trim().toUpperCase() || null, state_code: f.state_code || null,
        address: f.address.trim() || null, city: f.city.trim() || null, pincode: f.pincode.trim() || null,
        tags: f.tags.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 20), source: f.source.trim() || null,
        birthday: f.birthday || null, anniversary: f.anniversary || null, budget_paise: f.budget ? parseRupees(f.budget) : null,
        notes: f.notes.trim() || null, custom: f.custom,
      }
      if (f.owner_id) body.owner_id = f.owner_id
      return contact
        ? writeOrQueue('contacts', 'update', contact.id, body, () => api.patch<Contact>(p`/contacts/${contact.id}`, body))
        : writeOrQueue('contacts', 'create', undefined, body, () => api.post<Contact>('/contacts', body))
    },
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['contacts'] })
      if (contact) qc.invalidateQueries({ queryKey: ['contact', contact.id] })
      if (isQueued(r)) toast(`Saved on this computer. ${r.pending} changes will sync when you're online.`, 'info')
      else { toast(contact ? 'Contact saved' : 'Contact added'); onSaved?.(r) }
      onClose()
    },
    onError: toastError,
  })
  function submit(e: FormEvent) {
    e.preventDefault()
    const er = validateContact(f)
    setErrs(er)
    if (!Object.keys(er).length) save.mutate()
  }
  return (
    <Modal open={open} onClose={onClose} title={contact ? 'Edit contact' : 'Add contact'} wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <form noValidate onSubmit={submit} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="Type"><Select value={f.type} onChange={set('type')}><option value="lead">Lead</option><option value="customer">Customer</option><option value="supplier">Supplier</option></Select></Field>
        <Field label="Name" required error={errs.name} className="sm:col-span-2"><Input value={f.name} onChange={set('name')} maxLength={120} autoFocus /></Field>
        <Field label="Mobile" error={errs.phone}><Input value={f.phone} onChange={set('phone')} inputMode="numeric" maxLength={14} /></Field>
        <Field label="WhatsApp (if different)" error={errs.whatsapp}><Input value={f.whatsapp} onChange={set('whatsapp')} inputMode="numeric" maxLength={14} /></Field>
        <Field label="Email" error={errs.email}><Input type="email" value={f.email} onChange={set('email')} maxLength={200} /></Field>
        <Field label="Company"><Input value={f.company} onChange={set('company')} maxLength={120} /></Field>
        <Field label="GSTIN" error={errs.gstin}><Input value={f.gstin} onChange={set('gstin')} maxLength={15} className="uppercase" /></Field>
        <Field label="State"><Select value={f.state_code} onChange={set('state_code')}><option value="">—</option>{Object.entries(STATE_CODES).sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</Select></Field>
        <Field label="Address" className="sm:col-span-2"><Input value={f.address} onChange={set('address')} maxLength={300} /></Field>
        <Field label="City"><Input value={f.city} onChange={set('city')} maxLength={80} /></Field>
        <Field label="PIN code" error={errs.pincode}><Input value={f.pincode} onChange={set('pincode')} inputMode="numeric" maxLength={6} /></Field>
        <Field label="Tags" hint="Separate with commas"><Input value={f.tags} onChange={set('tags')} maxLength={300} /></Field>
        <Field label="Source"><Input value={f.source} onChange={set('source')} list="dd-sources" maxLength={60} /></Field>
        <datalist id="dd-sources"><option value="walk-in" /><option value="indiamart" /><option value="justdial" /><option value="website" /><option value="whatsapp" /><option value="referral" /></datalist>
        <Field label="Birthday"><Input type="date" value={f.birthday} onChange={set('birthday')} /></Field>
        <Field label="Anniversary"><Input type="date" value={f.anniversary} onChange={set('anniversary')} /></Field>
        <Field label="Budget (₹)" error={errs.budget}><Input value={f.budget} onChange={set('budget')} inputMode="decimal" maxLength={14} /></Field>
        <Field label="Owner"><Select value={f.owner_id} onChange={set('owner_id')}><option value="">Me</option>{(staff.data ?? []).filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        {fields.map((cf) => (
          <Field key={cf.key} label={cf.label}>
            {cf.type === 'select' && cf.options ? (
              <Select value={f.custom[cf.key] ?? ''} onChange={(e) => setF((s) => ({ ...s, custom: { ...s.custom, [cf.key]: e.target.value } }))}>
                <option value="">—</option>{cf.options.map((o) => <option key={o} value={o}>{o}</option>)}
              </Select>
            ) : (
              <Input type={cf.type === 'number' ? 'number' : cf.type === 'date' ? 'date' : 'text'} value={f.custom[cf.key] ?? ''} maxLength={200}
                onChange={(e) => setF((s) => ({ ...s, custom: { ...s.custom, [cf.key]: e.target.value } }))} />
            )}
          </Field>
        ))}
        <Field label="Notes" className="sm:col-span-3"><Textarea value={f.notes} onChange={set('notes')} maxLength={2000} /></Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}

export function Pager({ offset, limit, total, onChange }: { offset: number; limit: number; total: number; onChange: (o: number) => void }) {
  if (total <= limit && offset === 0) return <div className="px-4 py-3 text-[13px] text-muted">Showing {total} of {total}</div>
  return (
    <div className="flex items-center justify-between px-4 py-3 text-[13px] text-muted">
      <span>Showing {total ? offset + 1 : 0} to {Math.min(offset + limit, total)} of {total.toLocaleString('en-IN')}</span>
      <span className="flex gap-2">
        <Button small disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - limit))}>Previous</Button>
        <Button small disabled={offset + limit >= total} onClick={() => onChange(offset + limit)}>Next</Button>
      </span>
    </div>
  )
}

/** Reads a chosen file as base64 (without the data: prefix). */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onerror = () => reject(r.error)
    r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)) }
    r.readAsDataURL(file)
  })
}
export const STATES = STATE_CODES
