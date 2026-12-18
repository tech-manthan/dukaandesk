import { createFileRoute, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useCurrentMe } from '~/components/AppShell'
import { ContactPicker, type Contact } from '~/components/shared'
import { Avatar, Button, Card, Check, Empty, ErrorBox, Field, Input, Kpi, Loading, Modal, Notice, PageHeader, Segmented, StatusChip, toast, toastError } from '~/components/ui'
import { api, p, type Paged } from '~/lib/api'
import { can } from '~/lib/flags'
import { fmtDate, inr, paiseToInput, parseRupees } from '~/lib/format'

export const Route = createFileRoute('/_app/loyalty')({ component: Loyalty })

interface Coupon { id: string; code: string; kind: 'percent' | 'flat'; value: number; min_order_paise: number | null; valid_till: string | null; max_uses: number | null; uses: number; active: boolean }
type LContact = Contact & { loyalty_points?: number; referred_by?: string | null; referral_code?: string | null }

/** Human text for a coupon's offer. Flat values are paise, percent values are a percentage. */
export function couponText(c: Pick<Coupon, 'kind' | 'value' | 'min_order_paise'>) {
  const off = c.kind === 'percent' ? `${c.value}% off` : `${inr(c.value)} off`
  return c.min_order_paise ? `${off} on bills above ${inr(c.min_order_paise)}` : off
}

function Loyalty() {
  const me = useCurrentMe()
  const qc = useQueryClient()
  const [coupon, setCoupon] = useState<Coupon | 'new' | null>(null)
  const [give, setGive] = useState(false)
  const [refer, setRefer] = useState(false)
  const coupons = useQuery({ queryKey: ['coupons'], queryFn: () => api.get<Paged<Coupon>>('/coupons', { limit: 200 }) })
  const contacts = useQuery({ queryKey: ['contacts', 'names'], queryFn: () => api.get<Paged<LContact>>('/contacts', { limit: 500 }), staleTime: 60_000 })
  const list = contacts.data?.items ?? []
  const members = list.filter((c) => (c.loyalty_points ?? 0) > 0)
  const points = members.reduce((s, c) => s + (c.loyalty_points ?? 0), 0)
  const st = me.tenant.settings ?? {}
  const pointValue = Number(st.loyalty_point_value_paise ?? 0)
  const referrers = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of list) if (c.referred_by) m.set(c.referred_by, (m.get(c.referred_by) ?? 0) + 1)
    return [...m.entries()].map(([id, n]) => ({ c: list.find((x) => x.id === id), n })).filter((x) => x.c).sort((a, b) => b.n - a.n).slice(0, 8)
  }, [list])
  const canAdjust = can(me.permissions, me.user.role, 'view_all')
  const canSettings = can(me.permissions, me.user.role, 'settings')

  return (
    <>
      <PageHeader title="Loyalty and referrals" sub="Points, coupons and rewards for customers who bring others"
        actions={<>
          <Button variant="add" icon="plus" onClick={() => setCoupon('new')}>New coupon</Button>
          {canAdjust && <Button icon="gift" onClick={() => setGive(true)}>Give points</Button>}
          <Button onClick={() => setRefer(true)}>Link a referral</Button>
        </>} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Kpi label="Members" value={members.length.toLocaleString('en-IN')} hint="Join automatically on their first bill" />
        <Kpi label="Points balance" value={points.toLocaleString('en-IN')} hint={pointValue ? `Worth ${inr(points * pointValue)}` : undefined} />
        <Kpi label="Referred customers" value={list.filter((c) => c.referred_by).length} />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card title="Top referrers" pad={false}>
          {!referrers.length ? <Empty icon="gift" title="No referrals yet" /> : (
            <table className="t"><thead><tr><th>Customer</th><th>Referred</th><th>Points</th><th>Code</th></tr></thead>
              <tbody>{referrers.map(({ c, n }) => (
                <tr key={c!.id}><td><div className="flex items-center gap-2"><Avatar name={c!.name} size={26} /><Link to="/contacts/$id" params={{ id: c!.id }}>{c!.name}</Link></div></td><td>{n}</td><td className="money">{c!.loyalty_points ?? 0}</td><td className="font-mono text-[12px]">{c!.referral_code ?? '—'}</td></tr>
              ))}</tbody></table>
          )}
        </Card>
        <Card title="Coupons" pad={false}>
          {coupons.isLoading ? <Loading /> : coupons.error ? <div className="p-4"><ErrorBox error={coupons.error} /></div> : !coupons.data?.items.length ? <Empty icon="gift" title="No coupons" /> : (
            <table className="t"><thead><tr><th>Code</th><th>Offer</th><th>Used</th><th>Ends</th><th>Status</th></tr></thead>
              <tbody>{coupons.data.items.map((c) => (
                <tr key={c.id} className="clickable" onClick={() => setCoupon(c)}>
                  <td className="font-mono font-semibold">{c.code}</td><td>{couponText(c)}</td><td>{c.uses}{c.max_uses ? ` / ${c.max_uses}` : ''}</td>
                  <td>{c.valid_till ? fmtDate(c.valid_till) : 'No end date'}</td><td><StatusChip status={c.active ? 'active' : 'inactive'} /></td>
                </tr>
              ))}</tbody></table>
          )}
          <div className="border-t border-line p-4"><CouponCheck /></div>
        </Card>
      </div>
      {canSettings && <PointsRules settings={st} onSaved={() => qc.invalidateQueries({ queryKey: ['me'] })} />}
      {coupon && <CouponForm coupon={coupon === 'new' ? null : coupon} canDelete={can(me.permissions, me.user.role, 'delete')} onClose={() => setCoupon(null)} />}
      <GivePoints open={give} onClose={() => setGive(false)} />
      <ReferralModal open={refer} onClose={() => setRefer(false)} />
    </>
  )
}

