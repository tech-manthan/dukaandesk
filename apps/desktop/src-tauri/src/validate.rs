//! Input validation shared by the commands and the sync engine.
//!
//! Everything that arrives from the webview is treated as untrusted: a script injected into
//! the page must not be able to grow the database without bound, write rows for tables we
//! don't sync, or point the sync engine (which holds the bearer token) at another server.

use crate::error::{Error, Result};
use url::Url;

/// Entities the desktop caches and queues. Matches the server's sync resources
/// (`apps/api/internal/api/mount_core.go` `syncResources`).
pub const ALLOWED_ENTITIES: &[&str] = &[
    "contacts", "deals", "tasks", "visits", "calls", "khata", "products",
];

pub const ALLOWED_ACTIONS: &[&str] = &["create", "update", "delete"];

pub const MAX_ID_LEN: usize = 128;
pub const MAX_ROW_BYTES: usize = 512 * 1024;
pub const MAX_ROWS_PER_PUT: usize = 5_000;
/// Total JSON size of one `cache_put` call (5,000 rows of 512 KB would be 2.5 GB).
pub const MAX_PUT_BYTES: usize = 32 * 1024 * 1024;
/// Total size of queued change data, so 10,000 ops of 512 KB (5 GB) can't fill the disk.
pub const MAX_OUTBOX_BYTES: i64 = 64 * 1024 * 1024;
/// Print windows open at once (each holds up to 5 MB of HTML until it closes).
pub const MAX_OPEN_PRINT_WINDOWS: usize = 4;
pub const MAX_QUERY_LEN: usize = 200;
pub const MAX_TOKEN_LEN: usize = 4_096;
pub const MAX_PRINT_HTML_BYTES: usize = 5 * 1024 * 1024;
/// Hard cap on queued offline changes so a runaway page can't fill the disk.
pub const MAX_PENDING_OPS: u64 = 10_000;

/// The default API origin, set at build time with `DUKAANDESK_API_URL`
/// (the npm scripts pass the same value to the web build as `VITE_API_URL`).
pub fn default_api_base() -> &'static str {
    option_env!("DUKAANDESK_API_URL").unwrap_or("http://localhost:8080")
}

pub fn validate_entity(entity: &str) -> Result<&'static str> {
    ALLOWED_ENTITIES
        .iter()
        .copied()
        .find(|e| *e == entity)
        .ok_or_else(|| Error::invalid(format!("unknown entity '{}'", truncate(entity, 40))))
}

pub fn validate_action(action: &str) -> Result<&'static str> {
    ALLOWED_ACTIONS
        .iter()
        .copied()
        .find(|a| *a == action)
        .ok_or_else(|| Error::invalid(format!("unknown action '{}'", truncate(action, 40))))
}

/// Record ids and op ids: short, printable, no control characters.
pub fn validate_id(kind: &str, id: &str) -> Result<()> {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(Error::invalid(format!(
            "{kind} must be 1-{MAX_ID_LEN} characters"
        )));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return Err(Error::invalid(format!(
            "{kind} may only use letters, digits, '-', '_', '.' and ':'"
        )));
    }
    Ok(())
}

