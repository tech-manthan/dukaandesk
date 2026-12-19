import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Button, Card, Chip, ErrorBox, Field, Input, Loading, Modal, Notice, PageHeader, Segmented, Select, StatusChip, Textarea, toast, toastError } from '~/components/ui'
import { StartResetModal, type ResetTarget } from '~/components/MfaReset'
import { adminApi, p } from '~/lib/api'
import { auth } from '~/lib/auth'
import { fmtDate, fmtDateTime, inr, titleCase } from '~/lib/format'

export const Route = createFileRoute('/admin/businesses/$id')({ component: Business })

interface FlagDetail { key: string; no: number; name: string; on: boolean; source: 'plan' | 'override_on' | 'override_off' | 'platform' | 'off'; depends_on: string[]; global_enabled: boolean; rollout_percent: number; in_rollout: boolean }
interface Detail {
  tenant: { id: string; name: string; slug: string; plan_code: string; industry: string; gstin: string | null; state_code: string; address: string | null; phone: string | null; email: string | null; status: string; trial_ends_at: string | null; created_at: string }
  flags: FlagDetail[]; users: Array<{ id: string; name: string; role: string; email: string; phone: string | null; active: boolean; created_at: string; mfa_enabled?: boolean }>
  subscriptions: Array<{ id: string; period_start?: string; period_end?: string; amount_paise: number; status: string; created_at: string }>
}

/** Explains why a module is on or off for one business, from the API's source and global switches. */
export function flagReason(f: Pick<FlagDetail, 'source' | 'on' | 'global_enabled' | 'in_rollout' | 'rollout_percent'>): string {
  if (f.source === 'platform') return 'Platform module'
  if (!f.global_enabled) return 'Switched off for everyone (global switch)'
  if (!f.in_rollout) return `Not in the ${f.rollout_percent}% rollout yet`
  if (f.source === 'override_on') return f.on ? 'Forced on for this business' : 'Forced on, but a module it needs is off'
  if (f.source === 'override_off') return 'Forced off for this business'
  if (f.source === 'plan') return f.on ? 'In their plan' : 'In their plan, switched off by the business or a module it needs is off'
  return 'Not in their plan'
}
type Choice = 'plan' | 'on' | 'off'
const choiceOf = (s: FlagDetail['source']): Choice => (s === 'override_on' ? 'on' : s === 'override_off' ? 'off' : 'plan')

