//! DukaanDesk desktop: a Tauri 2 shell around the web app with an SQLite offline cache,
//! a sync outbox, secure token storage and invoice printing.
//!
//! Bridge contract: docs/BUILD_BRIEF.md "Desktop bridge contract".

pub mod error;
pub mod print;
pub mod store;
pub mod sync;
pub mod token;
pub mod validate;

use error::{Error, Result};
use serde::Serialize;
use serde_json::Value;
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
    let report = sync::sync(&state.store, &state.http, &base, token).await?;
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
            state.tokens.save(Some(&t))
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
            state.store().clear_all()
        }
    }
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
    let id = uuid::Uuid::new_v4().simple().to_string();
    state
        .print_pages
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(id.clone(), clean);
    let url = protocol_url(PRINT_SCHEME, &id)?;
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
        .build()?;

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
            let store = Store::open(&data_dir.join("dukaandesk.db"))?;
            app.manage(AppState {
                store: Arc::new(Mutex::new(store)),
                tokens: TokenStore::new(data_dir),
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
            load_token
        ])
        .run(context)
        .expect("error while running DukaanDesk");
}

#[cfg(test)]
mod tests {
    use super::*;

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
