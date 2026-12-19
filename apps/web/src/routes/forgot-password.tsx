import { createFileRoute, Link } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { AuthLayout } from '~/components/AuthLayout'
import { Button, Field, Input, Notice } from '~/components/ui'
import { api, ApiError, errorMessage } from '~/lib/api'
import { isEmail } from '~/lib/format'

export const Route = createFileRoute('/forgot-password')({
  head: () => ({ meta: [{ title: 'Forgot password · DukaanDesk' }, { name: 'robots', content: 'noindex' }] }),
  component: ForgotPassword,
})

/** Shown after every request, whether or not the email has an account, so nobody can use this page
 *  to find out who uses DukaanDesk. */
export const FORGOT_SENT_TEXT = 'If this email has a DukaanDesk account, we have sent a link to choose a new password. It works for 30 minutes. Check your spam folder too.'

function ForgotPassword() {
  const [email, setEmail] = useState('')
  const [fieldErr, setFieldErr] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    const v = email.trim().toLowerCase()
    if (!isEmail(v)) { setFieldErr('Enter a valid email address'); return }
    setFieldErr(null); setErr(null); setBusy(true)
    try {
      await api.post('/auth/password/forgot', { email: v }, { token: 'none' })
      setSent(true)
    } catch (e2) {
      // Too many tries or no internet: say so. Every other answer looks the same as success.
      if (e2 instanceof ApiError && (e2.status === 429 || e2.status === 0)) setErr(errorMessage(e2))
      else setSent(true)
    } finally { setBusy(false) }
  }

  return (
    <AuthLayout>
      <div className="rounded-[14px] border border-line bg-white p-6 shadow-sm">
        <h1 className="m-0 text-[24px] font-semibold">Forgot your password?</h1>
        {sent ? (
          <div className="mt-4 flex flex-col gap-3">
            <Notice tone="green"><span data-testid="forgot-sent">{FORGOT_SENT_TEXT}</span></Notice>
            <p className="m-0 text-[14px] text-muted">Open the link on this device or any other. Only the newest link works.</p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => { setSent(false); setEmail('') }}>Use another email</Button>
            </div>
          </div>
        ) : (<>
          <p className="m-0 mt-1 text-[14px] text-muted">Type the email you sign in with. We’ll send you a link to choose a new password.</p>
          {err && <div className="mt-4"><Notice tone="red">{err}</Notice></div>}
          <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-3">
            <Field label="Email" error={fieldErr ?? undefined}>
              <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required autoFocus />
            </Field>
            <Button type="submit" variant="primary" busy={busy} className="w-full">Send me a link</Button>
          </form>
          <p className="m-0 mt-3 text-[12px] text-muted">Lost your phone for two-factor sign-in too? Sign in with one of your recovery codes, or ask your business owner to reset it. Owners can contact DukaanDesk support.</p>
        </>)}
      </div>
      <p className="mt-4 text-center text-[14px]"><Link to="/login" className="font-semibold">Back to sign in</Link></p>
    </AuthLayout>
  )
}
