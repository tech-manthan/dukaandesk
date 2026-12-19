import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { api } from '~/lib/api'
import { auth } from '~/lib/auth'
import { blockedBy, visibleNav, isOn } from '~/lib/flags'
import { useI18n, setLanguage, type Lang } from '~/lib/i18n'
import { exitSupport, signOut, trialDaysLeft, type Me } from '~/lib/session'
import { desktop, desktopStatus, isTauri } from '~/lib/desktop'
import { API_BASE } from '~/lib/config'
import { relTime } from '~/lib/format'
import { Icon } from './icons'
import { Avatar, ModuleOff, Segmented, cx, setFeatureNamer, setModuleOffAction, toast, toastError, useDebounced } from './ui'
import { loadStrings } from './Providers'

// "module is off" panel's button and names
setModuleOffAction(() => <Link to="/settings" search={{ tab: 'modules' }} className="inline-flex rounded-[8px] bg-[#0B6E69] px-4 py-[9px] text-[14px] font-semibold text-white hover:bg-[#0A5753] hover:text-white">Open module switches</Link>)

// Selected branch (multi-branch businesses). Not sensitive, so localStorage is fine.
const BR_KEY = 'dd.branch'
let branch = typeof window !== 'undefined' ? (() => { try { return window.localStorage.getItem(BR_KEY) ?? '' } catch { return '' } })() : ''
const brl = new Set<() => void>()
export function useBranch(): [string, (v: string) => void] {
  const v = useSyncExternalStore((l) => { brl.add(l); return () => { brl.delete(l) } }, () => branch, () => '')
  return [v, (n: string) => { branch = n; try { window.localStorage.setItem(BR_KEY, n) } catch { /* ignore */ } brl.forEach((l) => l()) }]
}

