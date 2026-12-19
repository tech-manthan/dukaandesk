// Two-factor sign-in pieces shared by the login page, Settings → Security and the super-admin pages:
// the QR code, the code field, the one-time recovery codes and the setup flow.
import { useEffect, useState, type FormEvent } from 'react'
import QRCode from 'qrcode'
import { ApiError, errorMessage, saveBlob } from '~/lib/api'
import { Button, Check, Field, Input, Loading, Notice, toast } from './ui'

/** Friendly words for the API's two-factor answers. */
export function mfaMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'bad_code') return 'That code isn’t right. Type the newest 6-digit code from your authenticator app.'
    if (e.code === 'locked' || e.status === 429) return e.message || 'Too many wrong codes. Try again in 15 minutes.'
    if (e.code === 'mfa_expired') return 'That took too long. Please sign in again.'
  }
  return errorMessage(e)
}
export const isMfaExpired = (e: unknown) => e instanceof ApiError && e.code === 'mfa_expired'

/** Turns the otpauth:// address into an SVG QR code shown as an image (no HTML is injected). */
export function qrDataUrl(text: string): Promise<string> {
  return QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', width: 200 })
    .then((svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
}

export function QrCode({ text }: { text: string }) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    setSrc(null); setFailed(false)
    if (!/^otpauth:\/\//.test(text)) { setFailed(true); return }
    qrDataUrl(text).then((u) => { if (live) setSrc(u) }).catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [text])
  if (failed) return <Notice tone="amber">The QR code couldn’t be drawn. Type the key below into your app instead.</Notice>
  if (!src) return <div className="grid h-[200px] w-[200px] place-items-center rounded-[10px] border border-line"><Loading label="" /></div>
  return <img src={src} width={200} height={200} alt="QR code to scan with your authenticator app" data-testid="mfa-qr" className="rounded-[10px] border border-line bg-white" />
}

/** Groups the base32 key in fours so it is easy to type. */
export const groupSecret = (s: string) => s.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim()

/** A 6-digit authenticator code, or a recovery code like 7K2Q-9XMD when `recovery` is on. */
export function normaliseCode(v: string, recovery: boolean): string {
  if (!recovery) return v.replace(/\D/g, '').slice(0, 6)
  return v.toUpperCase().replace(/[^0-9A-Z-]/g, '').slice(0, 9)
}
export function codeLooksRight(v: string, recovery: boolean): boolean {
  return recovery ? /^[0-9A-Z]{4}-?[0-9A-Z]{4}$/.test(v) : /^\d{6}$/.test(v)
}

export function CodeField({ value, onChange, recovery = false, label, autoFocus, error }: {
  value: string; onChange: (v: string) => void; recovery?: boolean; label?: string; autoFocus?: boolean; error?: string
}) {
  return (
    <Field label={label ?? (recovery ? 'Recovery code' : '6-digit code')} error={error}>
      <Input value={value} onChange={(e) => onChange(normaliseCode(e.target.value, recovery))} autoFocus={autoFocus}
        inputMode={recovery ? 'text' : 'numeric'} autoComplete="one-time-code" maxLength={recovery ? 9 : 6}
        placeholder={recovery ? '7K2Q-9XMD' : '123456'} aria-label={recovery ? 'Recovery code' : 'Authenticator code'}
        className="tracking-[0.25em] font-semibold" spellCheck={false} />
    </Field>
  )
}

/** The one-time recovery codes, shown once, with Copy, Download and an "I've saved them" step. */
export function RecoveryCodes({ codes, onDone, doneLabel = 'Continue' }: { codes: string[]; onDone: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false)
  const text = `DukaanDesk recovery codes\nEach code works once, if you lose your phone.\n\n${codes.join('\n')}\n`
  return (
    <div className="flex flex-col gap-3">
      <Notice tone="amber">Save these recovery codes somewhere safe. Each one signs you in once if you lose your phone. You won’t see them again.</Notice>
      <ol className="m-0 grid grid-cols-2 gap-x-6 gap-y-1 rounded-[10px] border border-line bg-ground p-3 pl-8 font-mono text-[15px]" aria-label="Recovery codes" data-testid="recovery-codes">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button small onClick={() => navigator.clipboard?.writeText(codes.join('\n')).then(() => toast('Codes copied'), () => toast('Copy didn’t work; use Download', 'bad'))}>Copy</Button>
        <Button small icon="download" onClick={() => saveBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), 'dukaandesk-recovery-codes.txt')}>Download .txt</Button>
      </div>
      <Check label="I’ve saved my recovery codes" checked={saved} onChange={setSaved} />
      <div><Button variant="primary" disabled={!saved} onClick={onDone}>{doneLabel}</Button></div>
    </div>
  )
}

export interface SetupStart { secret: string; otpauth_url: string }
export interface SetupDone { recovery_codes: string[] }

/** Setting up an authenticator app: QR + key, first code, then the recovery codes. */
export function TwoFactorSetup<T extends SetupDone>({ start, enable, onDone, onExpired, intro }: {
  start: () => Promise<SetupStart>
  enable: (code: string) => Promise<T>
  onDone: (r: T) => void
  onExpired?: () => void
  intro?: string
}) {
  const [s, setS] = useState<SetupStart | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<T | null>(null)
  useEffect(() => {
    let live = true
    start().then((r) => { if (live) setS(r) }).catch((e) => {
      if (!live) return
      if (isMfaExpired(e) && onExpired) onExpired()
      else setLoadErr(mfaMessage(e))
    })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!codeLooksRight(code, false)) { setErr('Type the 6-digit code your app shows'); return }
    setBusy(true); setErr(null)
    try { setDone(await enable(code)) } catch (e2) {
      if (isMfaExpired(e2) && onExpired) { onExpired(); return }
      setErr(mfaMessage(e2)); setCode('')
    } finally { setBusy(false) }
  }

  if (done) return <RecoveryCodes codes={done.recovery_codes ?? []} onDone={() => onDone(done)} doneLabel="I’ve saved them, continue" />
  if (loadErr) return <Notice tone="red">{loadErr}</Notice>
  if (!s) return <Loading label="Making your key…" />
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-3">
      <p className="m-0 text-[14px]">{intro ?? 'Scan this QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, Authy or similar).'}</p>
      <div className="flex justify-center"><QrCode text={s.otpauth_url} /></div>
      <div className="text-[13px] text-muted">Can’t scan? Type this key in the app:</div>
      <code className="select-all break-all rounded-[8px] bg-ground px-3 py-2 text-[15px] font-semibold tracking-wider" data-testid="mfa-secret">{groupSecret(s.secret)}</code>
      <CodeField value={code} onChange={setCode} label="Code from the app" error={err ?? undefined} autoFocus />
      <Button type="submit" variant="primary" busy={busy}>Turn on two-factor sign-in</Button>
    </form>
  )
}
