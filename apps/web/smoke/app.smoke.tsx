import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { routeTree } from '~/routeTree.spa.gen'
import { NotFound } from '~/routes/__root'
import { auth } from '~/lib/auth'
import { API_BASE } from '~/lib/config'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false
const errors: string[] = []
const origError = console.error
console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); origError(...a) }
window.scrollTo = () => undefined
// Every API answer of 400 or more made by the app during a test (the helper `call` uses realFetch).
const realFetch = globalThis.fetch
let failed: string[] = []
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const r = await realFetch(input, init)
  if (r.status >= 400) failed.push(`${init?.method ?? 'GET'} ${String(input).replace(API_BASE, '')} -> ${r.status}`)
  return r
}) as typeof fetch
;(window as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<T> {
  const r = await realFetch(`${API_BASE}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${await r.text()}`)
  return r.json() as Promise<T>
}
const login = async (email: string, password: string) => (await call<{ token: string }>('POST', '/auth/login', undefined, { email, password })).token

let owner = '', sales = '', admin = ''
const ids: Record<string, string> = {}
beforeAll(async () => {
  owner = await login('owner@gupta.demo', 'demo12345')
  sales = await login('rahul@gupta.demo', 'demo12345')
  admin = await login('admin@dukaandesk.local', 'admin12345')
  const contacts = await call<{ items: Array<{ id: string; portal_token: string | null }> }>('GET', '/contacts?limit=5', owner)
  ids.contact = contacts.items[0]!.id
  const docs = await call<{ items: Array<{ id: string; kind: string; status: string; contact_id: string }> }>('GET', '/documents?kind=invoice', owner)
  const doc = docs.items.find((d) => d.status !== 'draft') ?? docs.items[0]!
  ids.doc = doc.id
  let c = await call<{ portal_token: string | null }>('GET', `/contacts/${doc.contact_id}`, owner)
  if (!c.portal_token) { await call('POST', `/documents/${doc.id}/send`, owner, {}); c = await call('GET', `/contacts/${doc.contact_id}`, owner) }
  ids.portal = c.portal_token!
  ids.ticket = (await call<{ items: Array<{ id: string }> }>('GET', '/tickets', owner)).items[0]!.id
  ids.tenant = (await call<Array<{ id: string }>>('GET', '/admin/tenants', admin))[0]!.id
  ids.form = (await call<{ items: Array<{ public_key: string }> }>('GET', '/web-forms', owner)).items[0]!.public_key
})

let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; failed = [] })

