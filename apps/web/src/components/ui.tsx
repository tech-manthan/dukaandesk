// Small UI kit following the approved DukaanDesk designs.
import {
  forwardRef, useEffect, useId, useRef, useState, useSyncExternalStore,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react'
import { Icon, type IconName } from './icons'
import { errorMessage, isFeatureOff } from '~/lib/api'
import { titleCase, toneFor, type Tone } from '~/lib/format'

export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ')

type Variant = 'primary' | 'add' | 'secondary' | 'whatsapp' | 'danger' | 'ghost'
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-[#0B6E69] text-white hover:bg-[#0A5753] border border-[#0B6E69]',
  add: 'bg-[#F5A524] text-[#121C1B] hover:bg-[#E08A0B] border border-[#F5A524]',
  secondary: 'bg-white text-[#121C1B] border border-[#D0D7D6] hover:bg-[#F6F8F7]',
  whatsapp: 'bg-[#128C5E] text-white border border-[#128C5E] hover:bg-[#0E7550]',
  danger: 'bg-white text-[#C62828] border border-[#F1B8B2] hover:bg-[#FDECEA]',
  ghost: 'bg-transparent text-[#0B6E69] border border-transparent hover:bg-[#E8F5F3]',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant; small?: boolean; icon?: IconName; busy?: boolean
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', small, icon, busy, className, children, disabled, type = 'button', ...rest }, ref) {
  return (
    <button ref={ref} type={type} disabled={disabled || busy}
      className={cx('inline-flex items-center justify-center gap-1.5 rounded-[8px] font-semibold whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
        small ? 'px-3 py-1.5 text-[13px]' : 'px-4 py-[9px] text-[14px]', VARIANTS[variant], className)} {...rest}>
      {busy ? <Spinner size={14} /> : icon ? <Icon name={icon} size={small ? 14 : 16} /> : null}
      {children}
    </button>
  )
})

export function Card({ title, actions, children, className, pad = true, sub }: {
  title?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; pad?: boolean; sub?: ReactNode
}) {
  return (
    <section className={cx('bg-white border border-line rounded-[12px]', pad && 'p-4', className)}>
      {(title || actions) && (
        <div className={cx('flex items-center justify-between gap-3', pad ? 'mb-3' : 'px-4 pt-4 pb-3')}>
          <div>
            {title && <h2 className="m-0 text-[16px] font-semibold leading-tight">{title}</h2>}
            {sub && <div className="text-[12px] text-muted mt-0.5">{sub}</div>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  )
}

export function Kpi({ label, value, hint, tone }: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: 'good' | 'bad' }) {
  return (
    <div className="bg-white border border-line rounded-[12px] p-4">
      <div className="text-[13px] text-muted">{label}</div>
      <div className="font-display text-[26px] font-semibold leading-tight mt-1 money">{value}</div>
      {hint && <div className={cx('text-[12px] mt-1', tone === 'good' ? 'text-ok' : tone === 'bad' ? 'text-bad' : 'text-muted')}>{hint}</div>}
    </div>
  )
}

const CHIP: Record<Tone, string> = {
  green: 'bg-[#E6F6EC] text-[#0E7A3F]', red: 'bg-[#FDECEA] text-[#C62828]', amber: 'bg-[#FFF7E6] text-[#8F5009]',
  teal: 'bg-[#E8F5F3] text-[#0B6E69]', gray: 'bg-[#EFF2F1] text-[#404D4A]', rani: 'bg-[#FBEBF2] text-[#AD3E72]',
}
export function Chip({ tone = 'gray', children, small, className }: { tone?: Tone; children: ReactNode; small?: boolean; className?: string }) {
  return <span className={cx('inline-flex items-center rounded-full font-semibold whitespace-nowrap', small ? 'px-1.5 py-px text-[11px]' : 'px-2 py-0.5 text-[12px]', CHIP[tone], className)}>{children}</span>
}
export function StatusChip({ status }: { status: string | null | undefined }) {
  if (!status) return null
  return <Chip tone={toneFor(status)}>{titleCase(status)}</Chip>
}
export function FlagChip({ no, name }: { no: number | string; name: string }) {
  return <Chip tone="amber" small>F{no} {name}</Chip>
}

export function PageHeader({ title, sub, actions, flag }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; flag?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div className="flex items-center gap-2">
          <h1 className="m-0 text-[26px] font-semibold leading-tight">{title}</h1>
          {flag}
        </div>
        {sub && <p className="m-0 mt-0.5 text-[14px] text-muted">{sub}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

// ---- form fields ----
export function Field({ label, error, hint, children, className, required }: {
  label?: ReactNode; error?: string | null | false; hint?: ReactNode; children: ReactNode; className?: string; required?: boolean
}) {
  return (
    <label className={cx('flex flex-col gap-1 text-[13px]', className)}>
      {label && <span className="font-semibold text-ink2">{label}{required && <span className="text-bad"> *</span>}</span>}
      {children}
      {error ? <span className="text-bad text-[12px]" role="alert">{error}</span> : hint ? <span className="text-muted text-[12px]">{hint}</span> : null}
    </label>
  )
}
const inputCls = 'w-full rounded-[8px] border border-[#D0D7D6] bg-white px-3 py-2 text-[14px] text-[#121C1B] placeholder:text-[#8F9998] focus:border-[#0B6E69] focus:outline-none focus:ring-2 focus:ring-[#C9E9E4] disabled:bg-[#F6F8F7]'
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...p }, ref) {
  return <input ref={ref} className={cx(inputCls, className)} {...p} />
})
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, ...p }, ref) {
  return <select ref={ref} className={cx(inputCls, 'pr-8', className)} {...p} />
})
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...p }, ref) {
  return <textarea ref={ref} className={cx(inputCls, 'min-h-[80px]', className)} {...p} />
})
export function Check({ label, checked, onChange, disabled }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="inline-flex items-center gap-2 text-[14px] cursor-pointer select-none">
      <input type="checkbox" className="h-4 w-4 accent-[#0B6E69]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}
export function Toggle({ on, onChange, disabled, label }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}
      className={cx('relative inline-flex h-[22px] w-[40px] shrink-0 rounded-full transition-colors disabled:opacity-50', on ? 'bg-[#0B6E69]' : 'bg-[#BFC6C5]')}>
      <span className={cx('absolute top-[3px] h-4 w-4 rounded-full bg-white shadow transition-all', on ? 'left-[21px]' : 'left-[3px]')} />
    </button>
  )
}

