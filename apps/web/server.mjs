// Small Node HTTP server for the TanStack Start SSR build (`pnpm build` then `pnpm start`).
// Serves dist/client as static files and hands everything else to the Start fetch handler.
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const clientDir = resolve(here, 'dist/client')
const { default: handler } = await import('./dist/server/server.js')

const PORT = Number(process.env.PORT || 3000)
const API_ORIGIN = (() => { try { return new URL(process.env.VITE_API_URL || 'http://localhost:8080').origin } catch { return 'http://localhost:8080' } })()
const HOST = process.env.HOST || '0.0.0.0'
const TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
}
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)',
  ...(process.env.HTTPS === '1' ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
}

// The renderer reads the page's nonce from this request header (see src/router.tsx).
const NONCE_HEADER = 'x-dd-csp-nonce'
export const newNonce = () => randomBytes(16).toString('base64')

/** The router writes this response's nonce on every script it makes (src/router.tsx passes it in).
 *  If a page comes back with no nonce at all (the framework stopped honouring the option), the nonce is
 *  put on every <script> tag so the page still hydrates. When the router did its job, script tags
 *  without the nonce are left alone: they were not written by the router, so they must not run. */
export function addNonce(html, nonce) {
  if (html.includes(`nonce="${nonce}"`)) return html
  return html.replace(/<script\b(?![^>]*\snonce=)/gi, `<script nonce="${nonce}"`)
}

/** Page-level headers: only the lead-form embed may be framed by other sites; the portal link is a
 *  secret, so it is never cached or sent on as a referrer. */
function pageHeaders(pathname, nonce) {
  const embed = /^\/f\/[^/]+\/embed\/?$/.test(pathname)
  // Scripts: this site's files, plus the inline hydration scripts of this one response (nonce).
  // No 'unsafe-inline' and no 'unsafe-eval'. Everything else is locked to this site and the API.
  const csp = [
    "default-src 'self'", `script-src 'self' 'nonce-${nonce}'`, "script-src-attr 'none'", `connect-src 'self' ${API_ORIGIN}`,
    "img-src 'self' data: blob:", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "frame-src 'self' blob:", "object-src 'none'", "base-uri 'self'", `form-action 'self' ${API_ORIGIN}`,
    `frame-ancestors ${embed ? '*' : "'none'"}`,
  ].join('; ')
  const h = { 'Content-Security-Policy': csp }
  if (!embed) h['X-Frame-Options'] = 'DENY'
  // Each page carries its own nonce, so pages are never shared from a cache.
  h['Cache-Control'] = 'private, no-cache'
  // Portal links are secrets; the reset and cancel pages read a secret from the #fragment (never sent
  // here), and are never cached or sent on as a referrer either.
  if (pathname.startsWith('/portal/') || /^\/(reset-password|cancel-reset|forgot-password)\/?$/.test(pathname)) { h['Referrer-Policy'] = 'no-referrer'; h['Cache-Control'] = 'no-store' }
  return h
}

function staticFile(pathname) {
  let rel
  try { rel = decodeURIComponent(pathname) } catch { return null }
  const file = normalize(join(clientDir, rel))
  if (!file.startsWith(clientDir + sep)) return null // no path traversal
  try {
    const st = statSync(file)
    return st.isFile() ? { file, size: st.size } : null
  } catch { return null }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    if (req.method === 'GET' || req.method === 'HEAD') {
      const hit = url.pathname !== '/' && staticFile(url.pathname)
      if (hit) {
        const immutable = url.pathname.startsWith('/assets/')
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': TYPES[extname(hit.file)] || 'application/octet-stream',
          'Content-Length': hit.size,
          'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
        })
        if (req.method === 'HEAD') return res.end()
        return createReadStream(hit.file).pipe(res)
      }
    }
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === NONCE_HEADER) continue // only this server sets it
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x))
      else if (v != null) headers.set(k, v)
    }
    const nonce = newNonce()
    headers.set(NONCE_HEADER, nonce)
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const request = new Request(url, { method: req.method, headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: 'half' })
    const response = await handler.fetch(request)
    const out = { ...SECURITY_HEADERS }
    response.headers.forEach((v, k) => { out[k] = v })
    Object.assign(out, pageHeaders(url.pathname, nonce))
    const isHtml = /^text\/html\b/i.test(response.headers.get('content-type') || '')
    if (isHtml && response.body) {
      // HTML is buffered so every inline script (including the ones streamed in late) gets this response's nonce.
      const html = addNonce(await response.text(), nonce)
      delete out['content-length']; delete out['transfer-encoding']; delete out['content-encoding']
      out['Content-Length'] = Buffer.byteLength(html)
      res.writeHead(response.status, out)
      return res.end(req.method === 'HEAD' ? undefined : html)
    }
    res.writeHead(response.status, out)
    if (!response.body || req.method === 'HEAD') return res.end()
    Readable.fromWeb(response.body).pipe(res)
  } catch (err) {
    console.error('request failed', err && err.message)
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' })
    res.end('Something went wrong')
  }
})
server.listen(PORT, HOST, () => console.log(`DukaanDesk web on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`))
