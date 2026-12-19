import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { isValidGSTIN } from '@dukaandesk/shared'
import { useCurrentMe } from '~/components/AppShell'
import { STATES } from '~/components/shared'
import { Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, Notice, PageHeader, Segmented, Select, Tabs, Textarea, Toggle, toast, toastError } from '~/components/ui'
import { api, isUpgradeNeeded, p, publicApi, saveBlob, type Paged } from '~/lib/api'
import { can, isOn } from '~/lib/flags'
import { fmtDateTime, isEmail, isPhone10, isUpiVpa, normPhone } from '~/lib/format'
import { setLanguage, useI18n } from '~/lib/i18n'
import { loadStrings } from '~/components/Providers'
import { SecurityPanel } from '~/components/SecurityPanel'
import { auth, type SessionAnswer } from '~/lib/auth'

const TABS = ['business', 'modules', 'fields', 'languages', 'branches', 'templates', 'data', 'account', 'security', 'plan'] as const
type Tab = (typeof TABS)[number]

export const Route = createFileRoute('/_app/settings')({
  validateSearch: (s: Record<string, unknown>): { tab?: Tab } => ({ tab: TABS.includes(s.tab as Tab) ? (s.tab as Tab) : undefined }),
  component: Settings,
})

interface FlagRow { key: string; no: number; name: string; nameHi: string; description: string; dependsOn: string[]; enabled: boolean; inPlan: boolean }
interface CustomField { key: string; type: 'text' | 'number' | 'date' | 'select'; label: string; options?: string[] }

/** Checks custom-field definitions before saving: unique snake_case keys, labels, options for selects. */
export function validateCustomFields(fields: CustomField[]): string | null {
  const seen = new Set<string>()
  for (const f of fields) {
    if (!f.label.trim()) return 'Every field needs a label'
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(f.key)) return `“${f.label}”: the key must be lower-case letters, numbers and _`
    if (seen.has(f.key)) return `Two fields use the key ${f.key}`
    seen.add(f.key)
    if (f.type === 'select' && !(f.options ?? []).filter(Boolean).length) return `“${f.label}”: add at least one option`
  }
  return fields.length > 30 ? 'Keep it to 30 fields' : null
}
/** How long customer page links last: a whole number of days, 1–365, or null. */
export function validPortalDays(v: string): number | null {
  if (!/^\d{1,3}$/.test(v.trim())) return null
  const n = Number(v.trim())
  return n >= 1 && n <= 365 ? n : null
}
export const keyFromLabel = (l: string) => l.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40) || 'field'

function Settings() {
  const me = useCurrentMe()
  const search = Route.useSearch()
  const nav = Route.useNavigate()
  const tab: Tab = search.tab ?? 'business'
  const canSettings = can(me.permissions, me.user.role, 'settings')
  const tabs = [
    { value: 'business' as Tab, label: 'Business' }, { value: 'modules' as Tab, label: 'Modules' }, { value: 'fields' as Tab, label: 'Custom fields' },
    { value: 'languages' as Tab, label: 'Languages and offline' },
    ...(isOn(me.flags, 'multi_branch') ? [{ value: 'branches' as Tab, label: 'Branches' }] : []),
    ...(isOn(me.flags, 'industry_templates') ? [{ value: 'templates' as Tab, label: 'Industry templates' }] : []),
    ...(isOn(me.flags, 'data_safety') ? [{ value: 'data' as Tab, label: 'Data safety' }] : []),
    { value: 'account' as Tab, label: 'My account' }, { value: 'security' as Tab, label: 'Security' }, { value: 'plan' as Tab, label: 'Plan' },
  ].filter((t) => canSettings || t.value === 'account' || t.value === 'security' || t.value === 'languages')
  const active = tabs.some((t) => t.value === tab) ? tab : canSettings ? 'business' : 'account'
  return (
    <>
      <PageHeader title="Settings" sub={`${me.tenant.name} · ${me.tenant.plan_code ?? ''} plan`} />
      <Tabs value={active} onChange={(v) => nav({ search: { tab: v } })} tabs={tabs} />
      {active === 'business' && <BusinessTab />}
      {active === 'modules' && <ModulesTab />}
      {active === 'fields' && <FieldsTab />}
      {active === 'languages' && <LanguagesTab />}
      {active === 'branches' && <BranchesTab />}
      {active === 'templates' && <TemplatesTab />}
      {active === 'data' && <DataTab />}
      {active === 'account' && <AccountTab />}
      {active === 'security' && <SecurityPanel mfaEnabled={!!me.mfa_enabled} inSupport={!!me.impersonated_by || !!auth.impersonation()} isOwner={me.user.role === 'owner'} requireMfa={!!me.tenant.require_mfa} />}
      {active === 'plan' && <PlanTab />}
    </>
  )
}

function useSaveSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch('/settings', body),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['me'] }); qc.invalidateQueries({ queryKey: ['settings'] }); toast('Saved') },
    onError: toastError,
  })
}

function BusinessTab() {
  const me = useCurrentMe()
  const t = me.tenant
  const st = t.settings ?? {}
  const br = (t.branding ?? {}) as { color?: string; short_name?: string; tagline?: string }
  const [f, setF] = useState({
    name: t.name ?? '', gstin: t.gstin ?? '', state_code: t.state_code ?? '', address: t.address ?? '', phone: t.phone ?? '', email: t.email ?? '',
    upi_vpa: String(st.upi_vpa ?? ''), bank: String(st.bank ?? ''), invoice_prefix: String(st.invoice_prefix ?? ''), quote_prefix: String(st.quote_prefix ?? ''),
    color: br.color ?? '#0B6E69', short_name: br.short_name ?? '', tagline: br.tagline ?? '',
    portal_link_days: String(st.portal_link_days ?? 30),
  })
  const portalOn = isOn(me.flags, 'customer_portal')
  const [errs, setErrs] = useState<Record<string, string>>({})
  const save = useSaveSettings()
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value })
  function submit() {
    const e: Record<string, string> = {}
    if (f.name.trim().length < 2) e.name = 'Enter the business name'
    if (f.gstin && !isValidGSTIN(f.gstin.trim().toUpperCase())) e.gstin = 'That GSTIN doesn’t look right'
    if (f.phone && !isPhone10(normPhone(f.phone))) e.phone = '10-digit mobile number'
    if (f.email && !isEmail(f.email)) e.email = 'Enter a valid email'
    if (f.upi_vpa && !isUpiVpa(f.upi_vpa.trim())) e.upi_vpa = 'Like shopname@okaxis'
    if (!/^[A-Z0-9-]{0,10}$/i.test(f.invoice_prefix)) e.invoice_prefix = 'Up to 10 letters or numbers'
    if (!/^[A-Z0-9-]{0,10}$/i.test(f.quote_prefix)) e.quote_prefix = 'Up to 10 letters or numbers'
    if (!/^#[0-9a-f]{6}$/i.test(f.color)) e.color = 'A colour like #0B6E69'
    const days = validPortalDays(f.portal_link_days)
    if (portalOn && days === null) e.portal_link_days = 'A whole number of days from 1 to 365'
    setErrs(e)
    if (Object.keys(e).length) return
    save.mutate({
      name: f.name.trim(), ...(f.gstin.trim() ? { gstin: f.gstin.trim().toUpperCase() } : { state_code: f.state_code }), address: f.address.trim(), phone: f.phone ? normPhone(f.phone) : '', email: f.email.trim(),
      settings: { upi_vpa: f.upi_vpa.trim(), bank: f.bank.trim(), invoice_prefix: f.invoice_prefix.toUpperCase(), quote_prefix: f.quote_prefix.toUpperCase(), ...(portalOn && days !== null ? { portal_link_days: days } : {}) },
      branding: { color: f.color, short_name: f.short_name.trim().slice(0, 4), tagline: f.tagline.trim() },
    })
  }
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_360px]">
      <Card title="Business profile">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Field label="Business name" required error={errs.name}><Input value={f.name} onChange={set('name')} maxLength={120} /></Field>
          <Field label="GSTIN" error={errs.gstin} hint="The state is taken from the GSTIN"><Input value={f.gstin} onChange={set('gstin')} maxLength={15} className="uppercase" /></Field>
          {!f.gstin && <Field label="State"><Select value={f.state_code} onChange={set('state_code')}><option value="">—</option>{Object.entries(STATES).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</Select></Field>}
          <Field label="Phone" error={errs.phone}><Input value={f.phone} onChange={set('phone')} inputMode="tel" maxLength={14} /></Field>
          <Field label="Email" error={errs.email}><Input value={f.email} onChange={set('email')} type="email" maxLength={120} /></Field>
          <Field label="Address" className="md:col-span-2"><Textarea rows={2} value={f.address} onChange={set('address')} maxLength={400} /></Field>
          <Field label="UPI ID for payments" error={errs.upi_vpa}><Input value={f.upi_vpa} onChange={set('upi_vpa')} maxLength={60} /></Field>
          <Field label="Bank (shown on invoices)"><Input value={f.bank} onChange={set('bank')} maxLength={120} /></Field>
          <Field label="Invoice number prefix" error={errs.invoice_prefix}><Input value={f.invoice_prefix} onChange={set('invoice_prefix')} maxLength={10} /></Field>
          <Field label="Quote number prefix" error={errs.quote_prefix}><Input value={f.quote_prefix} onChange={set('quote_prefix')} maxLength={10} /></Field>
          {portalOn && <Field label="Customer page links work for (days)" error={errs.portal_link_days} hint="1 to 365. After that the customer can ask for a new link."><Input value={f.portal_link_days} onChange={set('portal_link_days')} inputMode="numeric" maxLength={3} /></Field>}
        </div>
        <div className="mt-4"><Button variant="primary" busy={save.isPending} onClick={submit}>Save changes</Button></div>
      </Card>
      <Card title="Branding" sub="Your colour and short name on the portal and booking page">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <span className="grid h-14 w-14 place-items-center rounded-[12px] text-[18px] font-bold text-white" style={{ background: /^#[0-9a-f]{6}$/i.test(f.color) ? f.color : '#0B6E69' }}>{(f.short_name || f.name.slice(0, 2)).toUpperCase()}</span>
            <div className="text-[13px] text-muted">Logo upload isn’t in this build; the short name is shown instead.</div>
          </div>
          <Field label="Brand colour" error={errs.color}><div className="flex gap-2"><input type="color" aria-label="Pick colour" value={/^#[0-9a-f]{6}$/i.test(f.color) ? f.color : '#0B6E69'} onChange={set('color')} className="h-10 w-12 rounded border border-line" /><Input value={f.color} onChange={set('color')} maxLength={7} /></div></Field>
          <Field label="Short name (up to 4 letters)"><Input value={f.short_name} onChange={set('short_name')} maxLength={4} /></Field>
          <Field label="Tagline"><Input value={f.tagline} onChange={set('tagline')} maxLength={80} /></Field>
          <div className="flex flex-wrap gap-2 text-[14px]">
            <Link to="/settings" search={{ tab: 'fields' }}>Edit custom fields</Link>
            {isOn(me.flags, 'pipeline') && <Link to="/pipeline">Edit pipeline stages</Link>}
            {isOn(me.flags, 'staff') && <Link to="/staff">Staff roles</Link>}
          </div>
        </div>
      </Card>
    </div>
  )
}

function ModulesTab() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const { lang } = useI18n()
  const flags = useQuery({ queryKey: ['flags'], queryFn: () => api.get<FlagRow[]>('/flags') })
  const [upgrade, setUpgrade] = useState<string | null>(null)
  const put = useMutation({
    mutationFn: ({ key, enabled }: { key: string; enabled: boolean }) => api.put(p`/flags/${key}`, { enabled }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['flags'] }); qc.invalidateQueries({ queryKey: ['me'] }) },
    onError: (e, v) => isUpgradeNeeded(e) ? setUpgrade(v.key) : toastError(e),
  })
  if (flags.isLoading) return <Loading />
  if (flags.error) return <ErrorBox error={flags.error} />
  const rows = flags.data ?? []
  const byKey = new Map(rows.map((r) => [r.key, r]))
  return (
    <Card title="Modules" sub="Switch on only what you use. A module that needs another one switches on after it." pad={false}>
      {upgrade && <div className="p-4"><Notice tone="amber">{byKey.get(upgrade)?.name ?? upgrade} isn’t in your {me.tenant.plan_code} plan. <Link to="/settings" search={{ tab: 'plan' }}>See plans</Link></Notice></div>}
      <table className="t"><thead><tr><th>#</th><th>Module</th><th>Needs</th><th>In plan</th><th>On</th></tr></thead>
        <tbody>{rows.map((r) => {
          const missing = r.dependsOn.filter((d) => !byKey.get(d)?.enabled)
          return (
            <tr key={r.key}>
              <td className="text-muted">F{r.no}</td>
              <td><div className="font-semibold">{lang === 'hi' ? r.nameHi : r.name}</div><div className="text-[12px] text-muted">{r.description}</div></td>
              <td className="text-[12px]">{r.dependsOn.length ? r.dependsOn.map((d) => <Chip key={d} small tone={missing.includes(d) ? 'red' : 'gray'} className="mr-1">{byKey.get(d)?.name ?? d}</Chip>) : '—'}</td>
              <td>{r.inPlan ? <Chip tone="green" small>Yes</Chip> : <Chip tone="amber" small>Upgrade</Chip>}</td>
              <td><Toggle label={`${r.name} on or off`} on={r.enabled} disabled={put.isPending || (!r.enabled && missing.length > 0)} onChange={(v) => put.mutate({ key: r.key, enabled: v })} /></td>
            </tr>
          )
        })}</tbody></table>
    </Card>
  )
}