export function Segmented<T extends string>({ value, options, onChange, small, label }: {
  value: T; options: Array<{ value: T; label: ReactNode }>; onChange: (v: T) => void; small?: boolean; label?: string
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-[8px] bg-[#ECF0EF] p-[3px]">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={cx('rounded-[6px] font-semibold', small ? 'px-2 py-0.5 text-[12px]' : 'px-3 py-1 text-[13px]',
            value === o.value ? 'bg-white text-[#121C1B] shadow-sm' : 'text-[#4C5C59] hover:text-[#121C1B]')}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Tabs<T extends string>({ value, tabs, onChange }: { value: T; tabs: Array<{ value: T; label: ReactNode; count?: number }>; onChange: (v: T) => void }) {
  return (
    <div role="tablist" className="flex gap-1 border-b border-line overflow-x-auto">
      {tabs.map((t) => (
        <button key={t.value} role="tab" type="button" aria-selected={value === t.value} onClick={() => onChange(t.value)}
          className={cx('px-3 py-2 text-[14px] font-semibold border-b-2 -mb-px whitespace-nowrap',
            value === t.value ? 'border-[#0B6E69] text-[#0B6E69]' : 'border-transparent text-[#4C5C59] hover:text-[#121C1B]')}>
          {t.label}{t.count !== undefined && <span className="ml-1.5 text-[12px] text-muted">{t.count}</span>}
        </button>
      ))}
    </div>
  )
}

// ---- overlays ----
export function Modal({ open, onClose, title, children, footer, wide }: {
  open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    const first = ref.current?.querySelector<HTMLElement>('input, select, textarea, button:not([data-close])')
    first?.focus()
    return () => { document.removeEventListener('keydown', onKey); prev?.focus?.() }
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#0A2F2C]/40 p-4 pt-[8vh]" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={id} className={cx('w-full rounded-[14px] bg-white shadow-xl', wide ? 'max-w-[760px]' : 'max-w-[480px]')}>
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 id={id} className="m-0 text-[18px] font-semibold">{title}</h2>
          <button data-close type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted hover:bg-ground"><Icon name="x" /></button>
        </div>
        <div className="px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
      </div>
    </div>
  )
}

export function Drawer({ open, onClose, title, children, width = 420 }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; width?: number }) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-40 bg-[#0A2F2C]/30" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} style={{ width }} className="absolute right-0 top-0 h-full max-w-full overflow-y-auto bg-white shadow-xl">
        <div className="sticky top-0 flex items-center justify-between border-b border-line bg-white px-5 py-3">
          <h2 className="m-0 text-[18px] font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted hover:bg-ground"><Icon name="x" /></button>
        </div>
        <div className="p-5">{children}</div>
      </aside>
    </div>
  )
}

