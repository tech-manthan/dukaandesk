import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { AuthLayout } from '~/components/AuthLayout'
import { Button, Check, Field, Input, Notice } from '~/components/ui'
import { safeInternalPath } from '~/components/AppShell'
import { api, errorMessage } from '~/lib/api'
import { auth } from '~/lib/auth'
import { isEmail } from '~/lib/format'
import { useI18n } from '~/lib/i18n'

export const Route = createFileRoute('/login')({
  validateSearch: (s: Record<string, unknown>): { redirect?: string; expired?: number } => ({
    redirect: (() => { const r = safeInternalPath(s.redirect); return r && !/^\/(login|signup|admin)\b/.test(r) ? r : undefined })(),
    expired: s.expired ? 1 : undefined,
  }),
  component: Login,
})

function Login() {
  const { t } = useI18n()
  const { redirect, expired } = Route.useSearch()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [fieldErr, setFieldErr] = useState<{ email?: string; password?: string }>({})
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    const fe: typeof fieldErr = {}
    if (!isEmail(email.trim())) fe.email = 'Enter a valid email address'
    if (!password) fe.password = 'Enter your password'
    setFieldErr(fe)
    if (Object.keys(fe).length) return
    setBusy(true); setErr(null)
    try {
      const r = await api.post<{ token: string; user: { role: string } }>('/auth/login', { email: email.trim().toLowerCase(), password }, { token: 'none' })
      setPassword('')
      auth.stopImpersonation()
      await auth.setSession(r.token, remember)
      qc.clear()
      if (r.user.role === 'superadmin') navigate({ to: '/admin' })
      else navigate({ to: (redirect && !redirect.startsWith('/admin') ? redirect : '/dashboard') as any })
    } catch (e2) {
      setErr(errorMessage(e2))
    } finally { setBusy(false) }
  }

  return (
    <AuthLayout>
      <div className="rounded-[14px] border border-line bg-white p-6 shadow-sm">
        <h1 className="m-0 text-[24px] font-semibold">{t('login.title', undefined, 'Sign in to DukaanDesk')}</h1>
        <p className="m-0 mt-1 text-[14px] text-muted">Your shop's customers, bills and dues in one place.</p>
        {expired && <div className="mt-4"><Notice tone="amber">Your session ended. Please sign in again.</Notice></div>}
        {err && <div className="mt-4"><Notice tone="red">{err}</Notice></div>}
        <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-3">
          <Field label={t('login.email', undefined, 'Email')} error={fieldErr.email}>
            <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required />
          </Field>
          <Field label={t('login.password', undefined, 'Password')} error={fieldErr.password}>
            <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} required />
          </Field>
          <Check label={t('login.remember')} checked={remember} onChange={setRemember} />
          <p className="m-0 -mt-1 text-[12px] text-muted">Only tick this on your own computer. Otherwise you are signed out when this tab closes.</p>
          <Button type="submit" variant="primary" busy={busy} className="mt-1 w-full">{t('action.signin')}</Button>
        </form>
      </div>
      <p className="mt-4 text-center text-[14px]">{t('login.noaccount')} <Link to="/signup" className="font-semibold">{t('login.create')}</Link></p>
    </AuthLayout>
  )
}
