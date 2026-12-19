import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { AuthLayout } from '~/components/AuthLayout'
import { Button, Field, Input, Loading, Notice } from '~/components/ui'
import { api, ApiError, errorMessage } from '~/lib/api'
import { auth } from '~/lib/auth'
import { checkNewPassword, takeTokenFromAddress } from '~/lib/recovery'
import { signOut } from '~/lib/session'

// The emailed link is PUBLIC_BASE_URL/reset-password#token=<64 hex>. The token is in the #fragment,
// so it never reaches the web server; this page reads it once, clears it from the address bar and
// keeps it in memory only.
export const Route = createFileRoute('/reset-password')({
  head: () => ({ meta: [{ title: 'Choose a new password · DukaanDesk' }, { name: 'robots', content: 'noindex' }, { name: 'referrer', content: 'no-referrer' }] }),
  component: ResetPassword,
})

type State = 'checking' | 'invalid' | 'form' | 'error'

function ResetPassword() {
  const nav = useNavigate()
  const qc = useQueryClient()
  const token = useRef<string | null>(null)
  const [state, setState] = useState<State>('checking')
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [pw, setPw] = useState('')
  const [confirm, setConfirm] = useState('')
  const [fe, setFe] = useState<{ password?: string; confirm?: string }>({})
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const check = async () => {
    const t = token.current
    if (!t) { setState('invalid'); return }
    setState('checking'); setLoadErr(null)
    try {
      const r = await api.post<{ valid: boolean }>('/auth/password/reset/check', { token: t }, { token: 'none' })
      setState(r.valid ? 'form' : 'invalid')
    } catch (e) { setLoadErr(errorMessage(e)); setState('error') }
  }
  useEffect(() => {
    if (token.current === null) token.current = takeTokenFromAddress()
    check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function submit(e: FormEvent) {
    e.preventDefault()
    const f = checkNewPassword(pw, confirm)
    setFe(f)
    if (f.password || f.confirm || !token.current) return
    setBusy(true); setErr(null)
    try {
      const r = await api.post<{ ok: boolean; mfa_enabled?: boolean }>('/auth/password/reset', { token: token.current, password: pw }, { token: 'none' })
      token.current = null
      setPw(''); setConfirm('')
      // Every device was signed out, this one too.
      if (auth.signedIn()) await signOut(qc, { ended: true })
      nav({ to: '/login', search: { reset: r.mfa_enabled ? 'mfa' : 'done' } })
    } catch (e2) {
      if (e2 instanceof ApiError && e2.code === 'reset_invalid') { token.current = null; setState('invalid'); return }
      if (e2 instanceof ApiError && e2.status === 400) setFe({ password: e2.message }) // weak password: the link still works
      else setErr(errorMessage(e2))
    } finally { setBusy(false) }
  }

  return (
    <AuthLayout>
      <div className="rounded-[14px] border border-line bg-white p-6 shadow-sm">
        <h1 className="m-0 text-[24px] font-semibold">Choose a new password</h1>
        {state === 'checking' && <div className="mt-4"><Loading label="Checking your link…" /></div>}
        {state === 'error' && (
          <div className="mt-4 flex flex-col gap-3">
            <Notice tone="red">{loadErr}</Notice>
            <div><Button onClick={check}>Try again</Button></div>
          </div>
        )}
        {state === 'invalid' && (
          <div className="mt-4 flex flex-col gap-3" data-testid="reset-invalid">
            <Notice tone="amber">This link has run out or was already used. Links work for 30 minutes, and only the newest one works.</Notice>
            <Link to="/forgot-password" className="font-semibold">Send me a new link</Link>
          </div>
        )}
        {state === 'form' && (<>
          <p className="m-0 mt-1 text-[14px] text-muted">Pick a password you don’t use anywhere else. After this, every phone and computer is signed out.</p>
          {err && <div className="mt-4"><Notice tone="red">{err}</Notice></div>}
          <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-3">
            <Field label="New password" error={fe.password} hint="At least 8 characters">
              <Input type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} maxLength={72} autoFocus aria-label="New password" />
            </Field>
            <Field label="Type it again" error={fe.confirm}>
              <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} maxLength={72} aria-label="Confirm new password" />
            </Field>
            <Button type="submit" variant="primary" busy={busy} className="w-full">Save new password</Button>
          </form>
        </>)}
      </div>
      <p className="mt-4 text-center text-[14px]"><Link to="/login" className="font-semibold">Back to sign in</Link></p>
    </AuthLayout>
  )
}
