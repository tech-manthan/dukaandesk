import type { ReactNode } from 'react'
import { setLanguage, useI18n, type Lang } from '~/lib/i18n'
import { loadStrings } from './Providers'
import { Segmented } from './ui'

export interface PublicBusiness { name: string; slug?: string; address?: string | null; phone?: string | null; industry?: string; branding?: { color?: string; short_name?: string; tagline?: string } | null }

/** A business's brand colour, only if it is a plain #rrggbb value (it ends up in a style attribute). */
export function brandColour(b?: PublicBusiness | null): string {
  const c = b?.branding?.color
  return typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : '#0B6E69'
}

export function PublicLayout({ business, sub, children, compact }: { business?: PublicBusiness | null; sub?: ReactNode; children: ReactNode; compact?: boolean }) {
  const { lang, t } = useI18n()
  const short = (business?.branding?.short_name || business?.name || 'DD').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase()
  return (
    <div className={compact ? 'bg-white' : 'min-h-screen bg-cream'}>
      <header className={`flex items-center justify-between gap-3 ${compact ? 'px-4 py-3' : 'mx-auto max-w-[960px] px-5 py-5'}`}>
        <div className="flex items-center gap-3">
          <span aria-hidden className="grid h-11 w-11 place-items-center rounded-[12px] font-bold text-white" style={{ background: brandColour(business) }}>{short}</span>
          <div><div className="text-[18px] font-bold">{business?.name ?? '…'}</div>{(sub || business?.address) && <div className="text-[13px] text-muted">{sub ?? business?.address}</div>}</div>
        </div>
        <Segmented<Lang> small label="Language" value={lang} onChange={(l) => setLanguage(l, loadStrings)} options={[{ value: 'en', label: 'EN' }, { value: 'hi', label: 'हिंदी' }]} />
      </header>
      <main className={compact ? 'px-4 pb-4' : 'mx-auto max-w-[960px] px-5 pb-16'}>{children}</main>
      {!compact && (
        <footer className="pb-8 text-center text-[12px] text-muted">
          <img src="/brand/dukaandesk-symbol.svg" alt="" className="mr-1 inline h-4 w-4 align-[-3px]" />{t('pub.runs')}
        </footer>
      )}
    </div>
  )
}
