//! DukaanDesk desktop: a Tauri 2 shell around the web app with an SQLite offline cache,
//! a sync outbox, secure token storage and invoice printing.
//!
//! Bridge contract: docs/BUILD_BRIEF.md "Desktop bridge contract".

pub mod dbkey;
pub mod error;
pub mod print;
pub mod session;
pub mod store;
pub mod sync;
pub mod token;
pub mod validate;

use dbkey::KeyStore;
use error::{Error, Result};
use serde::Serialize;
use serde_json::Value;
use session::{OnSignIn, META_OWNER};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::{Op, Store, META_API_BASE, META_LAST_SYNC};
use tauri::http::{header, Response, StatusCode};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use token::TokenStore;

pub const SYNC_EVENT: &str = "sync://status";
const SYNC_INTERVAL: Duration = Duration::from_secs(60);
const SPLASH_SCHEME: &str = "ddsplash";
const PRINT_SCHEME: &str = "ddprint";

pub struct AppState {
    store: Arc<Mutex<Store>>,
    tokens: TokenStore,
    db_keys: KeyStore,
    /// The database file (kept here too: the store may be in memory if it failed to open).
    db_path: std::path::PathBuf,
    /// Messages for the person about the offline copy (e.g. it had to be reset), added to
    /// the next sync status `errors` and then dropped.
    notices: Mutex<Vec<String>>,
    http: reqwest::Client,
    sync_lock: tokio::sync::Mutex<()>,
    online: AtomicBool,
    allowed_origins: Vec<String>,
    print_pages: Mutex<HashMap<String, String>>,
}

impl AppState {
    fn store(&self) -> std::sync::MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn take_notices(&self) -> Vec<String> {
        std::mem::take(&mut *self.notices.lock().unwrap_or_else(|p| p.into_inner()))
    }

    /// Sign-out: empty the database, then delete it and its key, and start a new database
    /// with a new key. The old file can't be decrypted by anyone afterwards.
    fn wipe_offline_copy(&self) -> Result<()> {
        let mut guard = self.store();
        guard.clear_all()?;
        let old = std::mem::replace(&mut *guard, Store::open_in_memory()?);
        drop(old); // close the file before deleting it (required on Windows)
        store::remove_database_files(&self.db_path)?;
        self.db_keys.delete()?;
        let (fresh, _) = Store::open_secure(&self.db_path, &self.db_keys)?;
        *guard = fresh;
        Ok(())
    }

    /// A new session token (sign-in, or a fresh token after turning on two-factor or changing
    /// the password). The offline copy is kept for the same person and wiped for anyone else.
    /// Call with `sync_lock` held, so no sync runs while the copy may be replaced.
    fn adopt_token(&self, token: &str) -> Result<()> {
        validate::validate_token(token)?;
        let new_owner = session::owner_of(token);
        let stored = self.store().meta_get(META_OWNER)?;
        if session::on_sign_in(stored.as_deref(), new_owner.as_deref()) == OnSignIn::Wipe {
            let pending = self.store().pending_count().unwrap_or(0);
            self.wipe_offline_copy()?;
            if pending > 0 {
                self.notices
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(format!("{pending} change(s) saved offline by the person signed in before were removed, because someone else signed in."));
            }
        }
        self.store().meta_set(META_OWNER, new_owner.as_deref())?;
        self.tokens.save(Some(token))
    }

    /// The server ended the session (401). Forget the token so the app shows the sign-in
    /// screen and background sync stops, but keep the offline copy and its queued changes
    /// for when the same person signs in again. `used`: the token that got the 401; a newer
    /// token saved meanwhile is left alone. Returns how many changes are still queued.
    fn end_session_keep_copy(&self, used: Option<&str>) -> Result<u64> {
        let saved = self.tokens.load().ok().flatten();
        if let Some(saved) = saved.as_deref() {
            if used.map_or(true, |u| u == saved) {
                // Older copies have no owner yet: record it before the token goes.
                if self.store().meta_get(META_OWNER)?.is_none() {
                    if let Some(o) = session::owner_of(saved) {
                        self.store().meta_set(META_OWNER, Some(&o))?;
                    }
                }
                self.tokens.clear()?;
            }
        }
        self.store().pending_count()
    }

