# DukaanDesk security review

**Scope:** the local copy on the build machine only (Go API on `localhost:8080`, web app, Tauri desktop app, Flutter mobile app, repo contents and dependencies). Nothing hosted elsewhere was tested.
**Method:** attacker-style tests against the running API (two businesses, every role, super-admin, public pages), code review of every handler, the web, desktop and mobile storage and config, secret scanning and dependency audits.
**Result:** 26 findings, all fixed except the items under "Left open". Each fixed API finding has an attack test in `apps/api/internal/api/security_test.go` (`TestSEC01`–`TestSEC15`), which runs with `go test ./...`.

## Findings

| # | Severity | Area | Finding | Fix | Test |
|---|----------|------|---------|-----|------|
| 1 | Critical | Tenant isolation | Records could point at another business's rows: a task, khata entry, ticket, visit, deal or sync op could carry another business's `contact_id`, `assignee_id`, `branch_id` etc. (database foreign keys don't know about businesses). Booking confirmations could then message another business's customer. | Every reference column is checked against the caller's business before saving (`checkRefs`); payments, invoice `deal_id`, appointment `staff_id` and staff `branch_id` checked explicitly. | SEC01 |
| 2 | High | Mass assignment | Clients could send `__internal_<column>` keys to write read-only columns (`created_by`, `updated_at`, `score`…), including through `/sync` and `/visits/checkin`. | `readJSON` and the sync path strip `__internal_*` keys from all client input. | SEC02 |
| 3 | High | Sessions | Tokens lived 30 days and survived a password change; no way to sign out other devices; a token naming another business for the same user would be honoured; support (impersonation) tokens kept working after the super-admin lost access. | `token_version` on users (migration 003), bumped on password change and `POST /auth/logout-all`; token's business must match the user's; impersonation checks the admin is still an active super-admin; support sessions can't change the owner's password. | SEC03, SEC15 |
| 4 | High | Brute force | No limit on login attempts. | 10 login/signup/password attempts per minute per address, account lock for 15 minutes after 5 wrong passwords, equal-time response for unknown emails. | SEC05 |
| 5 | High | Rate limits | `X-Forwarded-For` was always believed, so any caller could fake their address to dodge every rate limit and poison the audit log. | Only believed with `TRUST_PROXY=1` (behind our own proxy), and then the last hop is used. | SEC05 |
| 6 | High | Data exposure | Sales and staff users saw every customer's dues, payments, khata balances (names, phones, amounts), invoices and cash book, though contacts are owner-scoped. | Money lists are scoped to the user's own customers (or entries they made) unless they have `view_all`. | SEC10 |
| 7 | High | Role escalation | An admin could create or promote other admins and edit their own permissions; permission keys weren't validated. | Only the owner makes or changes admins; nobody changes their own role, permissions or access; unknown permission keys rejected; `superadmin` can't be handed out. | SEC09 |
| 8 | High | File upload / XSS | `/files` stored anything with an allowed extension and served it with a sniffed type, so an HTML page uploaded as `photo.png` would be served as `text/html` (stored XSS on the API origin). | Content must match the extension's magic bytes; files served with a fixed type, `nosniff`, `CSP: sandbox`, and as attachments unless images. | SEC07 |
| 9 | High | CORS | With `CORS_ORIGINS` unset the API echoed any `Origin`. | Default allow-list: the web app's origin, the desktop app and local dev; anything else gets no CORS headers. | SEC11 |
| 10 | Medium | Token leakage | `?token=` was accepted on every route, so tokens could end up in logs, history and referrers. | Only accepted on GET print, download and export links. | SEC04 |
| 11 | Medium | CSV injection | Contact and invoice exports wrote cells like `=HYPERLINK(...)` as live formulas. | Cells starting with `= + - @` tab or CR are prefixed with `'`. | SEC08 |
| 12 | Medium | Webhooks | The WhatsApp webhook HMAC used the JWT signing secret. | Separate `WEBHOOK_SECRET` (derived from the JWT secret only in development). | SEC13 |
| 13 | Medium | Error leaks | Sync results returned raw database errors ("no rows in result set"); bad JSON echoed Go decoder text. | Client-safe messages only (`publicError`). | SEC12 |
| 14 | Medium | DoS | Request bodies up to 12 MB on every route; the rate-limiter map grew without bound; negative `offset` caused a 500. | 1 MB default (12 MB only for uploads, import and sync), 413 when exceeded; limiter purges old entries; offset clamped; bad dates fall back to defaults. | SEC12 |
| 15 | Medium | Passwords | 8 characters, no other check. | Common-password list, 72-byte bcrypt limit, length checks on sign-up fields. | SEC06 |
| 16 | Medium | Security headers | API sent no security headers. | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, strict `Content-Security-Policy`, `no-store` on auth and portal responses. | SEC11 |
| 17 | Medium | Web app | SSR pages had only `frame-ancestors`. | Full CSP (self + API origin), HSTS when `HTTPS=1`. | manual (curl) |
| 18 | Medium | Production config | The server would start in production with development secrets and the default super-admin password. | `APP_ENV=production` refuses to start without `JWT_SECRET`, `WEBHOOK_SECRET` (32+ chars), `SUPERADMIN_PASSWORD`, `CORS_ORIGINS`, `PUBLIC_BASE_URL`, `API_BASE_URL`; the demo seed refuses to run. | manual |
| 19 | Low | Public pages | A suspended business's lead form and portal still answered. | 404 for suspended businesses everywhere public. | SEC13 |
| 20 | Low | Sign-up | Internal callers could pick any plan code. | Plan must exist and be active. | — |
| 21 | Low | Audit | Admin audit log missed sign-ins. | Includes `user.login` and sign-ups. | — |
| 22 | Low | Desktop | `freezePrototype` was off. | On. | build |
| 23 | Medium | Dependencies (npm) | 16 advisories (4 critical) in an old `vitest`/`vite`/`tinypool`/`esbuild` chain, dev-only. | `vitest` upgraded to 5.x, stray root dependencies removed. `pnpm audit`: no known vulnerabilities. | `pnpm audit` |
| 24 | Medium | Dependencies (Rust) | `libsqlite3-sys` 0.30 (RUSTSEC-2026-0459, SQLite CVE, 6.8). | `rusqlite` 0.44. `cargo audit`: no vulnerabilities (only "unmaintained" warnings from Tauri's own Linux deps). | `cargo audit` |
| 25 | Info | Injection | SQL injection attempts on search, filters, dates and `/search`, and XSS in customer names, notes and item names on the printed invoice, all held (parameterised SQL, column allow-lists, `html/template`). | Regression tests added. | SEC12 |
| 26 | Info | Feature flags | Disabled modules stayed blocked through REST, `/sync` and plan limits (Starter can't switch on Pro modules). | Regression tests added. | SEC14 |

Checked and fine: JWT algorithm pinned to HMAC (alg `none` and wrong-secret tokens rejected); bcrypt for passwords; customer portal tokens are 128-bit random and scoped to one customer (another customer's invoice → 404); payment and WhatsApp webhooks need a valid HMAC and payments are idempotent; the web app never uses `innerHTML`/`dangerouslySetInnerHTML` and shows invoices only in `sandbox=""` iframes; desktop keeps the token in the OS keychain, limits commands to its own window, refuses other API origins and wipes the offline cache on sign-out; mobile keeps the token in secure storage, has `allowBackup="false"` and allows plain HTTP only to the emulator/localhost; no secrets in the repo (only development defaults that production mode refuses).

## Left open (needs a decision or an outside service)

1. **Go vulnerability scan not run.** `govulncheck` needs `vuln.go.dev`, which this machine's network doesn't allow. Run `govulncheck ./...` in `apps/api` on a machine with internet (CI).
2. **Flutter packages:** pub.dev has no advisory database to audit against; `flutter pub outdated` should be checked before release.
3. **Offline data at rest is not encrypted** on phones and desktops (SQLite in the app's private folder, protected by the OS account). For shops with shared devices, add SQLCipher (mobile) / an encrypted SQLite build (desktop).
4. **No two-factor sign-in** for owners and the super-admin. Recommended before launch, at least for super-admin.
5. **Web CSP allows inline scripts** because the SSR page embeds hydration data inline. Move to per-request nonces.
6. **"Remember me" keeps the web token in localStorage**, readable by any script on the page if an XSS ever lands. The default (unticked) uses sessionStorage. An httpOnly cookie session would be stronger.
7. **Webhook replay:** signed WhatsApp webhooks have no timestamp/nonce, so a captured message could be replayed (payments are idempotent and safe). Add a signed timestamp when a real provider is connected.
8. **Rate limits are in memory**, per API instance. Use Redis or the load balancer's limiter when running more than one instance.
9. **Portal links don't expire.** They can be rotated by clearing the token; add an expiry or "send new link" flow.
10. **Real providers** (WhatsApp, UPI gateway, SMS, OCR, speech) are mocks; each real adapter needs its own review of signatures, retries and data sent.
