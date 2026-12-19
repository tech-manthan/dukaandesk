// Settings → Security: two-factor sign-in on/off, new recovery codes, sign out everywhere.
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { api } from '~/lib/api'
import { auth, type SessionAnswer } from '~/lib/auth'
import { signOutEverywhere } from '~/lib/session'
import { CodeField, RecoveryCodes, TwoFactorSetup, codeLooksRight, mfaMessage, type SetupDone, type SetupStart } from './TwoFactor'
import { Button, Card, Chip, Field, Input, Modal, Notice, toast } from './ui'

export function SecurityPanel({ mfaEnabled, inSupport }: { mfaEnabled: boolean; inSupport: boolean }) {
  const qc = useQueryClient()
  const nav = useNavigate()
  const [modal, setModal] = useState<null | 'on' | 'off' | 'codes'>(null)
  const [busyAll, setBusyAll] = useState(false)
  const refresh = () => qc.invalidateQueries({ queryKey: ['me'] })

  if (inSupport) return <Notice tone="amber">Support sessions can’t change the owner’s sign-in settings.</Notice>
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <Card title="Two-factor sign-in" actions={mfaEnabled ? <Chip tone="green">On</Chip> : <Chip>Off</Chip>}
        sub="A 6-digit code from an app on your phone, asked at every sign-in">
        <p className="mt-0 text-[14px]">{mfaEnabled
          ? 'Someone who learns your password still can’t sign in without your phone. Keep your recovery codes safe.'
          : 'Turn this on so a stolen password alone can’t open your business. You’ll need an authenticator app such as Google Authenticator.'}</p>
        <div className="flex flex-wrap gap-2">
          {mfaEnabled ? (<>
            <Button onClick={() => setModal('codes')}>New recovery codes</Button>
            <Button variant="danger" onClick={() => setModal('off')}>Turn off</Button>
          </>) : <Button variant="primary" icon="lock" onClick={() => setModal('on')}>Turn on two-factor</Button>}
        </div>
      </Card>
      <Card title="Signed-in devices" sub="Phones, computers and browsers where you are signed in">
        <p className="mt-0 text-[14px]">Lost a phone, or signed in on a shared computer? Sign out everywhere, including here. You’ll need to sign in again.</p>
        <Button variant="danger" icon="logout" busy={busyAll} onClick={async () => {
          if (!confirm('Sign out on every device, including this one?')) return
          setBusyAll(true)
          try { await signOutEverywhere(qc); nav({ to: '/login' }) } catch (e) { toast(mfaMessage(e), 'bad') } finally { setBusyAll(false) }
        }}>Sign out everywhere</Button>
      </Card>

      {modal === 'on' && (
        <Modal open onClose={() => setModal(null)} title="Turn on two-factor sign-in">
          <TwoFactorSetup
            start={() => api.post<SetupStart>('/auth/2fa/setup', {})}
            enable={(code) => api.post<SessionAnswer & SetupDone>('/auth/2fa/enable', { code, remember: auth.remembered() })}
            onDone={async (r) => { await auth.adopt(r); setModal(null); refresh(); toast('Two-factor sign-in is on. Other devices were signed out.') }}
          />
        </Modal>
      )}
      {modal === 'off' && <TurnOff onClose={() => setModal(null)} onDone={() => { setModal(null); refresh(); toast('Two-factor sign-in is off') }} />}
      {modal === 'codes' && <NewCodes onClose={() => setModal(null)} />}
    </div>
  )
}

function TurnOff({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!password) return setErr('Enter your password')
    if (!codeLooksRight(code, recovery)) return setErr(recovery ? 'A recovery code looks like 7K2Q-9XMD' : 'Type the 6-digit code from your app')
    setBusy(true); setErr(null)
    try {
      const r = await api.post<SessionAnswer>('/auth/2fa/disable', { password, code })
      setPassword('')
      await auth.adopt(r)
      onDone()
    } catch (e2) { setErr(mfaMessage(e2)); setCode('') } finally { setBusy(false) }
  }
  return (
    <Modal open onClose={onClose} title="Turn off two-factor sign-in">
      <form noValidate onSubmit={submit} className="flex flex-col gap-3">
        <Notice tone="amber">Without it, your password alone opens your account. Other devices will be signed out.</Notice>
        <Field label="Your password"><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} /></Field>
        <CodeField key={recovery ? 'r' : 'c'} value={code} onChange={setCode} recovery={recovery} />
        <button type="button" className="self-start text-[13px] font-semibold text-[#0B6E69]" onClick={() => { setRecovery((v) => !v); setCode('') }}>{recovery ? 'Use the code from my app' : 'Use a recovery code'}</button>
        {err && <div className="text-[13px] text-bad">{err}</div>}
        <div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="danger" busy={busy}>Turn off</Button></div>
      </form>
    </Modal>
  )
}

function NewCodes({ onClose }: { onClose: () => void }) {
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [codes, setCodes] = useState<string[] | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!codeLooksRight(code, false)) return setErr('Type the 6-digit code from your app')
    setBusy(true); setErr(null)
    try { setCodes((await api.post<{ recovery_codes: string[] }>('/auth/2fa/recovery-codes', { code })).recovery_codes) } catch (e2) { setErr(mfaMessage(e2)); setCode('') } finally { setBusy(false) }
  }
  return (
    <Modal open onClose={onClose} title="New recovery codes">
      {codes ? <RecoveryCodes codes={codes} onDone={onClose} doneLabel="Done" /> : (
        <form noValidate onSubmit={submit} className="flex flex-col gap-3">
          <p className="m-0 text-[14px]">Your old recovery codes stop working as soon as you make new ones.</p>
          <CodeField value={code} onChange={setCode} label="Code from your authenticator app" autoFocus />
          {err && <div className="text-[13px] text-bad">{err}</div>}
          <div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={busy}>Make new codes</Button></div>
        </form>
      )}
    </Modal>
  )
}
