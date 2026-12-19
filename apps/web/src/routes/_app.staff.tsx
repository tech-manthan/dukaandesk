import { createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { useStaff, type Staff } from '~/components/shared'
import { Avatar, Bar, Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, Notice, PageHeader, Select, Toggle, toast, toastError } from '~/components/ui'
import { CodeField, codeLooksRight, mfaMessage } from '~/components/TwoFactor'
import { api, p } from '~/lib/api'
import { auth } from '~/lib/auth'
import { canResetStaffMfa } from '~/lib/recovery'
import { can, isOn } from '~/lib/flags'
import { fmtTime, inrShort, isEmail, isPhone10, normPhone, paiseToInput, parseRupees, relTime } from '~/lib/format'

export const Route = createFileRoute('/_app/staff')({ component: StaffPage })

interface Perf { id: string; name: string; role: string; target_paise: number; new_leads: number; won_deals: number; won_value_paise: number; overdue_tasks: number }
const ROLES = ['admin', 'manager', 'sales', 'staff'] as const
const PERMS: Array<[string, string]> = [['view_all', 'See everyone’s contacts and deals'], ['reports', 'See business reports and cash'], ['delete', 'Delete records'], ['export', 'Export data, backups and audit log'], ['staff', 'Add and change staff'], ['settings', 'Settings, modules and integrations']]
const ROLE_DEFAULT: Record<string, string[]> = { owner: PERMS.map((x) => x[0]), admin: PERMS.map((x) => x[0]), manager: ['view_all', 'reports', 'delete'], sales: [], staff: [] }

function StaffPage() {
  const me = useCurrentMe()
  const staff = useStaff()
  const perf = useQuery({ queryKey: ['staff', 'performance'], queryFn: () => api.get<Perf[]>('/staff/performance'), enabled: can(me.permissions, me.user.role, 'reports') })
  const branches = useQuery({ queryKey: ['branches'], queryFn: () => api.get<{ items: Array<{ id: string; name: string }> }>('/branches'), enabled: isOn(me.flags, 'multi_branch') })
  const [edit, setEdit] = useState<Staff | 'new' | null>(null)
  const [resetFor, setResetFor] = useState<Staff | null>(null)
  const canStaff = can(me.permissions, me.user.role, 'staff')
  const inSupport = !!me.impersonated_by || !!auth.impersonation()
  const viewer = { id: me.user.id, role: me.user.role, canStaff: canStaff && !inSupport }
  const perfById = new Map((perf.data ?? []).map((x) => [x.id, x]))
  const bname = (id?: string | null) => branches.data?.items.find((b) => b.id === id)?.name ?? (id ? '—' : 'All branches')
  const list = staff.data ?? []
  return (
    <>
      <PageHeader title="Staff and roles" sub={`${list.length} people · each sees only what their role allows`}
        actions={canStaff ? <Button variant="add" icon="plus" onClick={() => setEdit('new')}>Invite staff</Button> : undefined} />
      <Card pad={false}>
        {staff.isLoading ? <Loading /> : staff.error ? <div className="p-4"><ErrorBox error={staff.error} /></div> : !list.length ? <Empty icon="staff" title="Just you so far" /> : (
          <table className="t">
            <thead><tr><th>Person</th>{isOn(me.flags, 'multi_branch') && <th>Branch</th>}<th className="n">New leads</th><th>Target</th><th>Status</th><th>Signed in</th><th /></tr></thead>
            <tbody>{list.map((s) => {
              const pf = perfById.get(s.id)
              const pct = pf && pf.target_paise ? Math.round((pf.won_value_paise / pf.target_paise) * 100) : null
              return (
                <tr key={s.id}>
                  <td><div className="flex items-center gap-2"><Avatar name={s.name} size={30} /><div><div className="font-semibold">{s.name}</div><div className="text-[12px] capitalize text-muted">{s.role} · {s.email}</div></div></div></td>
                  {isOn(me.flags, 'multi_branch') && <td>{bname(s.branch_id)}</td>}
                  <td className="n">{pf?.new_leads ?? '—'}</td>
                  <td className="min-w-[160px]">{pct === null ? <span className="text-muted text-[13px]">No sales target</span> : <><div className="text-[12px]">{pct}% of {inrShort(pf!.target_paise)}</div><Bar value={pf!.won_value_paise} max={pf!.target_paise} /></>}</td>
                  <td>{s.active ? <Chip tone="green">Active</Chip> : <Chip>Switched off</Chip>}{s.mfa_enabled && <Chip tone="teal" className="ml-1" small><span title="Two-factor sign-in is on">2FA</span></Chip>}{pf && pf.overdue_tasks > 0 && <Chip tone="red" className="ml-1">{pf.overdue_tasks} overdue</Chip>}</td>
                  <td className="text-muted">{s.last_login_at ? (Date.now() - new Date(s.last_login_at).getTime() < 86_400_000 ? fmtTime(s.last_login_at) : relTime(s.last_login_at)) : '—'}</td>
                  <td className="whitespace-nowrap">
                    {canStaff && s.role !== 'owner' && <Button small variant="ghost" onClick={() => setEdit(s)}>Edit</Button>}
                    {canResetStaffMfa(viewer, s) && <Button small variant="ghost" onClick={() => setResetFor(s)}>Reset two-factor</Button>}
                  </td>
                </tr>
              )
            })}</tbody>
          </table>
        )}
      </Card>
      {perf.data && (
        <Card title="Performance this month">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
            {perf.data.map((x) => (
              <div key={x.id} className="rounded-[10px] border border-line p-3">
                <div className="font-semibold">{x.name}</div>
                <div className="mt-1 grid grid-cols-3 gap-1 text-[12px] text-muted"><div><b className="block text-[15px] text-[#121C1B]">{x.new_leads}</b>new leads</div><div><b className="block text-[15px] text-[#121C1B]">{x.won_deals}</b>won</div><div><b className="block text-[15px] text-[#121C1B]">{inrShort(x.won_value_paise)}</b>sales</div></div>
              </div>
            ))}
          </div>
        </Card>
      )}
      <Card title="Roles and what they can do" pad={false}>
        <table className="t">
          <thead><tr><th>Permission</th><th>Owner</th><th>Admin</th><th>Manager</th><th>Sales</th><th>Staff</th></tr></thead>
          <tbody>{PERMS.map(([k, label]) => (
            <tr key={k}><td>{label}</td>{['owner', 'admin', 'manager', 'sales', 'staff'].map((r) => <td key={r}>{ROLE_DEFAULT[r]!.includes(k) ? <span className="text-ok">✓</span> : k === 'view_all' ? <span className="text-muted text-[12px]">Own only</span> : <span className="text-muted">—</span>}</td>)}</tr>
          ))}</tbody>
        </table>
        <p className="m-0 px-4 py-3 text-[12px] text-muted">You can give one person more or less than their role in Edit.</p>
      </Card>
      {resetFor && <ResetTwoFactor person={resetFor} needCode={!!me.mfa_enabled} onClose={() => setResetFor(null)} />}
      {canStaff && <StaffForm target={edit} onClose={() => setEdit(null)} branches={branches.data?.items ?? []} multiBranch={isOn(me.flags, 'multi_branch')} />}
    </>
  )
}

/** A team member lost their phone: turn off their two-factor so they can set it up again. */
function ResetTwoFactor({ person, needCode, onClose }: { person: Staff; needCode: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!password) return setErr('Enter your own password')
    if (needCode && !codeLooksRight(code, recovery)) return setErr(recovery ? 'A recovery code looks like 7K2Q-9XMD' : 'Type the 6-digit code from your app')
    setBusy(true); setErr(null)
    try {
      await api.post(p`/staff/${person.id}/reset-2fa`, { password, code: needCode ? code : '' })
      setPassword('')
      qc.invalidateQueries({ queryKey: ['staff'] }); qc.invalidateQueries({ queryKey: ['security'] })
      toast(`Two-factor reset for ${person.name}. They set it up again at their next sign-in.`)
      onClose()
    } catch (e2) {
      setErr(mfaMessage(e2)); setCode('') // wrong password, wrong code, or not allowed: the API's words
    } finally { setBusy(false) }
  }
  return (
    <Modal open onClose={onClose} title={`Reset two-factor for ${person.name}`}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-3">
        <p className="m-0 text-[14px]">Use this when {person.name} has lost their phone or changed to a new one.</p>
        <Notice tone="amber">{person.name} will be signed out on every device right away. At their next sign-in they set up two-factor again on their new phone. Only do this if you are sure it is really them asking.</Notice>
        <Field label="Your password"><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} autoFocus /></Field>
        {needCode && (<>
          <CodeField key={recovery ? 'r' : 'c'} value={code} onChange={setCode} recovery={recovery} label={recovery ? 'Your recovery code' : 'Your 6-digit code'} />
          <button type="button" className="self-start text-[13px] font-semibold text-[#0B6E69]" onClick={() => { setRecovery((v) => !v); setCode('') }}>{recovery ? 'Use the code from my app' : 'Use a recovery code'}</button>
        </>)}
        {err && <div className="text-[13px] text-bad">{err}</div>}
        <div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="danger" busy={busy}>Reset two-factor</Button></div>
      </form>
    </Modal>
  )
}