// ---- states ----
export function Spinner({ size = 18 }: { size?: number }) {
  return <span role="status" aria-label="Loading" style={{ width: size, height: size }} className="inline-block animate-spin rounded-full border-2 border-[#C9E9E4] border-t-[#0B6E69]" />
}
export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="flex items-center gap-2 py-8 justify-center text-muted text-[14px]"><Spinner />{label}</div>
}
export function Empty({ title, body, action, icon = 'box' }: { title: ReactNode; body?: ReactNode; action?: ReactNode; icon?: IconName }) {
  return (
    <div className="flex flex-col items-center gap-2 py-10 text-center">
      <span className="rounded-full bg-[#E8F5F3] p-3 text-[#0B6E69]"><Icon name={icon} size={22} /></span>
      <div className="font-semibold text-[15px]">{title}</div>
      {body && <div className="text-muted text-[13px] max-w-[360px]">{body}</div>}
      {action}
    </div>
  )
}
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null
  if (isFeatureOff(error)) return <ModuleOff feature={(error as { feature?: string }).feature} />
  return (
    <div role="alert" className="flex items-center justify-between gap-3 rounded-[10px] border border-[#F1B8B2] bg-[#FDECEA] px-4 py-3 text-[14px] text-[#8C1D1D]">
      <span>{errorMessage(error)}</span>
      {onRetry && <Button small onClick={onRetry}>Try again</Button>}
    </div>
  )
}
export function Notice({ tone = 'teal', children }: { tone?: 'teal' | 'amber' | 'red' | 'green'; children: ReactNode }) {
  const m = { teal: 'bg-[#E8F5F3] text-[#0A5753] border-[#C9E9E4]', amber: 'bg-[#FFF7E6] text-[#8F5009] border-[#FDD68A]', red: 'bg-[#FDECEA] text-[#8C1D1D] border-[#F1B8B2]', green: 'bg-[#E6F6EC] text-[#0E5A30] border-[#B9E4C9]' }
  return <div className={cx('rounded-[10px] border px-4 py-3 text-[14px]', m[tone])}>{children}</div>
}

// The shared "module is off" panel. It links to settings; ModuleOffLink is set by the app shell
// so this file doesn't import the router.
let moduleOffAction: ((feature?: string) => ReactNode) | null = null
export function setModuleOffAction(f: (feature?: string) => ReactNode) { moduleOffAction = f }
let featureName: (k?: string) => string = (k) => titleCase(k ?? 'This module')
export function setFeatureNamer(f: (k?: string) => string) { featureName = f }
export function ModuleOff({ feature }: { feature?: string }) {
  return (
    <div className="mx-auto mt-6 max-w-[520px] rounded-[14px] border border-line bg-white p-8 text-center">
      <span className="inline-flex rounded-full bg-[#FFF7E6] p-3 text-[#8F5009]"><Icon name="lock" size={24} /></span>
      <h2 className="m-0 mt-3 text-[20px] font-semibold">{featureName(feature)} is switched off</h2>
      <p className="m-0 mt-2 text-[14px] text-muted">This module isn't on for your business. An owner can switch it on in Settings → Modules, if your plan includes it.</p>
      <div className="mt-4 flex justify-center">{moduleOffAction?.(feature)}</div>
    </div>
  )
}

// ---- toasts ----
type ToastT = { id: number; text: string; tone: 'ok' | 'bad' | 'info' }
let toasts: ToastT[] = []
let tid = 0
const tl = new Set<() => void>()
const temit = () => tl.forEach((l) => l())
export function toast(text: string, tone: ToastT['tone'] = 'ok') {
  const id = ++tid
  toasts = [...toasts, { id, text, tone }]
  temit()
  setTimeout(() => { toasts = toasts.filter((t) => t.id !== id); temit() }, 4500)
}
export const toastError = (e: unknown) => toast(errorMessage(e), 'bad')
export function Toasts() {
  const list = useSyncExternalStore((l) => { tl.add(l); return () => { tl.delete(l) } }, () => toasts, () => toasts)
  return (
    <div aria-live="polite" className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2">
      {list.map((t) => (
        <div key={t.id} className={cx('max-w-[360px] rounded-[10px] px-4 py-2.5 text-[14px] shadow-lg',
          t.tone === 'bad' ? 'bg-[#C62828] text-white' : t.tone === 'info' ? 'bg-[#12201E] text-white' : 'bg-[#0B433F] text-white')}>{t.text}</div>
      ))}
    </div>
  )
}

/** Debounced value for search boxes. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value)
  useEffect(() => { const h = setTimeout(() => setV(value), ms); return () => clearTimeout(h) }, [value, ms])
  return v
}

export function Avatar({ name, size = 32, tone = 'amber' }: { name: string; size?: number; tone?: 'amber' | 'teal' }) {
  const ini = String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?'
  return (
    <span aria-hidden style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
      className={cx('inline-flex shrink-0 items-center justify-center rounded-full font-semibold', tone === 'amber' ? 'bg-[#FEEBC1] text-[#8F5009]' : 'bg-[#E8F5F3] text-[#0B6E69]')}>{ini}</span>
  )
}

export function Stat({ label, value }: { label: ReactNode; value: ReactNode }) {
  return <div><div className="text-[12px] text-muted">{label}</div><div className="font-semibold text-[15px] money">{value}</div></div>
}

/** A simple horizontal bar. */
export function Bar({ value, max, tone = 'teal' }: { value: number; max: number; tone?: 'teal' | 'marigold' | 'red' }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  const c = tone === 'marigold' ? 'bg-[#F5A524]' : tone === 'red' ? 'bg-[#C62828]' : 'bg-[#0B6E69]'
  return <div className="h-2 w-full rounded-full bg-[#EDF0EF]"><div className={cx('h-2 rounded-full', c)} style={{ width: `${pct}%` }} /></div>
}
