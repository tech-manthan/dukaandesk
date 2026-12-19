// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { __setFetchForTests } from '~/lib/api'
import { auth } from '~/lib/auth'
import { __setDesktopForTests } from '~/lib/desktop'
import { restoreSession } from '~/lib/session'

type Table = Record<string, Array<[number, unknown]>>
let seen: string[] = []
function routes(table: Table) {
  __setFetchForTests((async (url: string, init: RequestInit) => {
    const key = `${init.method} ${url.replace(/^.*\/api/, '')}`
    seen.push(key)
    const q = table[key]
    const [status, body] = q && q.length ? q.shift()! : [404, { error: 'not_found', message: 'x' }]
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch)
}
const allStorage = () => [...Object.keys(localStorage).map((k) => localStorage.getItem(k)), ...Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k))].join('\n')

beforeEach(async () => { seen = []; localStorage.clear(); sessionStorage.clear(); __setDesktopForTests({ tauri: false, invoke: null }); await auth.clear(); auth.__reset() })
afterEach(() => { __setFetchForTests(null); __setDesktopForTests({ tauri: null, invoke: null }) })

describe('browser session (cookies)', () => {
  it('keeps no token in web storage after signing in, only the CSRF token in memory', async () => {
    await auth.adopt({ user: { role: 'owner', id: 'u1' }, csrf_token: 'csrf-x', session: 'cookie' }, true)
    auth.startImpersonation({ tenantId: 't', tenantName: 'Gupta', reason: 'help', startedAt: 'now', token: 'tok-secret' })
    expect(auth.signedIn()).toBe(true)
    expect(auth.csrf()).toBe('csrf-x')
    const stored = allStorage()
    expect(stored).not.toMatch(/csrf-x|tok-secret|eyJ/)
    expect(JSON.parse(sessionStorage.getItem('dd.support')!)).toEqual({ tenantId: 't', tenantName: 'Gupta', reason: 'help', startedAt: 'now' })
    await auth.clear()
    expect(sessionStorage.getItem('dd.support')).toBeNull()
    expect(localStorage.getItem('dd.who')).toBeNull()
  })
  it('after a reload: no session cookie means signed out', async () => {
    routes({ 'GET /auth/csrf': [[401, { error: 'unauthorized', message: 'Please sign in' }]] })
    await restoreSession()
    expect(auth.ready).toBe(true)
    expect(auth.signedIn()).toBe(false)
    expect(seen).toEqual(['GET /auth/csrf'])
  })
  it('after a reload: gets the CSRF token again and asks /me who it is', async () => {
    routes({ 'GET /auth/csrf': [[200, { csrf_token: 'c2' }]], 'GET /me': [[200, { user: { id: 'u', role: 'owner', name: 'Ramesh' } }]] })
    await restoreSession()
    expect(auth.role()).toBe('owner')
    expect(auth.csrf()).toBe('c2')
    expect(seen).toEqual(['GET /auth/csrf', 'GET /me'])
  })
  it('a super-admin is found through /admin/me (asked first when they signed in here last)', async () => {
    localStorage.setItem('dd.who', 'admin')
    routes({ 'GET /auth/csrf': [[200, { csrf_token: 'c3' }]], 'GET /admin/me': [[200, { user: { id: 'a', role: 'superadmin' }, mfa_enabled: true }]] })
    await restoreSession()
    expect(auth.role()).toBe('superadmin')
    expect(seen).toEqual(['GET /auth/csrf', 'GET /admin/me'])
  })
  it('falls back to the other endpoint on 403', async () => {
    routes({ 'GET /auth/csrf': [[200, { csrf_token: 'c' }]], 'GET /me': [[403, { error: 'forbidden', message: 'Open a business first' }]], 'GET /admin/me': [[200, { user: { role: 'superadmin' } }]] })
    await restoreSession()
    expect(auth.role()).toBe('superadmin')
  })
  it('a stale cookie (401 from /me) is signed out', async () => {
    routes({ 'GET /auth/csrf': [[200, { csrf_token: 'c' }]], 'GET /me': [[401, { error: 'unauthorized', message: 'x' }]] })
    await restoreSession()
    expect(auth.signedIn()).toBe(false)
    expect(auth.csrf()).toBeNull()
  })
  it('restores the support banner details, never a token', async () => {
    sessionStorage.setItem('dd.support', JSON.stringify({ tenantId: 't', tenantName: 'Gupta', reason: 'r', startedAt: 's', token: 'planted' }))
    routes({ 'GET /auth/csrf': [[200, { csrf_token: 'c' }]], 'GET /me': [[403, { error: 'forbidden', message: '' }]], 'GET /admin/me': [[200, { user: { role: 'superadmin' } }]] })
    await restoreSession()
    expect(auth.impersonation()).toEqual({ tenantId: 't', tenantName: 'Gupta', reason: 'r', startedAt: 's' })
  })
})

describe('desktop session (bearer token in the OS keychain)', () => {
  it('saves the token through save_token and never in web storage', async () => {
    const calls: Array<[string, unknown]> = []
    __setDesktopForTests({ tauri: true, invoke: (async (cmd: string, args: unknown) => { calls.push([cmd, args]); return null }) as any })
    await auth.adopt({ token: 'tok-desktop', user: { role: 'owner' } }, true)
    expect(auth.mode()).toBe('bearer')
    expect(auth.businessToken()).toBe('tok-desktop')
    expect(calls).toEqual([['save_token', { token: 'tok-desktop' }]])
    expect(allStorage()).not.toContain('tok-desktop')
  })
  it('loads the saved token on start', async () => {
    const payload = btoa(JSON.stringify({ role: 'manager', exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')
    __setDesktopForTests({ tauri: true, invoke: (async (cmd: string) => (cmd === 'load_token' ? `h.${payload}.s` : null)) as any })
    await restoreSession()
    expect(auth.role()).toBe('manager')
  })
})