function StaffForm({ target, onClose, branches, multiBranch }: { target: Staff | 'new' | null; onClose: () => void; branches: Array<{ id: string; name: string }>; multiBranch: boolean }) {
  const qc = useQueryClient()
  const st = target && target !== 'new' ? target : null
  const [f, setF] = useState({ name: '', email: '', phone: '', password: '', role: 'sales', branch: '', target: '', active: true, perms: {} as Record<string, boolean> })
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [last, setLast] = useState<unknown>(null)
  if (target !== last) {
    setLast(target)
    if (target) setF(st ? { name: st.name, email: st.email, phone: st.phone ? normPhone(st.phone) : '', password: '', role: st.role, branch: st.branch_id ?? '', target: paiseToInput(st.target_paise ?? 0), active: st.active, perms: { ...(st.permissions ?? {}) } }
      : { name: '', email: '', phone: '', password: '', role: 'sales', branch: '', target: '', active: true, perms: {} })
    setErrs({})
  }
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { name: f.name.trim(), phone: f.phone ? normPhone(f.phone) : null, role: f.role, target_paise: f.target ? parseRupees(f.target) : 0, permissions: f.perms }
      if (multiBranch) body.branch_id = f.branch || null
      if (st) { body.active = f.active; if (f.password) body.password = f.password }
      else { body.email = f.email.trim().toLowerCase(); body.password = f.password }
      return st ? api.patch(p`/staff/${st.id}`, body) : api.post('/staff', body)
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['staff'] }); toast(st ? 'Saved' : 'Staff added'); onClose() }, onError: toastError,
  })
  function submit(e: FormEvent) {
    e.preventDefault()
    const er: Record<string, string> = {}
    if (f.name.trim().length < 2) er.name = 'Enter a name'
    if (!st && !isEmail(f.email.trim())) er.email = 'Enter a valid email'
    if (f.phone && !isPhone10(f.phone)) er.phone = 'Enter a 10-digit mobile number'
    if ((!st || f.password) && f.password.length < 8) er.password = 'At least 8 characters'
    if (f.target && (parseRupees(f.target) === null || parseRupees(f.target)! < 0)) er.target = 'Enter an amount in rupees'
    setErrs(er)
    if (!Object.keys(er).length) save.mutate()
  }
  const roleHas = (k: string) => ROLE_DEFAULT[f.role]?.includes(k) ?? false
  return (
    <Modal open={!!target} onClose={onClose} title={st ? `Edit ${st.name}` : 'Invite staff'} wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <form noValidate onSubmit={submit} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Name" required error={errs.name}><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} /></Field>
        <Field label="Email" required error={errs.email}><Input type="email" value={f.email} disabled={!!st} onChange={(e) => setF({ ...f, email: e.target.value })} maxLength={200} /></Field>
        <Field label="Mobile" error={errs.phone}><Input value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} inputMode="numeric" maxLength={14} /></Field>
        <Field label={st ? 'New password (leave empty to keep)' : 'Starting password'} required={!st} error={errs.password}><Input type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} maxLength={200} /></Field>
        <Field label="Role"><Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{ROLES.map((r) => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}</option>)}</Select></Field>
        <Field label="Monthly sales target (₹)" error={errs.target}><Input value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} inputMode="decimal" maxLength={14} /></Field>
        {multiBranch && <Field label="Branch"><Select value={f.branch} onChange={(e) => setF({ ...f, branch: e.target.value })}><option value="">All branches</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select></Field>}
        {st && <div className="flex items-center gap-2 text-[14px]"><Toggle on={f.active} onChange={(v) => setF({ ...f, active: v })} label="Can sign in" /> Can sign in</div>}
        <div className="sm:col-span-2">
          <div className="mb-1 text-[13px] font-semibold text-ink2">What they can do</div>
          <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
            {PERMS.map(([k, label]) => {
              const v = k in f.perms ? f.perms[k]! : roleHas(k)
              return (
                <label key={k} className="flex items-center gap-2 text-[14px]">
                  <input type="checkbox" className="accent-[#0B6E69]" checked={v} onChange={(e) => { const n = { ...f.perms }; if (e.target.checked === roleHas(k)) delete n[k]; else n[k] = e.target.checked; setF({ ...f, perms: n }) }} />
                  {label}{k in f.perms && <Chip small tone="amber">changed</Chip>}
                </label>
              )
            })}
          </div>
        </div>
        {!st && <div className="sm:col-span-2"><Notice>Share the starting password with them yourself. Nobody at DukaanDesk will ever ask for it.</Notice></div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  )
}