    /// The API base the app last synced with, or the build-time default.
    fn api_base(&self) -> Option<Url> {
        let saved = self.store().meta_get(META_API_BASE).ok().flatten();
        let raw = saved.unwrap_or_else(|| validate::default_api_base().to_string());
        validate::validate_api_base(&raw)
            .ok()
            .filter(|u| validate::origin_allowed(u, &self.allowed_origins))
    }

    fn checked_api_base(&self, raw: &str) -> Result<Url> {
        let url = validate::validate_api_base(raw)?;
        if !validate::origin_allowed(&url, &self.allowed_origins) {
            return Err(Error::invalid(format!(
                "apiBase {} is not the server this app was built for",
                validate::origin_of(&url)
            )));
        }
        Ok(url)
    }
}

// ---------------------------------------------------------------------------------------
// Commands (names and argument names are the bridge contract; JS passes camelCase keys)
// ---------------------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct OfflineStatus {
    pub online: bool,
    pub pending: u64,
    pub last_sync: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncStatusEvent {
    /// "manual" (sync_now) or "background" (60 s timer)
    pub source: &'static str,
    pub online: bool,
    pub pending: u64,
    pub last_sync: Option<String>,
    pub pushed: usize,
    pub pulled: usize,
    pub errors: Vec<String>,
    /// The server ended the session: show the sign-in screen (queued changes are kept).
    pub session_ended: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<String>,
}

#[tauri::command]
async fn offline_status(state: State<'_, AppState>) -> Result<OfflineStatus> {
    let online = match state.api_base() {
        Some(base) => sync::probe(&state.http, &base).await,
        None => false,
    };
    state.online.store(online, Ordering::Relaxed);
    let s = state.store();
    Ok(OfflineStatus {
        online,
        pending: s.pending_count()?,
        last_sync: s.meta_get(META_LAST_SYNC)?,
    })
}

#[tauri::command]
fn cache_put(state: State<'_, AppState>, entity: String, rows: Vec<Value>) -> Result<usize> {
    state.store().cache_put(&entity, &rows)
}

#[tauri::command]
fn cache_list(state: State<'_, AppState>, entity: String, q: Option<String>) -> Result<Vec<Value>> {
    state.store().cache_list(&entity, q.as_deref())
}

#[tauri::command]
fn queue_op(state: State<'_, AppState>, op: Op) -> Result<u64> {
    state.store().queue_op(op)
}

async fn run_sync(
    app: &AppHandle,
    state: &AppState,
    base: Url,
    token: &str,
    source: &'static str,
) -> Result<sync::SyncReport> {
    let _guard = state.sync_lock.lock().await;
    let mut report = sync::sync(&state.store, &state.http, &base, token).await?;
    if report.session_ended {
        state.end_session_keep_copy(Some(token))?;
    }
    let mut notices = state.take_notices();
    if !notices.is_empty() {
        notices.append(&mut report.errors);
        report.errors = notices;
    }
    state.online.store(report.reached_server, Ordering::Relaxed);
    let (pending, last_sync) = {
        let s = state.store();
        (s.pending_count()?, s.meta_get(META_LAST_SYNC)?)
    };
    let _ = app.emit_to(
        "main",
        SYNC_EVENT,
        SyncStatusEvent {
            source,
            online: report.reached_server,
            pending,
            last_sync,
            pushed: report.pushed,
            pulled: report.pulled,
            errors: report.errors.clone(),
            session_ended: report.session_ended,
            end_reason: report.end_reason.clone(),
        },
    );
    Ok(report)
}

