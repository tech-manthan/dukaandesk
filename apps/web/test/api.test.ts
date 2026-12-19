import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, __setFetchForTests, adminApi, api, apiUrl, errorMessage, isFeatureOff, isUpgradeNeeded, onUnauthorized, p, publicApi, qs } from '~/lib/api'
import { auth } from '~/lib/auth'
import { __setDesktopForTests } from '~/lib/desktop'

type Call = { url: string; init: RequestInit }
let calls: Call[] = []
function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  __setFetchForTests((async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return new Response(status === 204 ? null : text, { status, headers: { 'Content-Type': 'application/json', ...headers } })
  }) as unknown as typeof fetch)
}
const header = (c: Call, k: string) => (c.init.headers as Record<string, string>)[k]
/** Desktop (Tauri) mode: bearer tokens. */
const bearer = async (t: string) => { __setDesktopForTests({ tauri: true, invoke: (async () => null) as any }); await auth.adopt({ token: t, user: { role: 'owner' } }) }

beforeEach(async () => { calls = []; __setDesktopForTests({ tauri: false, invoke: null }); await auth.clear() })
afterEach(() => { __setFetchForTests(null); __setDesktopForTests({ tauri: null, invoke: null }) })

describe('path and query building', () => {
  it('encodes every value put into a path', () => {
    expect(p`/contacts/${'a/../b?x=1'}/notes`).toBe('/contacts/a%2F..%2Fb%3Fx%3D1/notes')
    expect(p`/book/${'gupta electronics'}/slots`).toBe('/book/gupta%20electronics/slots')
  })
  it('drops empty query values and encodes the rest', () => {
    expect(qs({ q: 'a&b', limit: 10, x: undefined, y: null, z: '' })).toBe('?q=a%26b&limit=10')
    expect(qs({})).toBe('')
    expect(apiUrl('/me', { a: 1 }, 'http://h')).toBe('http://h/api/me?a=1')
  })
})

describe('requests in the desktop app (bearer tokens)', () => {
  it('sends the business token and JSON body', async () => {
    await bearer('tok-owner')
    respond(201, { id: 'x' })
    const r = await api.post<{ id: string }>('/contacts', { name: 'A' })
    expect(r.id).toBe('x')
    expect(calls[0]!.init.method).toBe('POST')
    expect(header(calls[0]!, 'Authorization')).toBe('Bearer tok-owner')
    expect(header(calls[0]!, 'Content-Type')).toBe('application/json')
    expect(calls[0]!.init.body).toBe('{"name":"A"}')
  })
  it('public calls send no token', async () => {
    await bearer('tok-owner')
    respond(200, [])
    await publicApi.get('/plans')
    expect(calls[0]!.url).toMatch(/\/api\/public\/plans$/)
    expect(header(calls[0]!, 'Authorization')).toBeUndefined()
  })
  it('uses the impersonation token for business calls but the own token for admin calls', async () => {
    await bearer('tok-admin')
    auth.startImpersonation({ token: 'tok-imp', tenantId: 't', tenantName: 'T', reason: 'help', startedAt: '' })
    respond(200, {})
    await api.get('/me')
    await adminApi.get('/tenants')
    expect(header(calls[0]!, 'Authorization')).toBe('Bearer tok-imp')
    expect(header(calls[1]!, 'Authorization')).toBe('Bearer tok-admin')
    expect(calls[1]!.url).toMatch(/\/api\/admin\/tenants$/)
    expect(calls[0]!.init.credentials).toBe('omit')
    auth.stopImpersonation()
  })
  it('handles 204 and empty bodies', async () => {
    respond(204, '')
    expect(await api.del('/x/1')).toBeUndefined()
  })
})

describe('errors', () => {
  it('turns the API error shape into ApiError', async () => {
    respond(403, { error: 'feature_off', message: 'Khata is off', feature: 'khata' })
    const e = await api.get('/khata').catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e.status).toBe(403)
    expect(isFeatureOff(e)).toBe(true)
    expect(e.feature).toBe('khata')
    expect(errorMessage(e)).toBe('Khata is off')
  })
  it('recognises upgrade_needed', async () => {
    respond(402, { error: 'upgrade_needed', message: 'Upgrade' })
    expect(isUpgradeNeeded(await api.put('/flags/x', {}).catch((x) => x))).toBe(true)
  })
  it('copes with a non-JSON error body', async () => {
    respond(500, '<html>oops</html>')
    const e = await api.get('/x').catch((x) => x)
    expect(e.status).toBe(500)
    expect(e.code).toBe('http_500')
  })
  it('tells listeners about 401, but not for public calls', async () => {
    const l = vi.fn()
    const off = onUnauthorized(l)
    respond(401, { error: 'unauthorized', message: 'Sign in again' })
    await api.get('/me').catch(() => undefined)
    await publicApi.get('/plans').catch(() => undefined)
    expect(l).toHaveBeenCalledTimes(1)
    off()
  })
  it('reports a network failure as status 0', async () => {
    __setFetchForTests((async () => { throw new TypeError('Failed to fetch') }) as unknown as typeof fetch)
    const e = await api.get('/me').catch((x) => x)
    expect(e.status).toBe(0)
    expect(e.code).toBe('network')
  })
  it('never puts the token in the URL', async () => {
    await bearer('secret-token')
    respond(200, { blob: true }, { 'Content-Disposition': 'attachment; filename="contacts.csv"' })
    const r = await api.blob('/exports/contacts.csv')
    expect(r.filename).toBe('contacts.csv')
    expect(calls[0]!.url).not.toContain('secret-token')
  })
})

