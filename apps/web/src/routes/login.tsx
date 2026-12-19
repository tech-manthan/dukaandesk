import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { AuthLayout } from '~/components/AuthLayout'
import { Button, Check, Field, Input, Notice } from '~/components/ui'
import { safeInternalPath } from '~/components/AppShell'
import { CodeField, TwoFactorSetup, codeLooksRight, isMfaExpired, mfaMessage, type SetupDone, type SetupStart } from '~/components/TwoFactor'
import { api } from '~/lib/api'
import { auth, type SessionAnswer } from '~/lib/auth'
import { isEmail } from '~/lib/format'
import { useI18n } from '~/lib/i18n'

export const Route = createFileRoute('/login')({
  validateSearch: (s: Record<string, unknown>): LoginSearch => ({
    redirect: (() => { const r = safeInternalPath(s.redirect); return r && !/^\/(login|signup|admin|reset-password|forgot-password|cancel-reset)\b/.test(r) ? r : undefined })(),
    expired: s.expired ? 1 : undefined,
    why: s.why === 'mfa' ? 'mfa' : undefined,
    reset: s.reset === 'mfa' || s.reset === 'done' ? s.reset : undefined,
  }),
  component: Login,
})

export interface LoginSearch { redirect?: string; expired?: number; why?: 'mfa'; reset?: 'done' | 'mfa' }

/** The note at the top of the sign-in page: why the person is here again. */
export function loginNote(s: Pick<LoginSearch, 'expired' | 'why' | 'reset'>): { tone: 'amber' | 'green'; text: string } | null {
  if (s.reset) return { tone: 'green', text: s.reset === 'mfa'
    ? 'Your new password is saved and every device was signed out. Sign in with it. You’ll still need the 6-digit code from your authenticator app.'
    : 'Your new password is saved and every device was signed out. Sign in with your new password.' }
  if (s.why === 'mfa') return { tone: 'amber', text: 'Your business now asks everyone to use two-factor sign-in. Sign in again and we’ll help you set it up. It takes a minute.' }
  if (s.expired) return { tone: 'amber', text: 'Your session ended. Please sign in again.' }
  return null
}

type LoginAnswer = SessionAnswer & { mfa_required?: boolean; mfa_setup_required?: boolean; mfa_token?: string }
type Step = { kind: 'password' } | { kind: 'code'; mfaToken: string } | { kind: 'setup'; mfaToken: string }

/** Asks the API for a cookie session in the browser; the desktop app gets a bearer token instead. */
const sessionField = () => (auth.mode() === 'cookie' ? { session: 'cookie' as const } : {})

