//! Push the outbox to `POST {apiBase}/api/sync`, then pull `GET {apiBase}/api/sync/pull`.
//!
//! Server contract (apps/api/internal/api/mount_core.go):
//! - `POST /api/sync {ops:[{op_id, entity, action, id?, data}]}` →
//!   `{results:[{op_id, ok, error?, record?, duplicate?}], server_time}`. An op_id the server
//!   has seen before returns its first result with `duplicate: true`, so resending is safe.
//! - `GET /api/sync/pull?since=<RFC3339>` → `{server_time, contacts:[...], deals:[...], ...}`;
//!   rows with a non-null `deleted_at` were deleted.
//!
//! This module has no Tauri dependency so it can be tested against a mock server.

use crate::error::{Error, Result};
use crate::store::{now_rfc3339, OutboxOp, Store, META_LAST_SYNC};
use crate::validate::{self, ALLOWED_ENTITIES};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use url::Url;

pub const BATCH_SIZE: usize = 100;
/// Upper bound on batches per sync so one call can't loop forever.
const MAX_BATCHES: usize = 100;
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct SyncReport {
    pub pushed: usize,
    pub pulled: usize,
    pub errors: Vec<String>,
    /// Whether the server answered at all (not part of the bridge contract's return value,
    /// kept for the status event).
    #[serde(skip)]
    pub reached_server: bool,
    /// The server answered 401: the session is over (password reset, signed out everywhere,
    /// or the business now requires two-factor sign-in). Queued changes are kept; the web app
    /// shows the sign-in screen. Extra field on top of the bridge contract.
    pub session_ended: bool,
    /// With `session_ended`: the API's error code, e.g. "mfa_setup_required" or "unauthorized".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<String>,
}

/// The API's `error` code from an error body, if it is a short plain code.
fn error_code(body: &[u8]) -> Option<String> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let c = v.get("error")?.as_str()?;
    (c.len() <= 40 && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')).then(|| c.to_string())
}

pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        // Never follow redirects: the bearer token must only go to the configured origin.
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("DukaanDesk-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("http client")
}

fn endpoint(base: &Url, path: &str) -> Result<Url> {
    let s = format!("{}{}", base.as_str().trim_end_matches('/'), path);
    Url::parse(&s).map_err(|_| Error::invalid("bad apiBase"))
}

fn lock(store: &Mutex<Store>) -> std::sync::MutexGuard<'_, Store> {
    // A panic while holding the lock leaves SQLite consistent (transactions), so recover.
    store.lock().unwrap_or_else(|p| p.into_inner())
}

