// Which modules show for a business. /api/me returns the effective flag map; the API still
// enforces flags (403 feature_off) and permissions, this only hides what the user can't use.
import type { IconName } from '~/components/icons'

export type Flags = Record<string, boolean>
export type Permissions = Partial<Record<'delete' | 'export' | 'reports' | 'settings' | 'staff' | 'view_all', boolean>>

export interface NavItem {
  to: string
  key: string          // i18n key
  icon: IconName
  /** Every flag listed must be on. An array of arrays would be over-engineering; "any" covers field team (visits or calls). */
  flags?: string[]
  anyFlag?: string[]
  perm?: keyof Permissions
}
export interface NavGroup { key: string; items: NavItem[] }

export const NAV: NavGroup[] = [
  { key: 'group.sell', items: [
    { to: '/dashboard', key: 'nav.dashboard', icon: 'dashboard' },
    { to: '/contacts', key: 'nav.contacts', icon: 'contacts', flags: ['contacts'] },
    { to: '/pipeline', key: 'nav.pipeline', icon: 'pipeline', flags: ['pipeline'] },
    { to: '/followups', key: 'nav.followups', icon: 'followups', flags: ['followups'] },
    { to: '/inbox', key: 'nav.inbox', icon: 'whatsapp', flags: ['whatsapp'] },
    { to: '/field', key: 'nav.field', icon: 'field', anyFlag: ['field_visits', 'calls'] },
    { to: '/appointments', key: 'nav.appointments', icon: 'calendar', flags: ['appointments'] },
  ] },
  { key: 'group.money', items: [
    { to: '/documents', key: 'nav.invoices', icon: 'invoice', flags: ['invoicing'] },
    { to: '/payments', key: 'nav.payments', icon: 'rupee', flags: ['payments'] },
    { to: '/khata', key: 'nav.khata', icon: 'khata', flags: ['khata'] },
    { to: '/cashbook', key: 'nav.cashbook', icon: 'cash', flags: ['cashbook'] },
  ] },
  { key: 'group.grow', items: [
    { to: '/campaigns', key: 'nav.campaigns', icon: 'campaigns', flags: ['campaigns'] },
    { to: '/loyalty', key: 'nav.loyalty', icon: 'gift', flags: ['loyalty'] },
    { to: '/automations', key: 'nav.automations', icon: 'bolt', flags: ['automations'] },
  ] },
  { key: 'group.service', items: [
    { to: '/tickets', key: 'nav.tickets', icon: 'ticket', flags: ['tickets'] },
    { to: '/renewals', key: 'nav.renewals', icon: 'renew', flags: ['renewals'] },
  ] },
  { key: 'group.business', items: [
    { to: '/catalogue', key: 'nav.products', icon: 'box', flags: ['catalogue'] },
    { to: '/staff', key: 'nav.staff', icon: 'staff', flags: ['staff'] },
    { to: '/integrations', key: 'nav.integrations', icon: 'plug', flags: ['integrations'] },
    { to: '/settings', key: 'nav.settings', icon: 'settings', perm: 'settings' },
  ] },
]

/** Uses the effective permissions /api/me returns (role table plus per-user overrides).
 *  Only when the map lacks the key do we fall back to the role: owners and admins can do everything. */
export function can(perms: Permissions | undefined, role: string | undefined, p: keyof Permissions): boolean {
  if (perms && p in perms) return !!perms[p]
  return role === 'owner' || role === 'admin'
}

export const isOn = (flags: Flags | undefined, key: string) => !!flags?.[key]
export const allOn = (flags: Flags | undefined, keys: string[] = []) => keys.every((k) => isOn(flags, k))

export function itemVisible(item: NavItem, flags: Flags | undefined, perms?: Permissions, role?: string): boolean {
  if (item.flags && !allOn(flags, item.flags)) return false
  if (item.anyFlag && !item.anyFlag.some((k) => isOn(flags, k))) return false
  if (item.perm && !can(perms, role, item.perm)) return false
  return true
}

export function visibleNav(flags: Flags | undefined, perms?: Permissions, role?: string): NavGroup[] {
  return NAV.map((g) => ({ ...g, items: g.items.filter((i) => itemVisible(i, flags, perms, role)) })).filter((g) => g.items.length > 0)
}

/** Flags a route needs, by path prefix. Longest prefix wins. */
const ROUTE_FLAGS: Array<[string, string[]]> = [
  ['/contacts', ['contacts']], ['/pipeline', ['pipeline']], ['/followups', ['followups']], ['/inbox', ['whatsapp']],
  ['/appointments', ['appointments']], ['/documents', ['invoicing']], ['/payments', ['payments']], ['/khata', ['khata']],
  ['/cashbook', ['cashbook']], ['/campaigns', ['campaigns']], ['/loyalty', ['loyalty']], ['/automations', ['automations']],
  ['/tickets', ['tickets']], ['/renewals', ['renewals']], ['/catalogue', ['catalogue']], ['/staff', ['staff']],
  ['/integrations', ['integrations']], ['/assistant', ['ai_assistant']],
]
export function routeFlags(pathname: string): string[] {
  let best: [string, string[]] | undefined
  for (const r of ROUTE_FLAGS) if ((pathname === r[0] || pathname.startsWith(r[0] + '/')) && (!best || r[0].length > best[0].length)) best = r
  if (pathname === '/field' || pathname.startsWith('/field/')) return []
  return best ? best[1] : []
}
/** The first flag that's off for this path, or undefined when the page may show. */
export function blockedBy(pathname: string, flags: Flags | undefined): string | undefined {
  if (pathname === '/field' && !isOn(flags, 'field_visits') && !isOn(flags, 'calls')) return 'field_visits'
  return routeFlags(pathname).find((k) => !isOn(flags, k))
}