/** Safe in-app link from server data: only same-app paths like "/payments", never "//host" or "javascript:". */
export function safeInternalPath(link: unknown): string | null {
  if (typeof link !== 'string') return null
  if (!/^\/(?!\/)[A-Za-z0-9\-._~/?=&%#]*$/.test(link)) return null
  return link
}

export function AppShell({ me, children }: { me: Me; children: ReactNode }) {
  const { t } = useI18n()
  const path = useRouterState({ select: (s) => s.location.pathname })
  const nav = visibleNav(me.flags, me.permissions, me.user.role)
  const blocked = blockedBy(path, me.flags)
  const imp = auth.impersonation()
  const days = trialDaysLeft(me)
  useEffect(() => {
    const names = new Map((me.catalog?.features ?? []).map((f) => [f.key, f.name]))
    setFeatureNamer((k) => (k && names.get(k)) || 'This module')
  }, [me])

  return (
    <div className="min-h-screen bg-ground">
      {isTauri() && <DesktopStrip />}
      {imp && <ImpersonationBanner name={me.tenant.name} reason={imp.reason} />}
      {days !== null && !imp && (
        <div className="no-print flex items-center justify-center gap-3 bg-[#FFF7E6] px-4 py-2 text-[13px] text-[#8F5009]">
          <span><b>{t('trial.left', { n: days })}</b> · every module is on while you try DukaanDesk.</span>
          <Link to="/settings" search={{ tab: 'plan' }} className="font-semibold text-[#8F5009] underline">See plans</Link>
        </div>
      )}
      <div className="flex">
        <Sidebar me={me} nav={nav} path={path} />
        <div className="min-w-0 flex-1">
          <Header me={me} />
          <main className="flex flex-col gap-5 p-6">
            <MeContext.Provider value={me}>{blocked ? <ModuleOff feature={blocked} /> : children}</MeContext.Provider>
          </main>
        </div>
      </div>
    </div>
  )
}

function Sidebar({ me, nav, path }: { me: Me; nav: ReturnType<typeof visibleNav>; path: string }) {
  const { t } = useI18n()
  const on = (me.catalog?.features ?? []).filter((f) => !f.platform && me.flags[f.key]).length
  const total = (me.catalog?.features ?? []).filter((f) => !f.platform).length
  const city = (me.tenant.address ?? '').split(',').map((s) => s.trim()).find((s) => /^[A-Z][a-z]+$/.test(s)) ?? ''
  return (
    <aside className="no-print sticky top-0 flex h-screen w-[232px] shrink-0 flex-col overflow-y-auto bg-nav px-3 py-4 text-[#CEDBD8]">
      <Link to="/dashboard" className="mb-4 block px-2" aria-label="DukaanDesk home">
        <img src="/brand/dukaandesk-logo-on-teal.svg" alt="DukaanDesk" className="h-[30px] w-auto" />
      </Link>
      <div className="mb-4 flex items-center gap-2 rounded-[10px] bg-[#16302D] px-2.5 py-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-[8px] bg-[#F5A524] text-[13px] font-bold text-[#121C1B]">
          {me.tenant.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase()}
        </span>
        <div className="min-w-0">
          <div className="truncate text-[14px] font-semibold text-white">{me.tenant.name}</div>
          <div className="truncate text-[12px] text-[#96A9A5]">{[city, me.tenant.industry && me.tenant.industry[0]!.toUpperCase() + me.tenant.industry.slice(1)].filter(Boolean).join(' · ')}</div>
        </div>
      </div>
      <nav aria-label="Main menu" className="flex flex-1 flex-col gap-3">
        {nav.map((g) => (
          <div key={g.key}>
            <div className="mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-wide text-[#96A9A5]">{t(g.key)}</div>
            {g.items.map((i) => {
              const active = path === i.to || path.startsWith(i.to + '/')
              return (
                <Link key={i.to} to={i.to} aria-current={active ? 'page' : undefined}
                  className={cx('flex items-center gap-2.5 rounded-[8px] px-2.5 py-[7px] text-[14px] no-underline',
                    active ? 'bg-navsel font-semibold text-white hover:text-white' : 'text-[#CEDBD8] hover:bg-[#1A2E2B] hover:text-white')}>
                  <Icon name={i.icon} className={active ? 'text-white' : 'text-[#A2B4B1]'} />
                  {t(i.key)}
                </Link>
              )
            })}
          </div>
        ))}
        {isOn(me.flags, 'ai_assistant') && (
          <Link to="/assistant" className={cx('flex items-center gap-2.5 rounded-[8px] px-2.5 py-[7px] text-[14px] no-underline', path === '/assistant' ? 'bg-navsel font-semibold text-white' : 'text-[#CEDBD8] hover:bg-[#1A2E2B] hover:text-white')}>
            <Icon name="sparkle" className="text-[#F5A524]" />{t('nav.assistant')}
          </Link>
        )}
      </nav>
      <div className="mt-4 rounded-[10px] bg-[#16302D] p-3">
        <div className="text-[13px] font-semibold capitalize text-white">{me.tenant.plan_code} plan</div>
        <div className="mt-0.5 text-[12px] text-[#96A9A5]">{on === total ? `All ${total} business features are on.` : `${on} of ${total} business features are on.`}</div>
        <Link to="/settings" search={{ tab: 'plan' }} className="mt-1 block text-[12px] font-semibold text-[#F5A524] hover:text-[#FBBF4D]">See what each plan includes</Link>
      </div>
    </aside>
  )
}

function Header({ me }: { me: Me }) {
  const { t, lang } = useI18n()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [br, setBr] = useBranch()
  const branches = useQuery({ queryKey: ['branches'], queryFn: () => api.get<{ items: Array<{ id: string; name: string }> }>('/branches'), enabled: isOn(me.flags, 'multi_branch') })
  const [menu, setMenu] = useState(false)
  return (
    <header className="no-print sticky top-0 z-30 flex items-center gap-3 border-b border-line bg-white px-6 py-3">
      <SearchBox />
      <div className="ml-auto flex items-center gap-3">
        {isOn(me.flags, 'multi_branch') && (branches.data?.items.length ?? 0) > 1 && (
          <select aria-label="Branch" value={br} onChange={(e) => { setBr(e.target.value); qc.invalidateQueries({ queryKey: ['dashboard'] }) }}
            className="rounded-[8px] border border-[#D0D7D6] bg-white px-2.5 py-1.5 text-[13px]">
            <option value="">All branches</option>
            {branches.data!.items.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        )}
        <Segmented<Lang> small label="Language" value={lang} onChange={(l) => setLanguage(l, loadStrings)}
          options={[{ value: 'en', label: 'EN' }, { value: 'hi', label: 'हिंदी' }]} />
        <Notifications />
        <div className="relative">
          <button type="button" onClick={() => setMenu((v) => !v)} aria-haspopup="menu" aria-expanded={menu} className="flex items-center gap-2 rounded-[8px] px-1.5 py-1 hover:bg-ground">
            <Avatar name={me.user.name} />
            <span className="hidden text-left leading-tight md:block">
              <span className="block text-[13px] font-semibold">{me.user.name}</span>
              <span className="block text-[12px] capitalize text-muted">{me.user.role}</span>
            </span>
          </button>
          {menu && (
            <div role="menu" className="absolute right-0 mt-1 w-[200px] rounded-[10px] border border-line bg-white py-1 shadow-lg" onMouseLeave={() => setMenu(false)}>
              <Link role="menuitem" to="/settings" search={{ tab: 'account' }} className="block px-3 py-2 text-[14px] text-ink-900 no-underline hover:bg-ground" onClick={() => setMenu(false)}>My account</Link>
              <button role="menuitem" type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-[14px] hover:bg-ground"
                onClick={async () => { await signOut(qc); navigate({ to: '/login' }) }}>
                <Icon name="logout" size={15} />{t('action.signout')}
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}

function SearchBox() {
  const { t } = useI18n()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const dq = useDebounced(q.trim(), 250)
  const navigate = useNavigate()
  const box = useRef<HTMLDivElement>(null)
  const res = useQuery({
    queryKey: ['search', dq], enabled: dq.length >= 2,
    queryFn: () => api.get<{ contacts: any[]; deals: any[]; documents: any[]; tickets: any[] }>('/search', { q: dq }),
  })
  useEffect(() => {
    const h = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])
  const go = (to: string, params?: Record<string, string>) => { setOpen(false); setQ(''); navigate({ to: to as any, params: params as any }) }
  const d = res.data
  const none = d && !d.contacts.length && !d.deals.length && !d.documents.length && !d.tickets.length
  return (
    <div ref={box} className="relative w-[260px]">
      <Icon name="search" size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[#8F9998]" />
      <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)}
        onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false) }}
        placeholder={t('top.search')} aria-label="Search" maxLength={100}
        className="w-full rounded-[8px] border border-[#D0D7D6] py-[7px] pl-8 pr-3 text-[14px] focus:border-[#0B6E69] focus:outline-none" />
      {open && dq.length >= 2 && (
        <div className="absolute left-0 top-full z-40 mt-1 w-[380px] rounded-[10px] border border-line bg-white py-1 shadow-lg">
          {res.isLoading && <div className="px-3 py-2 text-[13px] text-muted">Searching…</div>}
          {none && <div className="px-3 py-2 text-[13px] text-muted">Nothing found for “{dq}”.</div>}
          {d?.contacts.map((c) => <Hit key={c.id} label={c.name} sub={`${c.type ?? 'contact'} · ${c.phone ?? ''}`} onClick={() => go('/contacts/$id', { id: c.id })} />)}
          {d?.deals.map((c) => <Hit key={c.id} label={c.title} sub="Deal" onClick={() => go('/pipeline')} />)}
          {d?.documents.map((c) => <Hit key={c.id} label={c.number ?? 'Document'} sub={`${c.kind ?? ''} · ${c.contact_name ?? ''}`} onClick={() => go('/documents/$id', { id: c.id })} />)}
          {d?.tickets.map((c) => <Hit key={c.id} label={c.subject} sub="Ticket" onClick={() => go('/tickets/$id', { id: c.id })} />)}
        </div>
      )}
    </div>
  )
}
function Hit({ label, sub, onClick }: { label: string; sub: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="block w-full px-3 py-1.5 text-left hover:bg-ground">
      <div className="text-[14px] font-semibold">{label}</div>
      <div className="text-[12px] capitalize text-muted">{sub}</div>
    </button>
  )
}

interface Notif { id: string; title: string; body?: string; link?: string; read_at: string | null; created_at: string }
function Notifications() {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const qc = useQueryClient()
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['notifications'], queryFn: () => api.get<Notif[]>('/notifications'), refetchInterval: 60_000 })
  const read = useMutation({ mutationFn: () => api.post('/notifications/read', {}), onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications'] }) })
  const unread = (q.data ?? []).filter((n) => !n.read_at).length
  return (
    <div className="relative">
      <button type="button" aria-label={`${t('top.notifications')}${unread ? ` (${unread} new)` : ''}`} onClick={() => setOpen((v) => !v)} className="relative rounded-[8px] p-2 text-[#4C5C59] hover:bg-ground">
        <Icon name="bell" size={18} />
        {unread > 0 && <span className="absolute right-1 top-1 min-w-[16px] rounded-full bg-[#C62828] px-1 text-center text-[10px] font-bold leading-4 text-white">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-1 w-[340px] rounded-[10px] border border-line bg-white shadow-lg">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-[14px] font-semibold">{t('top.notifications')}</span>
            {unread > 0 && <button type="button" className="text-[12px] font-semibold text-[#0B6E69]" onClick={() => read.mutate()}>Mark all read</button>}
          </div>
          <div className="max-h-[360px] overflow-y-auto">
            {!q.data?.length && <div className="px-3 py-4 text-center text-[13px] text-muted">{t('top.nonew')}</div>}
            {q.data?.map((n) => {
              const to = safeInternalPath(n.link)
              return (
                <button key={n.id} type="button" disabled={!to} onClick={() => { if (to) { setOpen(false); navigate({ to: to as any }) } }}
                  className={cx('block w-full border-b border-line px-3 py-2 text-left last:border-0 hover:bg-ground', !n.read_at && 'bg-[#F3F8F7]')}>
                  <div className="text-[13px] font-semibold">{n.title}</div>
                  {n.body && <div className="text-[12px] text-muted">{n.body}</div>}
                  <div className="text-[11px] text-[#8F9998]">{relTime(n.created_at)}</div>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function ImpersonationBanner({ name, reason }: { name: string; reason: string }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  return (
    <div role="status" className="no-print flex items-center justify-center gap-3 bg-[#C0266D] px-4 py-2 text-[13px] text-white">
      <Icon name="shield" size={15} />
      <span>You are viewing <b>{name}</b> as support. Reason: {reason}. Every action is logged.</span>
      <button type="button" className="rounded-[6px] bg-white px-3 py-0.5 font-semibold text-[#9B1C57]"
        onClick={async () => {
          // Leave the business pages first (they would otherwise send a super-admin to /admin), then end support.
          const id = auth.impersonation()?.tenantId
          await navigate({ to: id ? '/admin/businesses/$id' : '/admin', params: id ? { id } as any : undefined })
          await exitSupport(qc)
        }}>Exit</button>
    </div>
  )
}

/** Desktop app strip: offline state, pending changes and "Sync now". */
function DesktopStrip() {
  const { t } = useI18n()
  const s = useSyncExternalStore(desktopStatus.subscribe, desktopStatus.get, desktopStatus.get)
  const qc = useQueryClient()
  const sync = useMutation({
    mutationFn: async () => {
      const tok = auth.businessToken()
      if (!tok) throw new Error('Sign in again to sync')
      return desktop.syncNow(API_BASE, tok)
    },
    onSuccess: (r) => {
      // The server ended the session: the app is on its way to the sign-in screen (queued changes are kept).
      if (r.session_ended) return
      toast(`Synced: ${r.pushed} sent, ${r.pulled} received${r.errors.length ? `, ${r.errors.length} failed` : ''}`, r.errors.length ? 'bad' : 'ok'); qc.invalidateQueries() },
    onError: toastError,
  })
  return (
    <div className="no-print flex items-center justify-between bg-[#0D1615] px-4 py-1.5 text-[12px] text-[#96A9A5]">
      <span>DukaanDesk · Desktop app</span>
      <span className="flex items-center gap-3">
        {!s.online ? <span className="text-[#FBBF4D]">{t('sync.offline')}</span> : <span>{t('sync.synced')}{s.last_sync ? ` ${relTime(s.last_sync)}` : ''} · works offline</span>}
        {s.pending > 0 && <span className="rounded-full bg-[#F5A524] px-2 font-semibold text-[#121C1B]">{t('sync.pending', { n: s.pending })}</span>}
        <button type="button" disabled={sync.isPending} onClick={() => sync.mutate()} className="rounded-[6px] border border-[#2B3F3C] px-2 py-0.5 font-semibold text-white hover:bg-[#16302D]">
          {sync.isPending ? 'Syncing…' : t('action.sync', undefined, 'Sync now')}
        </button>
      </span>
    </div>
  )
}

const MeContext = createContext<Me | null>(null)
/** The signed-in business context, for pages inside the app shell. */
export function useCurrentMe(): Me {
  const v = useContext(MeContext)
  if (!v) throw new Error('useCurrentMe outside the app shell')
  return v
}
export const MeProvider = MeContext.Provider
