//! Invoice printing helpers: HTML sanitising and the response served to the print window.
//!
//! The invoice HTML comes from `GET /api/documents/{id}/print` and contains customer-entered
//! text, so it is treated as untrusted. It is shown in a separate window that has
//! - JavaScript disabled in the webview,
//! - a `Content-Security-Policy` response header with `script-src 'none'` and no network
//!   access except Google Fonts,
//! - no Tauri capabilities (it cannot call any command),
//! - navigation locked to its own page,
//!
//! and the HTML itself has `<script>`, `<iframe>`, `<object>`, `<embed>`, `<base>`, `<form>`
//! elements and `<meta http-equiv>` removed before it is served.

/// CSP for the print page. Inline styles are needed by invoice templates.
pub const PRINT_CSP: &str = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; \
font-src data: https://fonts.gstatic.com; img-src data: blob:; connect-src 'none'; frame-src 'none'; \
object-src 'none'; base-uri 'none'; form-action 'none'";

/// Elements removed together with their content.
const STRIP_WITH_CONTENT: &[&str] = &["script", "iframe", "object", "noscript", "template", "form"];
/// Void/self-contained elements removed (just the tag).
const STRIP_TAG: &[&str] = &["embed", "base", "link", "frame", "frameset", "applet"];

fn starts_with_tag(lower: &str, at: usize, name: &str) -> bool {
    let rest = &lower[at..];
    if !rest.starts_with('<') {
        return false;
    }
    let after = &rest[1..];
    if !after.starts_with(name) {
        return false;
    }
    matches!(
        after.as_bytes().get(name.len()),
        None | Some(b' ' | b'>' | b'/' | b'\t' | b'\n' | b'\r' | b'\x0c')
    )
}

fn tag_end(lower: &str, from: usize) -> usize {
    lower[from..]
        .find('>')
        .map(|i| from + i + 1)
        .unwrap_or(lower.len())
}

/// Remove active content from invoice HTML. Not a general-purpose sanitiser: the page is
/// also loaded with JavaScript disabled and a `script-src 'none'` CSP, this is defence in
/// depth (and keeps `<link>` from loading remote styles, since fonts come via @import in
/// the template's <style> or not at all).
pub fn sanitize_invoice_html(html: &str) -> String {
    // ASCII lowercase keeps byte offsets identical to the original.
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len());
    let mut i = 0;
    'outer: while i < html.len() {
        if lower.as_bytes()[i] == b'<' {
            for name in STRIP_WITH_CONTENT {
                if starts_with_tag(&lower, i, name) {
                    let close = format!("</{name}");
                    i = match lower[i..].find(&close) {
                        Some(j) => tag_end(&lower, i + j),
                        None => html.len(),
                    };
                    continue 'outer;
                }
            }
            for name in STRIP_TAG {
                if starts_with_tag(&lower, i, name) {
                    i = tag_end(&lower, i);
                    continue 'outer;
                }
            }
            if starts_with_tag(&lower, i, "meta") {
                let end = tag_end(&lower, i);
                if lower[i..end].contains("http-equiv") {
                    i = end;
                    continue 'outer;
                }
            }
        }
        let ch = html[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_scripts_and_active_content() {
        let html = r#"<html><head><title>Invoice INV-1</title>
<SCRIPT>alert(1)</SCRIPT><script src="https://evil.example/x.js"></script>
<meta http-equiv="refresh" content="0;url=https://evil.example">
<meta charset="utf-8"><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/a.css">
<style>body{font-family:Mukta}</style></head>
<body><h1>Gupta Electronics</h1><p>₹1,23,456.00 — धन्यवाद</p>
<iframe src="https://evil.example"></iframe><object data="x"></object><embed src="y">
<form action="https://evil.example"><input name=a></form>
<scripts>not a script tag</scripts>
<script
>multi
line</script ></body></html>"#;
        let out = sanitize_invoice_html(html);
        let lower = out
            .to_lowercase()
            .replace("<scripts>not a script tag</scripts>", "");
        for bad in [
            "<script",
            "alert(1)",
            "evil.example",
            "<iframe",
            "<object",
            "<embed",
            "<base",
            "<link",
            "<form",
            "http-equiv",
            "multi",
        ] {
            assert!(!lower.contains(bad), "{bad} survived: {out}");
        }
        assert!(out.contains("<meta charset=\"utf-8\">"));
        assert!(out.contains("<style>body{font-family:Mukta}</style>"));
        assert!(out.contains("₹1,23,456.00 — धन्यवाद"));
        assert!(
            out.contains("<scripts>not a script tag</scripts>"),
            "only exact tag names are stripped"
        );
    }

    #[test]
    fn unclosed_script_drops_the_rest() {
        assert_eq!(
            sanitize_invoice_html("<p>a</p><script>alert(1)"),
            "<p>a</p>"
        );
    }
}
