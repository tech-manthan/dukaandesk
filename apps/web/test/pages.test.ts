import { describe, expect, it } from 'vitest'
import { rowAmount, rowsToItems } from '~/routes/_app.documents.new'
import { nextStatuses } from '~/routes/_app.documents.$id'
import { moveInBoard } from '~/routes/_app.pipeline'
import { bucketTasks } from '~/routes/_app.followups'
import { previewBody } from '~/routes/_app.campaigns'
import { validateRule } from '~/routes/_app.automations'
import { validateCustomFields, keyFromLabel } from '~/routes/_app.settings'
import { embedSnippet } from '~/routes/_app.integrations'
import { weekStart } from '~/routes/_app.appointments'
import { cashTotals } from '~/routes/_app.cashbook'
import { couponText } from '~/routes/_app.loyalty'
import { portalDue } from '~/routes/portal.$token'
import { flagReason } from '~/routes/admin.businesses.$id'
import { validRollout } from '~/routes/admin.flags'
import { validateLead } from '~/components/LeadForm'
import { brandColour } from '~/components/PublicLayout'
import { tokenClaims, isExpired } from '~/lib/session'

const row = (o: Partial<Record<string, string>>) => ({ name: 'Fan', hsn: '8414', qty: '2', unit: 'pcs', rate: '1,500', discount: '', gst: '18', ...o })

describe('invoice editor', () => {
  it('turns rows into line items in paise and skips blank rows', () => {
    const r = rowsToItems([row({}), row({ name: '', rate: '', hsn: '' })])
    expect(r.errors).toEqual({})
    expect(r.items).toEqual([{ name: 'Fan', hsn: '8414', qty: 2, unit: 'pcs', ratePaise: 150000, discountPct: undefined, gstRate: 18, productId: undefined }])
  })
  it('validates each row', () => {
    const r = rowsToItems([row({ qty: '0' }), row({ rate: 'abc' }), row({ discount: '120' }), row({ gst: '7' }), row({ hsn: '12' }), row({ name: '', rate: '5' })])
    expect(Object.keys(r.errors)).toEqual(['0', '1', '2', '3', '4', '5'])
    expect(r.items).toEqual([])
  })
  it('row amount applies the discount', () => { expect(rowAmount({ qty: '2', rate: '1000', discount: '10' })).toBe(180000) })
  it('status steps', () => {
    expect(nextStatuses('quote', 'sent')).toEqual(['accepted', 'rejected'])
    expect(nextStatuses('invoice', 'paid')).toEqual([])
  })
})

describe('pipeline and follow-ups', () => {
  it('moves a deal in the cached board', () => {
    const b = { pipeline_id: 'p', stages: [], deals: [{ id: 'd1', stage: 'enquiry' }, { id: 'd2', stage: 'demo' }] } as any
    expect(moveInBoard(b, 'd1', 'won').deals.map((d: any) => d.stage)).toEqual(['won', 'demo'])
    expect(b.deals[0].stage).toBe('enquiry')
  })
  it('buckets tasks by the India date', () => {
    const now = new Date('2026-12-19T03:00:00Z') // 8:30 AM IST
    const r = bucketTasks([
      { id: 1, due_at: '2026-12-18T17:00:00Z', status: 'open' }, // 10:30 PM IST on the 18th: overdue
      { id: 2, due_at: '2026-12-18T19:00:00Z', status: 'open' }, // 0:30 AM IST on the 19th: today
      { id: 3, due_at: '2026-12-20T05:00:00Z', status: 'open' },
      { id: 4, due_at: '2026-12-01T05:00:00Z', status: 'done' },
    ], now)
    expect([r.overdue, r.today, r.upcoming].map((l) => l.map((t) => t.id))).toEqual([[1], [2], [3]])
  })
})

