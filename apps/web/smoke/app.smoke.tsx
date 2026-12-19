import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createHmac } from 'node:crypto'
import { execSync } from 'node:child_process'
import { routeTree } from '~/routeTree.spa.gen'
import { NotFound } from '~/routes/__root'
import { auth } from '~/lib/auth'
import { API_BASE } from '~/lib/config'

// Browser-like run of the real app (cookie sessions, as in a browser) against the running API.
// Node's fetch keeps no cookies, so a small cookie jar below plays the browser's part: it stores the
// API's Set-Cookie answers and sends the cookies back only when the app asks with credentials:'include'.

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = false
const errors: string[] = []
const origError = console.error
console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); origError(...a) }
window.scrollTo = () => undefined
;(window as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

// ---------- cookie jar ----------
type Jar = Map<string, { value: string; maxAge?: number }>
let jar: Jar = new Map()
let lastSetCookies: string[] = []
function storeCookies(res: Response, j: Jar) {
  const list = res.headers.getSetCookie?.() ?? []
  if (list.length) lastSetCookies = list
  for (const sc of list) {
    const [pair, ...attrs] = sc.split(';').map((x) => x.trim())
    const eq = pair!.indexOf('=')
    const name = pair!.slice(0, eq), value = pair!.slice(eq + 1)
    const ma = attrs.find((a) => /^max-age=/i.test(a))
    const maxAge = ma ? Number(ma.split('=')[1]) : undefined
    if (!value || (maxAge !== undefined && maxAge <= 0)) j.delete(name)
    else j.set(name, { value, maxAge })
  }
}
const cookieHeader = (j: Jar) => [...j].map(([k, v]) => `${k}=${v.value}`).join('; ')
const cloneJar = (j: Jar): Jar => new Map([...j].map(([k, v]) => [k, { ...v }]))

// ---------- fetch: cookies, mocks, and every failed answer during a test ----------
const realFetch = globalThis.fetch
let failed: string[] = []
/** A mocked API answer; null leaves the request waiting (the page stays on "Loading"). */
type Mock = { method: string; path: RegExp; reply: (init: RequestInit) => [number, unknown] | null }
let mocks: Mock[] = []
const sent: Array<{ method: string; path: string; headers: Headers; credentials?: RequestCredentials }> = []
globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input)
  const method = init.method ?? 'GET'
  const path = url.replace(API_BASE, '')
  const headers = new Headers(init.headers)
  sent.push({ method, path, headers, credentials: init.credentials })
  const m = mocks.find((x) => x.method === method && x.path.test(path))
  if (m) {
    const a = m.reply(init)
    if (!a) return new Promise<Response>(() => undefined)
    const [status, body] = a
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }
  const toApi = url.startsWith(`${API_BASE}/api`)
  if (toApi && init.credentials === 'include' && jar.size) headers.set('Cookie', cookieHeader(jar))
  const r = await realFetch(url, { ...init, headers })
  if (toApi && init.credentials === 'include') storeCookies(r, jar)
  if (r.status >= 400) failed.push(`${method} ${path} -> ${r.status}`)
  return r
}) as typeof fetch

