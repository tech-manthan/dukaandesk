import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, __setFetchForTests, adminApi, api, apiUrl, errorMessage, isFeatureOff, isUpgradeNeeded, onUnauthorized, p, publicApi, qs } from '~/lib/api'
import { auth } from '~/lib/auth'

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

beforeEach(async () => { calls = []; await auth.clear() })
afterEach(() => __setFetchForTests(null))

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

describe('requests', () => {
  it('sends the business token and JSON body', async () => {
    await auth.setSession('tok-owner', false)
    respond(201, { id: 'x' })
    const r = await api.post<{ id: string }>('/contacts', { name: 'A' })
    expect(r.id).toBe('x')
    expect(calls[0]!.init.method).toBe('POST')
    expect(header(calls[0]!, 'Authorization')).toBe('Bearer tok-owner')
    expect(header(calls[0]!, 'Content-Type')).toBe('application/json')
    expect(calls[0]!.init.body).toBe('{"name":"A"}')
  })
  it('public calls send no token', async () => {
    await auth.setSession('tok-owner', false)
    respond(200, [])
    await publicApi.get('/plans')
    expect(calls[0]!.url).toMatch(/\/api\/public\/plans$/)
    expect(header(calls[0]!, 'Authorization')).toBeUndefined()
  })
  it('uses the impersonation token for business calls but the own token for admin calls', async () => {
    await auth.setSession('tok-admin', false)
    auth.startImpersonation({ token: 'tok-imp', tenantId: 't', tenantName: 'T', reason: 'help', startedAt: '' })
    respond(200, {})
    await api.get('/me')
    await adminApi.get('/tenants')
    expect(header(calls[0]!, 'Authorization')).toBe('Bearer tok-imp')
    expect(header(calls[1]!, 'Authorization')).toBe('Bearer tok-admin')
    expect(calls[1]!.url).toMatch(/\/api\/admin\/tenants$/)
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
    await auth.setSession('secret-token', false)
    respond(200, { blob: true }, { 'Content-Disposition': 'attachment; filename="contacts.csv"' })
    const r = await api.blob('/exports/contacts.csv')
    expect(r.filename).toBe('contacts.csv')
    expect(calls[0]!.url).not.toContain('secret-token')
  })
})