function CouponCheck() {
  const [code, setCode] = useState('')
  const [amount, setAmount] = useState('')
  const check = useMutation({
    mutationFn: () => api.post<{ discount_paise: number }>('/coupons/validate', { code: code.trim(), amount_paise: parseRupees(amount) ?? 0 }),
    onError: toastError,
  })
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Check a coupon"><Input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={30} placeholder="DIWALI10" /></Field>
      <Field label="Bill (₹)"><Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="w-[120px]" /></Field>
      <Button busy={check.isPending} disabled={!code.trim() || parseRupees(amount) === null} onClick={() => check.mutate()}>Check</Button>
      {check.data && <span className="text-[14px] text-[#1E8E4E]">Gives {inr(check.data.discount_paise)} off</span>}
    </div>
  )
}

function CouponForm({ coupon, onClose, canDelete }: { coupon: Coupon | null; onClose: () => void; canDelete: boolean }) {
  const qc = useQueryClient()
  const [f, setF] = useState({ code: coupon?.code ?? '', kind: coupon?.kind ?? 'percent', value: coupon ? (coupon.kind === 'flat' ? paiseToInput(coupon.value) : String(coupon.value)) : '', min: paiseToInput(coupon?.min_order_paise), till: coupon?.valid_till?.slice(0, 10) ?? '', max: coupon?.max_uses ? String(coupon.max_uses) : '', active: coupon?.active ?? true })
  const [errs, setErrs] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: () => {
      const data = { code: f.code.trim().toUpperCase(), kind: f.kind, value: f.kind === 'flat' ? parseRupees(f.value)! : Number(f.value), min_order_paise: f.min ? parseRupees(f.min) : null, valid_till: f.till || null, max_uses: f.max ? Number(f.max) : null, active: f.active }
      return coupon ? api.patch(p`/coupons/${coupon.id}`, data) : api.post('/coupons', data)
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['coupons'] }); toast('Coupon saved'); onClose() }, onError: toastError,
  })
  const del = useMutation({ mutationFn: () => api.del(p`/coupons/${coupon!.id}`), onSuccess: () => { qc.invalidateQueries({ queryKey: ['coupons'] }); onClose() }, onError: toastError })
  function submit() {
    const e: Record<string, string> = {}
    if (!/^[A-Z0-9_-]{3,30}$/i.test(f.code.trim())) e.code = '3 to 30 letters or numbers'
    if (f.kind === 'percent') { const v = Number(f.value); if (!(v > 0 && v <= 100)) e.value = '1 to 100' }
    else if (!parseRupees(f.value)) e.value = 'Enter an amount like 500'
    if (f.min && parseRupees(f.min) === null) e.min = 'Enter an amount'
    if (f.max && !(Number.isInteger(Number(f.max)) && Number(f.max) > 0)) e.max = 'A whole number'
    setErrs(e); if (!Object.keys(e).length) save.mutate()
  }
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value })
  return (
    <Modal open onClose={onClose} title={coupon ? `Coupon ${coupon.code}` : 'New coupon'}
      footer={<>{coupon && canDelete && <Button variant="danger" className="mr-auto" onClick={() => confirm('Delete this coupon?') && del.mutate()}>Delete</Button>}<Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={submit}>Save</Button></>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Code" required error={errs.code}><Input value={f.code} onChange={set('code')} maxLength={30} placeholder="NEWYEAR15" /></Field>
        <Field label="Kind"><Segmented value={f.kind} onChange={(v) => setF({ ...f, kind: v })} label="Kind" options={[{ value: 'percent', label: '% off' }, { value: 'flat', label: '₹ off' }]} /></Field>
        <Field label={f.kind === 'percent' ? 'Percent off' : 'Rupees off'} required error={errs.value}><Input value={f.value} onChange={set('value')} inputMode="decimal" /></Field>
        <Field label="Minimum bill (₹)" error={errs.min}><Input value={f.min} onChange={set('min')} inputMode="decimal" /></Field>
        <Field label="Ends on"><Input type="date" value={f.till} onChange={set('till')} /></Field>
        <Field label="Most uses" error={errs.max}><Input value={f.max} onChange={set('max')} inputMode="numeric" /></Field>
        <Check label="Active" checked={f.active} onChange={(v) => setF({ ...f, active: v })} />
      </div>
    </Modal>
  )
}