function FieldsTab() {
  const me = useCurrentMe()
  const save = useSaveSettings()
  const [fields, setFields] = useState<CustomField[]>(((me.tenant.settings?.custom_fields ?? []) as CustomField[]).map((f) => ({ ...f, options: f.options ?? [] })))
  const [err, setErr] = useState<string | null>(null)
  const upd = (i: number, patch: Partial<CustomField>) => setFields(fields.map((f, j) => (j === i ? { ...f, ...patch } : f)))
  return (
    <Card title="Custom fields for contacts" sub="Extra details your team fills in for each contact">
      <div className="flex flex-col gap-2">
        {!fields.length && <Empty icon="contacts" title="No custom fields" />}
        {fields.map((f, i) => (
          <div key={i} className="grid grid-cols-1 items-end gap-2 rounded-[10px] border border-line p-3 md:grid-cols-[1fr_160px_130px_1fr_auto]">
            <Field label="Label"><Input value={f.label} onChange={(e) => upd(i, { label: e.target.value, ...(f.key === keyFromLabel(f.label) || !f.key ? { key: keyFromLabel(e.target.value) } : {}) })} maxLength={60} /></Field>
            <Field label="Key"><Input value={f.key} onChange={(e) => upd(i, { key: e.target.value })} maxLength={40} className="font-mono text-[12px]" /></Field>
            <Field label="Type"><Select value={f.type} onChange={(e) => upd(i, { type: e.target.value as CustomField['type'] })}><option value="text">Text</option><option value="number">Number</option><option value="date">Date</option><option value="select">Choice</option></Select></Field>
            <Field label="Options (for choice, comma separated)"><Input disabled={f.type !== 'select'} value={(f.options ?? []).join(', ')} onChange={(e) => upd(i, { options: e.target.value.split(',').map((x) => x.trim()) })} maxLength={400} /></Field>
            <Button variant="ghost" icon="x" aria-label="Remove field" onClick={() => setFields(fields.filter((_, j) => j !== i))} />
          </div>
        ))}
        <div className="flex gap-2">
          <Button onClick={() => setFields([...fields, { key: '', label: '', type: 'text', options: [] }])}>Add field</Button>
          <Button variant="primary" busy={save.isPending} onClick={() => {
            const clean = fields.map((f) => ({ key: f.key.trim(), label: f.label.trim(), type: f.type, ...(f.type === 'select' ? { options: (f.options ?? []).map((o) => o.trim()).filter(Boolean) } : {}) }))
            const e = validateCustomFields(clean)
            setErr(e); if (!e) save.mutate({ settings: { custom_fields: clean } })
          }}>Save fields</Button>
        </div>
        {err && <Notice tone="red">{err}</Notice>}
      </div>
    </Card>
  )
}

