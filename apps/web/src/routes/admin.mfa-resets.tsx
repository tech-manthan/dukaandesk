import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, type FormEvent } from 'react'
import { OwnCode } from '~/components/MfaReset'
import { CodeField, codeLooksRight, mfaMessage } from '~/components/TwoFactor'
import { Button, Card, Chip, Empty, ErrorBox, Loading, Notice, PageHeader, Segmented, toast } from '~/components/ui'
import { adminApi, ApiError, p } from '~/lib/api'
import { fmtDateTime, relTime } from '~/lib/format'
import { resetStep, sentToText, STATUS_LABEL, timeLeft, type MfaReset, type ResetStatus } from '~/lib/recovery'

// Support resets of two-factor sign-in (lost phone and lost recovery codes). Started from a
// business page; this page walks the remaining steps: the code read back, the 24-hour wait, finish.
export const Route = createFileRoute('/admin/mfa-resets')({
  validateSearch: (s: Record<string, unknown>): { id?: string } => ({
    id: typeof s.id === 'string' && /^[0-9a-f-]{36}$/i.test(s.id) ? s.id : undefined,
  }),
  component: MfaResets,
})

const TONE: Record<ResetStatus, 'amber' | 'teal' | 'green' | 'gray' | 'red'> = { pending: 'amber', waiting: 'teal', done: 'green', cancelled: 'gray', failed: 'red' }
const HOW: Record<string, string> = { link: 'by them, with the link', support: 'by support', signed_in_with_2fa: 'they signed in with their app' }

function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t) }, [ms])
  return now
}

