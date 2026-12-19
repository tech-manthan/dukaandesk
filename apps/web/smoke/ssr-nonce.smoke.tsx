// @vitest-environment node
// CSP nonces on the built SSR server (`pnpm build` first): every page gets a fresh nonce, every
// <script> on it carries that nonce, script-src has no 'unsafe-inline' / 'unsafe-eval', and the
// static desktop build has no inline scripts at all.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const PORT = 3000 + 100 + Math.floor(Math.random() * 800)
const base = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null

beforeAll(async () => {
  if (!existsSync(join(here, 'dist/server/server.js'))) throw new Error('Run `pnpm build` first (dist/server/server.js is missing)')
  server = spawn(process.execPath, ['server.mjs'], { cwd: here, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' }, stdio: 'ignore' })
  const end = Date.now() + 15_000
  for (;;) {
    try { if ((await fetch(`${base}/favicon.svg`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error('web server did not start')
    await new Promise((r) => setTimeout(r, 150))
  }
})
afterAll(() => { server?.kill() })

const PAGES = ['/login', '/signup', '/forgot-password', '/reset-password', '/cancel-reset', '/admin/mfa-resets', '/dashboard', '/admin', '/settings?tab=security', '/book/gupta-electronics', '/portal/aaaaaaaaaaaaaaaaaaaaaaaa', '/f/somekey/embed', '/no-such-page']

function nonceOf(csp: string): string {
  const m = /script-src ([^;]+)/.exec(csp)
  expect(m, 'script-src present').toBeTruthy()
  const parts = m![1]!.trim().split(/\s+/)
  expect(parts).not.toContain("'unsafe-inline'")
  expect(parts).not.toContain("'unsafe-eval'")
  const n = parts.map((x) => /^'nonce-([A-Za-z0-9+/=]+)'$/.exec(x)?.[1]).find(Boolean)
  expect(n, 'nonce in script-src').toBeTruthy()
  expect(Buffer.from(n!, 'base64').length).toBe(16)
  return n!
}

describe('SSR pages carry a per-response CSP nonce', () => {
  for (const path of PAGES) {
    it(`${path}: every script has the header's nonce`, async () => {
      const r = await fetch(base + path, { headers: { 'x-dd-csp-nonce': 'AAAAAAAAAAAAAAAAAAAAAA==' } }) // a forged nonce must be ignored
      expect(r.headers.get('content-type')).toMatch(/^text\/html/)
      const csp = r.headers.get('content-security-policy') ?? ''
      const nonce = nonceOf(csp)
      expect(nonce).not.toBe('AAAAAAAAAAAAAAAAAAAAAA==')
      expect(csp).toMatch(/script-src-attr 'none'/)
      expect(r.headers.get('cache-control')).toMatch(/no-cache|no-store/)
      const html = await r.text()
      const tags = html.match(/<script\b[^>]*>/gi) ?? []
      expect(tags.length).toBeGreaterThan(1) // hydration data + the app bundle
      for (const t of tags) expect(t, t).toContain(`nonce="${nonce}"`)
      // inline scripts (no src) are the ones the nonce protects; none may lack it
      const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((m) => !/\ssrc=/.test(m[1]!) && m[2]!.trim())
      expect(inline.length).toBeGreaterThan(0)
      for (const m of inline) expect(m[1]).toContain(`nonce="${nonce}"`)
      // the client router reads the nonce back from the page, so scripts it renders later match
      expect(html).toContain(`<meta property="csp-nonce" content="${nonce}"`)
      // no inline event handlers anywhere (script-src-attr 'none' would block them)
      const anyTag = html.match(/<[a-z][^>]*>/gi) ?? []
      expect(anyTag.filter((t) => /\son[a-z]+\s*=/i.test(t))).toEqual([])
      expect(html).not.toMatch(/javascript:/i)
    })
  }
  it('reset and cancel pages are never cached or sent on as a referrer', async () => {
    for (const path of ['/reset-password', '/cancel-reset', '/forgot-password']) {
      const r = await fetch(base + path)
      expect(r.status).toBe(200)
      expect(r.headers.get('cache-control')).toBe('no-store')
      expect(r.headers.get('referrer-policy')).toBe('no-referrer')
      const html = await r.text()
      expect(html).not.toMatch(/token=/) // the token lives only in the #fragment, which the server never sees
    }
  })
  it('gives every response a new nonce', async () => {
    const seen = new Set<string>()
    for (let i = 0; i < 5; i++) seen.add(nonceOf((await fetch(`${base}/login`)).headers.get('content-security-policy') ?? ''))
    expect(seen.size).toBe(5)
  })
  it('streams static files untouched', async () => {
    const assets = readdirSync(join(here, 'dist/client/assets')).filter((f) => f.endsWith('.js'))
    const f = assets[0]!
    const r = await fetch(`${base}/assets/${f}`)
    expect(r.status).toBe(200)
    expect(Number(r.headers.get('content-length'))).toBe(statSync(join(here, 'dist/client/assets', f)).size)
  })
  it('the bundles need no eval (no unsafe-eval in the policy)', () => {
    for (const f of readdirSync(join(here, 'dist/client/assets')).filter((x) => x.endsWith('.js'))) {
      const js = readFileSync(join(here, 'dist/client/assets', f), 'utf8')
      expect(js, f).not.toMatch(/\beval\s*\(|new Function\s*\(/)
    }
  })
})

describe('desktop SPA build', () => {
  it('index.html has no inline scripts', () => {
    const p = join(here, 'dist-spa/index.html')
    if (!existsSync(p)) throw new Error('Run `pnpm build:spa` first')
    const html = readFileSync(p, 'utf8')
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    expect(scripts.length).toBeGreaterThan(0)
    for (const m of scripts) { expect(m[1]).toMatch(/\ssrc=/); expect(m[2]!.trim()).toBe('') }
    expect((html.match(/<[a-z][^>]*>/gi) ?? []).filter((t) => /\son[a-z]+\s*=/i.test(t))).toEqual([])
  })
})
