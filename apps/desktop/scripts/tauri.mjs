#!/usr/bin/env node
// Runs the Tauri CLI with the API origin wired in everywhere it matters:
//  - the Content-Security-Policy `connect-src` (so the web app may fetch only that API),
//  - DUKAANDESK_API_URL for the Rust build (sync_now only talks to that origin),
//  - VITE_API_URL for the web app's build:spa / dev server.
// Set DUKAANDESK_API_URL (or VITE_API_URL) before running; default http://localhost:8080.
//
//   DUKAANDESK_API_URL=https://api.example.in pnpm --filter @dukaandesk/desktop build
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const confPath = path.join(here, '..', 'src-tauri', 'tauri.conf.json')
const conf = JSON.parse(readFileSync(confPath, 'utf8'))

const raw = process.env.DUKAANDESK_API_URL || process.env.VITE_API_URL || 'http://localhost:8080'
let api
try {
  api = new URL(raw)
} catch {
  console.error(`DUKAANDESK_API_URL is not a URL: ${raw}`)
  process.exit(2)
}
if (!['http:', 'https:'].includes(api.protocol) || api.username || api.password || api.search || api.hash) {
  console.error('DUKAANDESK_API_URL must be a plain http(s) URL with no user, query or fragment')
  process.exit(2)
}
const origin = api.origin
const apiUrl = raw.replace(/\/+$/, '')

const replaceApi = (value) =>
  value
    .split(/\s+/)
    .filter((s) => s && s !== 'http://localhost:8080')
    .concat(origin)
    .join(' ')

const sec = conf.app.security
const override = {
  app: {
    security: {
      csp: { 'connect-src': replaceApi(sec.csp['connect-src']) },
      devCsp: { 'connect-src': replaceApi(sec.devCsp['connect-src']) },
    },
  },
}

const [cmd, ...rest] = process.argv.slice(2)
if (!cmd) {
  console.error('usage: node scripts/tauri.mjs <dev|build> [tauri args]')
  process.exit(2)
}

const require = createRequire(import.meta.url)
const cli = require.resolve('@tauri-apps/cli/tauri.js')
const env = { ...process.env, DUKAANDESK_API_URL: origin, VITE_API_URL: apiUrl }
console.log(`DukaanDesk: API ${apiUrl} (CSP connect-src adds ${origin})`)
const r = spawnSync(process.execPath, [cli, cmd, ...rest, '--config', JSON.stringify(override)], {
  stdio: 'inherit',
  env,
  cwd: path.join(here, '..'),
})
process.exit(r.status ?? 1)