function MfaResets() {
  const { id } = Route.useSearch()
  const nav = useNavigate()
  const now = useNow()
  const [show, setShow] = useState<'open' | 'all'>('open')
  const list = useQuery({ queryKey: ['admin', 'mfa-resets'], queryFn: () => adminApi.get<MfaReset[]>('/mfa-resets') })
  const rows = (list.data ?? []).filter((r) => show === 'all' || r.status === 'pending' || r.status === 'waiting' || r.id === id)
  const sel = list.data?.find((r) => r.id === id) ?? null
  return (
    <>
      <PageHeader title="Two-factor resets" sub="For people who lost their phone and their recovery codes. Start one from the business page." />
      <Card title="How it works">
        <ol className="m-0 grid grid-cols-1 gap-2 pl-5 text-[14px] md:grid-cols-2">
          <li><b>Start.</b> On the business page, press “Lost phone: reset two-factor”. Write how they reached you and how you checked who they are.</li>
          <li><b>Code.</b> We send a 6-digit code to the phone on file (or email if there is no phone). Support never sees it. They read it to you.</li>
          <li><b>Wait 24 hours.</b> They get an email and text with a link to cancel, in case someone else is pretending to be them. Signing in with their app also cancels it.</li>
          <li><b>Finish.</b> After the wait, type your own code. Their two-factor is turned off, every device is signed out, and they set it up again at sign-in.</li>
        </ol>
      </Card>
      {sel && <ResetSteps key={sel.id} r={sel} now={now} onChanged={() => list.refetch()} onClose={() => nav({ to: '/admin/mfa-resets', search: {} })} />}
      {id && list.data && !sel && <Notice tone="amber">That reset isn’t in the list any more.</Notice>}
      <Card title="Resets" pad={false} actions={<Segmented small label="Show" value={show} onChange={setShow} options={[{ value: 'open', label: 'Open' }, { value: 'all', label: 'All' }]} />}>
        {list.isLoading ? <Loading /> : list.error ? <div className="p-4"><ErrorBox error={list.error} onRetry={() => list.refetch()} /></div> : !rows.length ? (
          <Empty icon="shield" title={show === 'open' ? 'No open resets' : 'No resets yet'} body="Start one from a business page when an owner has lost their phone." />
        ) : (
          <table className="t">
            <thead><tr><th>Person</th><th>Business</th><th>Status</th><th>Started</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id} aria-current={r.id === id ? 'true' : undefined} className={r.id === id ? 'bg-[#E8F5F3]' : undefined}>
                <td><div className="font-semibold">{r.user_name}</div><div className="text-[12px] text-muted">{r.user_email}</div></td>
                <td>{r.tenant_id ? <Link to="/admin/businesses/$id" params={{ id: r.tenant_id }}>{r.tenant_name}</Link> : '—'}</td>
                <td><Chip tone={TONE[r.status] ?? 'gray'} small>{STATUS_LABEL[r.status] ?? r.status}</Chip>
                  {r.status === 'waiting' && <div className="mt-0.5 text-[12px] text-muted">{resetStep(r, now) === 'ready' ? 'Ready to finish' : `${timeLeft(r.effective_at, now)} left`}</div>}
                  {r.status === 'cancelled' && r.cancelled_how && <div className="mt-0.5 text-[12px] text-muted">{HOW[r.cancelled_how] ?? r.cancelled_how}</div>}</td>
                <td className="text-muted"><span title={fmtDateTime(r.created_at)}>{relTime(r.created_at)}</span><div className="text-[12px]">by {r.requested_by}</div></td>
                <td>{(r.status === 'pending' || r.status === 'waiting') && r.id !== id && <Button small onClick={() => nav({ to: '/admin/mfa-resets', search: { id: r.id } })}>Continue</Button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </Card>
    </>
  )
}

function ResetSteps({ r, now, onChanged, onClose }: { r: MfaReset; now: number; onChanged: () => void; onClose: () => void }) {
  const qc = useQueryClient()
  const step = resetStep(r, now)
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const done = () => { setCode(''); onChanged(); qc.invalidateQueries({ queryKey: ['admin', 'tenant'] }) }

  async function verify(e: FormEvent) {
    e.preventDefault()
    if (!codeLooksRight(code, false)) return setErr('Type the 6 digits they read to you')
    setBusy(true); setErr(null)
    try { await adminApi.post(p`/mfa-resets/${r.id}/verify`, { code }); toast('Code matched. The 24-hour wait has started.'); done() } catch (e2) {
      // The API's words say how many tries are left, or that the reset closed / the code ran out.
      setErr(e2 instanceof ApiError ? e2.message : mfaMessage(e2)); setCode('')
      onChanged()
    } finally { setBusy(false) }
  }
  async function complete(e: FormEvent) {
    e.preventDefault()
    if (!codeLooksRight(code, recovery)) return setErr(recovery ? 'A recovery code looks like 7K2Q-9XMD' : 'Type the 6-digit code from your own app')
    setBusy(true); setErr(null)
    try { await adminApi.post(p`/mfa-resets/${r.id}/complete`, { code }); toast(`Two-factor is off for ${r.user_name}. They set it up again at sign-in.`); done() } catch (e2) {
      setErr(mfaMessage(e2)); setCode('')
      if (e2 instanceof ApiError && e2.status === 409) onChanged()
    } finally { setBusy(false) }
  }
  async function cancel() {
    if (!confirm(`Cancel the two-factor reset for ${r.user_name}?`)) return
    setBusy(true); setErr(null)
    try { await adminApi.post(p`/mfa-resets/${r.id}/cancel`, {}); toast('Reset cancelled'); done() } catch (e2) { setErr(mfaMessage(e2)); onChanged() } finally { setBusy(false) }
  }

  const triesLeft = Math.max(0, 5 - (r.code_attempts ?? 0))
  return (
    <Card title={`Reset for ${r.user_name}`} sub={`${r.user_email}${r.tenant_name ? ` · ${r.tenant_name}` : ''}`}
      actions={<Button small variant="ghost" onClick={onClose}>Close</Button>}>
      <div className="flex flex-col gap-3" data-testid="reset-steps" data-step={step}>
        <div className="text-[13px] text-muted">Reason: {r.reason}</div>
        {step === 'enter_code' && (
          <form noValidate onSubmit={verify} className="flex max-w-[460px] flex-col gap-3">
            <Notice>We sent a 6-digit code by {sentToText(r.sent_to)}. Ask {r.user_name} to read it to you. Support never sees this code, so only the real person can give it. It works until {fmtDateTime(r.code_expires_at)}.</Notice>
            <CodeField value={code} onChange={setCode} label="Code they read to you" autoFocus />
            <div className="text-[12px] text-muted">{triesLeft} {triesLeft === 1 ? 'try' : 'tries'} left. After 5 wrong tries the reset closes.</div>
            {err && <div className="text-[13px] text-bad">{err}</div>}
            <div className="flex gap-2"><Button type="submit" variant="primary" busy={busy}>Check the code</Button><Button variant="danger" disabled={busy} onClick={cancel}>Cancel reset</Button></div>
          </form>
        )}
        {step === 'code_ran_out' && (
          <div className="flex flex-col gap-3">
            <Notice tone="amber">The code ran out (it works for 30 minutes). Cancel this reset and start a new one from the business page.</Notice>
            {err && <div className="text-[13px] text-bad">{err}</div>}
            <div><Button variant="danger" busy={busy} onClick={cancel}>Cancel reset</Button></div>
          </div>
        )}
        {step === 'waiting' && (
          <div className="flex flex-col gap-3">
            <Notice tone="amber">Waiting until <b>{fmtDateTime(r.effective_at)}</b> ({timeLeft(r.effective_at, now)} left). {r.user_name} got an email{r.sent_to === 'sms' ? ' and a text' : ''} with a link to cancel, in case they didn’t ask for this. You can finish after the wait.</Notice>
            {err && <div className="text-[13px] text-bad">{err}</div>}
            <div className="flex gap-2"><Button variant="primary" disabled>Finish the reset</Button><Button variant="danger" busy={busy} onClick={cancel}>Cancel reset</Button></div>
          </div>
        )}
        {step === 'ready' && (
          <form noValidate onSubmit={complete} className="flex max-w-[460px] flex-col gap-3">
            <Notice tone="green">The wait is over and nobody cancelled. Finishing turns off two-factor for {r.user_name} and signs them out everywhere. At their next sign-in they set it up again on their new phone.</Notice>
            <OwnCode value={code} onChange={setCode} recovery={recovery} setRecovery={setRecovery} />
            {err && <div className="text-[13px] text-bad">{err}</div>}
            <div className="flex gap-2"><Button type="submit" variant="primary" busy={busy}>Finish the reset</Button><Button variant="danger" disabled={busy} onClick={cancel}>Cancel reset</Button></div>
          </form>
        )}
        {step === 'closed' && (
          <Notice tone={r.status === 'done' ? 'green' : 'amber'}>
            {r.status === 'done' && `Done ${fmtDateTime(r.completed_at)}${r.completed_by ? ` by ${r.completed_by}` : ''}. ${r.user_name} sets up two-factor again at their next sign-in.`}
            {r.status === 'cancelled' && `Cancelled ${fmtDateTime(r.cancelled_at)}${r.cancelled_how ? ` (${HOW[r.cancelled_how] ?? r.cancelled_how})` : ''}. Nothing was changed.`}
            {r.status === 'failed' && 'Closed: the code was wrong too many times or ran out. Nothing was changed. Start a new reset if they still need one.'}
          </Notice>
        )}
      </div>
    </Card>
  )
}