#[tauri::command]
async fn sync_now(
    app: AppHandle,
    state: State<'_, AppState>,
    api_base: String,
    token: String,
) -> Result<sync::SyncReport> {
    let base = state.checked_api_base(&api_base)?;
    validate::validate_token(&token)?;
    let base_str = base.as_str().trim_end_matches('/').to_string();
    state.store().meta_set(META_API_BASE, Some(&base_str))?;
    run_sync(&app, &state, base, &token, "manual").await
}

#[tauri::command]
async fn save_token(state: State<'_, AppState>, token: Option<String>) -> Result<()> {
    match token {
        Some(t) => {
            validate::validate_token(&t)?;
            let _guard = state.sync_lock.lock().await;
            state.adopt_token(&t)
        }
        None => {
            // Signing out. Give queued changes one last chance with the old session, then
            // drop the offline copy so the next person to sign in on this computer (maybe a
            // different business) never sees this business's data or sends its changes.
            if let (Ok(Some(old)), Some(base)) = (state.tokens.load(), state.api_base()) {
                if state.store().pending_count().unwrap_or(0) > 0 {
                    let _guard = state.sync_lock.lock().await;
                    let _ = tokio::time::timeout(
                        Duration::from_secs(20),
                        sync::sync(&state.store, &state.http, &base, &old),
                    )
                    .await;
                }
            }
            state.tokens.clear()?;
            let _guard = state.sync_lock.lock().await;
            state.wipe_offline_copy()
        }
    }
}

/// The API said the session is over (401 after a password reset, or the business now
/// requires two-factor sign-in). Unlike signing out, the offline copy and queued changes stay.
#[tauri::command]
async fn end_session(state: State<'_, AppState>) -> Result<u64> {
    let _guard = state.sync_lock.lock().await;
    state.end_session_keep_copy(None)
}

#[tauri::command]
fn load_token(state: State<'_, AppState>) -> Result<Option<String>> {
    state.tokens.load()
}

/// Print invoice HTML in a separate, script-less window. Async because creating a window
/// from a synchronous command can deadlock on Windows.
#[tauri::command]
async fn print_html(app: AppHandle, state: State<'_, AppState>, html: String) -> Result<()> {
    if html.len() > validate::MAX_PRINT_HTML_BYTES {
        return Err(Error::invalid("invoice HTML is too large to print"));
    }
    let clean = print::sanitize_invoice_html(&html);
    let id = add_print_page(&state.print_pages, clean)?;
    let forget = |id: &str| {
        state
            .print_pages
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(id);
    };
    let url = match protocol_url(PRINT_SCHEME, &id) {
        Ok(u) => u,
        Err(e) => {
            forget(&id);
            return Err(e);
        }
    };
    let label = format!("print-{}", &id[..12]);
    let allowed = url.clone();
    let printed = Arc::new(AtomicBool::new(false));

    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::CustomProtocol(url))
        .title("Print invoice – DukaanDesk")
        .inner_size(860.0, 1000.0)
        .center()
        .disable_javascript()
        .on_navigation(move |u| same_document(u, &allowed))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |w, payload| {
            if payload.event() == PageLoadEvent::Finished && !printed.swap(true, Ordering::SeqCst) {
                start_print(w);
            }
        })
        .build();
    let window = match window {
        Ok(w) => w,
        Err(e) => {
            forget(&id);
            return Err(e.into());
        }
    };

    let app2 = app.clone();
    window.on_window_event(move |e| {
        if let tauri::WindowEvent::Destroyed = e {
            if let Some(st) = app2.try_state::<AppState>() {
                st.print_pages
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&id);
            }
        }
    });
    Ok(())
}

