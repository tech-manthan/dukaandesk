import type { ReactNode } from 'react'
import { useI18n, setLanguage, type Lang } from '~/lib/i18n'
import { Segmented } from './ui'
import { loadStrings } from './Providers'

export function AuthLayout({ children, wide }: { children: ReactNode; wide?: boolean }) {
  const { lang } = useI18n()
  return (
    <div className="min-h-screen bg-cream">
      <header className="flex items-center justify-between px-6 py-4">
        <img src="/brand/dukaandesk-logo-colour-light.svg" alt="DukaanDesk" className="h-[34px] w-auto" />
        <Segmented<Lang> small label="Language" value={lang} onChange={(l) => setLanguage(l, loadStrings)}
          options={[{ value: 'en', label: 'EN' }, { value: 'hi', label: 'हिंदी' }]} />
      </header>
      <main className={wide ? 'mx-auto max-w-[1040px] px-6 pb-16' : 'mx-auto max-w-[420px] px-6 pb-16 pt-8'}>{children}</main>
    </div>
  )
}
