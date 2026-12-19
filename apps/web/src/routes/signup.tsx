import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { STATE_CODES, isValidGSTIN, stateFromGSTIN } from '@dukaandesk/shared'
import { AuthLayout } from '~/components/AuthLayout'
import { Button, Chip, Field, Input, Loading, Notice, Select, cx, ErrorBox } from '~/components/ui'
import { api, errorMessage, publicApi } from '~/lib/api'
import { auth, type SessionAnswer } from '~/lib/auth'
import { inr, isEmail, isPhone10, normPhone } from '~/lib/format'
import { currentLang, useI18n } from '~/lib/i18n'

export const Route = createFileRoute('/signup')({ component: Signup })

interface Industry { key: string; name: string; nameHi: string; stages: Array<{ key: string; name: string }>; customFields: Array<{ key: string; label: string }> | null; suggestedFeatures?: string[] | null; tags?: string[] | null }
interface Plan { code: string; name: string; price_paise: number; max_users: number; max_contacts: number; features: string[] }

const FEATURE_LABEL: Record<string, string> = {
  contacts: 'Contacts', pipeline: 'Pipeline', followups: 'Follow-ups', whatsapp: 'WhatsApp inbox', invoicing: 'GST invoices', payments: 'UPI links',
  catalogue: 'Products and stock', staff: 'Staff and roles', field_visits: 'Field visits', calls: 'Calls', campaigns: 'Campaigns', reports: 'Reports',
  khata: 'Khata ledger', cashbook: 'Daily cash book', appointments: 'Appointments', tickets: 'Tickets', renewals: 'AMC', loyalty: 'Loyalty',
  customer_portal: 'Customer portal', automations: 'Automations', ai_assistant: 'AI assistant', integrations: 'Integrations', multi_branch: 'Multi-branch',
}

const STEPS = ['Your business', 'Pick your industry', 'Choose features', 'Invite your team'] as const