/// Keep a print page in memory under a random id until its window closes. Refuses when
/// too many print windows are open, so a looping page can't pile up windows and memory.
fn add_print_page(pages: &Mutex<HashMap<String, String>>, html: String) -> Result<String> {
    let mut pages = pages.lock().unwrap_or_else(|p| p.into_inner());
    if pages.len() >= validate::MAX_OPEN_PRINT_WINDOWS {
        return Err(Error::invalid(
            "too many print windows are open; close one and try again",
        ));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    pages.insert(id.clone(), html);
    Ok(id)
}

/// Linux: run WebKitGTK's print dialog ourselves so the window can close when the job
/// finishes (or is cancelled). Elsewhere the platform print is asynchronous, so the window
/// stays open as a preview and the person closes it.
fn start_print(w: WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        let win = w.clone();
        let _ = w.with_webview(move |pw| {
            use webkit2gtk::{PrintOperationExt, PrintOperationResponse};
            let op = webkit2gtk::PrintOperation::new(&pw.inner());
            let on_done = win.clone();
            op.connect_finished(move |_| {
                let _ = on_done.close();
            });
            let on_fail = win.clone();
            op.connect_failed(move |_, _| {
                let _ = on_fail.close();
            });
            let parent = win.gtk_window().ok();
            if op.run_dialog(parent.as_ref()) == PrintOperationResponse::Cancel {
                let _ = win.close();
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = w.print();
    }
}

// ---------------------------------------------------------------------------------------
// Custom protocols (splash screen and print pages)
// ---------------------------------------------------------------------------------------

/// URL for a custom scheme. On Windows (WebView2) custom schemes are served as
/// `http://<scheme>.localhost/`.
fn protocol_url(scheme: &str, path: &str) -> Result<Url> {
    let s = if cfg!(windows) {
        format!("http://{scheme}.localhost/{path}")
    } else {
        format!("{scheme}://localhost/{path}")
    };
    Url::parse(&s).map_err(|e| Error::Tauri(e.to_string()))
}

fn same_document(u: &Url, allowed: &Url) -> bool {
    u.scheme() == allowed.scheme()
        && u.host_str() == allowed.host_str()
        && u.path() == allowed.path()
}

fn respond(status: StatusCode, ctype: &str, csp: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, ctype)
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

const SPLASH_HTML: &str = include_str!("../splash/splash.html");
const SPLASH_LIGHT: &[u8] = include_bytes!("../splash/splash-desktop-light@2x.png");
const SPLASH_DARK: &[u8] = include_bytes!("../splash/splash-desktop-dark@2x.png");
const SPLASH_CSP: &str = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'";

fn splash_response(path: &str) -> Response<Vec<u8>> {
    match path {
        "/" | "/index.html" => respond(
            StatusCode::OK,
            "text/html; charset=utf-8",
            SPLASH_CSP,
            SPLASH_HTML.into(),
        ),
        "/light.png" => respond(
            StatusCode::OK,
            "image/png",
            SPLASH_CSP,
            SPLASH_LIGHT.to_vec(),
        ),
        "/dark.png" => respond(
            StatusCode::OK,
            "image/png",
            SPLASH_CSP,
            SPLASH_DARK.to_vec(),
        ),
        _ => respond(
            StatusCode::NOT_FOUND,
            "text/plain",
            SPLASH_CSP,
            b"not found".to_vec(),
        ),
    }
}

fn print_response(app: &AppHandle, path: &str) -> Response<Vec<u8>> {
    let id = path.trim_start_matches('/');
    let page = app.try_state::<AppState>().and_then(|s| {
        s.print_pages
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(id)
            .cloned()
    });
    match page {
        Some(html) => respond(
            StatusCode::OK,
            "text/html; charset=utf-8",
            print::PRINT_CSP,
            html.into_bytes(),
        ),
        None => respond(
            StatusCode::NOT_FOUND,
            "text/plain",
            print::PRINT_CSP,
            b"not found".to_vec(),
        ),
    }
}

// ---------------------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------------------

/// Make a download's suggested name safe to use as a file name in the Downloads folder.
fn safe_file_name(suggested: Option<&str>) -> String {
    let name: String = suggested
        .unwrap_or("")
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = name.trim().trim_start_matches('.').trim();
    let name: String = name.chars().take(120).collect();
    if name.is_empty() {
        "dukaandesk-download".into()
    } else {
        name
    }
}

/// The user's Downloads folder; `~/Downloads` when the OS doesn't name one (e.g. Linux
/// without xdg-user-dirs). Never a relative path (that would mean the current directory).
fn downloads_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    let p = app.path();
    let dir = p
        .download_dir()
        .ok()
        .filter(|d| d.is_absolute())
        .or_else(|| {
            p.home_dir()
                .ok()
                .filter(|h| h.is_absolute())
                .map(|h| h.join("Downloads"))
        })?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// A path in `dir` for `name` that doesn't overwrite an existing file ("a.csv", "a (1).csv", ...).
fn unique_path(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    (1..1000)
        .map(|i| dir.join(format!("{stem} ({i}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

/// The main window may only show the app's own pages (and the dev server in debug builds).
/// `blob:` URLs created by the app itself are allowed so file downloads (CSV export etc.)
/// work; they carry the app's origin, so they grant nothing the page doesn't already have.
fn main_navigation_allowed(u: &Url, dev_url: Option<&Url>) -> bool {
    if u.scheme() == "blob" {
        return Url::parse(u.path())
            .map(|inner| inner.scheme() != "blob" && main_navigation_allowed(&inner, dev_url))
            .unwrap_or(false);
    }
    let app_origin = matches!(
        (u.scheme(), u.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    );
    if app_origin {
        return true;
    }
    if cfg!(debug_assertions) {
        if let Some(dev) = dev_url {
            return u.origin() == dev.origin();
        }
    }
    false
}

fn create_windows(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle().clone();
    let splash = WebviewWindowBuilder::new(
        &handle,
        "splash",
        WebviewUrl::CustomProtocol(protocol_url(SPLASH_SCHEME, "").expect("splash url")),
    )
    .title("DukaanDesk")
    .inner_size(800.0, 500.0)
    .center()
    .resizable(false)
    .decorations(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .disable_javascript()
    .on_navigation(|u| u.path() == "/" || u.path() == "/index.html")
    .on_new_window(|_, _| NewWindowResponse::Deny)
    .build();

    let main_cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .expect("main window config");
    let dev_url = app.config().build.dev_url.clone();
    let shown = Arc::new(AtomicBool::new(false));
    let shown2 = shown.clone();
    let dev_url2 = dev_url.clone();
    let main = WebviewWindowBuilder::from_config(&handle, &main_cfg)?
        .on_navigation(move |u| main_navigation_allowed(u, dev_url.as_ref()))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        // Downloads the app makes itself (blob: links) go to the Downloads folder, never
        // overwriting a file. Anything else is refused.
        .on_download(move |w, event| match event {
            DownloadEvent::Requested { url, destination } => {
                if url.scheme() != "blob" || !main_navigation_allowed(&url, dev_url2.as_ref()) {
                    return false;
                }
                let Some(dir) = downloads_dir(w.app_handle()) else {
                    return false;
                };
                let name = safe_file_name(destination.file_name().and_then(|n| n.to_str()));
                *destination = unique_path(&dir, &name);
                true
            }
            _ => true,
        })
        .on_page_load(move |w, payload| {
            if payload.event() == PageLoadEvent::Finished {
                reveal_main(&w, &shown2);
            }
        })
        .build()?;

    if splash.is_err() {
        let _ = main.show();
    }
    // Never leave the person staring at the splash if the page fails to load.
    let main2 = main.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(12)).await;
        reveal_main(&main2, &shown);
    });
    Ok(())
}

fn reveal_main(main: &WebviewWindow, shown: &AtomicBool) {
    if shown.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = main.show();
    let _ = main.set_focus();
    if let Some(splash) = main.app_handle().get_webview_window("splash") {
        let _ = splash.close();
    }
}

// ---------------------------------------------------------------------------------------
// Background sync
// ---------------------------------------------------------------------------------------

fn start_background_sync(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(SYNC_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await; // the first tick fires at once; wait for the web app to load
        loop {
            tick.tick().await;
            let state = app.state::<AppState>();
            let Ok(Some(token)) = state.tokens.load() else {
                continue;
            };
            let Some(base) = state.api_base() else {
                continue;
            };
            if state.sync_lock.try_lock().is_err() {
                continue; // a manual sync is running
            }
            let _ = run_sync(&app, &state, base, &token, "background").await;
        }
    });
}

// ---------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------

/// Open the encrypted offline copy. Never fails: if the file can't be opened at all (disk
/// error, keychain not answering), the app runs with an in-memory copy for this session and
/// says so in the next sync status.
fn open_store(path: &std::path::Path, keys: &KeyStore) -> (Store, Vec<String>) {
    match Store::open_secure(path, keys) {
        Ok((store, report)) => (store, report.notice().into_iter().collect()),
        Err(e) => {
            let msg = format!(
                "The offline copy could not be opened ({e}); working without it until DukaanDesk is restarted."
            );
            match Store::open_in_memory() {
                Ok(s) => (s, vec![msg]),
                Err(e2) => panic!("could not open any local database: {e2}"),
            }
        }
    }
}

/// Start the app. `main.rs` passes `tauri::generate_context!()` so the library (and its
/// unit tests) builds without the web app's `dist-spa` being present.
pub fn run(context: tauri::Context<tauri::Wry>) {
    tauri::Builder::default()
        .register_uri_scheme_protocol(SPLASH_SCHEME, |_ctx, req| splash_response(req.uri().path()))
        .register_uri_scheme_protocol(PRINT_SCHEME, |ctx, req| {
            print_response(ctx.app_handle(), req.uri().path())
        })
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            // Only this user may list or open the app's files (encrypted database, and the
            // token file if there is no keychain). Windows: per-user AppData ACLs.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700));
            }
            // The fallback key file lives apart from the database (config dir, own folder).
            let db_keys = KeyStore::new(app.path().app_config_dir()?.join("keys"));
            let db_path = data_dir.join("dukaandesk.db");
            let (store, notices) = open_store(&db_path, &db_keys);
            app.manage(AppState {
                store: Arc::new(Mutex::new(store)),
                tokens: TokenStore::new(data_dir),
                db_keys,
                db_path,
                notices: Mutex::new(notices),
                http: sync::http_client(),
                sync_lock: tokio::sync::Mutex::new(()),
                online: AtomicBool::new(false),
                allowed_origins: validate::allowed_origins(),
                print_pages: Mutex::new(HashMap::new()),
            });
            create_windows(app)?;
            start_background_sync(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            offline_status,
            cache_put,
            cache_list,
            queue_op,
            sync_now,
            print_html,
            save_token,
            load_token,
            end_session
        ])
        .run(context)
        .expect("error while running DukaanDesk");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state(dir: &std::path::Path) -> AppState {
        let db_keys = KeyStore::file_only(dir.join("keys"));
        let db_path = dir.join("data").join("dukaandesk.db");
        let (store, notices) = open_store(&db_path, &db_keys);
        AppState {
            store: Arc::new(Mutex::new(store)),
            tokens: TokenStore::file_only(dir.join("data")),
            db_keys,
            db_path,
            notices: Mutex::new(notices),
            http: sync::http_client(),
            sync_lock: tokio::sync::Mutex::new(()),
            online: AtomicBool::new(false),
            allowed_origins: vec![],
            print_pages: Mutex::new(HashMap::new()),
        }
    }

    #[test]
    fn print_pages_are_capped() {
        let pages = Mutex::new(HashMap::new());
        let ids: Vec<String> = (0..validate::MAX_OPEN_PRINT_WINDOWS)
            .map(|_| add_print_page(&pages, "<p>x</p>".into()).unwrap())
            .collect();
        assert!(ids
            .iter()
            .all(|id| id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit())));
        assert!(add_print_page(&pages, "<p>y</p>".into()).is_err());
        pages.lock().unwrap().remove(&ids[0]);
        assert!(add_print_page(&pages, "<p>z</p>".into()).is_ok());
    }

    #[test]
    fn server_ended_session_keeps_queued_changes_for_the_same_person() {
        use crate::session::test_token;
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        let op = |id: &str| Op {
            op_id: id.into(),
            entity: "contacts".into(),
            action: "create".into(),
            id: None,
            data: serde_json::json!({"name": "Asha"}),
        };
        let owner_a = test_token(r#"{"uid":"u-1","tid":"t-1","role":"owner","ver":1}"#);
        state.adopt_token(&owner_a).unwrap();
        state.store().queue_op(op("o1")).unwrap();
        state
            .store()
            .cache_put("contacts", &[serde_json::json!({"id": "c1", "name": "x"})])
            .unwrap();

        // 401 (password reset / two-factor now required): signed out, copy kept.
        assert_eq!(state.end_session_keep_copy(Some(&owner_a)).unwrap(), 1);
        assert_eq!(state.tokens.load().unwrap(), None, "sign-in screen next");
        assert_eq!(state.store().cache_count("contacts").unwrap(), 1);

        // Same person signs in again (new token version): the queue is still there to send.
        let owner_a2 = test_token(r#"{"uid":"u-1","tid":"t-1","role":"owner","ver":2}"#);
        state.adopt_token(&owner_a2).unwrap();
        assert_eq!(state.store().pending_count().unwrap(), 1);
        assert_eq!(
            state.tokens.load().unwrap().as_deref(),
            Some(owner_a2.as_str())
        );

        // A 401 for an older token doesn't sign out the newer session.
        state.end_session_keep_copy(Some(&owner_a)).unwrap();
        assert!(state.tokens.load().unwrap().is_some());

        // Someone else signs in on this computer: they get an empty copy.
        state.end_session_keep_copy(None).unwrap();
        let other = test_token(r#"{"uid":"u-2","tid":"t-1","role":"sales","ver":1}"#);
        state.adopt_token(&other).unwrap();
        assert_eq!(state.store().pending_count().unwrap(), 0);
        assert_eq!(state.store().cache_count("contacts").unwrap(), 0);
        let notices = state.take_notices();
        assert!(
            notices.iter().any(|n| n.contains("1 change(s)")),
            "{notices:?}"
        );
        assert_eq!(
            state.store().meta_get(META_OWNER).unwrap().as_deref(),
            Some("t-1:u-2")
        );
    }

    #[test]
    fn older_copies_without_an_owner_learn_it_before_the_token_goes() {
        use crate::session::test_token;
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        let a = test_token(r#"{"uid":"u-1","tid":"t-1","role":"owner","ver":1}"#);
        state.tokens.save(Some(&a)).unwrap(); // saved by an older version: no owner recorded
        state.end_session_keep_copy(None).unwrap();
        assert_eq!(
            state.store().meta_get(META_OWNER).unwrap().as_deref(),
            Some("t-1:u-1")
        );
    }

    #[test]
    fn sign_out_wipes_database_and_rotates_key() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        assert!(state.take_notices().is_empty());
        let key_before = state.db_keys.candidates().unwrap().keys;
        assert_eq!(key_before.len(), 1);
        state
            .store()
            .cache_put("contacts", &[serde_json::json!({"id": "c1", "name": "x"})])
            .unwrap();
        // An older set-aside copy, encrypted with a key that is about to be deleted.
        let aside = dir
            .path()
            .join("data")
            .join("dukaandesk.db.unreadable-20261201T000000.000Z");
        std::fs::write(&aside, b"old").unwrap();
        let old_bytes = std::fs::read(&state.db_path).unwrap();

        state.wipe_offline_copy().unwrap();

        let key_after = state.db_keys.candidates().unwrap().keys;
        assert_eq!(key_after.len(), 1);
        assert_ne!(key_after, key_before, "a new key after sign-out");
        assert!(!aside.exists());
        assert_eq!(state.store().cache_count("contacts").unwrap(), 0);
        assert_eq!(state.store().path(), Some(state.db_path.as_path()));
        // The old key no longer opens what's on disk, and the old bytes are gone.
        assert!(Store::open(&state.db_path, &key_before[0]).is_err());
        assert_ne!(std::fs::read(&state.db_path).unwrap(), old_bytes);
        // The new database works and persists with the new key.
        state
            .store()
            .cache_put("deals", &[serde_json::json!({"id": "d1"})])
            .unwrap();
        drop(state);
        let again = test_state(dir.path());
        assert!(again.take_notices().is_empty());
        assert_eq!(again.store().cache_count("deals").unwrap(), 1);
    }

    #[test]
    fn unreadable_database_notice_reaches_sync_status() {
        let dir = tempfile::tempdir().unwrap();
        drop(test_state(dir.path()));
        KeyStore::file_only(dir.path().join("keys"))
            .delete()
            .unwrap();
        let state = test_state(dir.path());
        let notices = state.take_notices();
        assert_eq!(notices.len(), 1);
        assert!(notices[0].contains("were lost"));
        assert!(state.take_notices().is_empty(), "shown once");
    }

    #[test]
    fn main_window_navigation() {
        let dev = Url::parse("http://localhost:3000").unwrap();
        for ok in [
            "tauri://localhost/",
            "tauri://localhost/contacts?x=1",
            "http://tauri.localhost/deals",
            "https://tauri.localhost/",
        ] {
            assert!(
                main_navigation_allowed(&Url::parse(ok).unwrap(), Some(&dev)),
                "{ok}"
            );
        }
        for bad in [
            "https://evil.example/",
            "http://localhost:8080/api/me",
            "file:///etc/passwd",
            "ddprint://localhost/x",
            "tauri://evil/",
        ] {
            assert!(
                !main_navigation_allowed(&Url::parse(bad).unwrap(), Some(&dev)),
                "{bad}"
            );
        }
        assert_eq!(
            main_navigation_allowed(&Url::parse("http://localhost:3000/x").unwrap(), Some(&dev)),
            cfg!(debug_assertions)
        );
    }

    #[test]
    fn protocol_urls_and_print_navigation() {
        let u = protocol_url(PRINT_SCHEME, "abc").unwrap();
        if cfg!(windows) {
            assert_eq!(u.as_str(), "http://ddprint.localhost/abc");
        } else {
            assert_eq!(u.as_str(), "ddprint://localhost/abc");
        }
        assert!(same_document(&u, &u));
        assert!(!same_document(
            &protocol_url(PRINT_SCHEME, "other").unwrap(),
            &u
        ));
        assert!(!same_document(
            &Url::parse("https://evil.example/abc").unwrap(),
            &u
        ));
    }

    #[test]
    fn download_names() {
        assert_eq!(safe_file_name(Some("contacts.csv")), "contacts.csv");
        assert_eq!(safe_file_name(Some("../../etc/passwd")), "_.._etc_passwd");
        assert_eq!(safe_file_name(Some("..")), "dukaandesk-download");
        assert_eq!(safe_file_name(None), "dukaandesk-download");
        assert_eq!(safe_file_name(Some("बिल\n1.pdf")), "बिल_1.pdf");
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(unique_path(dir.path(), "a.csv"), dir.path().join("a.csv"));
        std::fs::write(dir.path().join("a.csv"), "x").unwrap();
        assert_eq!(
            unique_path(dir.path(), "a.csv"),
            dir.path().join("a (1).csv")
        );
    }

    #[test]
    fn splash_serves_only_known_paths() {
        assert_eq!(splash_response("/").status(), StatusCode::OK);
        assert_eq!(splash_response("/light.png").status(), StatusCode::OK);
        assert_eq!(
            splash_response("/../../etc/passwd").status(),
            StatusCode::NOT_FOUND
        );
        assert!(
            splash_response("/").headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("default-src 'none'")
        );
    }
}