/// Accepts only absolute `http://` or `https://` URLs with a host, no user:password part,
/// no query and no fragment. Returns the URL normalised without a trailing slash on the path.
pub fn validate_api_base(raw: &str) -> Result<Url> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > 2048 {
        return Err(Error::invalid("apiBase must be an http(s) URL"));
    }
    let url = Url::parse(raw).map_err(|_| Error::invalid("apiBase must be an http(s) URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Error::invalid(
            "apiBase must start with http:// or https://",
        ));
    }
    if url.host_str().map(str::is_empty).unwrap_or(true) {
        return Err(Error::invalid("apiBase must include a host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Error::invalid(
            "apiBase must not contain a user name or password",
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(Error::invalid(
            "apiBase must not contain a query or fragment",
        ));
    }
    let mut url = url;
    let path = url.path().trim_end_matches('/').to_string();
    url.set_path(&path);
    Ok(url)
}

/// `scheme://host[:port]` for comparing origins (default ports are dropped by `url`).
pub fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// The sync engine only talks to the API origin the app was built for (the same origin the
/// CSP allows the web app to `fetch`). Debug builds also accept loopback origins so the dev
/// API can run on any port.
pub fn origin_allowed(url: &Url, allowed: &[String]) -> bool {
    let origin = origin_of(url);
    if allowed.contains(&origin) {
        return true;
    }
    cfg!(debug_assertions) && is_loopback(url)
}

pub fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Origins the sync engine may contact, from the build-time default.
pub fn allowed_origins() -> Vec<String> {
    validate_api_base(default_api_base())
        .map(|u| vec![origin_of(&u)])
        .unwrap_or_default()
}

pub fn validate_token(token: &str) -> Result<()> {
    if token.is_empty() || token.len() > MAX_TOKEN_LEN {
        return Err(Error::invalid("token is empty or too long"));
    }
    // Must be usable as an HTTP header value: visible ASCII only.
    if !token.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err(Error::invalid(
            "token contains characters that are not allowed",
        ));
    }
    Ok(())
}

pub fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entities() {
        for e in ALLOWED_ENTITIES {
            assert!(validate_entity(e).is_ok());
        }
        for bad in [
            "",
            "users",
            "Contacts",
            "contacts;drop",
            "../contacts",
            "notes",
            "tenants",
        ] {
            assert!(validate_entity(bad).is_err(), "{bad} should be rejected");
        }
    }

    #[test]
    fn actions() {
        assert!(validate_action("create").is_ok());
        assert!(validate_action("upsert").is_err());
    }

    #[test]
    fn ids() {
        assert!(validate_id("id", "0b6e69a1-1234-4abc-9def-123456789012").is_ok());
        assert!(validate_id("id", "42").is_ok());
        assert!(validate_id("id", "").is_err());
        assert!(validate_id("id", "a b").is_err());
        assert!(validate_id("id", "x\n").is_err());
        assert!(validate_id("id", &"a".repeat(MAX_ID_LEN + 1)).is_err());
    }

    #[test]
    fn api_base_accepts_http_and_https() {
        assert_eq!(
            validate_api_base("http://localhost:8080").unwrap().as_str(),
            "http://localhost:8080/"
        );
        assert_eq!(
            validate_api_base(" https://api.dukaandesk.in/ ")
                .unwrap()
                .as_str(),
            "https://api.dukaandesk.in/"
        );
        assert_eq!(
            validate_api_base("https://x.example/crm/").unwrap().path(),
            "/crm"
        );
    }

    #[test]
    fn api_base_rejects_other_schemes_and_tricks() {
        for bad in [
            "",
            "localhost:8080",
            "ftp://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/plain,hi",
            "tauri://localhost",
            "ws://localhost:8080",
            "http://user:pass@example.com",
            "http://example.com/?a=1",
            "http://example.com/#x",
            "http://",
        ] {
            assert!(validate_api_base(bad).is_err(), "{bad} should be rejected");
        }
    }

    #[test]
    fn origin_allowlist() {
        let allowed = vec!["https://api.dukaandesk.in".to_string()];
        let ok = validate_api_base("https://api.dukaandesk.in/").unwrap();
        let other = validate_api_base("https://evil.example").unwrap();
        let wrong_scheme = validate_api_base("http://api.dukaandesk.in").unwrap();
        assert!(origin_allowed(&ok, &allowed));
        assert!(!origin_allowed(&other, &allowed));
        assert!(!origin_allowed(&wrong_scheme, &allowed));
        let lo = validate_api_base("http://127.0.0.1:9999").unwrap();
        assert_eq!(origin_allowed(&lo, &allowed), cfg!(debug_assertions));
    }

    #[test]
    fn tokens() {
        assert!(validate_token("abc.def-ghi_123").is_ok());
        assert!(validate_token("").is_err());
        assert!(validate_token("abc\r\nX-Evil: 1").is_err());
        assert!(validate_token("with space").is_err());
        assert!(validate_token(&"a".repeat(MAX_TOKEN_LEN + 1)).is_err());
    }
}