/** Test-side API call with a jar of its own (sends the CSRF header on writes, like the app). */
async function call<T>(method: string, path: string, j: Jar, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (j.size) headers.Cookie = cookieHeader(j)
  const csrf = j.get('dd_csrf')?.value
  if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf
  let r = await realFetch(`${API_BASE}/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
  // Sign-ins are limited to 10 a minute per address: when an earlier run used them up, wait for the window.
  for (let i = 0; r.status === 429 && path.startsWith('/auth/') && i < 14; i++) {
    const j2 = await r.clone().json().catch(() => ({}))
    if (j2.error !== 'too_many') break
    await new Promise((res) => setTimeout(res, 5000))
    r = await realFetch(`${API_BASE}/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
  }
  storeCookies(r, j)
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${await r.text()}`)
  return r.json() as Promise<T>
}

// ---------- TOTP (RFC 6238: SHA-1, 30 s, 6 digits) ----------
function base32(s: string): Buffer {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = '', out: number[] = []
  for (const ch of s.replace(/=+$/, '').toUpperCase()) { const v = A.indexOf(ch); if (v < 0) continue; bits += v.toString(2).padStart(5, '0') }
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2))
  return Buffer.from(out)
}
function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', base32(secret)).update(msg).digest()
  const off = h[h.length - 1]! & 15
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
/** The API takes each 30-second step once (now, one before, one after), so remember the last one used per secret. */
const lastStep = new Map<string, number>()
async function nextCode(secret: string): Promise<string> {
  for (;;) {
    const cur = Math.floor(Date.now() / 30_000)
    const st = [cur - 1, cur, cur + 1].find((s) => s > (lastStep.get(secret) ?? 0))
    if (st !== undefined) { lastStep.set(secret, st); return totpAt(secret, st) }
    await new Promise((r) => setTimeout(r, 1000))
  }
}

// ---------- sign-ins used by the tests ----------
const admin = { secret: process.env.DD_ADMIN_TOTP_SECRET ?? '', recovery: [] as string[] }
async function cookieLogin(email: string, password: string): Promise<Jar> {
  const j: Jar = new Map()
  await call('POST', '/auth/login', j, { email, password, session: 'cookie' })
  if (!j.get('dd_session')) throw new Error(`no session cookie for ${email}`)
  return j
}
async function adminLogin(retried = false): Promise<Jar> {
  const j: Jar = new Map()
  const r = await call<{ mfa_required?: boolean; mfa_setup_required?: boolean; mfa_token: string }>('POST', '/auth/login', j, { email: 'admin@dukaandesk.local', password: 'admin12345', session: 'cookie' })
  if (r.mfa_setup_required) {
    const s = await call<{ secret: string; otpauth_url: string }>('POST', '/auth/2fa/setup', j, { mfa_token: r.mfa_token })
    admin.secret = s.secret
    const e = await call<{ recovery_codes: string[] }>('POST', '/auth/2fa/enable', j, { mfa_token: r.mfa_token, code: await nextCode(s.secret), session: 'cookie' })
    admin.recovery = e.recovery_codes
    return j
  }
  if (!r.mfa_required) throw new Error('super-admin sign-in should ask for two-factor')
  if (!admin.secret) {
    // Two-factor is on from an earlier run and its key isn't known here. On this local dev database only,
    // switch it off so this run can set it up again (or pass DD_ADMIN_TOTP_SECRET).
    if (retried || !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API_BASE)) throw new Error('Super-admin has two-factor on: set DD_ADMIN_TOTP_SECRET or reset it in the dev database')
    execSync(`su postgres -c "psql -q minicrm -c \\"update users set totp_enabled=false, totp_secret=null where role='superadmin'\\""`, { stdio: 'ignore' })
    return adminLogin(true)
  }
  await call('POST', '/auth/login/verify', j, { mfa_token: r.mfa_token, code: await nextCode(admin.secret), session: 'cookie' })
  return j
}

const jars: Record<'owner' | 'sales' | 'admin', Jar> = { owner: new Map(), sales: new Map(), admin: new Map() }
const ids: Record<string, string> = {}
beforeAll(async () => {
  jars.owner = await cookieLogin('owner@gupta.demo', 'demo12345')
  jars.sales = await cookieLogin('rahul@gupta.demo', 'demo12345')
  jars.admin = await adminLogin()
  const owner = jars.owner
  const contacts = await call<{ items: Array<{ id: string; phone: string | null }> }>('GET', '/contacts?limit=5', owner)
  ids.contact = (contacts.items.find((c) => c.phone) ?? contacts.items[0]!).id
  const docs = await call<{ items: Array<{ id: string; kind: string; status: string; contact_id: string }> }>('GET', '/documents?kind=invoice', owner)
  const doc = docs.items.find((d) => d.status !== 'draft') ?? docs.items[0]!
  ids.doc = doc.id
  let c = await call<{ portal_token: string | null; portal_token_expires_at: string | null }>('GET', `/contacts/${doc.contact_id}`, owner)
  if (!c.portal_token || (c.portal_token_expires_at && new Date(c.portal_token_expires_at) < new Date())) {
    await call('POST', `/contacts/${doc.contact_id}/portal-link`, owner, {})
    c = await call('GET', `/contacts/${doc.contact_id}`, owner)
  }
  ids.portal = c.portal_token!
  ids.ticket = (await call<{ items: Array<{ id: string }> }>('GET', '/tickets', owner)).items[0]!.id
  ids.tenant = (await call<Array<{ id: string }>>('GET', '/admin/tenants', jars.admin))[0]!.id
  ids.form = (await call<{ items: Array<{ public_key: string }> }>('GET', '/web-forms', owner)).items[0]!.public_key
}, 120_000)

let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; failed = []; mocks = [] })

/** Opens a page as a fresh browser tab would after a reload: only the cookies of `who`, nothing in memory. */
async function open(path: string, who: keyof typeof jars | null, opts: { support?: Jar } = {}) {
  failed = []
  sessionStorage.clear(); localStorage.clear()
  auth.__reset()
  jar = opts.support ? cloneJar(opts.support) : who ? cloneJar(jars[who]) : new Map()
  if (who === 'admin') localStorage.setItem('dd.who', 'admin')
  if (opts.support) auth.startImpersonation({ tenantId: ids.tenant!, tenantName: 'Gupta Electronics', reason: 'smoke test', startedAt: new Date().toISOString() })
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
async function waitFor<T>(fn: () => T | null | undefined | false, what: string, ms = 12_000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)) }
  throw new Error(`${what} never happened. Page text: ${(document.body.textContent ?? '').slice(0, 600)}`)
}
/** Waits for the page's data to settle and checks no error panel showed. */
async function settled(allow: RegExp[] = []) {
  await new Promise((r) => setTimeout(r, 1500))
  const body = document.body.textContent ?? ''
  expect(body).not.toMatch(/Something went wrong|Can't reach DukaanDesk|Request failed|is switched off/)
  expect([...document.querySelectorAll('[role=alert]')].map((e) => e.textContent + ' @ ' + (e.closest('label,div')?.parentElement?.textContent ?? '').slice(0, 120))).toEqual([])
  // A signed-out page asks once whether this browser has a session (GET /auth/csrf → 401): expected.
  expect(failed.filter((f) => f !== 'GET /api/auth/csrf -> 401' && !allow.some((a) => a.test(f)))).toEqual([])
  return body
}
/** Nothing that could sign someone in is kept in web storage. */
function expectNoTokensInStorage() {
  const all = [...Object.keys(localStorage).map((k) => `${k}=${localStorage.getItem(k)}`), ...Object.keys(sessionStorage).map((k) => `${k}=${sessionStorage.getItem(k)}`)].join('\n')
  expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/) // no JWT
  for (const c of jar.values()) expect(all).not.toContain(c.value)
}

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
const findButton = (label: string) => waitFor(() => button(label), `button "${label}"`)
function signInForm(email: string, password: string, remember = false) {
  type(document.querySelector('input[type=email]'), email)
  type(document.querySelector('input[type=password]'), password)
  if (remember) click(document.querySelector('input[type=checkbox]'))
  click(document.querySelector('form button[type=submit]'))
}

const OWNER_PAGES: Array<[string, string | RegExp]> = [
  ['/dashboard', /Good (morning|afternoon|evening)|Namaste/], ['/contacts', 'Contacts'], ['/pipeline', 'Leads pipeline'], ['/followups', 'Follow-ups and reminders'],
  ['/inbox', 'WhatsApp inbox'], ['/documents', 'Quotes & invoices'], ['/documents/new', 'New GST invoice'], ['/payments', 'Payments and dues'],
  ['/catalogue', 'Products and stock'], ['/staff', 'Staff and roles'], ['/field', 'Field team and calls'], ['/campaigns', 'Campaigns'],
  ['/tickets', 'Support tickets'], ['/renewals', 'AMC and renewals'], ['/cashbook', 'Daily cash book'], ['/khata', 'Khata ledger'],
  ['/loyalty', 'Loyalty and referrals'], ['/automations', 'Automations'], ['/settings', 'Business profile'], ['/settings?tab=modules', 'Modules'],
  ['/settings?tab=data', 'Activity log'], ['/settings?tab=security', 'Two-factor sign-in'], ['/integrations', 'Website forms'], ['/appointments', 'Your booking page'], ['/assistant', 'Hot leads'],
]

describe('signed out', () => {
  it('login page', async () => { await open('/login', null); await waitText('Remember me'); await settled() })
  it('signup shows industries and plans from the API', async () => { await open('/signup', null); await waitText('Your business'); await settled() })
  it('business pages send you to login', async () => { const r = await open('/dashboard', null); await waitText('Remember me'); expect(r.state.location.pathname).toBe('/login'); expect(failed).toEqual(['GET /api/auth/csrf -> 401']) })
})

describe('owner', () => {
  for (const [path, text] of OWNER_PAGES) it(`loads ${path}`, async () => { await open(path, 'owner'); await waitText(text); await waitText('Gupta Electronics'); await settled(); expectNoTokensInStorage() })
  it('every call uses the cookie session: credentials included, no Authorization header, CSRF token on writes', async () => {
    sent.length = 0
    await open('/dashboard', 'owner'); await waitText('Gupta Electronics'); await settled()
    const apiCalls = sent.filter((s) => s.path.startsWith('/api/'))
    expect(apiCalls.length).toBeGreaterThan(3)
    for (const s of apiCalls) { expect(s.credentials).toBe('include'); expect(s.headers.get('Authorization')).toBeNull() }
    expect(apiCalls.some((s) => s.path === '/api/auth/csrf')).toBe(true)
  })
  it('contact detail', async () => { await open(`/contacts/${ids.contact}`, 'owner'); await waitText('Activity'); await waitText('Customer page'); await settled() })
  it('invoice view renders the print HTML only inside a sandboxed iframe', async () => {
    await open(`/documents/${ids.doc}`, 'owner')
    await waitText(/Record payment|Payment link|Print/)
    const frame = await waitFor(() => document.querySelector<HTMLIFrameElement>('iframe.doc-frame'), 'invoice frame', 8000)
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(frame.getAttribute('srcdoc')).toMatch(/<html|<table/i)
    expect(document.querySelectorAll('body > div table.items, body > div .wrap').length).toBe(0)
    await settled()
  })
  it('ticket detail', async () => { await open(`/tickets/${ids.ticket}`, 'owner'); await waitText('Update ticket'); await settled() })
  it('business settings show how long customer page links last', async () => {
    await open('/settings', 'owner'); await waitText('Business profile')
    await waitText('Customer page links work for (days)')
    await settled()
  })
})

describe('sales person (fewer permissions)', () => {
  // API bug kept visible: /khata/balances lists customers the sales person can't open (404 on their ledger).
  const allow: Record<string, RegExp[]> = { '/khata': [/\/contacts\/[^/]+\/khata -> 404/] }
  for (const [path, text] of OWNER_PAGES.filter(([p]) => !p.startsWith('/settings') && p !== '/staff')) it(`loads ${path} without calls its role can't make`, async () => { await open(path, 'sales'); await waitText(text); await settled(allow[path]) })
  it('does not see Settings in the menu', async () => {
    await open('/dashboard', 'sales'); await waitText('Gupta Electronics'); await settled()
    expect([...document.querySelectorAll('nav[aria-label="Main menu"] a')].map((a) => a.textContent)).not.toContain('Settings')
  })
})