function GivePoints({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [pts, setPts] = useState('')
  const [reason, setReason] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => api.post('/loyalty/adjust', { contact_id: who!.id, points: Number(pts), reason: reason.trim() || 'Adjusted' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['contacts'] }); qc.invalidateQueries({ queryKey: ['contact'] }); toast('Points updated'); setPts(''); setReason(''); onClose() }, onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Give or take points" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      const n = Number(pts)
      if (!who) return setErr('Pick the customer')
      if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 100000) return setErr('A whole number like 100, or −100 to take points')
      setErr(null); save.mutate()
    }}>Save</Button></>}>
      <div className="flex flex-col gap-3">
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} />
        <Field label="Points" hint="Use a minus sign to take points away"><Input value={pts} onChange={(e) => setPts(e.target.value)} inputMode="numeric" /></Field>
        <Field label="Reason"><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={120} placeholder="Festival bonus" /></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}

function ReferralModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient()
  const [who, setWho] = useState<{ id: string; name: string } | null>(null)
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => api.post<{ points_each: number }>('/referrals', { contact_id: who!.id, referral_code: code.trim().toUpperCase() }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['contacts'] }); toast(`Linked. Both got ${r.points_each} points`); setCode(''); onClose() }, onError: toastError,
  })
  return (
    <Modal open={open} onClose={onClose} title="Link a referral" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={save.isPending} onClick={() => {
      if (!who) return setErr('Pick the new customer')
      if (!/^[A-Z0-9-]{3,20}$/i.test(code.trim())) return setErr('Enter the referral code they gave')
      setErr(null); save.mutate()
    }}>Link</Button></>}>
      <div className="flex flex-col gap-3">
        <ContactPicker value={who} onChange={(c) => setWho(c ? { id: c.id, name: c.name } : null)} label="New customer" />
        <Field label="Referral code of the person who sent them"><Input value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} /></Field>
        {err && <div className="text-[13px] text-bad">{err}</div>}
      </div>
    </Modal>
  )
}

function PointsRules({ settings, onSaved }: { settings: Record<string, unknown>; onSaved: () => void }) {
  const [per, setPer] = useState(String(settings.loyalty_points_per_100 ?? 1))
  const [val, setVal] = useState(paiseToInput(Number(settings.loyalty_point_value_paise ?? 50)))
  const [ref, setRef] = useState(String(settings.referral_points ?? 50))
  const [err, setErr] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () => api.patch('/settings', { settings: { loyalty_points_per_100: Number(per), loyalty_point_value_paise: parseRupees(val), referral_points: Number(ref) } }),
    onSuccess: () => { toast('Points rules saved'); onSaved() }, onError: toastError,
  })
  return (
    <Card title="Points rules">
      <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-4">
        <Field label="Points for every ₹100 spent"><Input value={per} onChange={(e) => setPer(e.target.value)} inputMode="decimal" /></Field>
        <Field label="Value of 1 point (₹)"><Input value={val} onChange={(e) => setVal(e.target.value)} inputMode="decimal" /></Field>
        <Field label="Points for a referral"><Input value={ref} onChange={(e) => setRef(e.target.value)} inputMode="numeric" /></Field>
        <Button variant="primary" busy={save.isPending} onClick={() => {
          if (!(Number(per) >= 0 && Number(per) <= 100)) return setErr('Points per ₹100: 0 to 100')
          const v = parseRupees(val); if (v === null || v < 0 || v > 10000) return setErr('Point value: up to ₹100')
          if (!(Number.isInteger(Number(ref)) && Number(ref) >= 0 && Number(ref) <= 100000)) return setErr('Referral points: a whole number')
          setErr(null); save.mutate()
        }}>Save rules</Button>
      </div>
      {err && <div className="mt-2"><Notice tone="red">{err}</Notice></div>}
    </Card>
  )
}