function LanguagesTab() {
  const me = useCurrentMe()
  const { lang } = useI18n()
  const save = useSaveSettings()
  const canSettings = can(me.permissions, me.user.role, 'settings')
  const [bizLang, setBizLang] = useState(String(me.tenant.settings?.language ?? 'en'))
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <Card title="Languages" sub="Each person picks their own on this device. Invoices and WhatsApp messages can use the customer’s language.">
        <div className="flex flex-col gap-3">
          <Field label="My language on this device">
            <Segmented value={lang} label="Language" onChange={(v) => setLanguage(v, loadStrings)} options={[{ value: 'en', label: 'English' }, { value: 'hi', label: 'हिंदी' }]} />
          </Field>
          {!isOn(me.flags, 'languages_offline') && <Notice tone="amber">Hindi needs the Languages and offline module.</Notice>}
          {canSettings && <Field label="Business default language"><div className="flex gap-2"><Select value={bizLang} onChange={(e) => setBizLang(e.target.value)}><option value="en">English</option><option value="hi">हिंदी</option></Select><Button busy={save.isPending} onClick={() => save.mutate({ settings: { language: bizLang } })}>Save</Button></div></Field>}
        </div>
      </Card>
      <Card title="Offline" sub="The desktop and mobile apps keep working without internet">
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-[14px]">
          <li>Contacts, deals, follow-ups, visits, calls, khata and products are kept on the device.</li>
          <li>Changes made offline wait in a queue and go up when you press <b>Sync now</b> or the connection comes back.</li>
          <li>In a web browser nothing is stored offline; use the desktop app for that.</li>
        </ul>
      </Card>
    </div>
  )
}

