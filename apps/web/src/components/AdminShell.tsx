import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { auth } from '~/lib/auth'
import { setLanguage, useI18n, type Lang } from '~/lib/i18n'
import { exitSupport, signOut } from '~/lib/session'
import { Icon, type IconName } from './icons'
import { loadStrings } from './Providers'
import { Button, cx, Segmented } from './ui'

const NAV: Array<{ to: string; label: string; icon: IconName }> = [
  { to: '/admin', label: 'Businesses', icon: 'staff' }, { to: '/admin/flags', label: 'Global switches', icon: 'settings' },
  { to: '/admin/plans', label: 'Plans and billing', icon: 'rupee' }, { to: '/admin/usage', label: 'Usage', icon: 'chart' },
  { to: '/admin/audit', label: 'Audit log', icon: 'shield' }, { to: '/admin/outbox', label: 'Outbox', icon: 'send' },
  { to: '/admin/mfa-resets', label: 'Two-factor resets', icon: 'lock' },
  { to: '/admin/security', label: 'My sign-in', icon: 'lock' },
]

export function AdminShell({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (s) => s.location.pathname })
  const qc = useQueryClient()
  const nav = useNavigate()
  const { lang } = useI18n()
  const imp = auth.impersonation()
  return (
    <div className="flex min-h-screen bg-ground">
      <aside className="sticky top-0 flex h-screen w-[232px] shrink-0 flex-col bg-nav px-3 py-4 text-[#CEDBD8]">
        <Link to="/admin" className="mb-2 block px-2"><img src="/brand/dukaandesk-logo-on-teal.svg" alt="DukaanDesk" className="h-[30px] w-auto" /></Link>
        <div className="mb-4 px-2 text-[12px] font-semibold uppercase tracking-wide text-[#F5A524]">Super-admin</div>
        <nav aria-label="Admin menu" className="flex flex-col gap-0.5">
          {NAV.map((i) => {
            const active = i.to === '/admin' ? path === '/admin' || path === '/admin/' || path.startsWith('/admin/businesses') : path.startsWith(i.to)
            return (
              <Link key={i.to} to={i.to} aria-current={active ? 'page' : undefined}
                className={cx('flex items-center gap-2.5 rounded-[8px] px-2.5 py-[7px] text-[14px] no-underline', active ? 'bg-navsel font-semibold text-white hover:text-white' : 'text-[#CEDBD8] hover:bg-[#1A2E2B] hover:text-white')}>
                <Icon name={i.icon} />{i.label}
              </Link>
            )
          })}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {imp && (
          <div role="status" className="flex items-center justify-between gap-3 bg-[#B0306E] px-5 py-2 text-[14px] text-white">
            <span>You have <b>{imp.tenantName}</b> open as support. Reason: {imp.reason}</span>
            <span className="flex gap-2">
              <Button small onClick={() => nav({ to: '/dashboard' })}>Go to their dashboard</Button>
              <Button small onClick={() => { exitSupport(qc) }}>Exit</Button>
            </span>
          </div>
        )}
        <header className="flex items-center justify-end gap-3 border-b border-line bg-white px-6 py-3">
          <Segmented<Lang> small label="Language" value={lang} onChange={(l) => setLanguage(l, loadStrings)} options={[{ value: 'en', label: 'EN' }, { value: 'hi', label: 'हिंदी' }]} />
          <Button small icon="logout" onClick={async () => { await signOut(qc); nav({ to: '/login' }) }}>Sign out</Button>
        </header>
        <main className="flex flex-col gap-5 px-6 py-5">{children}</main>
      </div>
    </div>
  )
}