/// Read a body with a size cap.
async fn read_body(mut resp: reqwest::Response) -> Result<Vec<u8>> {
    if let Some(len) = resp.content_length() {
        if len as usize > MAX_RESPONSE_BYTES {
            return Err(Error::Server("server response is too large".into()));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(Error::Server("server response is too large".into()));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Human message for a non-2xx answer, using the API's `{error, message}` shape when present.
fn http_error(status: reqwest::StatusCode, body: &[u8]) -> String {
    let parsed: Option<Value> = serde_json::from_slice(body).ok();
    let msg = parsed
        .as_ref()
        .and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| status.canonical_reason().unwrap_or("error").to_string());
    if status == reqwest::StatusCode::UNAUTHORIZED {
        let code = parsed
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(Value::as_str);
        if code == Some("mfa_setup_required") {
            return "Your business now asks everyone to use two-factor sign-in. Please sign in again to set it up. Your offline changes are kept.".into();
        }
        return "Your session has ended. Please sign in again. Your offline changes are kept."
            .into();
    }
    format!(
        "HTTP {}: {}",
        status.as_u16(),
        validate::truncate(&msg, 300)
    )
}

enum PushOutcome {
    /// Server answered; continue.
    Answered { accepted: usize },
    /// Couldn't reach the server; stop and don't pull.
    Unreachable(String),
    /// Server answered with an error that affects every op (403, 5xx); stop pushing.
    Rejected(String),
    /// Server answered 401: the session is over. Every op stays queued as it was.
    SessionEnded(String, String),
}

async fn push_batch(
    store: &Mutex<Store>,
    http: &reqwest::Client,
    url: &Url,
    token: &str,
    batch: &[OutboxOp],
) -> Result<PushOutcome> {
    let ops: Vec<Value> = batch.iter().map(|o| json!(o.op)).collect();
    let resp = http
        .post(url.clone())
        .bearer_auth(token)
        .json(&json!({ "ops": ops }))
        .send()
        .await;
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            let msg = Error::from(e).to_string();
            let mut s = lock(store);
            for o in batch {
                s.op_unsent(&o.op.op_id, &msg)?;
            }
            return Ok(PushOutcome::Unreachable(msg));
        }
    };
    let status = resp.status();
    let body = match read_body(resp).await {
        Ok(b) => b,
        Err(e) => {
            let msg = e.to_string();
            let mut s = lock(store);
            for o in batch {
                s.op_unsent(&o.op.op_id, &msg)?;
            }
            return Ok(PushOutcome::Unreachable(msg));
        }
    };
    if !status.is_success() {
        let msg = http_error(status, &body);
        let mut s = lock(store);
        for o in batch {
            if status == reqwest::StatusCode::UNAUTHORIZED {
                s.op_unsent(&o.op.op_id, &msg)?; // not the op's fault
            } else {
                s.op_failed(&o.op.op_id, &msg)?;
            }
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            let code = error_code(&body).unwrap_or_else(|| "unauthorized".into());
            return Ok(PushOutcome::SessionEnded(msg, code));
        }
        return Ok(PushOutcome::Rejected(msg));
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let Some(results) = parsed.get("results").and_then(Value::as_array) else {
        let msg = "server sent no sync results".to_string();
        let mut s = lock(store);
        for o in batch {
            s.op_failed(&o.op.op_id, &msg)?;
        }
        return Ok(PushOutcome::Rejected(msg));
    };
    let by_id: HashMap<&str, &Value> = results
        .iter()
        .filter_map(|r| Some((r.get("op_id")?.as_str()?, r)))
        .collect();

    let mut accepted = 0;
    let mut s = lock(store);
    for o in batch {
        match by_id.get(o.op.op_id.as_str()) {
            Some(r) if r.get("ok").and_then(Value::as_bool) == Some(true) => {
                s.op_done(&o.op.op_id)?;
                accepted += 1;
                // Keep the cache in step with the server's copy of the record.
                if o.op.action != "delete" {
                    if let Some(rec) = r.get("record").filter(|v| v.get("id").is_some()) {
                        let server_id = rec.get("id").map(|v| match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        });
                        if let (Some(local), Some(server)) = (&o.op.id, &server_id) {
                            if local != server {
                                s.cache_delete(&o.op.entity, local)?;
                            }
                        }
                        let _ =
                            s.apply_pulled(&o.op.entity, std::slice::from_ref(rec), &now_rfc3339());
                    }
                }
            }
            Some(r) => {
                let err = r
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("rejected by server");
                s.op_failed(&o.op.op_id, err)?;
            }
            None => s.op_failed(&o.op.op_id, "server sent no result for this change")?,
        }
    }
    Ok(PushOutcome::Answered { accepted })
}

/// Why a pull failed: the message, and the API's code when the server said the session is over.
struct PullFailed(String, Option<String>);