describe('requests in the browser (cookie session)', () => {
  /** A fake API: each path answers from a queue, falling back to 200 {}. */
  function routes(table: Record<string, Array<[number, unknown]>>) {
    __setFetchForTests((async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      const key = `${init.method} ${url.replace(/^.*\/api/, '')}`
      const q = table[key]
      const [status, body] = q && q.length ? q.shift()! : [200, {}]
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch)
  }
  it('sends cookies, never an Authorization header, and the CSRF token only on writes', async () => {
    await auth.adopt({ user: { role: 'owner' }, csrf_token: 'csrf-1', session: 'cookie' })
    expect(auth.mode()).toBe('cookie')
    routes({})
    await api.get('/contacts')
    await api.post('/contacts', { name: 'A' })
    await api.del('/contacts/1')
    for (const c of calls) {
      expect(c.init.credentials).toBe('include')
      expect(header(c, 'Authorization')).toBeUndefined()
    }
    expect(header(calls[0]!, 'X-CSRF-Token')).toBeUndefined()
    expect(header(calls[1]!, 'X-CSRF-Token')).toBe('csrf-1')
    expect(header(calls[2]!, 'X-CSRF-Token')).toBe('csrf-1')
    expect(auth.businessToken()).toBeNull()
    expect(auth.ownToken()).toBeNull()
  })
  it('on 403 csrf gets a new CSRF token once and retries', async () => {
    await auth.adopt({ user: { role: 'owner' }, csrf_token: 'stale' })
    routes({
      'POST /contacts': [[403, { error: 'csrf', message: 'Please reload the page and try again' }], [201, { id: 'c1' }]],
      'GET /auth/csrf': [[200, { csrf_token: 'fresh' }]],
    })
    const r = await api.post<{ id: string }>('/contacts', { name: 'A' })
    expect(r.id).toBe('c1')
    expect(calls.map((c) => `${c.init.method} ${c.url.replace(/^.*\/api/, '')}`)).toEqual(['POST /contacts', 'GET /auth/csrf', 'POST /contacts'])
    expect(header(calls[0]!, 'X-CSRF-Token')).toBe('stale')
    expect(header(calls[2]!, 'X-CSRF-Token')).toBe('fresh')
    expect(auth.csrf()).toBe('fresh')
  })
  it('retries only once, then shows the API message', async () => {
    await auth.adopt({ user: { role: 'owner' }, csrf_token: 'stale' })
    const csrf = [403, { error: 'csrf', message: 'Please reload the page and try again' }] as [number, unknown]
    routes({ 'PATCH /settings': [csrf, csrf, csrf], 'GET /auth/csrf': [[200, { csrf_token: 'fresh' }]] })
    const e = await api.patch('/settings', {}).catch((x) => x)
    expect(e).toBeInstanceOf(ApiError)
    expect(e.code).toBe('csrf')
    expect(calls.length).toBe(3)
  })
  it('does not retry when the CSRF token cannot be fetched (signed out)', async () => {
    routes({ 'POST /contacts': [[403, { error: 'csrf', message: 'x' }]], 'GET /auth/csrf': [[401, { error: 'unauthorized', message: 'Please sign in' }]] })
    await expect(api.post('/contacts', {})).rejects.toMatchObject({ code: 'csrf' })
    expect(calls.length).toBe(2)
  })
  it('picks up a new CSRF token from a fresh session (2FA on, password changed)', async () => {
    await auth.adopt({ user: { role: 'owner' }, csrf_token: 'old' })
    routes({ 'POST /auth/2fa/enable': [[200, { user: { role: 'owner' }, session: 'cookie', csrf_token: 'new', recovery_codes: [] }]] })
    await api.post('/auth/2fa/enable', { code: '123456' })
    expect(auth.csrf()).toBe('new')
  })
  it('support calls send X-DD-Support: 1, admin calls never do', async () => {
    await auth.adopt({ user: { role: 'superadmin' }, csrf_token: 'c' })
    auth.startImpersonation({ tenantId: 't', tenantName: 'T', reason: 'help', startedAt: '', token: 'should-be-dropped' })
    expect(auth.impersonation()?.token).toBeUndefined()
    routes({})
    await api.get('/me')
    await api.post('/contacts', {})
    await adminApi.get('/tenants')
    await adminApi.post('/tenants/t/impersonate', { reason: 'x' })
    expect(header(calls[0]!, 'X-DD-Support')).toBe('1')
    expect(header(calls[1]!, 'X-DD-Support')).toBe('1')
    expect(header(calls[1]!, 'X-CSRF-Token')).toBe('c')
    expect(header(calls[2]!, 'X-DD-Support')).toBeUndefined()
    expect(header(calls[3]!, 'X-DD-Support')).toBeUndefined()
    expect(header(calls[3]!, 'X-CSRF-Token')).toBe('c')
    auth.stopImpersonation()
  })
  it('a 401 tells the app to go to the sign-in page', async () => {
    const l = vi.fn()
    const off = onUnauthorized(l)
    routes({ 'GET /me': [[401, { error: 'unauthorized', message: 'Please sign in' }]] })
    await api.get('/me').catch(() => undefined)
    expect(l).toHaveBeenCalledTimes(1)
    off()
  })
})