function Business() {
  const { id } = Route.useParams()
  const qc = useQueryClient()
  const d = useQuery({ queryKey: ['admin', 'tenant', id], queryFn: () => adminApi.get<Detail>(p`/tenants/${id}`) })
  const plans = useQuery({ queryKey: ['admin', 'plans'], queryFn: () => adminApi.get<Array<{ code: string; name: string }>>('/plans') })
  const [imp, setImp] = useState(false)
  const [resetFor, setResetFor] = useState<ResetTarget | null>(null)
  const [pending, setPending] = useState<Record<string, Choice>>({})
  const setFlag = useMutation({
    mutationFn: async () => {
      for (const [key, c] of Object.entries(pending)) await adminApi.put(p`/tenants/${id}/flags/${key}`, { enabled: c === 'plan' ? null : c === 'on' })
    },
    onSuccess: () => { setPending({}); qc.invalidateQueries({ queryKey: ['admin', 'tenant', id] }); toast('Modules saved') },
    onError: (e) => { qc.invalidateQueries({ queryKey: ['admin', 'tenant', id] }); toastError(e) },
  })
  const [plan, setPlan] = useState('')
  const [status, setStatus] = useState('')
  const [trial, setTrial] = useState('')
  useEffect(() => { if (d.data) { setPlan(d.data.tenant.plan_code); setStatus(d.data.tenant.status); setTrial(d.data.tenant.trial_ends_at?.slice(0, 10) ?? '') } }, [d.data])
  const patch = useMutation({
    mutationFn: () => adminApi.patch(p`/tenants/${id}`, { plan_code: plan, status, ...(trial ? { trial_ends_at: new Date(`${trial}T23:59:59+05:30`).toISOString() } : {}) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin'] }); toast('Business updated') }, onError: toastError,
  })
  if (d.isLoading) return <Loading />
  if (d.error || !d.data) return <ErrorBox error={d.error} />
  const t = d.data.tenant
  const owner = d.data.users.find((u) => u.role === 'owner')
  const changed = Object.keys(pending).length
  return (
    <>
      <PageHeader title={t.name} sub={`${titleCase(t.industry)} · ${t.slug} · owner ${owner?.name ?? '—'} · since ${fmtDate(t.created_at)}`}
        actions={<><Link to="/admin" className="text-[14px]">Back to businesses</Link><Button variant="primary" icon="shield" onClick={() => setImp(true)}>Open as support</Button></>} />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_340px]">
        <Card title="Modules" sub="Follow the plan, or force a module on or off for this business only. Global switches still win." pad={false}>
          <table className="t"><thead><tr><th>#</th><th>Module</th><th>Why it is on or off</th><th>Now</th><th>Setting</th></tr></thead>
            <tbody>{d.data.flags.filter((f) => f.source !== 'platform').map((f) => {
              const cur = pending[f.key] ?? choiceOf(f.source)
              return (
                <tr key={f.key}>
                  <td className="text-muted">F{f.no}</td><td className="font-semibold">{f.name}</td>
                  <td className="text-[13px] text-muted">{flagReason(f)}</td>
                  <td>{f.on ? <Chip tone="green" small>On</Chip> : <Chip tone="gray" small>Off</Chip>}</td>
                  <td><Segmented small value={cur} label={`${f.name} setting`} onChange={(v) => setPending((x) => { const n = { ...x }; if (v === choiceOf(f.source)) delete n[f.key]; else n[f.key] = v; return n })}
                    options={[{ value: 'plan', label: 'Follow plan' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]} /></td>
                </tr>
              )
            })}</tbody></table>
          <div className="flex items-center gap-2 p-4">
            <Button variant="primary" disabled={!changed} busy={setFlag.isPending} onClick={() => setFlag.mutate()}>Save {changed || ''} change{changed === 1 ? '' : 's'}</Button>
            {changed > 0 && <Button onClick={() => setPending({})}>Undo all</Button>}
            <span className="text-[12px] text-muted">Each change is written to the audit log.</span>
          </div>
        </Card>
        <div className="flex flex-col gap-4">
          <Card title="Plan and status">
            <div className="flex flex-col gap-3">
              <Field label="Plan"><Select value={plan} onChange={(e) => setPlan(e.target.value)}>{(plans.data ?? []).map((pl) => <option key={pl.code} value={pl.code}>{pl.name}</option>)}</Select></Field>
              <Field label="Status"><Select value={status} onChange={(e) => setStatus(e.target.value)}><option value="trial">Trial</option><option value="active">Active</option><option value="suspended">Suspended</option></Select></Field>
              {status === 'trial' && <Field label="Trial ends"><Input type="date" value={trial} onChange={(e) => setTrial(e.target.value)} /></Field>}
              {status === 'suspended' && t.status !== 'suspended' && <Notice tone="red">Suspending stops their team signing in and turns off their public pages.</Notice>}
              <Button variant="primary" busy={patch.isPending} onClick={() => patch.mutate()}>Save</Button>
            </div>
          </Card>
          <Card title="Contact">
            <div className="text-[14px]">{t.phone ?? '—'}<br />{t.email ?? '—'}<br /><span className="text-muted">{t.address}</span><br />GSTIN {t.gstin ?? '—'}</div>
          </Card>
          <Card title="Team" pad={false}>
            <table className="t"><tbody>{d.data.users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}<div className="text-[12px] text-muted">{u.email}</div>
                  {u.mfa_enabled && u.active && <button type="button" className="mt-1 text-[12px] font-semibold text-[#0B6E69]" onClick={() => setResetFor(u)}>Lost phone: reset two-factor</button>}</td>
                <td className="capitalize">{u.role}{u.mfa_enabled && <Chip small tone="teal" className="ml-1"><span title="Two-factor sign-in is on">2FA</span></Chip>}</td>
                <td>{u.active ? '' : <Chip small>inactive</Chip>}</td>
              </tr>
            ))}</tbody></table>
            <p className="m-0 px-4 py-3 text-[12px] text-muted">Team members who lost their phone can ask their owner to reset it in Staff. Use “Lost phone” here only for owners, or when nobody in the business can do it.</p>
          </Card>
          <Card title="Bills" pad={false}>
            {!d.data.subscriptions.length ? <div className="p-4 text-[14px] text-muted">No bills yet</div> : (
              <table className="t"><tbody>{d.data.subscriptions.map((s) => <tr key={s.id}><td>{fmtDate(s.period_start ?? s.created_at)}</td><td className="money">{inr(s.amount_paise)}</td><td><StatusChip status={s.status} /></td></tr>)}</tbody></table>
            )}
          </Card>
        </div>
      </div>
      {imp && <ImpersonateModal tenant={t} onClose={() => setImp(false)} />}
      {resetFor && <StartResetModal user={resetFor} tenantName={t.name} onClose={() => setResetFor(null)} />}
    </>
  )
}

function ImpersonateModal({ tenant, onClose }: { tenant: Detail['tenant']; onClose: () => void }) {
  const qc = useQueryClient()
  const nav = useNavigate()
  const [reason, setReason] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const go = useMutation({
    // Browser: the API sets an httpOnly support cookie (1 hour) and returns no token; business calls then
    // send X-DD-Support: 1. Desktop: a support token kept in memory only. Admin pages keep the admin session.
    mutationFn: () => adminApi.post<{ token?: string; expires_in: number }>(p`/tenants/${tenant.id}/impersonate`, { reason: reason.trim(), ...(auth.mode() === 'cookie' ? { session: 'cookie' } : {}) }),
    onSuccess: (r) => {
      auth.startImpersonation({ token: r.token, tenantId: tenant.id, tenantName: tenant.name, reason: reason.trim(), startedAt: new Date().toISOString() })
      qc.clear()
      nav({ to: '/dashboard' })
    },
    onError: toastError,
  })
  return (
    <Modal open onClose={onClose} title={`Open ${tenant.name} as support`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={go.isPending} onClick={() => {
      if (reason.trim().length < 10) return setErr('Write why you are opening this account (at least 10 characters). It goes in their activity log.')
      setErr(null); go.mutate()
    }}>Open as support</Button></>}>
      <div className="flex flex-col gap-3">
        <Notice tone="amber">You will see and act as their owner for up to an hour. Everything you do is logged with your name and this reason.</Notice>
        <Field label="Reason" required><Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="Customer asked for help setting up GST invoices (ticket 1234)" /></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
        <p className="m-0 text-[12px] text-muted">Started {fmtDateTime(new Date().toISOString())}</p>
      </div>
    </Modal>
  )
}
