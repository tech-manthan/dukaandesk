# DukaanDesk

A mini CRM for Indian small businesses: contacts and leads, WhatsApp inbox, GST quotes and invoices, UPI payments and dues, khata, cash book, field team, appointments, tickets, AMC renewals, loyalty, automations and more. **All 30 modules sit behind feature flags**, set by plan (Starter ₹499, Growth ₹1,499, Pro ₹3,999 a month), per business by the super-admin, and globally with percentage rollouts.

| App | Stack | Folder |
|-----|-------|--------|
| API | Go (chi, pgx), PostgreSQL | `apps/api` |
| Web app, customer portal, booking page, lead forms, super-admin | TanStack Start (React, TanStack Router + Query), Tailwind | `apps/web` |
| Desktop (Windows, macOS, Linux) | Tauri 2 (Rust) around the web app, SQLite offline cache + sync, invoice printing | `apps/desktop` |
| Mobile (Android, iOS) | Flutter, SQLite offline + sync | `apps/mobile` |
| Shared contract | OpenAPI generated from the Go routes, feature catalog, GST maths (same tests in Go and TS) | `packages/shared` |

Brand kit (logos, icons, splash screens, tokens) is in `brand/`; the approved screen designs are in `docs/design/`.
Third-party services (WhatsApp Business, UPI/payment gateway, SMS, email, AI, speech-to-text, OCR, IndiaMART/JustDial, Tally/Zoho) are behind adapter interfaces in `apps/api/internal/adapters`, with mocks that write every message to an outbox you can see in the super-admin panel. Swap a mock for a real provider by implementing its interface.

## Run it locally

Prerequisites: Go 1.23+, Node 22 + pnpm 10, PostgreSQL 16. Desktop also needs Rust and the Tauri system libraries; mobile needs Flutter 3.x and an Android SDK or Xcode.

```bash
pnpm install

# 1. API (migrates the database on start)
createdb minicrm
cd apps/api
DATABASE_URL=postgres://postgres:postgres@localhost:5432/minicrm?sslmode=disable go run ./cmd/server seed   # demo business
DATABASE_URL=postgres://postgres:postgres@localhost:5432/minicrm?sslmode=disable go run ./cmd/server        # http://localhost:8080
# OpenAPI: http://localhost:8080/api/openapi.json   (also: go run ./cmd/server openapi)

# 2. Web app (another terminal)
pnpm --filter @dukaandesk/web dev          # http://localhost:3000

# 3. Desktop
pnpm --filter @dukaandesk/desktop dev      # opens the Tauri window on the web app
pnpm --filter @dukaandesk/desktop build    # installer for this OS (see apps/desktop/README.md)

# 4. Mobile
cd apps/mobile && flutter run --dart-define=API_URL=http://10.0.2.2:8080
```

Demo sign-ins (from `seed`):
- Owner `owner@gupta.demo` / `demo12345` (Gupta Electronics, Indore, Pro plan)
- Sales `rahul@gupta.demo`, manager `priya@gupta.demo` (same password)
- Super-admin `admin@dukaandesk.local` / `admin12345` (change with `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD`). The first sign-in asks you to set up two-factor with an authenticator app (Google Authenticator, Authy, 1Password…); keep the recovery codes it shows.
- Public pages: `http://localhost:3000/book/gupta-electronics`, lead form and portal links from the app.

## Configuration (API)

| Variable | Default | Notes |
|----------|---------|-------|
| `DATABASE_URL` | `postgres://postgres@localhost:5432/minicrm` | |
| `PORT` / `API_BASE_URL` | `8080` / `http://localhost:8080` | API_BASE_URL is used in webhook and payment links |
| `PUBLIC_BASE_URL` | `http://localhost:3000` | web app address, for portal, booking and form links |
| `JWT_SECRET`, `WEBHOOK_SECRET` | dev values | required (32+ chars) when `APP_ENV=production` |
| `CORS_ORIGINS` | web origin, desktop, localhost:3000 | comma-separated allow-list |
| `TRUST_PROXY` | off | set `1` only behind your own reverse proxy |
| `REDIS_URL` | none | share rate limits across API copies (e.g. `redis://localhost:6379/0`); without it each copy counts on its own |
| `MFA_RESET_DELAY_HOURS` | 24 | how long a support reset of two-factor waits so the person can cancel it (at least 1 in production) |
| `APP_ENV` | development | `production` turns off the test checkout page and refuses development secrets and mock providers (`ALLOW_MOCK_PROVIDERS=1` for a staging copy) |
| `JOBS` | on | `off` stops the reminders/backup scheduler |
| `BACKUP_DIR`, `FILES_DIR`, `DATA_REGION` | `./data/...` | backups and uploads |

`APP_ENV=production` refuses to start with development secrets or mock providers and won't run the demo seed.

The web app signs in with an httpOnly cookie and a CSRF token; serve the web app and the API on the same site (for example `app.example.in` and `api.example.in`) over HTTPS so the cookie is `Secure`.

## Tests

```bash
pnpm test                       # shared + web unit tests, then Go tests
cd apps/api && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/minicrm_test?sslmode=disable go test ./...
pnpm --filter @dukaandesk/web smoke          # renders every page against a running API
cd apps/desktop/src-tauri && cargo test
cd apps/mobile && flutter analyze && flutter test
pnpm audit && (cd apps/desktop/src-tauri && cargo audit)
```

Security review, findings and what's still open: [`docs/SECURITY_REPORT.md`](docs/SECURITY_REPORT.md).
Build notes for contributors: [`docs/BUILD_BRIEF.md`](docs/BUILD_BRIEF.md).