function Login() {
  const { t } = useI18n()
  const search = Route.useSearch()
  const { redirect } = search
  const note = loginNote(search)
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [fieldErr, setFieldErr] = useState<{ email?: string; password?: string; code?: string }>({})
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState<Step>({ kind: 'password' })
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)

  async function finish(r: SessionAnswer) {
    auth.stopImpersonation()
    await auth.adopt(r, remember)
    qc.clear()
    const role = r.user?.role ?? auth.role()
    if (role === 'superadmin') navigate({ to: '/admin' })
    else navigate({ to: (redirect && !redirect.startsWith('/admin') ? redirect : '/dashboard') as any })
  }
  function backToPassword(msg: string) {
    setStep({ kind: 'password' }); setCode(''); setRecovery(false); setPassword(''); setErr(null); setInfo(msg)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const fe: typeof fieldErr = {}
    if (!isEmail(email.trim())) fe.email = 'Enter a valid email address'
    if (!password) fe.password = 'Enter your password'
    setFieldErr(fe)
    if (Object.keys(fe).length) return
    setBusy(true); setErr(null); setInfo(null)
    try {
      const r = await api.post<LoginAnswer>('/auth/login', { email: email.trim().toLowerCase(), password, remember, ...sessionField() }, { token: 'none' })
      setPassword('')
      if (r.mfa_required && r.mfa_token) { setStep({ kind: 'code', mfaToken: r.mfa_token }); setCode(''); setRecovery(false); return }
      if (r.mfa_setup_required && r.mfa_token) { setStep({ kind: 'setup', mfaToken: r.mfa_token }); return }
      await finish(r)
    } catch (e2) {
      setErr(mfaMessage(e2))
    } finally { setBusy(false) }
  }

  async function verify(e: FormEvent) {
    e.preventDefault()
    if (step.kind !== 'code') return
    if (!codeLooksRight(code, recovery)) { setFieldErr({ code: recovery ? 'A recovery code looks like 7K2Q-9XMD' : 'Type the 6-digit code from your app' }); return }
    setFieldErr({}); setBusy(true); setErr(null)
    try {
      const r = await api.post<SessionAnswer>('/auth/login/verify', { mfa_token: step.mfaToken, code, remember, ...sessionField() }, { token: 'none' })
      await finish(r)
    } catch (e2) {
      if (isMfaExpired(e2)) return backToPassword('That took too long. Please sign in again.')
      setErr(mfaMessage(e2)); setCode('')
    } finally { setBusy(false) }
  }

  const setupToken = step.kind === 'setup' ? step.mfaToken : null
  return (
    <AuthLayout>
      <div className="rounded-[14px] border border-line bg-white p-6 shadow-sm">
        {step.kind === 'password' && (<>
          <h1 className="m-0 text-[24px] font-semibold">{t('login.title', undefined, 'Sign in to DukaanDesk')}</h1>
          <p className="m-0 mt-1 text-[14px] text-muted">Your shop's customers, bills and dues in one place.</p>
          {note && !info && <div className="mt-4" data-testid="login-note"><Notice tone={note.tone}>{note.text}</Notice></div>}
          {info && <div className="mt-4"><Notice tone="amber">{info}</Notice></div>}
          {err && <div className="mt-4"><Notice tone="red">{err}</Notice></div>}
          <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-3">
            <Field label={t('login.email', undefined, 'Email')} error={fieldErr.email}>
              <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required />
            </Field>
            <Field label={t('login.password', undefined, 'Password')} error={fieldErr.password}>
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} required />
            </Field>
            <Link to="/forgot-password" className="-mt-1 self-end text-[13px] font-semibold">Forgot password?</Link>
            <Check label={t('login.remember')} checked={remember} onChange={setRemember} />
            <p className="m-0 -mt-1 text-[12px] text-muted">Only tick this on your own computer. Otherwise you are signed out when you close the browser.</p>
            <Button type="submit" variant="primary" busy={busy} className="mt-1 w-full">{t('action.signin')}</Button>
          </form>
        </>)}

        {step.kind === 'code' && (<>
          <h1 className="m-0 text-[24px] font-semibold">Two-factor sign-in</h1>
          <p className="m-0 mt-1 text-[14px] text-muted">{recovery ? 'Type one of the recovery codes you saved. Each code works once.' : 'Open your authenticator app and type the 6-digit code for DukaanDesk.'}</p>
          {err && <div className="mt-4"><Notice tone="red">{err}</Notice></div>}
          <form onSubmit={verify} noValidate className="mt-4 flex flex-col gap-3">
            <CodeField key={recovery ? 'r' : 'c'} value={code} onChange={setCode} recovery={recovery} error={fieldErr.code} autoFocus />
            <Button type="submit" variant="primary" busy={busy} className="w-full">Verify and sign in</Button>
          </form>
          <div className="mt-3 flex items-center justify-between text-[14px]">
            <button type="button" className="font-semibold text-[#0B6E69]" onClick={() => { setRecovery((v) => !v); setCode(''); setErr(null); setFieldErr({}) }}>
              {recovery ? 'Use the code from my app' : 'Use a recovery code'}
            </button>
            <button type="button" className="text-muted" onClick={() => backToPassword('')}>Back</button>
          </div>
        </>)}

        {setupToken && (<>
          <h1 className="m-0 text-[24px] font-semibold">Set up two-factor sign-in</h1>
          <p className="m-0 mt-1 mb-4 text-[14px] text-muted">Your account needs a 6-digit code from an authenticator app every time you sign in. Setting it up takes a minute, once. After that, a stolen password alone can’t open your account.</p>
          <TwoFactorSetup
            start={() => api.post<SetupStart>('/auth/2fa/setup', { mfa_token: setupToken }, { token: 'none' })}
            enable={(c) => api.post<SessionAnswer & SetupDone>('/auth/2fa/enable', { mfa_token: setupToken, code: c, remember, ...sessionField() }, { token: 'none' })}
            onDone={(r) => { finish(r) }}
            onExpired={() => backToPassword('That took too long. Please sign in again.')}
          />
        </>)}
      </div>
      {step.kind === 'password' && <p className="mt-4 text-center text-[14px]">{t('login.noaccount')} <Link to="/signup" className="font-semibold">{t('login.create')}</Link></p>}
    </AuthLayout>
  )
}