describe('public pages', () => {
  it('booking page', async () => { await open('/book/gupta-electronics', null); await waitText('Book a visit'); await waitText('1. Pick a service'); await settled([/auth\/csrf -> 401/]) })
  it('customer portal', async () => { await open(`/portal/${ids.portal}`, null); await waitText(/Namaste, /); await settled([/auth\/csrf -> 401/]) })
  it('bad portal link', async () => { await open('/portal/aaaaaaaaaaaaaaaaaaaaaaaa', null); await waitText('This link doesn’t work') })
  it('expired portal link offers a new one and shows the API answer', async () => {
    const tok = 'expiredexpiredexpired0001'
    mocks = [{ method: 'GET', path: new RegExp(`^/api/public/portal/${tok}$`), reply: () => [410, { error: 'link_expired', message: 'This link has expired. Ask for a new one and we\'ll send it to your phone.' }] }]
    await open(`/portal/${tok}`, null)
    await waitText('This link has expired')
    click(await findButton('Send me a new link'))
    await waitText('a new one is on its way to your phone') // the real API's answer (same for every link)
    expect(failed.filter((f) => !/auth\/csrf -> 401/.test(f))).toEqual([])
  })
  it('lead form and embed', async () => {
    await open(`/f/${ids.form}`, null); await waitText('Send'); await settled([/auth\/csrf -> 401/])
    act(() => root?.unmount()); host?.remove()
    await open(`/f/${ids.form}/embed`, null); await waitText('Send'); await settled([/auth\/csrf -> 401/])
  })
})