interface Branch { id: string; name: string; address: string | null; gstin: string | null; state_code: string | null }
function BranchesTab() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['branches'], queryFn: () => api.get<Paged<Branch>>('/branches') })
  const [edit, setEdit] = useState<Branch | 'new' | null>(null)
  const [f, setF] = useState({ name: '', address: '', gstin: '' })
  const [err, setErr] = useState<string | null>(null)
  const open = (b: Branch | 'new') => { setEdit(b); setErr(null); setF(b === 'new' ? { name: '', address: '', gstin: '' } : { name: b.name, address: b.address ?? '', gstin: b.gstin ?? '' }) }
  const save = useMutation({
    mutationFn: () => { const d = { name: f.name.trim(), address: f.address.trim() || null, gstin: f.gstin.trim().toUpperCase() || null, state_code: f.gstin.trim() ? f.gstin.trim().slice(0, 2) : me.tenant.state_code }; return edit === 'new' ? api.post('/branches', d) : api.patch(p`/branches/${(edit as Branch).id}`, d) },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['branches'] }); setEdit(null); toast('Branch saved') }, onError: toastError,
  })
  const del = useMutation({ mutationFn: (id: string) => api.del(p`/branches/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ['branches'] }), onError: toastError })
  return (
    <Card title="Branches" sub="One owner dashboard, separate teams and stock" actions={<Button variant="add" icon="plus" onClick={() => open('new')}>Add branch</Button>} pad={false}>
      {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} /></div> : (
        <table className="t"><thead><tr><th>Branch</th><th>Address</th><th>GSTIN</th><th /></tr></thead>
          <tbody>{(list.data?.items ?? []).map((b) => (
            <tr key={b.id}><td className="font-semibold">{b.name}</td><td>{b.address ?? '—'}</td><td className="font-mono text-[12px]">{b.gstin ?? 'Same as main'}</td>
              <td className="text-right"><Button small onClick={() => open(b)}>Edit</Button>{can(me.permissions, me.user.role, 'delete') && <Button small variant="ghost" onClick={() => confirm(`Delete ${b.name}?`) && del.mutate(b.id)}>Delete</Button>}</td></tr>
          ))}</tbody></table>
      )}
      {edit && (
        <Modal open onClose={() => setEdit(null)} title={edit === 'new' ? 'Add branch' : 'Edit branch'} footer={<><Button onClick={() => setEdit(null)}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
          if (f.name.trim().length < 2) return setErr('Enter the branch name')
          if (f.gstin.trim() && !isValidGSTIN(f.gstin.trim().toUpperCase())) return setErr('That GSTIN doesn’t look right')
          setErr(null); save.mutate()
        }}>Save</Button></>}>
          <div className="flex flex-col gap-3">
            <Field label="Name" required><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} /></Field>
            <Field label="Address"><Textarea rows={2} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} maxLength={300} /></Field>
            <Field label="GSTIN (if different)"><Input value={f.gstin} onChange={(e) => setF({ ...f, gstin: e.target.value })} maxLength={15} /></Field>
            {err && <div className="text-[13px] text-bad">{err}</div>}
          </div>
        </Modal>
      )}
    </Card>
  )
}

interface Industry { key: string; name: string; nameHi: string; stages: Array<{ name: string }>; customFields: Array<{ label: string }>; templates: Array<{ name: string }>; services: Array<{ name: string }> | null; suggestedFeatures: string[] }
function TemplatesTab() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['templates', 'industries'], queryFn: () => api.get<Industry[]>('/templates/industries') })
  const apply = useMutation({
    mutationFn: (industry: string) => api.post('/templates/apply', { industry }),
    onSuccess: () => { qc.invalidateQueries(); toast('Template applied') }, onError: toastError,
  })
  if (list.isLoading) return <Loading />
  if (list.error) return <ErrorBox error={list.error} />
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      {(list.data ?? []).map((ind) => (
        <Card key={ind.key} title={<>{ind.name} {me.tenant.industry === ind.key && <Chip tone="teal" small>Current</Chip>}</>} sub={ind.nameHi}>
          <div className="text-[13px] text-muted">Stages: {ind.stages.map((s) => s.name).join(' → ')}</div>
          <div className="mt-1 text-[13px] text-muted">{ind.customFields.length} custom fields · {ind.templates.length} message templates{ind.services?.length ? ` · ${ind.services.length} services` : ''}</div>
          <div className="mt-3"><Button small busy={apply.isPending && apply.variables === ind.key} onClick={() => confirm(`Apply the ${ind.name} template? It adds its pipeline stages, custom fields and message templates.`) && apply.mutate(ind.key)}>Apply</Button></div>
        </Card>
      ))}
    </div>
  )
}

interface AuditRow { id: number; action: string; entity: string; entity_id: string | null; user_name: string | null; created_at: string; ip?: string }
function DataTab() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const safety = useQuery({ queryKey: ['data-safety'], queryFn: () => api.get<{ region: string; last_backup: string | null; backup_schedule: string; encryption: string }>('/data-safety') })
  const backups = useQuery({ queryKey: ['backups'], queryFn: () => api.get<Array<{ id: string; created_at: string; size_bytes?: number; kind?: string }>>('/backups') })
  const audit = useQuery({ queryKey: ['audit-log'], queryFn: () => api.get<AuditRow[]>('/audit-log', { limit: 50 }) })
  const take = useMutation({ mutationFn: () => api.post('/backups', {}), onSuccess: () => { qc.invalidateQueries({ queryKey: ['backups'] }); qc.invalidateQueries({ queryKey: ['data-safety'] }); toast('Backup taken') }, onError: toastError })
  async function dl(path: string, name: string) {
    try { const r = await api.blob(path); saveBlob(r.blob, r.filename ?? name) } catch (e) { toastError(e) }
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Card title="Stored in India"><div className="text-[14px]">{safety.data?.region ?? '…'}</div><div className="text-[12px] text-muted">{safety.data?.encryption}</div></Card>
        <Card title="Daily backup"><div className="text-[14px]">{safety.data?.last_backup ? `Last at ${fmtDateTime(safety.data.last_backup)}` : 'No backup yet'}</div><div className="text-[12px] text-muted">{safety.data?.backup_schedule}</div></Card>
        <Card title="Your data">
          <div className="flex flex-wrap gap-2">
            {can(me.permissions, me.user.role, 'export') && <Button small icon="download" onClick={() => dl('/exports/contacts.csv', 'contacts.csv')}>Download contacts</Button>}
            <Button small busy={take.isPending} onClick={() => take.mutate()}>Take a backup now</Button>
          </div>
        </Card>
      </div>
      <Card title="Backups" pad={false}>
        {!backups.data?.length ? <Empty icon="shield" title="No backups yet" /> : (
          <table className="t"><thead><tr><th>Taken</th><th>Size</th><th /></tr></thead>
            <tbody>{backups.data.map((b) => <tr key={b.id}><td>{fmtDateTime(b.created_at)}</td><td>{b.size_bytes ? `${Math.round(b.size_bytes / 1024)} KB` : '—'}</td><td className="text-right"><Button small icon="download" onClick={() => dl(p`/backups/${b.id}/download`, 'dukaandesk-backup.json.gz')}>Download</Button></td></tr>)}</tbody></table>
        )}
        <p className="m-0 px-4 pb-3 text-[12px] text-muted">Restoring a backup is done by DukaanDesk support in this build.</p>
      </Card>
      <Card title="Activity log" pad={false}>
        {audit.isLoading ? <Loading /> : audit.error ? <div className="p-4"><ErrorBox error={audit.error} /></div> : !audit.data?.length ? <Empty icon="shield" title="Nothing logged yet" /> : (
          <table className="t"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Record</th></tr></thead>
            <tbody>{audit.data.map((a) => <tr key={a.id}><td>{fmtDateTime(a.created_at)}</td><td>{a.user_name ?? 'System'}</td><td>{a.action.replace(/[._]/g, ' ')}</td><td className="text-[12px] text-muted">{a.entity}{a.entity_id ? ` · ${a.entity_id.slice(0, 8)}` : ''}</td></tr>)}</tbody></table>
        )}
      </Card>
    </div>
  )
}

function AccountTab() {
  const me = useCurrentMe()
  const [cur, setCur] = useState('')
  const [nw, setNw] = useState('')
  const [again, setAgain] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const change = useMutation({
    mutationFn: () => api.post<SessionAnswer & { ok: boolean }>('/auth/change-password', { current: cur, new: nw }),
    // Other devices are signed out; this one gets a fresh session (new cookie + CSRF token, or a new desktop token).
    onSuccess: async (r) => { setCur(''); setNw(''); setAgain(''); await auth.adopt(r); toast('Password changed. Other devices were signed out.') }, onError: toastError,
  })
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <Card title="My account">
        <dl className="m-0 grid grid-cols-[120px_1fr] gap-y-2 text-[14px]">
          <dt className="text-muted">Name</dt><dd className="m-0">{me.user.name}</dd>
          <dt className="text-muted">Email</dt><dd className="m-0">{me.user.email}</dd>
          <dt className="text-muted">Role</dt><dd className="m-0 capitalize">{me.user.role}</dd>
        </dl>
      </Card>
      <Card title="Change password">
        <form className="flex flex-col gap-3" onSubmit={(e) => {
          e.preventDefault()
          if (!cur) return setErr('Enter your current password')
          if (nw.length < 8) return setErr('The new password needs at least 8 characters')
          if (nw !== again) return setErr('The two new passwords don’t match')
          setErr(null); change.mutate()
        }}>
          <Field label="Current password"><Input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></Field>
          <Field label="New password"><Input type="password" autoComplete="new-password" value={nw} onChange={(e) => setNw(e.target.value)} /></Field>
          <Field label="New password again"><Input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} /></Field>
          {err && <div className="text-[13px] text-bad">{err}</div>}
          <div><Button type="submit" variant="primary" busy={change.isPending}>Change password</Button></div>
        </form>
      </Card>
    </div>
  )
}

function PlanTab() {
  const me = useCurrentMe()
  const plans = useQuery({ queryKey: ['public', 'plans'], queryFn: () => publicApi.get<Array<{ code: string; name: string; price_paise: number; max_users: number; max_contacts: number; features: string[] }>>('/plans') })
  return (
    <Card title="Plan" sub={me.tenant.status === 'trial' && me.trial_ends_at ? `Trial till ${fmtDateTime(me.trial_ends_at)}` : `Status: ${me.tenant.status}`}>
      {plans.isLoading ? <Loading /> : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {(plans.data ?? []).map((pl) => (
            <div key={pl.code} className={`rounded-[12px] border p-4 ${pl.code === me.tenant.plan_code ? 'border-[#0B6E69] bg-[#E8F5F3]' : 'border-line'}`}>
              <div className="flex items-center justify-between"><b>{pl.name}</b>{pl.code === me.tenant.plan_code && <Chip tone="teal" small>Your plan</Chip>}</div>
              <div className="money text-[22px] font-bold">₹{(pl.price_paise / 100).toLocaleString('en-IN')}<span className="text-[13px] font-normal text-muted"> / month</span></div>
              <div className="text-[13px] text-muted">{pl.max_users} users · {pl.max_contacts.toLocaleString('en-IN')} contacts · {pl.features.length} modules</div>
            </div>
          ))}
        </div>
      )}
      <p className="mb-0 mt-3 text-[13px] text-muted">To change plan, contact DukaanDesk support; billing is handled by the DukaanDesk team.</p>
    </Card>
  )
}
