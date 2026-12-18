# DukaanDesk desktop (`@dukaandesk/desktop`)

Tauri 2 (Rust) shell around the DukaanDesk web app, for Windows, macOS and Linux. It adds:

- an **offline copy** in SQLite (`cache`, `outbox`, `meta` tables in the app data dir),
- a **sync queue**: changes made offline are sent to `POST /api/sync` (batches of 100, idempotent by `op_id`), then `GET /api/sync/pull` updates the copy. A background task syncs every 60 s while signed in and emits `sync://status`,
- **invoice printing** in a separate window with JavaScript disabled,
- **session storage** in the OS keychain (Windows Credential Manager / macOS Keychain / Secret Service on Linux), with a `0600` file in the app data dir as a fallback.

The UI is the web app's static SPA build (`apps/web/dist-spa`, from `pnpm --filter @dukaandesk/web build:spa`).

## Layout

```
apps/desktop/
  package.json            scripts: dev, build, build:nobundle, test:rust, lint:rust
  scripts/tauri.mjs       runs the Tauri CLI with the API origin wired into CSP + builds
  src-tauri/
    tauri.conf.json       app, window, CSP, bundle config
    capabilities/main.json  what the main window may call (only our 8 commands + event listen)
    build.rs              registers the commands with Tauri's ACL (each needs a permission)
    icons/                from brand/04-app-icons/tauri (+ windows/icon.ico, macos/DukaanDesk.icns)
    splash/               splash page + brand/06-splash/desktop images (served from Rust)
    src/
      lib.rs              commands, windows, splash/print protocols, background sync
      store.rs            SQLite cache / outbox / meta
      sync.rs             push + pull against the API (+ a mock API server for tests)
      token.rs            keychain / file token storage
      print.rs            invoice HTML sanitising + print-page CSP
      validate.rs         entity, id, apiBase, token checks
```

## Prerequisites

- Rust (stable, 1.77+) and Node 20+ with pnpm 10.
- **Linux**: `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libdbus-1-dev build-essential pkg-config` (Debian/Ubuntu names; `libdbus-1-dev` is for the keychain).
- **Windows**: Microsoft C++ Build Tools ("Desktop development with C++") and WebView2 (preinstalled on Windows 10/11; the installer downloads it if missing).
- **macOS**: Xcode Command Line Tools (`xcode-select --install`).

From the repo root: `pnpm install`.

## Run (development)

```
# 1. API (see docs/BUILD_BRIEF.md "Running the API"), on http://localhost:8080
# 2. Desktop app; starts the web dev server on :3000 for you
pnpm --filter @dukaandesk/desktop dev
```

## Configure the API server

The API origin is fixed at build time, because it goes into the Content-Security-Policy and the sync engine only talks to that origin:

```
DUKAANDESK_API_URL=https://api.example.in pnpm --filter @dukaandesk/desktop build
```

`scripts/tauri.mjs` puts that origin in CSP `connect-src`, sets `DUKAANDESK_API_URL` for the Rust build and `VITE_API_URL` for the web build. Default: `http://localhost:8080`. Debug builds also accept any `localhost`/`127.0.0.1` port for `sync_now`.

## Build installers

The web SPA is built automatically (`beforeBuildCommand`). Installers must be built on the OS they target.

| OS | Command | Output (`src-tauri/target/release/bundle/`) |
|---|---|---|
| Windows | `pnpm --filter @dukaandesk/desktop build` | `msi/DukaanDesk_0.1.0_x64_en-US.msi`, `nsis/DukaanDesk_0.1.0_x64-setup.exe` |
| macOS | `pnpm --filter @dukaandesk/desktop build` (add `--target universal-apple-darwin` for Intel + Apple Silicon, after `rustup target add x86_64-apple-darwin aarch64-apple-darwin`) | `macos/DukaanDesk.app`, `dmg/DukaanDesk_0.1.0_*.dmg` |
| Linux | `pnpm --filter @dukaandesk/desktop build` | `deb/`, `rpm/`, `appimage/` (AppImage downloads linuxdeploy from GitHub the first time) |

Only some formats: `pnpm --filter @dukaandesk/desktop build --bundles deb` (or `msi`, `nsis`, `dmg`, `app`, `rpm`, `appimage`). Just the binary: `pnpm --filter @dukaandesk/desktop build:nobundle`.

Signing (not set up here): Windows needs a code-signing certificate (`bundle.windows.certificateThumbprint` or `signCommand`); macOS needs an Apple Developer ID plus notarisation (`APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` env vars). Unsigned builds work but show SmartScreen / Gatekeeper warnings.

### Building before the web app exists

`generate_context!` embeds `apps/web/dist-spa`, so the binary can't be built without it. To build against a stand-in folder (nothing is written into `apps/web`):