describe('growth and settings helpers', () => {
  it('campaign preview fills names as text', () => {
    expect(previewBody('Namaste {{name}} ji – {{ business }}', { name: '<b>Suresh</b>', business: 'Gupta' })).toBe('Namaste <b>Suresh</b> ji – Gupta')
  })
  it('automation rules need a trigger, actions and their params', () => {
    expect(validateRule({ name: '', trigger: '', conditions: [{ field: '', op: 'eq', value: 1 }], actions: [] })).toHaveLength(4)
    expect(validateRule({ name: 'x', trigger: 'deal.won', conditions: [], actions: [{ type: 'create_task', params: { title: 'Call', in_days: '' } }] })).toEqual(['Action 1: due in days is needed'])
    expect(validateRule({ name: 'x', trigger: 'deal.won', conditions: [], actions: [{ type: 'add_tag', params: { tag: 'VIP' } }] })).toEqual([])
  })
  it('custom fields need unique safe keys', () => {
    expect(validateCustomFields([{ key: 'a', label: 'A', type: 'text' }, { key: 'a', label: 'B', type: 'text' }])).toMatch(/Two fields/)
    expect(validateCustomFields([{ key: 'Bad Key', label: 'A', type: 'text' }])).toMatch(/key/)
    expect(validateCustomFields([{ key: 'size', label: 'Size', type: 'select', options: [] }])).toMatch(/option/)
    expect(validateCustomFields([{ key: 'size', label: 'Size', type: 'select', options: ['S'] }])).toBeNull()
    expect(keyFromLabel('Budget (₹)')).toBe('budget')
    expect(keyFromLabel('2nd phone')).toBe('f_2nd_phone')
  })
  it('embed code encodes the form key', () => {
    expect(embedSnippet('https://app.in', 'a"b')).toContain('/f/a%22b/embed')
  })
  it('weeks start on Monday', () => {
    expect(weekStart('2026-12-19')).toBe('2026-12-14')
    expect(weekStart('2026-12-20')).toBe('2026-12-14')
    expect(weekStart('2026-12-14')).toBe('2026-12-14')
  })
  it('cash book totals', () => { expect(cashTotals([{ direction: 'in', amount_paise: 500 }, { direction: 'out', amount_paise: 200 }])).toEqual({ in: 500, out: 200, net: 300 }) })
  it('coupon text: flat values are paise', () => {
    expect(couponText({ kind: 'flat', value: 150000, min_order_paise: null })).toBe('₹1,500 off')
    expect(couponText({ kind: 'percent', value: 10, min_order_paise: 1000000 })).toBe('10% off on bills above ₹10,000')
  })
})

describe('public pages and admin', () => {
  it('portal dues ignore quotes and cancelled invoices', () => {
    expect(portalDue([{ kind: 'invoice', status: 'issued', total_paise: 1000, paid_paise: 400 }, { kind: 'quote', status: 'sent', total_paise: 9000, paid_paise: 0 }, { kind: 'invoice', status: 'cancelled', total_paise: 5000, paid_paise: 0 }])).toBe(600)
  })
  it('lead form validation', () => {
    const f = [{ key: 'name', label: 'Name', required: true }, { key: 'phone', label: 'Phone', required: true }]
    expect(validateLead(f, { name: 'A', phone: '98260 12345' })).toEqual({})
    expect(Object.keys(validateLead(f, { name: '', phone: '123' }))).toEqual(['name', 'phone'])
  })
  it('brand colour only accepts #rrggbb (it goes in a style attribute)', () => {
    expect(brandColour({ name: 'x', branding: { color: '#AABBCC' } })).toBe('#AABBCC')
    expect(brandColour({ name: 'x', branding: { color: 'red;background:url(//evil)' } })).toBe('#0B6E69')
  })
  it('explains where a flag comes from', () => {
    const base = { on: true, global_enabled: true, in_rollout: true, rollout_percent: 100 }
    expect(flagReason({ ...base, source: 'plan' })).toBe('In their plan')
    expect(flagReason({ ...base, source: 'override_off', on: false })).toBe('Forced off for this business')
    expect(flagReason({ ...base, source: 'plan', global_enabled: false })).toMatch(/everyone/)
    expect(flagReason({ ...base, source: 'plan', in_rollout: false, rollout_percent: 20 })).toMatch(/20%/)
  })
  it('rollout is 0 to 100', () => {
    expect(validRollout('50')).toBe(true)
    expect(validRollout('101')).toBe(false)
    expect(validRollout('5.5')).toBe(false)
  })
  it('reads token claims without trusting them for access', () => {
    const tok = (o: object) => `x.${btoa(JSON.stringify(o)).replace(/=+$/, '')}.y`
    expect(tokenClaims(tok({ role: 'superadmin', exp: 10 }))).toEqual({ role: 'superadmin', exp: 10, tid: undefined })
    expect(tokenClaims('garbage')).toEqual({})
    expect(isExpired(tok({ exp: 10 }), 20_000)).toBe(true)
  })
})
