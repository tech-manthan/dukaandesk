import { describe, expect, it } from 'vitest'
import { blockedBy, can, itemVisible, routeFlags, visibleNav } from '~/lib/flags'
import { safeInternalPath } from '~/components/AppShell'

const all = (on: boolean) => Object.fromEntries(['contacts', 'pipeline', 'followups', 'whatsapp', 'invoicing', 'payments', 'khata', 'cashbook', 'field_visits', 'calls', 'appointments', 'campaigns', 'loyalty', 'automations', 'tickets', 'renewals', 'catalogue', 'staff', 'integrations', 'ai_assistant'].map((k) => [k, on]))

describe('nav from flags', () => {
  it('hides modules that are off', () => {
    const nav = visibleNav({ ...all(true), khata: false }, { settings: true }, 'owner')
    const paths = nav.flatMap((g) => g.items.map((i) => i.to))
    expect(paths).toContain('/contacts')
    expect(paths).not.toContain('/khata')
    expect(paths).toContain('/settings')
  })
  it('drops empty groups', () => {
    const nav = visibleNav({ contacts: true }, {}, 'staff')
    expect(nav.map((g) => g.key)).toEqual(['group.sell'])
  })
  it('field team shows if visits or calls is on', () => {
    const item = { to: '/field', key: 'x', icon: 'field' as const, anyFlag: ['field_visits', 'calls'] }
    expect(itemVisible(item, { calls: true })).toBe(true)
    expect(itemVisible(item, {})).toBe(false)
  })
  it('settings needs the settings permission', () => {
    const paths = (perms: Record<string, boolean>, role: string) => visibleNav(all(true), perms, role).flatMap((g) => g.items.map((i) => i.to))
    expect(paths({ settings: false }, 'sales')).not.toContain('/settings')
    expect(paths({ settings: true }, 'sales')).toContain('/settings')
  })
})

describe('permissions', () => {
  it('uses the effective map from /me, then the role', () => {
    expect(can({ delete: false }, 'owner', 'delete')).toBe(false) // per-user override wins
    expect(can({ delete: true }, 'sales', 'delete')).toBe(true)
    expect(can({}, 'owner', 'export')).toBe(true)
    expect(can(undefined, 'sales', 'export')).toBe(false)
  })
})

describe('route gating', () => {
  it('finds the flag a path needs, longest prefix first', () => {
    expect(routeFlags('/contacts/123')).toEqual(['contacts'])
    expect(routeFlags('/documents/new')).toEqual(['invoicing'])
    expect(routeFlags('/dashboard')).toEqual([])
    expect(routeFlags('/contactsX')).toEqual([])
  })
  it('blocks a page whose module is off', () => {
    expect(blockedBy('/khata', { khata: false })).toBe('khata')
    expect(blockedBy('/khata', { khata: true })).toBeUndefined()
    expect(blockedBy('/field', {})).toBe('field_visits')
    expect(blockedBy('/field', { calls: true })).toBeUndefined()
    expect(blockedBy('/assistant', {})).toBe('ai_assistant')
  })
  it('only follows internal links from notifications', () => {
    expect(safeInternalPath('/payments')).toBe('/payments')
    expect(safeInternalPath('//evil.com')).toBeNull()
    expect(safeInternalPath('https://evil.com')).toBeNull()
    expect(safeInternalPath('javascript:alert(1)')).toBeNull()
    expect(safeInternalPath('/x"><img')).toBeNull()
    expect(safeInternalPath(5)).toBeNull()
  })
})