async fn pull(
    store: &Mutex<Store>,
    http: &reqwest::Client,
    base: &Url,
    token: &str,
) -> Result<std::result::Result<usize, PullFailed>> {
    let mut url = endpoint(base, "/api/sync/pull")?;
    let since = lock(store).meta_get(META_LAST_SYNC)?;
    if let Some(since) = since {
        url.query_pairs_mut().append_pair("since", &since);
    }
    let resp = match http.get(url).bearer_auth(token).send().await {
        Ok(r) => r,
        Err(e) => return Ok(Err(PullFailed(Error::from(e).to_string(), None))),
    };
    let status = resp.status();
    let body = match read_body(resp).await {
        Ok(b) => b,
        Err(e) => return Ok(Err(PullFailed(e.to_string(), None))),
    };
    if !status.is_success() {
        let ended = (status == reqwest::StatusCode::UNAUTHORIZED)
            .then(|| error_code(&body).unwrap_or_else(|| "unauthorized".into()));
        return Ok(Err(PullFailed(http_error(status, &body), ended)));
    }
    let Ok(Value::Object(payload)) = serde_json::from_slice::<Value>(&body) else {
        return Ok(Err(PullFailed(
            "server sent an unreadable pull response".into(),
            None,
        )));
    };
    let server_time = payload
        .get("server_time")
        .and_then(Value::as_str)
        .filter(|t| chrono::DateTime::parse_from_rfc3339(t).is_ok())
        .map(str::to_string);
    let Some(server_time) = server_time else {
        return Ok(Err(PullFailed(
            "server sent no valid server_time".into(),
            None,
        )));
    };
    let mut s = lock(store);
    let mut n = 0;
    for entity in ALLOWED_ENTITIES {
        if let Some(rows) = payload.get(*entity).and_then(Value::as_array) {
            n += s.apply_pulled(entity, rows, &server_time)?;
        }
    }
    s.meta_set(META_LAST_SYNC, Some(&server_time))?;
    Ok(Ok(n))
}

/// One full sync: push every sendable op (in batches of 100), then pull changes.
/// Network and server problems are reported in `errors`; only local database failures
/// are returned as `Err`.
pub async fn sync(
    store: &Mutex<Store>,
    http: &reqwest::Client,
    base: &Url,
    token: &str,
) -> Result<SyncReport> {
    validate::validate_token(token)?;
    let mut report = SyncReport::default();
    let push_url = endpoint(base, "/api/sync")?;
    let mut sent: std::collections::HashSet<String> = Default::default();

    for _ in 0..MAX_BATCHES {
        // Skip ops already tried in this run (failed ones stay queued for the next run).
        let batch: Vec<OutboxOp> = lock(store)
            .next_batch(BATCH_SIZE + sent.len())?
            .into_iter()
            .filter(|o| !sent.contains(&o.op.op_id))
            .take(BATCH_SIZE)
            .collect();
        if batch.is_empty() {
            break;
        }
        sent.extend(batch.iter().map(|o| o.op.op_id.clone()));
        match push_batch(store, http, &push_url, token, &batch).await? {
            PushOutcome::Answered { accepted } => {
                report.reached_server = true;
                report.pushed += accepted;
                let failed = batch.len() - accepted;
                if failed > 0 {
                    report.errors.push(format!(
                        "{failed} change(s) were not accepted and are kept to retry"
                    ));
                }
            }
            PushOutcome::Rejected(msg) => {
                report.reached_server = true;
                report.errors.push(msg);
                return Ok(report);
            }
            PushOutcome::SessionEnded(msg, code) => {
                report.reached_server = true;
                report.session_ended = true;
                report.end_reason = Some(code);
                report.errors.push(msg);
                return Ok(report);
            }
            PushOutcome::Unreachable(msg) => {
                report.errors.push(format!("Can't reach the server: {msg}"));
                return Ok(report);
            }
        }
    }

    match pull(store, http, base, token).await? {
        Ok(n) => {
            report.reached_server = true;
            report.pulled = n;
        }
        Err(PullFailed(msg, ended)) => {
            if let Some(code) = ended {
                report.reached_server = true;
                report.session_ended = true;
                report.end_reason = Some(code);
                report.errors.push(msg);
            } else {
                report.errors.push(format!("Pull failed: {msg}"));
            }
        }
    }
    let stuck = lock(store).stuck_count()?;
    if stuck > 0 {
        report.errors.push(format!(
            "{stuck} change(s) failed {} times and are no longer retried automatically",
            crate::store::MAX_ATTEMPTS
        ));
    }
    Ok(report)
}

/// Quick reachability probe used by `offline_status`.
pub async fn probe(http: &reqwest::Client, base: &Url) -> bool {
    let Ok(url) = endpoint(base, "/api/health") else {
        return false;
    };
    matches!(
        http.get(url).timeout(Duration::from_secs(3)).send().await,
        Ok(r) if r.status().is_success()
    )
}

