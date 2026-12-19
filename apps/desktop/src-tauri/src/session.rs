//! Whose offline copy this is, and what happens to it when a session ends.
//!
//! Two different ways out of a session:
//! - The person signs out (`save_token(null)`): queued changes get one last chance, then the
//!   offline copy is wiped, so the next person on this computer never sees this business.
//! - The server ends the session (`end_session`, or a 401 during sync): after a password reset
//!   every device is signed out, and a business that starts requiring two-factor sign-in
//!   answers `401 mfa_setup_required`. The person did nothing wrong and may have changes made
//!   offline that were never sent. The token is dropped (so the app shows the sign-in screen
//!   and stops syncing with a dead session) but the offline copy and its queue are kept.
//!
//! When someone signs in again, the copy is kept only if it is the same person in the same
//! business (the queued changes are then sent with their new session). Anyone else gets a
//! fresh, empty copy. The owner is read from the token's claims without checking its
//! signature: it only decides whether to keep a local copy, never what the server allows.

use serde_json::Value;

/// Meta key holding "<tenant id>:<user id>" of the person the offline copy belongs to.
pub const META_OWNER: &str = "owner";

/// What to do with the offline copy when a new token is saved.
#[derive(Debug, PartialEq, Eq)]
pub enum OnSignIn {
    /// Same person (or no owner recorded yet): keep the cache and the queue.
    Keep,
    /// Someone else: wipe the copy before they use it.
    Wipe,
}

/// "<tid>:<uid>" from a JWT's payload, or None if the token isn't a readable JWT.
pub fn owner_of(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64url_decode(payload)?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    let uid = claims.get("uid")?.as_str().filter(|s| !s.is_empty())?;
    let tid = claims.get("tid").and_then(Value::as_str).unwrap_or("");
    Some(format!("{tid}:{uid}"))
}

/// Keep the offline copy only for the same person. A token we can't read is treated as
/// someone else, because keeping another person's queued changes is the worse mistake.
pub fn on_sign_in(stored_owner: Option<&str>, new_owner: Option<&str>) -> OnSignIn {
    match (stored_owner, new_owner) {
        (None, _) => OnSignIn::Keep,
        (Some(a), Some(b)) if a == b => OnSignIn::Keep,
        _ => OnSignIn::Wipe,
    }
}

/// Minimal base64url (no padding needed) decoder; JWT segments only.
fn base64url_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() > 16 * 1024 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
pub(crate) fn test_token(claims: &str) -> String {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let b = claims.as_bytes();
    let mut s = String::new();
    for chunk in b.chunks(3) {
        let n = chunk.iter().fold(0u32, |a, &x| (a << 8) | x as u32) << (8 * (3 - chunk.len()));
        for i in 0..=chunk.len() {
            s.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    format!("eyJhbGciOiJIUzI1NiJ9.{s}.sig")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_owner_from_the_claims() {
        let t = test_token(r#"{"uid":"u-1","tid":"t-9","role":"owner","ver":3}"#);
        assert_eq!(owner_of(&t).as_deref(), Some("t-9:u-1"));
        let admin = test_token(r#"{"uid":"a-1","role":"superadmin"}"#);
        assert_eq!(owner_of(&admin).as_deref(), Some(":a-1"));
        assert_eq!(owner_of("not-a-jwt"), None);
        assert_eq!(owner_of("a.!!!.c"), None);
        assert_eq!(owner_of(&test_token(r#"{"role":"owner"}"#)), None);
    }

    #[test]
    fn keeps_the_copy_only_for_the_same_person() {
        assert_eq!(on_sign_in(None, Some("t:u")), OnSignIn::Keep);
        assert_eq!(on_sign_in(Some("t:u"), Some("t:u")), OnSignIn::Keep);
        assert_eq!(on_sign_in(Some("t:u"), Some("t:other")), OnSignIn::Wipe);
        assert_eq!(on_sign_in(Some("t:u"), Some("t2:u")), OnSignIn::Wipe);
        assert_eq!(on_sign_in(Some("t:u"), None), OnSignIn::Wipe);
    }
}
