import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { AuthLayout } from '~/components/AuthLayout'
import { Button, Notice } from '~/components/ui'
import { errorMessage, publicApi } from '~/lib/api'
import { takeTokenFromAddress } from '~/lib/recovery'

// The link in the "two-factor reset scheduled" email/text: PUBLIC_BASE_URL/cancel-reset#token=<64 hex>.
// The token stays in the #fragment (never sent to the web server), is cleared from the address bar,
// and is sent only to the API when the person presses the button.
export const Route = createFileRoute('/cancel-reset')({
  head: () => ({ meta: [{ title: 'Cancel two-factor reset · DukaanDesk' }, { name: 'robots', content: 'noindex' }, { name: 'referrer', content: 'no-referrer' }] }),
  component: CancelReset,
})

type State = 'loading' | 'ready' | 'nolink' | 'cancelled' | 'notopen'

function CancelReset() {
  const token = useRef<string | null>(null)
  const [state, setState] = useState<State>('loading')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    if (token.current === null) token.current = takeTokenFromAddress()
    setState(token.current ? 'ready' : 'nolink')
  }, [])

  async function cancel() {
    if (!token.current) return
    setBusy(true); setErr(null)
    try {
      const r = await publicApi.post<{ cancelled: boolean }>('/mfa-reset/cancel', { token: token.current })
      token.current = null
      setState(r.cancelled ? 'cancelled' : 'notopen')
    } catch (e) { setErr(errorMessage(e)) } finally { setBusy(false) }
  }

  return (
    <AuthLayout>
      <div className="rounded-[14px] border border-line bg-white p-6 shadow-sm">
        <h1 className="m-0 text-[24px] font-semibold">Stop the two-factor reset</h1>
        {state === 'loading' && <p className="mt-3 text-[14px] text-muted">One moment…</p>}
        {state === 'ready' && (
          <div className="mt-3 flex flex-col gap-3">
            <p className="m-0 text-[14px]">DukaanDesk support is about to turn off two-factor sign-in on your account, because someone said you lost your phone.</p>
            <p className="m-0 text-[14px]"><b>Did you ask for this?</b> If yes, you don’t need to do anything. If not, cancel it now. Your two-factor sign-in then stays exactly as it is.</p>
            {err && <Notice tone="red">{err}</Notice>}
            <div><Button variant="danger" busy={busy} onClick={cancel}>Cancel the reset</Button></div>
          </div>
        )}
        {state === 'cancelled' && (
          <div className="mt-3 flex flex-col gap-3" data-testid="cancel-result">
            <Notice tone="green">Done. The reset is cancelled and your two-factor sign-in stays on.</Notice>
            <p className="m-0 text-[14px]">If you didn’t ask for it, someone may know your password. Sign in and change it, and tell DukaanDesk support.</p>
          </div>
        )}
        {state === 'notopen' && (
          <div className="mt-3 flex flex-col gap-3" data-testid="cancel-result">
            <Notice tone="amber">There is no open reset for this link. It may already be cancelled or finished, or the link is not complete.</Notice>
            <p className="m-0 text-[14px]">If you are worried, sign in with your authenticator app (that also cancels any open reset) and contact DukaanDesk support.</p>
          </div>
        )}
        {state === 'nolink' && (
          <div className="mt-3" data-testid="cancel-result">
            <Notice tone="amber">This link is not complete. Open it again from the email or text message we sent you.</Notice>
          </div>
        )}
      </div>
      <p className="mt-4 text-center text-[14px]"><Link to="/login" className="font-semibold">Go to sign in</Link></p>
    </AuthLayout>
  )
}
