// Super-admin: support reset of two-factor for someone (usually an owner) who lost their phone and
// their recovery codes. Step 1 lives here (used from the business page); the later steps are on
// /admin/mfa-resets.
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { adminApi, ApiError, p } from '~/lib/api'
import { reasonError } from '~/lib/recovery'
import { CodeField, codeLooksRight, mfaMessage } from './TwoFactor'
import { Button, Field, Modal, Notice, Textarea } from './ui'

export interface ResetTarget { id: string; name: string; email: string; role: string; phone?: string | null }

/** Your own code (app or recovery), with the switch between the two. */
export function OwnCode({ value, onChange, recovery, setRecovery, label = 'Your own 6-digit code' }: {
  value: string; onChange: (v: string) => void; recovery: boolean; setRecovery: (v: boolean) => void; label?: string
}) {
  return (
    <>
      <CodeField key={recovery ? 'r' : 'c'} value={value} onChange={onChange} recovery={recovery} label={recovery ? 'Your recovery code' : label} />
      <button type="button" className="self-start text-[13px] font-semibold text-[#0B6E69]" onClick={() => { setRecovery(!recovery); onChange('') }}>
        {recovery ? 'Use the code from my app' : 'Use a recovery code'}
      </button>
    </>
  )
}

export function StartResetModal({ user, tenantName, onClose }: { user: ResetTarget; tenantName: string; onClose: () => void }) {
  const nav = useNavigate()
  const qc = useQueryClient()
  const [reason, setReason] = useState('')
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault()
    const re = reasonError(reason)
    if (re) return setErr(re)
    if (!codeLooksRight(code, recovery)) return setErr(recovery ? 'A recovery code looks like 7K2Q-9XMD' : 'Type the 6-digit code from your own app')
    setBusy(true); setErr(null)
    try {
      const r = await adminApi.post<{ id: string; status: string; sent_to: string }>(p`/users/${user.id}/reset-2fa`, { reason: reason.trim(), code })
      qc.invalidateQueries({ queryKey: ['admin', 'mfa-resets'] })
      onClose()
      nav({ to: '/admin/mfa-resets', search: { id: r.id } })
    } catch (e2) {
      if (e2 instanceof ApiError && e2.code === 'reset_open') setErr('There is already an open reset for this person. Open “Two-factor resets” to continue it.')
      else setErr(mfaMessage(e2))
      setCode('')
    } finally { setBusy(false) }
  }
  return (
    <Modal open onClose={onClose} title={`Lost phone: reset two-factor for ${user.name}`}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-3">
        <p className="m-0 text-[14px]">{user.name} ({user.role} at {tenantName}) can’t sign in: they lost their phone and their recovery codes. This is how we check it is really them, step by step:</p>
        <ol className="m-0 flex flex-col gap-1 pl-5 text-[14px]">
          <li>We send a 6-digit code to {user.phone ? 'the phone number' : 'the email address'} on their account. You never see it.</li>
          <li>They read the code to you. You type it on the next screen.</li>
          <li>We wait 24 hours. They get a link to cancel, in case someone else asked.</li>
          <li>After the wait you finish it. Two-factor is turned off and they set it up again.</li>
        </ol>
        <Field label="How did they reach you, and how did you check who they are?" required>
          <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
            placeholder="Called support from the owner's phone number on file; confirmed GSTIN and last invoice amount (ticket 1234)" />
        </Field>
        <p className="m-0 -mt-2 text-[12px] text-muted">This goes in their business’s activity log and the platform audit log.</p>
        <OwnCode value={code} onChange={setCode} recovery={recovery} setRecovery={setRecovery} />
        {err && <Notice tone="red">{err}</Notice>}
        <div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={busy}>Send the code</Button></div>
      </form>
    </Modal>
  )
}