```
mkdir -p /tmp/dd-placeholder && echo '<!doctype html><title>placeholder</title>' > /tmp/dd-placeholder/index.html
pnpm --filter @dukaandesk/desktop build --bundles deb \
  --config '{"build":{"frontendDist":"/tmp/dd-placeholder","beforeBuildCommand":""}}'
# plain cargo: TAURI_CONFIG='{"build":{"frontendDist":"/tmp/dd-placeholder"}}' cargo check
```

## Tests

```
cd apps/desktop/src-tauri
cargo test                                # 29 unit tests, no web build needed
cargo clippy --all-targets -- -D warnings # needs TAURI_CONFIG as above if dist-spa is missing
```

The sync tests run against a small mock of the DukaanDesk sync API (std::net, in `sync.rs`): push then pull, resend idempotency (server applies an op whose response is lost; the resend is accepted as a duplicate and applied once), partial failure kept in the outbox with `attempts`/`last_error`, batching (250 ops → 100/100/50), 401 and unreachable server.

## Bridge contract (what the web app calls)

Tauri turns snake_case Rust arguments into camelCase keys on the JS side. Keys *inside* an object argument (the `op`) are not renamed.

```ts
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

invoke<{ online: boolean; pending: number; last_sync: string | null }>('offline_status')
invoke<number>('cache_put', { entity, rows })               // rows: objects with an `id`
invoke<any[]>('cache_list', { entity, q })                  // q: string | null
invoke<number>('queue_op', { op: { op_id, entity, action, id, data } })
invoke<{ pushed: number; pulled: number; errors: string[] }>('sync_now', { apiBase, token })
invoke<null>('print_html', { html })
invoke<null>('save_token', { token })                       // token: string | null (null = sign out)
invoke<string | null>('load_token')
listen<SyncStatus>('sync://status', (e) => ...)
// SyncStatus = { source: 'manual' | 'background', online, pending, last_sync, pushed, pulled, errors }
```

Rules the Rust side enforces (errors come back as rejected promises with a readable message):

- `entity` ∈ contacts, deals, tasks, visits, calls, khata, products; `action` ∈ create, update, delete; `update`/`delete` need `id`. Ids and `op_id`: 1–128 chars of `A–Z a–z 0–9 - _ . :`.
- `cache_put` stores whole batches or nothing; max 5,000 rows/call, 512 KB/row. Rows are upserted by `id`; `updated_at` (or `created_at`) orders `cache_list`, newest first.
- `cache_list` `q`: case-insensitive substring match on the row's JSON text (works for Devanagari too); max 200 chars.
- `queue_op` is idempotent by `op_id`, also applies the change to the cache (rows touched offline carry `"_pending": true` until the server's copy replaces them). Max 10,000 pending.
- `sync_now`: `apiBase` must be an `http(s)` URL with no user/query/fragment, on the API origin the app was built for. Ops the server rejects stay queued with `attempts` + `last_error`; after 10 rejections they are kept but no longer resent automatically. Being offline doesn't count as an attempt.
- `save_token(null)` (sign out) first tries once to send pending changes, then clears the token **and the whole offline copy and queue**, so the next person to sign in on that computer can't see or send this business's data. Call `sync_now` before signing out if you want to show the result.
- `print_html`: max 5 MB. Opens a "Print invoice" window and the system print dialog. On Linux the window closes when printing finishes or is cancelled; on Windows and macOS the platform print is asynchronous, so the window stays open as a preview for the person to close.

## Security notes

- **CSP** (`tauri.conf.json`): `default-src 'self'`, `script-src 'self'` (Tauri adds hashes for its own and the build's inline scripts; injected scripts and `eval` are blocked), `connect-src 'self' ipc: http://ipc.localhost <API origin>`, `img-src 'self' data: blob:`, `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`, `font-src 'self' https://fonts.gstatic.com`, `frame-src 'self' blob:` (for an invoice preview in a sandboxed iframe), `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`. `dangerousDisableAssetCspModification: ["style-src"]` keeps `'unsafe-inline'` effective for styles (otherwise Tauri's nonces would disable it).
- **Capabilities**: one capability, for the `main` window only, local content only (no `remote` URLs): our 8 commands + `core:event:allow-listen/unlisten`. No shell, fs, http, opener or dialog plugins. The splash and print windows have no capabilities.
- **Navigation**: the main window may only show the app's own origin (and the dev server in debug builds) plus `blob:` URLs the app made; new windows (`target=_blank`, `window.open`) are refused, so external links do nothing in the desktop app.
- **Downloads** from the app's own `blob:` links go to the Downloads folder without overwriting files. (On Linux, WebKitGTK currently saves them itself to the XDG Downloads folder, or the working directory if none is configured.)
- **Devtools** are only in debug builds (the `devtools` Cargo feature is not enabled).
- **Token** never goes to localStorage, the database or logs; HTTP redirects are not followed, so the bearer token only goes to the configured API origin.
- **Invoice print window**: JavaScript disabled, CSP `script-src 'none'` with no network except Google Fonts, `<script>/<iframe>/<object>/<embed>/<form>/<base>/<link>/<meta http-equiv>` removed, navigation locked to its own page.