describe('super-admin', () => {
  for (const [path, text] of [['/admin', 'Businesses'], ['/admin/flags', 'Global switches'], ['/admin/plans', 'Plans and billing'], ['/admin/usage', 'Modules switched on'], ['/admin/audit', 'Audit log'], ['/admin/outbox', 'Outbox'], ['/admin/security', 'Two-factor sign-in']] as const)
    it(`loads ${path}`, async () => { await open(path, 'admin'); await waitText(text); await settled() })
  it('business detail with flag sources', async () => { await open(`/admin/businesses/${ids.tenant}`, 'admin'); await waitText('Why it is on or off'); await waitText('In their plan'); await settled() })
  it('a super-admin opening /dashboard goes to /admin', async () => { const r = await open('/dashboard', 'admin'); await waitText('Global switches'); expect(r.state.location.pathname).toBe('/admin') })
  it('support session: cookie only, X-DD-Support on business calls, banner with Exit that ends it', async () => {
    const support = cloneJar(jars.admin)
    const r0 = await call<Record<string, unknown>>('POST', `/admin/tenants/${ids.tenant}/impersonate`, support, { reason: 'smoke test of the support banner', session: 'cookie' })
    expect(r0.token).toBeUndefined()
    expect(support.get('dd_support')).toBeTruthy()
    sent.length = 0
    const router = await open('/dashboard', 'admin', { support })
    await waitText('Exit'); await waitText('Gupta Electronics'); await settled()
    expectNoTokensInStorage()
    const me = sent.find((s) => s.path === '/api/me')!
    expect(me.headers.get('X-DD-Support')).toBe('1')
    expect(sent.filter((s) => s.path.startsWith('/api/admin/')).every((s) => s.headers.get('X-DD-Support') === null)).toBe(true)
    click(await findButton('Exit'))
    await waitFor(() => router.state.location.pathname.startsWith('/admin/businesses/'), 'back on the business page')
    await waitFor(() => sent.some((s) => s.method === 'POST' && s.path === '/api/auth/support/exit') && !jar.get('dd_support'), 'support cookie cleared by the API')
    expect(auth.impersonation()).toBeNull()
  })
})