function Signup() {
  const { lang } = useI18n()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [step, setStep] = useState(0)
  const [f, setF] = useState({ business: '', name: '', email: '', phone: '', password: '', state_code: '23', gstin: '' })
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [industry, setIndustry] = useState('retail')
  const [plan, setPlan] = useState('growth')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [invite, setInvite] = useState({ name: '', email: '', password: '', role: 'sales' })
  const [created, setCreated] = useState(false)
  const industries = useQuery({ queryKey: ['public-industries'], queryFn: () => publicApi.get<Industry[]>('/industries') })
  const plans = useQuery({ queryKey: ['public-plans'], queryFn: () => publicApi.get<Plan[]>('/plans') })
  const ind = industries.data?.find((i) => i.key === industry)
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }))

  function validate1() {
    const e: Record<string, string> = {}
    if (f.business.trim().length < 2) e.business = 'Enter your business name'
    if (f.name.trim().length < 2) e.name = 'Enter your name'
    if (!isEmail(f.email.trim())) e.email = 'Enter a valid email address'
    if (f.phone && !isPhone10(f.phone)) e.phone = 'Enter a 10-digit mobile number'
    if (f.password.length < 8) e.password = 'Use at least 8 characters'
    if (f.gstin && !isValidGSTIN(f.gstin.trim().toUpperCase())) e.gstin = "That GSTIN doesn't look right"
    setErrs(e)
    return !Object.keys(e).length
  }

  async function create() {
    setBusy(true); setErr(null)
    try {
      const gstin = f.gstin.trim().toUpperCase()
      const r = await api.post<SessionAnswer>('/auth/signup', {
        business: f.business.trim(), name: f.name.trim(), email: f.email.trim().toLowerCase(), phone: f.phone ? normPhone(f.phone) : '',
        password: f.password, industry, state_code: gstin ? stateFromGSTIN(gstin) : f.state_code, gstin, plan, language: currentLang(),
        ...(auth.mode() === 'cookie' ? { session: 'cookie' } : {}),
      }, { token: 'none' })
      setF((s) => ({ ...s, password: '' }))
      await auth.adopt({ ...r, user: r.user ?? { role: 'owner' } }, false)
      qc.clear()
      setCreated(true)
      setStep(3)
    } catch (e) { setErr(errorMessage(e)) } finally { setBusy(false) }
  }

  async function sendInvite(e: FormEvent) {
    e.preventDefault()
    const er: Record<string, string> = {}
    if (invite.name.trim().length < 2) er.iname = 'Enter their name'
    if (!isEmail(invite.email.trim())) er.iemail = 'Enter a valid email'
    if (invite.password.length < 8) er.ipassword = 'Use at least 8 characters'
    setErrs(er)
    if (Object.keys(er).length) return
    setBusy(true); setErr(null)
    try {
      await api.post('/staff', { name: invite.name.trim(), email: invite.email.trim().toLowerCase(), password: invite.password, role: invite.role })
      navigate({ to: '/dashboard' })
    } catch (e2) { setErr(errorMessage(e2)) } finally { setBusy(false) }
  }

  return (
    <AuthLayout wide>
      <ol className="mb-6 flex flex-wrap gap-4 text-[14px]">
        {STEPS.map((s, i) => (
          <li key={s} className={cx('flex items-center gap-2', i === step ? 'font-semibold text-[#121C1B]' : 'text-muted')}>
            <span className={cx('flex h-6 w-6 items-center justify-center rounded-full text-[12px] font-bold', i < step ? 'bg-[#0B6E69] text-white' : i === step ? 'bg-[#F5A524] text-[#121C1B]' : 'bg-[#EDF0EF]')}>{i < step ? '✓' : i + 1}</span>{s}
          </li>
        ))}
      </ol>
      {err && <div className="mb-4"><Notice tone="red">{err}</Notice></div>}

      {step === 0 && (
        <form noValidate onSubmit={(e) => { e.preventDefault(); if (validate1()) setStep(1) }} className="max-w-[560px] rounded-[14px] border border-line bg-white p-6">
          <h1 className="m-0 text-[24px] font-semibold">Start your 14-day free trial</h1>
          <p className="m-0 mt-1 text-[14px] text-muted">Every module is on during the trial. No card needed.</p>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Business name" error={errs.business} required className="sm:col-span-2"><Input value={f.business} onChange={set('business')} maxLength={120} autoComplete="organization" /></Field>
            <Field label="Your name" error={errs.name} required><Input value={f.name} onChange={set('name')} maxLength={80} autoComplete="name" /></Field>
            <Field label="Mobile" error={errs.phone}><Input value={f.phone} onChange={set('phone')} inputMode="numeric" maxLength={14} autoComplete="tel" placeholder="98260 12345" /></Field>
            <Field label="Email" error={errs.email} required><Input type="email" value={f.email} onChange={set('email')} maxLength={200} autoComplete="email" /></Field>
            <Field label="Password" error={errs.password} required hint="At least 8 characters"><Input type="password" value={f.password} onChange={set('password')} maxLength={200} autoComplete="new-password" /></Field>
            <Field label="State" hint="Used to work out CGST/SGST or IGST on your bills">
              <Select value={f.state_code} onChange={set('state_code')} disabled={!!f.gstin}>
                {Object.entries(STATE_CODES).sort((a, b) => a[1].localeCompare(b[1])).map(([c, n]) => <option key={c} value={c}>{n}</option>)}
              </Select>
            </Field>
            <Field label="GSTIN (optional)" error={errs.gstin}><Input value={f.gstin} onChange={set('gstin')} maxLength={15} className="uppercase" placeholder="23AAKFG4521M1ZD" /></Field>
          </div>
          <div className="mt-5 flex items-center justify-between">
            <Link to="/login" className="text-[14px] font-semibold">I already have an account</Link>
            <Button type="submit" variant="primary">Continue</Button>
          </div>
        </form>
      )}

      {step === 1 && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_300px]">
          <div>
            <h1 className="m-0 text-[24px] font-semibold">What kind of business is {f.business || 'yours'}?</h1>
            <p className="m-0 mt-1 text-[14px] text-muted">We set up your pipeline, fields and features to match. Takes a minute.</p>
            {industries.isLoading ? <Loading /> : industries.error ? <ErrorBox error={industries.error} onRetry={() => industries.refetch()} /> : (
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {industries.data!.map((i) => (
                  <button key={i.key} type="button" onClick={() => setIndustry(i.key)} aria-pressed={industry === i.key}
                    className={cx('rounded-[12px] border bg-white p-4 text-left', industry === i.key ? 'border-2 border-[#0B6E69] shadow-sm' : 'border-line hover:border-[#97D4CB]')}>
                    <div className="flex items-center justify-between">
                      <span className="text-[16px] font-semibold">{lang === 'hi' ? i.nameHi : i.name}</span>
                      {industry === i.key && <Chip tone="teal">Selected</Chip>}
                    </div>
                    <div className="mt-2 text-[11px] font-semibold uppercase tracking-wide text-muted">Pipeline</div>
                    <div className="text-[13px]">{i.stages.filter((s) => s.key !== 'lost').map((s) => s.name).join(' → ')}</div>
                    {!!i.customFields?.length && (<>
                      <div className="mt-2 text-[11px] font-semibold uppercase tracking-wide text-muted">Your fields</div>
                      <div className="text-[13px]">{i.customFields.map((c) => c.label).join(', ')}</div>
                    </>)}
                    <div className="mt-2 flex flex-wrap gap-1">{(i.suggestedFeatures ?? []).slice(0, 4).map((k) => <Chip key={k} small>{FEATURE_LABEL[k] ?? k}</Chip>)}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
          <aside className="h-fit rounded-[12px] border border-line bg-white p-4">
            <h2 className="m-0 text-[16px] font-semibold">Your setup</h2>
            <p className="m-0 mt-1 text-[13px] text-muted">{ind ? `${ind.name} gives you a ready pipeline, the fields you use, and turns on these features. You can change all of it later in Settings.` : ''}</p>
            <ul className="mt-2 flex flex-col gap-1 pl-0 text-[13px]">{(ind?.suggestedFeatures ?? []).map((k) => <li key={k} className="list-none">✓ {FEATURE_LABEL[k] ?? k}</li>)}</ul>
            <div className="mt-4 flex gap-2"><Button onClick={() => setStep(0)}>Back</Button><Button variant="primary" onClick={() => setStep(2)}>Continue</Button></div>
          </aside>
        </div>
      )}

      {step === 2 && (
        <div>
          <h1 className="m-0 text-[24px] font-semibold">Choose features</h1>
          <p className="m-0 mt-1 text-[14px] text-muted">You start on a 14-day Pro trial with every module on. Pick the plan you expect to use after the trial; you can change it any time.</p>
          {plans.isLoading ? <Loading /> : plans.error ? <ErrorBox error={plans.error} /> : (
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
              {plans.data!.map((p) => (
                <button key={p.code} type="button" onClick={() => setPlan(p.code)} aria-pressed={plan === p.code}
                  className={cx('rounded-[12px] border bg-white p-4 text-left', plan === p.code ? 'border-2 border-[#0B6E69]' : 'border-line hover:border-[#97D4CB]')}>
                  <div className="flex items-center justify-between"><span className="text-[18px] font-semibold">{p.name}</span>{plan === p.code && <Chip tone="teal">Selected</Chip>}</div>
                  <div className="font-display text-[24px] font-semibold">{inr(p.price_paise)}<span className="text-[13px] font-normal text-muted"> /month</span></div>
                  <div className="text-[13px] text-muted">Up to {p.max_users} users · {p.max_contacts.toLocaleString('en-IN')} contacts</div>
                  <div className="mt-2 flex flex-wrap gap-1">{p.features.map((k) => <Chip key={k} small tone={ind?.suggestedFeatures?.includes(k) ? 'teal' : 'gray'}>{FEATURE_LABEL[k] ?? k}</Chip>)}</div>
                </button>
              ))}
            </div>
          )}
          <div className="mt-5 flex gap-2"><Button onClick={() => setStep(1)}>Back</Button><Button variant="primary" busy={busy} onClick={create}>Create my business</Button></div>
        </div>
      )}

      {step === 3 && created && (
        <form noValidate onSubmit={sendInvite} className="max-w-[560px] rounded-[14px] border border-line bg-white p-6">
          <h1 className="m-0 text-[24px] font-semibold">Your business is ready</h1>
          <p className="m-0 mt-1 text-[14px] text-muted">Add a salesperson now, or skip and do it later in Staff & roles. Share the password with them yourself; they can change it after signing in.</p>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Name" error={errs.iname}><Input value={invite.name} onChange={(e) => setInvite({ ...invite, name: e.target.value })} maxLength={80} /></Field>
            <Field label="Email" error={errs.iemail}><Input type="email" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} maxLength={200} /></Field>
            <Field label="Starting password" error={errs.ipassword}><Input type="password" autoComplete="new-password" value={invite.password} onChange={(e) => setInvite({ ...invite, password: e.target.value })} maxLength={200} /></Field>
            <Field label="Role"><Select value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value })}>
              <option value="manager">Manager</option><option value="sales">Sales</option><option value="staff">Staff</option></Select></Field>
          </div>
          <div className="mt-5 flex justify-between"><Button onClick={() => navigate({ to: '/dashboard' })}>Skip for now</Button><Button type="submit" variant="primary" busy={busy}>Add and open dashboard</Button></div>
        </form>
      )}
    </AuthLayout>
  )
}