#[cfg(test)]
pub(crate) mod mock {
    //! A tiny single-purpose HTTP/1.1 server on std::net that mimics the DukaanDesk sync API
    //! (idempotent by op_id, server-assigned ids, rejects ops whose data has `"fail": true`).
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    pub struct State {
        /// op_id -> first result (what the real server keeps in sync_ops).
        pub results: HashMap<String, Value>,
        /// How many times each op was actually applied (must stay 1).
        pub applied: HashMap<String, usize>,
        /// entity -> rows the pull returns.
        pub rows: HashMap<String, Vec<Value>>,
        pub requests: Vec<(String, String, Option<String>)>, // method, path+query, auth
        pub push_batches: Vec<usize>,
        /// Apply the next push but answer 500 (simulates a lost response).
        pub drop_next_push_response: bool,
        pub server_time: String,
        pub next_id: u64,
        pub token: String,
        /// Answer every call with 401 and this body (the session was ended by the server).
        pub ended: Option<Value>,
    }

    pub struct MockServer {
        pub base: String,
        pub state: Arc<Mutex<State>>,
    }

    impl MockServer {
        pub fn start(token: &str) -> MockServer {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let state = Arc::new(Mutex::new(State {
                server_time: "2026-12-18T10:00:00Z".into(),
                token: token.into(),
                ..Default::default()
            }));
            let st = state.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(stream) = stream else { continue };
                    let st = st.clone();
                    std::thread::spawn(move || {
                        let _ = handle(stream, &st);
                    });
                }
            });
            MockServer { base, state }
        }
    }

    fn handle(mut stream: TcpStream, st: &Arc<Mutex<State>>) -> std::io::Result<()> {
        let mut reader = BufReader::new(stream.try_clone()?);
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 {
                return Ok(());
            }
            let mut parts = line.split_whitespace();
            let method = parts.next().unwrap_or("").to_string();
            let target = parts.next().unwrap_or("").to_string();
            let mut len = 0usize;
            let mut auth = None;
            loop {
                let mut h = String::new();
                reader.read_line(&mut h)?;
                let h = h.trim_end();
                if h.is_empty() {
                    break;
                }
                let (k, v) = h.split_once(':').unwrap_or((h, ""));
                match k.to_ascii_lowercase().as_str() {
                    "content-length" => len = v.trim().parse().unwrap_or(0),
                    "authorization" => auth = Some(v.trim().to_string()),
                    _ => {}
                }
            }
            let mut body = vec![0; len];
            reader.read_exact(&mut body)?;
            let (status, out) = route(st, &method, &target, auth, &body);
            let out = out.to_string();
            write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{out}",
                out.len()
            )?;
            stream.flush()?;
        }
    }

    fn route(
        st: &Arc<Mutex<State>>,
        method: &str,
        target: &str,
        auth: Option<String>,
        body: &[u8],
    ) -> (u16, Value) {
        let mut s = st.lock().unwrap();
        s.requests
            .push((method.into(), target.into(), auth.clone()));
        if method == "GET" && target == "/api/health" {
            return (200, json!({"ok": true}));
        }
        if let Some(body) = s.ended.clone() {
            return (401, body);
        }
        if auth.as_deref() != Some(&format!("Bearer {}", s.token)) {
            return (
                401,
                json!({"error": "unauthorized", "message": "Sign in again"}),
            );
        }
        let path = target.split('?').next().unwrap_or("");
        match (method, path) {
            ("POST", "/api/sync") => {
                let v: Value = serde_json::from_slice(body).unwrap();
                let ops = v["ops"].as_array().cloned().unwrap_or_default();
                s.push_batches.push(ops.len());
                let mut results = vec![];
                for op in ops {
                    let op_id = op["op_id"].as_str().unwrap_or("").to_string();
                    if let Some(prev) = s.results.get(&op_id) {
                        let mut m = prev.clone();
                        m["duplicate"] = json!(true);
                        results.push(m);
                        continue;
                    }
                    *s.applied.entry(op_id.clone()).or_default() += 1;
                    let res = if op["data"]["fail"] == json!(true) {
                        json!({"op_id": op_id, "ok": false, "error": "phone is required"})
                    } else {
                        s.next_id += 1;
                        let id = op["id"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or(format!("srv-{}", s.next_id));
                        let mut rec = op["data"].clone();
                        rec["id"] = json!(id);
                        rec["updated_at"] = json!(s.server_time.clone());
                        if op["action"] != "delete" {
                            s.rows
                                .entry(op["entity"].as_str().unwrap().into())
                                .or_default()
                                .push(rec.clone());
                        }
                        json!({"op_id": op_id, "ok": true, "record": rec})
                    };
                    s.results.insert(op_id, res.clone());
                    results.push(res);
                }
                if s.drop_next_push_response {
                    s.drop_next_push_response = false;
                    return (500, json!({"error": "internal", "message": "boom"}));
                }
                (
                    200,
                    json!({"results": results, "server_time": s.server_time}),
                )
            }
            ("GET", "/api/sync/pull") => {
                let mut out = json!({"server_time": s.server_time});
                for (k, v) in &s.rows {
                    out[k] = json!(v);
                }
                // something the client must ignore
                out["users"] = json!([{"id": "u1", "email": "x@y.z"}]);
                (200, out)
            }
            _ => (404, json!({"error": "not_found", "message": "no route"})),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::mock::MockServer;
    use super::*;
    use crate::store::Op;
    use serde_json::json;

    const TOKEN: &str = "test-token-123";

    fn op(op_id: &str, entity: &str, action: &str, id: Option<&str>, data: Value) -> Op {
        Op {
            op_id: op_id.into(),
            entity: entity.into(),
            action: action.into(),
            id: id.map(Into::into),
            data,
        }
    }

    fn setup() -> (MockServer, Mutex<Store>, reqwest::Client, Url) {
        let server = MockServer::start(TOKEN);
        let base = validate::validate_api_base(&server.base).unwrap();
        (
            server,
            Mutex::new(Store::open_in_memory().unwrap()),
            http_client(),
            base,
        )
    }

    #[tokio::test]
    async fn push_then_pull() {
        let (server, store, http, base) = setup();
        {
            let mut s = store.lock().unwrap();
            s.queue_op(op(
                "op-1",
                "contacts",
                "create",
                Some("c-local"),
                json!({"name": "Ravi"}),
            ))
            .unwrap();
            s.queue_op(op(
                "op-2",
                "tasks",
                "create",
                None,
                json!({"title": "Call Ravi"}),
            ))
            .unwrap();
        }
        server.state.lock().unwrap().rows.insert(
            "deals".into(),
            vec![
                json!({"id": "d1", "title": "AC for Sharma ji", "updated_at": "2026-12-17T10:00:00Z", "deleted_at": null}),
                json!({"id": "d9", "deleted_at": "2026-12-17T11:00:00Z"}),
            ],
        );
        store
            .lock()
            .unwrap()
            .cache_put("deals", &[json!({"id": "d9", "title": "to delete"})])
            .unwrap();

        let r = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert_eq!(r.pushed, 2, "{:?}", r.errors);
        assert!(r.errors.is_empty(), "{:?}", r.errors);
        assert!(r.reached_server);
        assert_eq!(r.pulled, 4, "2 deals + the contact and task created above");

        {
            let s = store.lock().unwrap();
            assert_eq!(s.pending_count().unwrap(), 0);
            assert_eq!(
                s.cache_get("deals", "d1").unwrap().unwrap()["title"],
                "AC for Sharma ji"
            );
            assert!(
                s.cache_get("deals", "d9").unwrap().is_none(),
                "deleted rows removed"
            );
            assert_eq!(
                s.cache_get("contacts", "c-local").unwrap().unwrap()["name"],
                "Ravi"
            );
            assert!(s
                .cache_get("contacts", "c-local")
                .unwrap()
                .unwrap()
                .get("_pending")
                .is_none());
            assert_eq!(s.cache_list("tasks", Some("call ravi")).unwrap().len(), 1);
            assert_eq!(
                s.meta_get(META_LAST_SYNC).unwrap().as_deref(),
                Some("2026-12-18T10:00:00Z")
            );
        }
        {
            let st = server.state.lock().unwrap();
            assert!(st
                .requests
                .iter()
                .all(|(_, _, a)| a.as_deref() == Some("Bearer test-token-123")));
            let pull_req = st
                .requests
                .iter()
                .find(|(_, p, _)| p.starts_with("/api/sync/pull"))
                .unwrap();
            assert_eq!(pull_req.1, "/api/sync/pull", "first pull has no since");
        }

        // second sync sends `since`
        sync(&store, &http, &base, TOKEN).await.unwrap();
        let st = server.state.lock().unwrap();
        let last = st
            .requests
            .iter()
            .rev()
            .find(|(_, p, _)| p.starts_with("/api/sync/pull"))
            .unwrap();
        assert_eq!(last.1, "/api/sync/pull?since=2026-12-18T10%3A00%3A00Z");
        assert_eq!(st.push_batches.len(), 1, "nothing to push the second time");
    }

    #[tokio::test]
    async fn resend_is_idempotent() {
        let (server, store, http, base) = setup();
        store
            .lock()
            .unwrap()
            .queue_op(op(
                "op-same",
                "khata",
                "create",
                None,
                json!({"amount_paise": 50000}),
            ))
            .unwrap();
        // The server applies the op but the answer is lost (500).
        server.state.lock().unwrap().drop_next_push_response = true;
        let r1 = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert_eq!(r1.pushed, 0);
        assert!(!r1.errors.is_empty());
        assert_eq!(
            store.lock().unwrap().pending_count().unwrap(),
            1,
            "kept for resend"
        );
        let o = &store.lock().unwrap().outbox_all().unwrap()[0];
        assert_eq!(o.attempts, 1);
        assert!(o.last_error.as_deref().unwrap().contains("HTTP 500"));

        // Resend with the same op_id: the server answers with its first result.
        let r2 = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert_eq!(r2.pushed, 1, "{:?}", r2.errors);
        assert_eq!(store.lock().unwrap().pending_count().unwrap(), 0);
        assert_eq!(
            server.state.lock().unwrap().applied["op-same"],
            1,
            "applied exactly once"
        );

        // Queuing the same op_id again locally is also a no-op.
        let mut s = store.lock().unwrap();
        s.queue_op(op("op-x", "calls", "create", None, json!({})))
            .unwrap();
        assert_eq!(
            s.queue_op(op("op-x", "calls", "create", None, json!({})))
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn partial_failure_stays_in_outbox() {
        let (server, store, http, base) = setup();
        {
            let mut s = store.lock().unwrap();
            s.queue_op(op(
                "good-1",
                "contacts",
                "create",
                None,
                json!({"name": "A"}),
            ))
            .unwrap();
            s.queue_op(op(
                "bad-1",
                "contacts",
                "create",
                None,
                json!({"name": "B", "fail": true}),
            ))
            .unwrap();
            s.queue_op(op("good-2", "visits", "create", None, json!({"note": "C"})))
                .unwrap();
        }
        let r = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert_eq!(r.pushed, 2);
        assert_eq!(r.errors.len(), 1, "{:?}", r.errors);
        let out = store.lock().unwrap().outbox_all().unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].op.op_id, "bad-1");
        assert_eq!(out[0].attempts, 1);
        assert_eq!(out[0].last_error.as_deref(), Some("phone is required"));
        assert_eq!(server.state.lock().unwrap().applied.get("good-1"), Some(&1));

        // Next sync resends only the failed op, and bumps attempts again.
        let r = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert_eq!(r.pushed, 0);
        assert_eq!(store.lock().unwrap().outbox_all().unwrap()[0].attempts, 2);
        assert_eq!(
            server.state.lock().unwrap().applied["bad-1"],
            1,
            "server dedups by op_id"
        );
    }

    #[tokio::test]
    async fn batches_of_100() {
        let (server, store, http, base) = setup();
        {
            let mut s = store.lock().unwrap();
            for i in 0..250 {
                s.queue_op(op(
                    &format!("op-{i:03}"),
                    "tasks",
                    "create",
                    None,
                    json!({"title": i}),
                ))
                .unwrap();
            }
        }
        let r = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert_eq!(r.pushed, 250, "{:?}", r.errors);
        assert_eq!(
            server.state.lock().unwrap().push_batches,
            vec![100, 100, 50]
        );
    }

    #[tokio::test]
    async fn unauthorized_and_unreachable_keep_everything() {
        let (server, store, http, base) = setup();
        store
            .lock()
            .unwrap()
            .queue_op(op("o1", "deals", "create", None, json!({"title": "x"})))
            .unwrap();
        let r = sync(&store, &http, &base, "wrong-token").await.unwrap();
        assert_eq!(r.pushed, 0);
        assert!(r.errors[0].contains("sign in again"), "{:?}", r.errors);
        let o = &store.lock().unwrap().outbox_all().unwrap()[0];
        assert_eq!(o.attempts, 0, "a 401 is not the op's fault");
        assert!(
            server
                .state
                .lock()
                .unwrap()
                .requests
                .iter()
                .all(|(_, p, _)| p == "/api/sync"),
            "no pull after 401"
        );

        // Nothing listens on this port.
        let dead = validate::validate_api_base("http://127.0.0.1:9").unwrap();
        let r = sync(&store, &http, &dead, TOKEN).await.unwrap();
        assert!(!r.reached_server);
        assert!(r.errors[0].starts_with("Can't reach the server"));
        let o = &store.lock().unwrap().outbox_all().unwrap()[0];
        assert_eq!(o.attempts, 0, "being offline doesn't use up retries");
        assert!(o.last_error.is_some());
        assert!(!probe(&http, &dead).await);
        assert!(probe(&http, &base).await);
    }

    #[tokio::test]
    async fn session_ended_by_the_server_keeps_queued_changes() {
        let (server, store, http, base) = setup();
        // A business that now requires two-factor: every call answers 401 mfa_setup_required.
        server.state.lock().unwrap().ended = Some(
            json!({"error": "mfa_setup_required", "message": "Your business asks everyone to set up two-factor sign-in"}),
        );
        {
            let mut s = store.lock().unwrap();
            s.queue_op(op(
                "q1",
                "contacts",
                "create",
                Some("c1"),
                json!({"name": "Asha"}),
            ))
            .unwrap();
            s.queue_op(op("q2", "tasks", "create", None, json!({"title": "Call"})))
                .unwrap();
        }
        let r = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert!(r.session_ended);
        assert_eq!(r.pushed, 0);
        assert!(r.errors[0].contains("two-factor"), "{:?}", r.errors);
        assert!(r.errors[0].contains("offline changes are kept"));
        let all = store.lock().unwrap().outbox_all().unwrap();
        assert_eq!(all.len(), 2, "nothing dropped");
        assert!(
            all.iter().all(|o| o.attempts == 0),
            "a 401 uses up no retries"
        );
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["session_ended"], json!(true), "the web app is told");
        assert_eq!(v["end_reason"], json!("mfa_setup_required"), "and why");

        // Nothing queued: the 401 on the pull ends the session too (password reset signs everyone out).
        let (server2, store2, http2, base2) = setup();
        server2.state.lock().unwrap().ended =
            Some(json!({"error": "unauthorized", "message": "Please sign in again"}));
        let r = sync(&store2, &http2, &base2, TOKEN).await.unwrap();
        assert!(r.session_ended);
        assert!(
            r.errors[0].starts_with("Your session has ended"),
            "{:?}",
            r.errors
        );
        assert!(store2
            .lock()
            .unwrap()
            .meta_get(META_LAST_SYNC)
            .unwrap()
            .is_none());

        // After signing in again (same person), the same queue goes through.
        server.state.lock().unwrap().ended = None;
        let r = sync(&store, &http, &base, TOKEN).await.unwrap();
        assert!(!r.session_ended);
        assert!(serde_json::to_value(&r)
            .unwrap()
            .get("end_reason")
            .is_none());
        assert_eq!(r.pushed, 2);
        assert_eq!(store.lock().unwrap().pending_count().unwrap(), 0);
    }

    #[tokio::test]
    async fn rejects_bad_token_values() {
        let (_server, store, http, base) = setup();
        assert!(sync(&store, &http, &base, "").await.is_err());
        assert!(sync(&store, &http, &base, "a\r\nX: y").await.is_err());
    }
}