async function open(path: string, token: string | null, opts: { admin?: string; impersonate?: string } = {}) {
  failed = []
  sessionStorage.clear(); localStorage.clear()
  await auth.clear()
  if (token) await auth.setSession(token, false)
  if (opts.impersonate) auth.startImpersonation({ token: opts.impersonate, tenantId: ids.tenant!, tenantName: 'Gupta Electronics', reason: 'smoke test', startedAt: new Date().toISOString() })
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }), defaultNotFoundComponent: NotFound })
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  act(() => root!.render(<RouterProvider router={router} />))
  return router
}
async function waitText(text: string | RegExp, ms = 12_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const body = document.body.textContent ?? ''
    if (typeof text === 'string' ? body.includes(text) : text.test(body)) return body
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`"${text}" never showed. Page text: ${(document.body.textContent ?? '').slice(0, 600)}`)
}
/** Waits for the page's data to settle and checks no error panel showed. */
async function settled(allow: RegExp[] = []) {
  await new Promise((r) => setTimeout(r, 1500))
  const body = document.body.textContent ?? ''
  expect(body).not.toMatch(/Something went wrong|Can't reach DukaanDesk|Request failed|is switched off/)
  expect([...document.querySelectorAll('[role=alert]')].map((e) => e.textContent + ' @ ' + (e.closest('label,div')?.parentElement?.textContent ?? '').slice(0, 120))).toEqual([])
  expect(failed.filter((f) => !allow.some((a) => a.test(f)))).toEqual([])
  return body
}

const OWNER_PAGES: Array<[string, string | RegExp]> = [
  ['/dashboard', /Good (morning|afternoon|evening)|Namaste/], ['/contacts', 'Contacts'], ['/pipeline', 'Leads pipeline'], ['/followups', 'Follow-ups and reminders'],
  ['/inbox', 'WhatsApp inbox'], ['/documents', 'Quotes & invoices'], ['/documents/new', 'New GST invoice'], ['/payments', 'Payments and dues'],
  ['/catalogue', 'Products and stock'], ['/staff', 'Staff and roles'], ['/field', 'Field team and calls'], ['/campaigns', 'Campaigns'],
  ['/tickets', 'Support tickets'], ['/renewals', 'AMC and renewals'], ['/cashbook', 'Daily cash book'], ['/khata', 'Khata ledger'],
  ['/loyalty', 'Loyalty and referrals'], ['/automations', 'Automations'], ['/settings', 'Business profile'], ['/settings?tab=modules', 'Modules'],
  ['/settings?tab=data', 'Activity log'], ['/integrations', 'Website forms'], ['/appointments', 'Your booking page'], ['/assistant', 'Hot leads'],
]

describe('signed out', () => {
  it('login page', async () => { await open('/login', null); await waitText('Remember me'); await settled() })
  it('signup shows industries and plans from the API', async () => { await open('/signup', null); await waitText('Your business'); await settled() })
  it('business pages send you to login', async () => { const r = await open('/dashboard', null); await waitText('Remember me'); expect(r.state.location.pathname).toBe('/login') })
})

describe('owner', () => {
  for (const [path, text] of OWNER_PAGES) it(`loads ${path}`, async () => { await open(path, owner); await waitText(text); await waitText('Gupta Electronics'); await settled() })
  it('contact detail', async () => { await open(`/contacts/${ids.contact}`, owner); await waitText('Activity'); await settled() })
  it('invoice view renders the print HTML only inside a sandboxed iframe', async () => {
    await open(`/documents/${ids.doc}`, owner)
    await waitText(/Record payment|Payment link|Print/)
    const end = Date.now() + 8000
    let frame: HTMLIFrameElement | null = null
    while (Date.now() < end && !(frame = document.querySelector('iframe.doc-frame'))) await new Promise((r) => setTimeout(r, 100))
    expect(frame).not.toBeNull()
    expect(frame!.getAttribute('sandbox')).toBe('')
    expect(frame!.getAttribute('srcdoc')).toMatch(/<html|<table/i)
    expect(document.querySelectorAll('body > div table.items, body > div .wrap').length).toBe(0)
    await settled()
  })
  it('ticket detail', async () => { await open(`/tickets/${ids.ticket}`, owner); await waitText('Update ticket'); await settled() })
})

describe('sales person (fewer permissions)', () => {
  // API bug kept visible: /khata/balances lists customers the sales person can't open (404 on their ledger).
  const allow: Record<string, RegExp[]> = { '/khata': [/\/contacts\/[^/]+\/khata -> 404/] }
  for (const [path, text] of OWNER_PAGES.filter(([p]) => !p.startsWith('/settings') && p !== '/staff')) it(`loads ${path} without calls its role can't make`, async () => { await open(path, sales); await waitText(text); await settled(allow[path]) })
  it('does not see Settings in the menu', async () => {
    await open('/dashboard', sales); await waitText('Gupta Electronics'); await settled()
    expect([...document.querySelectorAll('nav[aria-label="Main menu"] a')].map((a) => a.textContent)).not.toContain('Settings')
  })
})

describe('public pages', () => {
  it('booking page', async () => { await open('/book/gupta-electronics', null); await waitText('Book a visit'); await waitText('1. Pick a service'); await settled() })
  it('customer portal', async () => { await open(`/portal/${ids.portal}`, null); await waitText(/Namaste, /); await settled() })
  it('bad portal link', async () => { await open('/portal/aaaaaaaaaaaaaaaaaaaaaaaa', null); await waitText('This link doesn’t work') })
  it('lead form and embed', async () => {
    await open(`/f/${ids.form}`, null); await waitText('Send'); await settled()
    act(() => root?.unmount()); host?.remove()
    await open(`/f/${ids.form}/embed`, null); await waitText('Send'); await settled()
  })
})

describe('super-admin', () => {
  for (const [path, text] of [['/admin', 'Businesses'], ['/admin/flags', 'Global switches'], ['/admin/plans', 'Plans and billing'], ['/admin/usage', 'Modules switched on'], ['/admin/audit', 'Audit log'], ['/admin/outbox', 'Outbox']] as const)
    it(`loads ${path}`, async () => { await open(path, admin); await waitText(text); await settled() })
  it('business detail with flag sources', async () => { await open(`/admin/businesses/${ids.tenant}`, admin); await waitText('Why it is on or off'); await waitText('In their plan'); await settled() })
  it('a super-admin opening /dashboard goes to /admin', async () => { const r = await open('/dashboard', admin); await waitText('Global switches'); expect(r.state.location.pathname).toBe('/admin') })
  it('impersonation shows the banner with Exit', async () => {
    const t = await call<{ token: string }>('POST', `/admin/tenants/${ids.tenant}/impersonate`, admin, { reason: 'smoke test of the support banner' })
    await open('/dashboard', admin, { impersonate: t.token })
    await waitText('Exit'); await waitText('Gupta Electronics'); await settled()
  })
})

function type(el: Element | null, value: string) {
  if (!el) throw new Error('field not found')
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
const click = (el: Element | null | undefined) => { if (!el) throw new Error('button not found'); act(() => (el as HTMLElement).click()) }
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)

describe('interactions', () => {
  it('signs in through the form and lands on the dashboard', async () => {
    const r = await open('/login', null)
    await waitText('Remember me')
    type(document.querySelector('input[type=email]'), 'owner@gupta.demo')
    type(document.querySelector('input[type=password]'), 'demo12345')
    click(document.querySelector('form button[type=submit]'))
    await waitText('Gupta Electronics')
    expect(r.state.location.pathname).toBe('/dashboard')
    expect(sessionStorage.getItem('dd.session')).toBeTruthy()
    expect(localStorage.getItem('dd.session')).toBeNull() // "remember me" not ticked
    await settled()
  })
  it('a wrong password shows the API message and stores nothing', async () => {
    await open('/login', null)
    await waitText('Remember me')
    type(document.querySelector('input[type=email]'), 'owner@gupta.demo')
    type(document.querySelector('input[type=password]'), 'wrong-password')
    click(document.querySelector('form button[type=submit]'))
    await new Promise((r) => setTimeout(r, 1500))
    expect(sessionStorage.getItem('dd.session')).toBeNull()
    expect(document.body.textContent).toContain('Remember me')
    expect(failed).toEqual(['POST /api/auth/login -> 401'])
    failed = []
  })
  it('invoice editor shows live GST totals from the preview API', async () => {
    await open(`/documents/new?contact=${ids.contact}`, owner)
    await waitText('New GST invoice')
    await new Promise((r) => setTimeout(r, 800))
    type(document.querySelector('input[aria-label="Item name"]'), 'Split AC 1.5 ton')
    type(document.querySelector('input[aria-label="Quantity"]'), '2')
    type(document.querySelector('input[aria-label="Rate"]'), '30000')
    await waitText('₹70,800') // 60,000 + 18% GST
    await waitText(/CGST|IGST/)
    await waitText('Checked by the server')
    await settled()
  })
  it('a module switched off shows the shared "module is off" panel', async () => {
    const t = await call<{ token: string }>('POST', `/admin/tenants/${ids.tenant}/impersonate`, admin, { reason: 'smoke test of the module-off panel' })
    await call('PUT', `/admin/tenants/${ids.tenant}/flags/khata`, admin, { enabled: false })
    try {
      await open('/khata', admin, { impersonate: t.token })
      await waitText('Open module switches')
      expect([...document.querySelectorAll('nav[aria-label="Main menu"] a')].map((a) => a.textContent)).not.toContain('Khata')
    } finally { await call('PUT', `/admin/tenants/${ids.tenant}/flags/khata`, admin, { enabled: null }) }
  })
})

describe('no React errors', () => {
  it('logged no console errors', () => {
    const bad = errors.filter((e) => !/act\(|not wrapped in act|Could not parse CSS|Not implemented: (navigation|HTMLCanvas|window.scrollTo)/.test(e))
    expect(bad).toEqual([])
  })
})