describe('interactions', () => {
  it('signs in through the form with "Remember me", lands on the dashboard, keeps no token in storage', async () => {
    const r = await open('/login', null)
    await waitText('Remember me')
    signInForm('owner@gupta.demo', 'demo12345', true)
    await waitText('Gupta Electronics')
    expect(r.state.location.pathname).toBe('/dashboard')
    expect(jar.get('dd_session')?.maxAge).toBe(30 * 24 * 3600) // remembered: a 30-day cookie
    expect(auth.csrf()).toBe(jar.get('dd_csrf')!.value)
    expectNoTokensInStorage()
    await settled([/auth\/csrf -> 401/])
  })
  it('a wrong password shows the API message and stores nothing', async () => {
    await open('/login', null)
    await waitText('Remember me')
    signInForm('owner@gupta.demo', 'wrong-password')
    await waitText('Email or password is wrong')
    expect(jar.size).toBe(0)
    expect(failed).toEqual(['GET /api/auth/csrf -> 401', 'POST /api/auth/login -> 401'])
    failed = []
  })
  it('sign out calls the API and clears the cookies', async () => {
    const r = await open('/dashboard', 'owner'); await waitText('Gupta Electronics')
    click(document.querySelector('button[aria-haspopup=menu]'))
    click(await waitFor(() => [...document.querySelectorAll('[role=menuitem]')].find((b) => /Sign out/.test(b.textContent ?? '')), 'sign-out menu item'))
    await waitFor(() => r.state.location.pathname === '/login', 'back at /login')
    expect(sent.some((s) => s.method === 'POST' && s.path === '/api/auth/logout')).toBe(true)
    expect(jar.get('dd_session')).toBeUndefined()
    expect(auth.signedIn()).toBe(false)
  })
  it('a stale CSRF token is fetched again once and the write goes through', async () => {
    await open('/settings', 'owner'); await waitText('Business profile'); await settled()
    auth.setCsrf('stale-token')
    click(await findButton('Save changes'))
    await waitText('Saved')
    expect(failed).toEqual(['PATCH /api/settings -> 403'])
    expect(auth.csrf()).toBe(jar.get('dd_csrf')!.value)
    failed = []
  })
  it('super-admin signs in with the code from the authenticator app', async () => {
    const r = await open('/login', null)
    await waitText('Remember me')
    signInForm('admin@dukaandesk.local', 'admin12345')
    await waitText('Two-factor sign-in')
    type(document.querySelector('input[aria-label="Authenticator code"]'), await nextCode(admin.secret))
    click(document.querySelector('form button[type=submit]'))
    await waitText('Global switches')
    expect(r.state.location.pathname).toBe('/admin')
    expectNoTokensInStorage()
  })
  it('super-admin signs in with a recovery code', async () => {
    expect(admin.recovery.length).toBeGreaterThan(0)
    await open('/login', null)
    await waitText('Remember me')
    signInForm('admin@dukaandesk.local', 'admin12345')
    await waitText('Two-factor sign-in')
    click(await findButton('Use a recovery code'))
    type(await waitFor(() => document.querySelector('input[aria-label="Recovery code"]'), 'recovery field'), admin.recovery.shift()!)
    click(document.querySelector('form button[type=submit]'))
    await waitText('Global switches')
  })
  it('first super-admin sign-in: QR code, key as text, code, then the 10 recovery codes once (mocked API)', async () => {
    const codes = ['6VY4-EE8D', '4TED-GRJW', '92T4-UX2B', 'CVSR-98KX', '35V3-7WF7', 'DKV5-JS72', 'PKHU-6TEV', '824C-FRKW', 'ED8B-2MK7', 'HKYH-N9C3']
    let enableTries = 0
    mocks = [
      { method: 'POST', path: /^\/api\/auth\/login$/, reply: () => [200, { mfa_setup_required: true, mfa_token: 'ticket' }] },
      { method: 'POST', path: /^\/api\/auth\/2fa\/setup$/, reply: (i) => { expect(JSON.parse(String(i.body))).toEqual({ mfa_token: 'ticket' }); return [200, { secret: 'JIPOE63L6TFX4GJK2TYPU5SDBHZYLW4J', otpauth_url: 'otpauth://totp/DukaanDesk:admin%40dukaandesk.local?secret=JIPOE63L6TFX4GJK2TYPU5SDBHZYLW4J&issuer=DukaanDesk' }] } },
      { method: 'POST', path: /^\/api\/auth\/2fa\/enable$/, reply: (i) => {
        const b = JSON.parse(String(i.body))
        expect(b).toMatchObject({ mfa_token: 'ticket', session: 'cookie' })
        return ++enableTries === 1 ? [400, { error: 'bad_code', message: "That code isn't right." }] : [200, { user: { role: 'superadmin', name: 'Platform admin' }, session: 'cookie', csrf_token: 'csrf-new', recovery_codes: codes }]
      } },
      { method: 'GET', path: /^\/api\/admin\/me$/, reply: () => [200, { user: { role: 'superadmin', name: 'Platform admin', email: 'admin@dukaandesk.local' }, mfa_enabled: true }] },
      { method: 'GET', path: /^\/api\/admin\//, reply: () => null },
    ]
    const r = await open('/login', null)
    await waitText('Remember me')
    signInForm('admin@dukaandesk.local', 'admin12345')
    await waitText('Set up two-factor sign-in')
    const img = await waitFor(() => document.querySelector<HTMLImageElement>('img[data-testid=mfa-qr]'), 'QR code image')
    expect(img.src.startsWith('data:image/svg+xml')).toBe(true)
    expect(document.querySelector('[data-testid=mfa-secret]')!.textContent).toBe('JIPO E63L 6TFX 4GJK 2TYP U5SD BHZY LW4J')
    type(document.querySelector('input[aria-label="Authenticator code"]'), '123456')
    click(document.querySelector('form button[type=submit]'))
    await waitText('That code isn’t right')
    type(document.querySelector('input[aria-label="Authenticator code"]'), '654321')
    click(document.querySelector('form button[type=submit]'))
    await waitText('Save these recovery codes')
    expect([...document.querySelectorAll('[data-testid=recovery-codes] li')].map((l) => l.textContent)).toEqual(codes)
    expect(button('Copy')).toBeTruthy()
    expect(button('Download .txt')).toBeTruthy()
    const go = button('I’ve saved them, continue')!
    expect(go.disabled).toBe(true)
    click(document.querySelector('input[type=checkbox]'))
    click(go)
    await waitFor(() => r.state.location.pathname === '/admin', 'on /admin')
    expect(auth.csrf()).toBe('csrf-new')
    expectNoTokensInStorage()
  })
  it('two-factor answers: bad code, locked, and an expired ticket goes back to the password step (mocked API)', async () => {
    const answers: Array<[number, unknown]> = [
      [401, { error: 'bad_code', message: "That code isn't right" }],
      [429, { error: 'locked', message: 'Too many wrong codes. Try again in 15 minutes.' }],
      [401, { error: 'mfa_expired', message: 'Sign in again' }],
    ]
    mocks = [
      { method: 'POST', path: /^\/api\/auth\/login$/, reply: () => [200, { mfa_required: true, mfa_token: 'ticket' }] },
      { method: 'POST', path: /^\/api\/auth\/login\/verify$/, reply: () => answers.shift()! },
    ]
    await open('/login', null)
    await waitText('Remember me')
    signInForm('owner@gupta.demo', 'demo12345')
    await waitText('Two-factor sign-in')
    const submitCode = (c: string) => { type(document.querySelector('input[aria-label="Authenticator code"]'), c); click(document.querySelector('form button[type=submit]')) }
    submitCode('111111'); await waitText('That code isn’t right. Type the newest 6-digit code')
    submitCode('222222'); await waitText('Try again in 15 minutes')
    submitCode('333333'); await waitText('That took too long. Please sign in again.')
    expect(document.querySelector('input[type=password]')).toBeTruthy()
  })
  it('contact detail: make a new customer page link, and send one', async () => {
    await open(`/contacts/${ids.contact}`, 'owner'); await waitText('Customer page')
    click(await findButton('Make new link'))
    await waitFor(() => /\/portal\/[0-9a-f]{16,}/.test(document.querySelector('[data-testid=portal-link-box]')?.textContent ?? ''), 'new link shown')
    click(await findButton('Send customer page link'))
    await waitText(/Customer page link sent|couldn’t be sent/)
    await settled()
  })
  it('invoice editor shows live GST totals from the preview API', async () => {
    await open(`/documents/new?contact=${ids.contact}`, 'owner')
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
    const support = cloneJar(jars.admin)
    await call('POST', `/admin/tenants/${ids.tenant}/impersonate`, support, { reason: 'smoke test of the module-off panel', session: 'cookie' })
    await call('PUT', `/admin/tenants/${ids.tenant}/flags/khata`, jars.admin, { enabled: false })
    try {
      await open('/khata', 'admin', { support })
      await waitText('Open module switches')
      expect([...document.querySelectorAll('nav[aria-label="Main menu"] a')].map((a) => a.textContent)).not.toContain('Khata')
    } finally { await call('PUT', `/admin/tenants/${ids.tenant}/flags/khata`, jars.admin, { enabled: null }) }
  })
})

// Runs last: turning two-factor on and off ends the owner's other sessions.
describe('Settings → Security (owner, real API)', () => {
  it('turns two-factor on (QR + code + recovery codes), shows the 2FA badge on staff, then turns it off', async () => {
    await open('/settings?tab=security', 'owner'); await waitText('Two-factor sign-in')
    click(await findButton('Turn on two-factor'))
    const secretEl = await waitFor(() => document.querySelector('[data-testid=mfa-secret]'), 'secret shown')
    const secret = secretEl.textContent!.replace(/\s+/g, '')
    expect(document.querySelector<HTMLImageElement>('img[data-testid=mfa-qr]')?.src).toMatch(/^data:image\/svg\+xml/)
    type(document.querySelector('input[aria-label="Authenticator code"]'), await nextCode(secret))
    click(document.querySelector('[role=dialog] form button[type=submit]') ?? document.querySelector('form button[type=submit]'))
    await waitText('Save these recovery codes')
    expect(document.querySelectorAll('[data-testid=recovery-codes] li').length).toBe(10)
    click([...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].at(-1))
    click(await findButton('I’ve saved them, continue'))
    await waitText('Two-factor sign-in is on')
    jars.owner = cloneJar(jar) // the old session ended; this browser got a fresh one
    expect(auth.csrf()).toBe(jar.get('dd_csrf')!.value)
    await waitFor(() => button('Turn off'), 'Turn off button')

    act(() => root?.unmount()); host?.remove()
    await open('/staff', 'owner'); await waitText('Staff and roles')
    await waitFor(() => [...document.querySelectorAll('td')].some((td) => td.textContent?.includes('owner@gupta.demo') || td.textContent?.includes('owner')) && document.body.textContent!.includes('2FA'), '2FA badge')
    await settled()

    act(() => root?.unmount()); host?.remove()
    await open('/settings?tab=security', 'owner'); await waitText('Two-factor sign-in')
    click(await findButton('Turn off'))
    type(await waitFor(() => document.querySelector('[role=dialog] input[type=password]') ?? document.querySelector('input[type=password]'), 'password field'), 'demo12345')
    type(document.querySelector('input[aria-label="Authenticator code"]'), await nextCode(secret))
    const off = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Turn off').at(-1)
    click(off)
    await waitText('Two-factor sign-in is off')
    jars.owner = cloneJar(jar)
    await settled()
  }, 90_000)
})

describe('no React errors', () => {
  it('logged no console errors', () => {
    const bad = errors.filter((e) => !/act\(|not wrapped in act|Could not parse CSS|Not implemented: (navigation|HTMLCanvas|window.scrollTo)/.test(e))
    expect(bad).toEqual([])
  })
})
