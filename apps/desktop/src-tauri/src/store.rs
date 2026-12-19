//! SQLite offline store: a cache of server rows, an outbox of offline changes, and a small
//! key/value `meta` table (last_sync, api_base).
//!
//! The database file is encrypted with SQLCipher (AES-256, SQLCipher 4 defaults, HMAC per
//! page) using a random 256-bit key from [`crate::dbkey`]. [`Store::open_secure`] handles
//! first run, an older plaintext file (encrypted in place, plaintext overwritten), and a
//! file that can no longer be decrypted (set aside, start empty).
//!
//! All SQL uses bound parameters; entity names are checked against the allow-list before
//! they reach any query.

use crate::dbkey::{DbKey, KeyStore};
use crate::error::{Error, Result};
use crate::validate::{
    self, validate_action, validate_entity, validate_id, MAX_OUTBOX_BYTES, MAX_PENDING_OPS,
    MAX_PUT_BYTES, MAX_QUERY_LEN, MAX_ROWS_PER_PUT, MAX_ROW_BYTES,
};
use rusqlite::{params, Connection, ErrorCode, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS cache (
    entity     TEXT NOT NULL,
    id         TEXT NOT NULL,
    data       TEXT NOT NULL CHECK (json_valid(data)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (entity, id)
);
CREATE INDEX IF NOT EXISTS cache_entity_updated ON cache(entity, updated_at DESC);

CREATE TABLE IF NOT EXISTS outbox (
    op_id      TEXT NOT NULL UNIQUE,
    entity     TEXT NOT NULL,
    action     TEXT NOT NULL CHECK (action IN ('create','update','delete')),
    id         TEXT,
    data       TEXT NOT NULL CHECK (json_valid(data)),
    created_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);
"#;

pub const META_LAST_SYNC: &str = "last_sync";
pub const META_API_BASE: &str = "api_base";

/// Ops that the server has rejected this many times are kept (so nothing is lost and the
/// pending count shows them) but no longer sent automatically.
pub const MAX_ATTEMPTS: i64 = 10;

/// A change made offline, as sent by the web app (`queue_op`) and to `POST /api/sync`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Op {
    pub op_id: String,
    pub entity: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default)]
    pub data: Value,
}

/// An op as stored in the outbox.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct OutboxOp {
    #[serde(flatten)]
    pub op: Op,
    pub created_at: String,
    pub attempts: i64,
    pub last_error: Option<String>,
}

pub struct Store {
    conn: Connection,
    /// The database file (None for in-memory stores).
    path: Option<PathBuf>,
}

/// What [`Store::open_secure`] had to do.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct OpenReport {
    /// No database existed; a new key and an empty database were made.
    pub created: bool,
    /// An older unencrypted database was encrypted; its rows were kept.
    pub migrated_plaintext: bool,
    /// The file couldn't be decrypted (key missing or wrong) and was moved here.
    pub set_aside: Option<PathBuf>,
}

impl OpenReport {
    /// A message for the person, shown in the next sync status `errors`.
    pub fn notice(&self) -> Option<String> {
        self.set_aside.as_ref().map(|_| {
            "The offline copy on this computer could not be unlocked (its key was missing or \
             wrong), so it was set aside and a new one was started. Changes made offline that \
             had not synced yet were lost; everything else downloads again with this sync."
                .to_string()
        })
    }
}

/// First 16 bytes of every unencrypted SQLite 3 file.
pub const PLAINTEXT_HEADER: &[u8; 16] = b"SQLite format 3\0";

#[derive(Debug, PartialEq, Eq)]
enum FileKind {
    Missing,
    Empty,
    Plaintext,
    /// Encrypted (or not a database at all): only a key can tell.
    Opaque,
}

fn file_kind(path: &Path) -> Result<FileKind> {
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(FileKind::Missing),
        Err(e) => return Err(e.into()),
    };
    let mut head = [0u8; 16];
    let mut n = 0;
    while n < head.len() {
        match f.read(&mut head[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(match n {
        0 => FileKind::Empty,
        16 if &head == PLAINTEXT_HEADER => FileKind::Plaintext,
        _ => FileKind::Opaque,
    })
}

/// `<db><suffix>` next to the database, e.g. `dukaandesk.db-wal`.
fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

/// SQLite's own companion files for a database.
const COMPANIONS: &[&str] = &["-wal", "-shm", "-journal"];

/// Overwrite a file's bytes with zeros and flush them (best effort against recovery from
/// free space; SSD wear levelling and copy-on-write file systems can still keep old blocks).
pub fn overwrite_file(path: &Path) -> std::io::Result<()> {
    let mut f = std::fs::OpenOptions::new().write(true).open(path)?;
    let len = f.metadata()?.len();
    let zeros = vec![0u8; 64 * 1024];
    let mut left = len;
    while left > 0 {
        let n = left.min(zeros.len() as u64) as usize;
        f.write_all(&zeros[..n])?;
        left -= n as u64;
    }
    f.sync_all()
}

fn remove_if_exists(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Overwrite then remove (for files that hold plaintext).
fn shred(path: &Path) -> Result<()> {
    if path.exists() {
        overwrite_file(path)?;
    }
    remove_if_exists(path)
}

fn path_str(path: &Path) -> Result<&str> {
    path.to_str()
        .ok_or_else(|| Error::invalid("the app data folder path is not valid UTF-8"))
}

fn is_undecryptable(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt)
    )
}

/// Open `path` and unlock it with `key`. `Ok(None)` means the key doesn't decrypt it.
fn open_keyed(path: &Path, key: &DbKey) -> Result<Option<Connection>> {
    let conn = Connection::open(path)?;
    // Hex digits only, so building the statement can't inject anything; the string is
    // wiped after use.
    let mut sql = zeroize::Zeroizing::new(String::with_capacity(80));
    sql.push_str("PRAGMA key = \"");
    sql.push_str(&key.sql_literal());
    sql.push_str("\";");
    conn.execute_batch(&sql)?;
    drop(sql);
    // A build without SQLCipher would ignore PRAGMA key and write plaintext: refuse.
    let cipher: Option<String> = conn
        .query_row("PRAGMA cipher_version", [], |r| r.get(0))
        .optional()?;
    if cipher.map(|v| v.is_empty()).unwrap_or(true) {
        return Err(Error::invalid(
            "this build has no database encryption (SQLCipher missing)",
        ));
    }
    match conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    }) {
        Ok(_) => {}
        Err(e) if is_undecryptable(&e) => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    conn.pragma_update(None, "secure_delete", "ON")?;
    Ok(Some(conn))
}

/// Row counts of every table, to check an export copied everything.
fn table_counts(conn: &Connection, schema: &str) -> Result<Vec<(String, i64)>> {
    let mut names: Vec<String> = {
        let mut stmt = conn.prepare(&format!(
            "SELECT name FROM {schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ))?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        rows.collect::<std::result::Result<_, _>>()?
    };
    names.sort();
    let mut out = Vec::with_capacity(names.len());
    for name in names {
        // Table names come from sqlite_master; quote them as identifiers.
        let quoted = format!("\"{}\"", name.replace('"', "\"\""));
        let n: i64 = conn.query_row(
            &format!("SELECT count(*) FROM {schema}.{quoted}"),
            [],
            |r| r.get(0),
        )?;
        out.push((name, n));
    }
    Ok(out)
}

/// Encrypt an unencrypted database file in place, keeping every table (outbox, cache,
/// meta). The encrypted copy is written and checked next to it, then swapped in with
/// renames, and the plaintext is overwritten before it is removed.
fn migrate_plaintext(path: &Path, key: &DbKey) -> Result<()> {
    let tmp = sidecar(path, ".encrypting");
    let old = sidecar(path, ".plaintext-old");
    remove_if_exists(&tmp)?;
    for c in COMPANIONS {
        remove_if_exists(&sidecar(&tmp, c))?;
    }
    let counts = {
        let src = Connection::open(path)?;
        src.busy_timeout(std::time::Duration::from_secs(5))?;
        // Fold any WAL back into the main file so nothing plaintext stays in a -wal.
        src.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        src.pragma_update(None, "journal_mode", "DELETE")?;
        src.execute(
            "ATTACH DATABASE ?1 AS enc KEY ?2",
            params![path_str(&tmp)?, key.sql_literal().as_str()],
        )?;
        src.query_row("SELECT sqlcipher_export('enc')", [], |_| Ok(()))?;
        let counts = table_counts(&src, "main")?;
        let copied = table_counts(&src, "enc")?;
        src.execute_batch("DETACH DATABASE enc")?;
        if counts != copied {
            return Err(Error::invalid(
                "encrypting the offline copy did not copy every row; left it unchanged",
            ));
        }
        counts
    };
    // Check the new file really is encrypted and opens with the key.
    if file_kind(&tmp)? != FileKind::Opaque {
        return Err(Error::invalid(
            "the encrypted offline copy was not encrypted",
        ));
    }
    {
        let conn = open_keyed(&tmp, key)?
            .ok_or_else(|| Error::invalid("the encrypted offline copy did not open"))?;
        if table_counts(&conn, "main")? != counts {
            return Err(Error::invalid("the encrypted offline copy is incomplete"));
        }
    }
    std::fs::File::open(&tmp)?.sync_all()?;
    // Leftover plaintext journals (normally gone after the checkpoint and close).
    for c in COMPANIONS {
        shred(&sidecar(path, c))?;
    }
    std::fs::rename(path, &old)?;
    std::fs::rename(&tmp, path)?;
    if let Some(dir) = path.parent() {
        crate::dbkey::sync_dir(dir);
    }
    shred(&old)
}

/// Finish (or undo) a migration that a crash or power cut interrupted.
fn finish_interrupted_migration(path: &Path) -> Result<()> {
    let tmp = sidecar(path, ".encrypting");
    let old = sidecar(path, ".plaintext-old");
    if old.exists() {
        if !path.exists() {
            if file_kind(&tmp)? == FileKind::Opaque {
                // Crashed between the two renames: the encrypted copy was already checked.
                std::fs::rename(&tmp, path)?;
            } else {
                // Put the plaintext back; it is encrypted again below.
                std::fs::rename(&old, path)?;
            }
        }
        // `path` now holds the encrypted copy (or the restored plaintext, then `old` is gone).
        shred(&old)?;
    }
    remove_if_exists(&tmp)?;
    for c in COMPANIONS {
        remove_if_exists(&sidecar(&tmp, c))?;
    }
    Ok(())
}

/// Move an undecryptable database (and its WAL) aside as `<db>.unreadable-<timestamp>`.
/// It stays encrypted, so keeping it leaks nothing; sign-out removes it.
fn set_aside(path: &Path) -> Result<PathBuf> {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.3fZ").to_string();
    let aside = sidecar(path, &format!(".unreadable-{stamp}"));
    std::fs::rename(path, &aside)?;
    for c in COMPANIONS {
        let from = sidecar(path, c);
        if from.exists() {
            std::fs::rename(&from, sidecar(&aside, c))?;
        }
    }
    Ok(aside)
}

/// Delete the database file, its companions, and any set-aside copies (sign-out). The files
/// are encrypted and their key is deleted too, so they are removed without overwriting.
pub fn remove_database_files(path: &Path) -> Result<()> {
    remove_if_exists(path)?;
    for c in COMPANIONS {
        remove_if_exists(&sidecar(path, c))?;
    }
    for s in [".encrypting", ".plaintext-old"] {
        shred(&sidecar(path, s))?;
    }
    if let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) {
        let prefix = format!("{name}.unreadable-");
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                if e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(&prefix))
                {
                    remove_if_exists(&e.path())?;
                }
            }
        }
    }
    Ok(())
}

pub fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Row ids from the server may be strings (uuid) or numbers.
fn row_id(row: &Value) -> Option<String> {
    match row.get("id")? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn row_updated_at(row: &Value) -> Option<String> {
    ["updated_at", "created_at"]
        .iter()
        .find_map(|k| row.get(*k).and_then(Value::as_str).map(str::to_string))
}

impl Store {
    /// Open the encrypted database at `path` with exactly this key. Fails (without touching
    /// the file) if the key doesn't decrypt it.
    pub fn open(path: &Path, key: &DbKey) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = open_keyed(path, key)?
            .ok_or_else(|| Error::invalid("the offline copy can't be unlocked with this key"))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        Self::init(conn, Some(path.to_path_buf()))
    }

    /// Open the app's database, making or finding its key in `keys`:
    /// - no database yet: new random key, new encrypted database;
    /// - an older unencrypted database: encrypted with a new key, rows kept, plaintext
    ///   overwritten and removed;
    /// - a database no known key decrypts: moved aside, new empty database (see
    ///   [`OpenReport::notice`]).
    pub fn open_secure(path: &Path, keys: &KeyStore) -> Result<(Self, OpenReport)> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        finish_interrupted_migration(path)?;
        let mut report = OpenReport::default();
        let found = keys.candidates()?;
        let kind = file_kind(path)?;
        if kind == FileKind::Opaque {
            if found.keys.is_empty() && found.keychain_failed {
                // Most likely a locked or not-yet-started keychain, not a lost key: leave
                // the file alone so the next start can open it.
                return Err(Error::Token(
                    "the system keychain did not answer, so the offline copy stays locked \
                     until DukaanDesk is restarted"
                        .into(),
                ));
            }
            for key in &found.keys {
                if let Some(conn) = open_keyed(path, key)? {
                    drop(conn);
                    // Keep the key that worked as the saved one (moves a file copy into
                    // the credential store when that works again). It is already saved
                    // somewhere, so a failure here must not stop the app opening.
                    let _ = keys.save(key);
                    return Ok((Self::open(path, key)?, report));
                }
            }
            report.set_aside = Some(set_aside(path)?);
        }
        let key = match found.keys.into_iter().next() {
            Some(k) => k,
            None => DbKey::generate()?,
        };
        // Save the key before any data depends on it.
        keys.save(&key)?;
        match kind {
            FileKind::Missing => report.created = true,
            FileKind::Plaintext => {
                migrate_plaintext(path, &key)?;
                report.migrated_plaintext = true;
            }
            FileKind::Empty | FileKind::Opaque => {}
        }
        Ok((Self::open(path, &key)?, report))
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?, None)
    }

    fn init(conn: Connection, path: Option<PathBuf>) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Store { conn, path })
    }

    /// The database file, if this store has one.
    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    // ---------- cache ----------

    /// Store rows the web app fetched, keyed by their `id`. Returns how many were stored.
    /// The whole batch is rejected if any row is malformed, so the cache never half-applies.
    pub fn cache_put(&mut self, entity: &str, rows: &[Value]) -> Result<usize> {
        let entity = validate_entity(entity)?;
        if rows.len() > MAX_ROWS_PER_PUT {
            return Err(Error::invalid(format!(
                "at most {MAX_ROWS_PER_PUT} rows per call"
            )));
        }
        let mut prepared = Vec::with_capacity(rows.len());
        let mut total = 0usize;
        for (i, row) in rows.iter().enumerate() {
            if !row.is_object() {
                return Err(Error::invalid(format!("row {i} is not an object")));
            }
            let id = row_id(row).ok_or_else(|| Error::invalid(format!("row {i} has no id")))?;
            validate_id("row id", &id)?;
            let text = serde_json::to_string(row)?;
            if text.len() > MAX_ROW_BYTES {
                return Err(Error::invalid(format!("row {i} is too large")));
            }
            total += text.len();
            if total > MAX_PUT_BYTES {
                return Err(Error::invalid(format!(
                    "at most {} MB per call; send the rows in smaller batches",
                    MAX_PUT_BYTES / (1024 * 1024)
                )));
            }
            let updated = row_updated_at(row).unwrap_or_else(now_rfc3339);
            prepared.push((id, text, updated));
        }
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO cache(entity, id, data, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(entity, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
            )?;
            for (id, text, updated) in &prepared {
                stmt.execute(params![entity, id, text, updated])?;
            }
        }
        tx.commit()?;
        Ok(prepared.len())
    }

    /// Cached rows for an entity, newest first. `q` filters with a case-insensitive
    /// substring match on the row's JSON text.
    pub fn cache_list(&self, entity: &str, q: Option<&str>) -> Result<Vec<Value>> {
        let entity = validate_entity(entity)?;
        let needle = match q.map(str::trim) {
            Some(q) if !q.is_empty() => {
                if q.chars().count() > MAX_QUERY_LEN {
                    return Err(Error::invalid(format!(
                        "q is longer than {MAX_QUERY_LEN} characters"
                    )));
                }
                Some(q.to_lowercase())
            }
            _ => None,
        };
        let mut stmt = self.conn.prepare_cached(
            "SELECT data FROM cache WHERE entity = ?1 ORDER BY updated_at DESC, id",
        )?;
        let mut out = Vec::new();
        let rows = stmt.query_map(params![entity], |r| r.get::<_, String>(0))?;
        for text in rows {
            let text = text?;
            // Lower-casing in Rust (not SQLite's ASCII-only lower()) so Devanagari and other
            // scripts match too.
            if let Some(n) = &needle {
                if !text.to_lowercase().contains(n.as_str()) {
                    continue;
                }
            }
            out.push(serde_json::from_str(&text)?);
        }
        Ok(out)
    }

    pub fn cache_get(&self, entity: &str, id: &str) -> Result<Option<Value>> {
        let entity = validate_entity(entity)?;
        let text: Option<String> = self
            .conn
            .query_row(
                "SELECT data FROM cache WHERE entity = ?1 AND id = ?2",
                params![entity, id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(match text {
            Some(t) => Some(serde_json::from_str(&t)?),
            None => None,
        })
    }

    pub fn cache_delete(&mut self, entity: &str, id: &str) -> Result<usize> {
        let entity = validate_entity(entity)?;
        Ok(self.conn.execute(
            "DELETE FROM cache WHERE entity = ?1 AND id = ?2",
            params![entity, id],
        )?)
    }

    pub fn cache_count(&self, entity: &str) -> Result<i64> {
        let entity = validate_entity(entity)?;
        Ok(self.conn.query_row(
            "SELECT count(*) FROM cache WHERE entity = ?1",
            params![entity],
            |r| r.get(0),
        )?)
    }

    // ---------- outbox ----------

    fn check_op(op: &mut Op) -> Result<()> {
        validate_id("op_id", &op.op_id)?;
        op.entity = validate_entity(&op.entity)?.to_string();
        op.action = validate_action(&op.action)?.to_string();
        if op.data.is_null() {
            op.data = Value::Object(Map::new());
        }
        if !op.data.is_object() {
            return Err(Error::invalid("op data must be an object"));
        }
        // A create may carry its client-made id inside data; keep the top-level id in step.
        if op.id.is_none() {
            if let Some(id) = row_id(&op.data) {
                op.id = Some(id);
            }
        }
        match (&op.id, op.action.as_str()) {
            (Some(id), _) => validate_id("id", id)?,
            (None, "update" | "delete") => {
                return Err(Error::invalid(format!("{} needs an id", op.action)))
            }
            _ => {}
        }
        if serde_json::to_string(&op.data)?.len() > MAX_ROW_BYTES {
            return Err(Error::invalid("op data is too large"));
        }
        Ok(())
    }

    /// Queue a change made offline. Re-queuing the same `op_id` is a no-op (idempotent).
    /// The change is also applied to the local cache so offline lists show it.
    /// Returns the number of pending ops.
    pub fn queue_op(&mut self, mut op: Op) -> Result<u64> {
        Self::check_op(&mut op)?;
        if self.pending_count()? >= MAX_PENDING_OPS {
            return Err(Error::invalid(format!(
                "{MAX_PENDING_OPS} changes are already waiting to sync; connect to sync them first"
            )));
        }
        let now = now_rfc3339();
        let data_text = serde_json::to_string(&op.data)?;
        let queued: i64 = self.conn.query_row(
            "SELECT coalesce(sum(length(CAST(data AS BLOB))), 0) FROM outbox",
            [],
            |r| r.get(0),
        )?;
        if queued + data_text.len() as i64 > MAX_OUTBOX_BYTES {
            return Err(Error::invalid(
                "too much data is already waiting to sync; connect to sync it first",
            ));
        }
        let tx = self.conn.transaction()?;
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO outbox(op_id, entity, action, id, data, created_at, attempts)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![op.op_id, op.entity, op.action, op.id, data_text, now],
        )?;
        if inserted == 1 {
            if let Some(id) = &op.id {
                match op.action.as_str() {
                    "delete" => {
                        tx.execute(
                            "DELETE FROM cache WHERE entity = ?1 AND id = ?2",
                            params![op.entity, id],
                        )?;
                    }
                    _ => {
                        let existing: Option<String> = tx
                            .query_row(
                                "SELECT data FROM cache WHERE entity = ?1 AND id = ?2",
                                params![op.entity, id],
                                |r| r.get(0),
                            )
                            .optional()?;
                        let mut merged = match existing {
                            Some(t) => serde_json::from_str::<Value>(&t)?,
                            None => Value::Object(Map::new()),
                        };
                        if let (Some(m), Some(d)) = (merged.as_object_mut(), op.data.as_object()) {
                            for (k, v) in d {
                                m.insert(k.clone(), v.clone());
                            }
                            m.insert("id".into(), Value::String(id.clone()));
                            m.insert("_pending".into(), Value::Bool(true));
                        }
                        tx.execute(
                            "INSERT INTO cache(entity, id, data, updated_at) VALUES (?1, ?2, ?3, ?4)
                             ON CONFLICT(entity, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
                            params![op.entity, id, serde_json::to_string(&merged)?, now],
                        )?;
                    }
                }
            }
        }
        tx.commit()?;
        self.pending_count()
    }

    pub fn pending_count(&self) -> Result<u64> {
        let n: i64 = self
            .conn
            .query_row("SELECT count(*) FROM outbox", [], |r| r.get(0))?;
        Ok(n as u64)
    }

    /// Oldest ops first (order matters: a task may reference a contact created just before).
    pub fn next_batch(&self, limit: usize) -> Result<Vec<OutboxOp>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT op_id, entity, action, id, data, created_at, attempts, last_error
             FROM outbox WHERE attempts < ?1 ORDER BY created_at, rowid LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![MAX_ATTEMPTS, limit as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, Option<String>>(7)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (op_id, entity, action, id, data, created_at, attempts, last_error) = row?;
            out.push(OutboxOp {
                op: Op {
                    op_id,
                    entity,
                    action,
                    id,
                    data: serde_json::from_str(&data)?,
                },
                created_at,
                attempts,
                last_error,
            });
        }
        Ok(out)
    }

    pub fn outbox_all(&self) -> Result<Vec<OutboxOp>> {
        let mut stmt = self.conn.prepare(
            "SELECT op_id, entity, action, id, data, created_at, attempts, last_error
             FROM outbox ORDER BY created_at, rowid",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(OutboxOp {
                op: Op {
                    op_id: r.get(0)?,
                    entity: r.get(1)?,
                    action: r.get(2)?,
                    id: r.get(3)?,
                    data: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or(Value::Null),
                },
                created_at: r.get(5)?,
                attempts: r.get(6)?,
                last_error: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn stuck_count(&self) -> Result<u64> {
        let n: i64 = self.conn.query_row(
            "SELECT count(*) FROM outbox WHERE attempts >= ?1",
            params![MAX_ATTEMPTS],
            |r| r.get(0),
        )?;
        Ok(n as u64)
    }

    /// The server accepted this op: drop it from the outbox.
    pub fn op_done(&mut self, op_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM outbox WHERE op_id = ?1", params![op_id])?;
        Ok(())
    }

    /// The server answered but did not accept this op.
    pub fn op_failed(&mut self, op_id: &str, error: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE outbox SET attempts = attempts + 1, last_error = ?2 WHERE op_id = ?1",
            params![op_id, validate::truncate(error, 500)],
        )?;
        Ok(())
    }

    /// The server could not be reached: remember why, but don't count it as an attempt,
    /// so a long time offline doesn't use up an op's retries.
    pub fn op_unsent(&mut self, op_id: &str, error: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE outbox SET last_error = ?2 WHERE op_id = ?1",
            params![op_id, validate::truncate(error, 500)],
        )?;
        Ok(())
    }

    // ---------- pull ----------

    /// Apply one entity's changed rows from `/api/sync/pull`: rows with a non-null
    /// `deleted_at` are removed, the rest upserted. Returns rows applied.
    pub fn apply_pulled(
        &mut self,
        entity: &str,
        rows: &[Value],
        fallback_time: &str,
    ) -> Result<usize> {
        let entity = validate_entity(entity)?;
        let tx = self.conn.transaction()?;
        let mut n = 0;
        for row in rows {
            let Some(id) = row_id(row) else { continue };
            if validate_id("row id", &id).is_err() || !row.is_object() {
                continue;
            }
            let deleted = row.get("deleted_at").map(|v| !v.is_null()).unwrap_or(false);
            if deleted {
                tx.execute(
                    "DELETE FROM cache WHERE entity = ?1 AND id = ?2",
                    params![entity, id],
                )?;
            } else {
                let text = serde_json::to_string(row)?;
                if text.len() > MAX_ROW_BYTES {
                    continue;
                }
                let updated = row_updated_at(row).unwrap_or_else(|| fallback_time.to_string());
                tx.execute(
                    "INSERT INTO cache(entity, id, data, updated_at) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(entity, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
                    params![entity, id, text, updated],
                )?;
            }
            n += 1;
        }
        tx.commit()?;
        Ok(n)
    }

    // ---------- meta ----------

    pub fn meta_get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?
            .flatten())
    }

    pub fn meta_set(&mut self, key: &str, value: Option<&str>) -> Result<()> {
        self.conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Forget all cached data and queued changes (used when a different user signs in).
    pub fn clear_all(&mut self) -> Result<()> {
        self.conn.execute_batch(
            "DELETE FROM cache; DELETE FROM outbox; DELETE FROM meta WHERE key = 'last_sync';",
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// An unencrypted database, as versions before SQLCipher wrote it.
    fn open_plaintext(path: &Path) -> Store {
        let conn = Connection::open(path).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        Store::init(conn, Some(path.to_path_buf())).unwrap()
    }

    fn head16(path: &Path) -> Vec<u8> {
        std::fs::read(path).unwrap().into_iter().take(16).collect()
    }

    /// Every file in `dir` whose bytes contain `needle`.
    fn files_containing(dir: &Path, needle: &str) -> Vec<PathBuf> {
        let mut hits = Vec::new();
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                hits.extend(files_containing(&p, needle));
            } else if let Ok(bytes) = std::fs::read(&p) {
                if bytes.windows(needle.len()).any(|w| w == needle.as_bytes()) {
                    hits.push(p);
                }
            }
        }
        hits
    }

    fn fill(s: &mut Store) {
        s.cache_put(
            "contacts",
            &[json!({"id": "c1", "name": "Ravi Sharma SECRETNAME", "phone": "98260 11111"})],
        )
        .unwrap();
        s.queue_op(op(
            "op-1",
            "khata",
            "create",
            None,
            json!({"id": "k1", "note": "udhaar SECRETNOTE", "amount_paise": 50000}),
        ))
        .unwrap();
        s.op_failed("op-1", "phone is required").unwrap();
        s.meta_set(META_LAST_SYNC, Some("2026-12-18T10:00:00Z"))
            .unwrap();
    }

    fn check_filled(s: &Store) {
        assert_eq!(
            s.cache_get("contacts", "c1").unwrap().unwrap()["name"],
            "Ravi Sharma SECRETNAME"
        );
        assert!(s.cache_get("khata", "k1").unwrap().is_some());
        let out = s.outbox_all().unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].op.op_id, "op-1");
        assert_eq!(out[0].attempts, 1);
        assert_eq!(out[0].last_error.as_deref(), Some("phone is required"));
        assert_eq!(
            s.meta_get(META_LAST_SYNC).unwrap().as_deref(),
            Some("2026-12-18T10:00:00Z")
        );
    }

    #[test]
    fn encrypted_at_rest_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data").join("dukaandesk.db");
        let keys = KeyStore::file_only(dir.path().join("keys"));
        {
            let (mut s, report) = Store::open_secure(&path, &keys).unwrap();
            assert!(report.created);
            assert_eq!(report.notice(), None);
            fill(&mut s);
            let cipher: String = s
                .conn
                .query_row("PRAGMA cipher_version", [], |r| r.get(0))
                .unwrap();
            assert!(!cipher.is_empty());
            let secure: i64 = s
                .conn
                .query_row("PRAGMA secure_delete", [], |r| r.get(0))
                .unwrap();
            assert_eq!(secure, 1);
            // While open (data still in the WAL), nothing readable on disk either.
            assert!(files_containing(dir.path(), "SECRETNAME").is_empty());
        }
        assert_eq!(std::fs::metadata(&path).unwrap().len() % 4096, 0);
        assert_ne!(head16(&path), PLAINTEXT_HEADER.to_vec());
        assert!(files_containing(dir.path(), "SECRETNAME").is_empty());
        assert!(files_containing(dir.path(), "SECRETNOTE").is_empty());
        assert!(files_containing(dir.path(), "SQLite format 3").is_empty());
        // The key file is separate from the database folder.
        assert!(keys.file().exists());
        assert!(!dir.path().join("data").join("database.key").exists());

        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert_eq!(report, OpenReport::default());
        check_filled(&s);
    }

    #[test]
    fn wrong_key_fails_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dukaandesk.db");
        let right = DbKey::from_bytes([7u8; 32]);
        {
            let mut s = Store::open(&path, &right).unwrap();
            fill(&mut s);
        }
        let before = std::fs::read(&path).unwrap();
        let wrong = DbKey::from_bytes([8u8; 32]);
        let err = Store::open(&path, &wrong)
            .err()
            .expect("wrong key must fail");
        let msg = err.to_string();
        assert!(msg.contains("can't be unlocked"), "{msg}");
        assert!(!msg.contains(&*wrong.to_hex()) && !msg.contains(&*right.to_hex()));
        assert_eq!(std::fs::read(&path).unwrap(), before, "file left untouched");
        // No key at all: SQLite can't read it either.
        let plain = Connection::open(&path).unwrap();
        let e = plain
            .query_row("SELECT count(*) FROM sqlite_master", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap_err();
        assert_eq!(e.sqlite_error_code(), Some(ErrorCode::NotADatabase));
        drop(plain);
        check_filled(&Store::open(&path, &right).unwrap());
    }

    #[test]
    fn plaintext_database_is_migrated_and_shredded() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let path = data.join("dukaandesk.db");
        let keys = KeyStore::file_only(dir.path().join("keys"));
        {
            // Copy the files while the old app still has them open, as if it was killed:
            // part of the data is only in the (plaintext) WAL.
            let old = dir.path().join("old.db");
            let mut s = open_plaintext(&old);
            fill(&mut s);
            s.cache_put("deals", &[json!({"id": "d1", "title": "WALONLY deal"})])
                .unwrap();
            std::fs::copy(&old, &path).unwrap();
            std::fs::copy(sidecar(&old, "-wal"), sidecar(&path, "-wal")).unwrap();
        }
        assert!(!files_containing(&data, "WALONLY").is_empty());
        assert_eq!(head16(&path), PLAINTEXT_HEADER.to_vec());
        assert!(!files_containing(&data, "SECRETNAME").is_empty());

        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert!(report.migrated_plaintext);
        assert_eq!(report.set_aside, None);
        check_filled(&s);
        assert_eq!(
            s.cache_get("deals", "d1").unwrap().unwrap()["title"],
            "WALONLY deal"
        );
        drop(s);

        assert_ne!(head16(&path), PLAINTEXT_HEADER.to_vec());
        for needle in ["SECRETNAME", "SECRETNOTE", "WALONLY", "SQLite format 3"] {
            assert!(
                files_containing(&data, needle).is_empty(),
                "{needle} left in plaintext"
            );
        }
        let names: Vec<String> = std::fs::read_dir(&data)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            names
                .iter()
                .all(|n| !n.contains("plaintext") && !n.contains("encrypting")),
            "{names:?}"
        );
        // And it opens again normally.
        check_filled(&Store::open_secure(&path, &keys).unwrap().0);
    }

    #[test]
    fn interrupted_migration_is_finished() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dukaandesk.db");
        let keys = KeyStore::file_only(dir.path().join("keys"));

        // Crash after the plaintext was renamed aside but before the encrypted copy existed.
        {
            fill(&mut open_plaintext(&path));
        }
        std::fs::rename(&path, sidecar(&path, ".plaintext-old")).unwrap();
        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert!(report.migrated_plaintext);
        check_filled(&s);
        drop(s);
        assert!(!sidecar(&path, ".plaintext-old").exists());

        // Crash between the two renames: the checked encrypted copy is used.
        let key = keys.candidates().unwrap().keys.remove(0);
        std::fs::rename(&path, sidecar(&path, ".encrypting")).unwrap();
        {
            let mut p = open_plaintext(&sidecar(&path, ".plaintext-old"));
            p.cache_put("contacts", &[json!({"id": "c9", "name": "OLDPLAIN"})])
                .unwrap();
        }
        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert_eq!(report, OpenReport::default());
        check_filled(&s);
        assert!(s.cache_get("contacts", "c9").unwrap().is_none());
        drop(s);
        assert!(!sidecar(&path, ".plaintext-old").exists());
        assert!(!sidecar(&path, ".encrypting").exists());
        assert!(files_containing(dir.path(), "OLDPLAIN").is_empty());
        drop(key);
    }

    #[test]
    fn lost_or_wrong_key_sets_the_file_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dukaandesk.db");
        let keys = KeyStore::file_only(dir.path().join("keys"));
        {
            fill(&mut Store::open_secure(&path, &keys).unwrap().0);
        }
        // Key lost.
        keys.delete().unwrap();
        let (mut s, report) = Store::open_secure(&path, &keys).unwrap();
        let aside = report.set_aside.clone().expect("set aside");
        assert!(aside
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("dukaandesk.db.unreadable-"));
        assert!(aside.exists());
        assert_ne!(head16(&aside), PLAINTEXT_HEADER.to_vec());
        let notice = report.notice().unwrap();
        assert!(notice.contains("had not synced yet were lost"), "{notice}");
        assert_eq!(s.pending_count().unwrap(), 0);
        assert!(s.cache_list("contacts", None).unwrap().is_empty());
        s.cache_put("contacts", &[json!({"id": "n1"})]).unwrap();
        drop(s);
        // A new key was saved and works next time.
        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert_eq!(report, OpenReport::default());
        assert_eq!(s.cache_count("contacts").unwrap(), 1);
        drop(s);

        // Wrong key (e.g. the key file replaced).
        keys.save(&DbKey::generate().unwrap()).unwrap();
        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert!(report.set_aside.is_some());
        assert_eq!(s.cache_count("contacts").unwrap(), 0);
        drop(s);

        // Sign-out cleanup removes the set-aside copies too.
        remove_database_files(&path).unwrap();
        assert_eq!(
            std::fs::read_dir(dir.path())
                .unwrap()
                .flatten()
                .filter(|e| e.path().is_file())
                .count(),
            0
        );
    }

    #[test]
    fn garbage_file_is_set_aside_not_a_crash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dukaandesk.db");
        std::fs::write(&path, b"this is not a database at all, just junk bytes....").unwrap();
        let keys = KeyStore::file_only(dir.path().join("keys"));
        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert!(report.set_aside.is_some());
        assert_eq!(s.pending_count().unwrap(), 0);
        // An empty file is simply a new database.
        drop(s);
        remove_database_files(&path).unwrap();
        std::fs::write(&path, b"").unwrap();
        let (s, report) = Store::open_secure(&path, &keys).unwrap();
        assert_eq!(report.set_aside, None);
        drop(s);
        assert_ne!(head16(&path), PLAINTEXT_HEADER.to_vec());
    }

    fn op(op_id: &str, entity: &str, action: &str, id: Option<&str>, data: Value) -> Op {
        Op {
            op_id: op_id.into(),
            entity: entity.into(),
            action: action.into(),
            id: id.map(Into::into),
            data,
        }
    }

    #[test]
    fn put_and_list_round_trip() {
        let mut s = Store::open_in_memory().unwrap();
        let rows = vec![
            json!({"id": "c1", "name": "Ravi Sharma", "phone": "98260 11111", "updated_at": "2026-12-01T10:00:00Z"}),
            json!({"id": "c2", "name": "Anita Verma", "updated_at": "2026-12-02T10:00:00Z"}),
            json!({"id": 7, "name": "Numeric Id", "updated_at": "2026-11-01T10:00:00Z"}),
        ];
        assert_eq!(s.cache_put("contacts", &rows).unwrap(), 3);
        let all = s.cache_list("contacts", None).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0]["id"], "c2", "newest first");
        // upsert replaces
        s.cache_put(
            "contacts",
            &[json!({"id": "c1", "name": "Ravi S.", "updated_at": "2026-12-03T00:00:00Z"})],
        )
        .unwrap();
        assert_eq!(s.cache_count("contacts").unwrap(), 3);
        assert_eq!(
            s.cache_get("contacts", "c1").unwrap().unwrap()["name"],
            "Ravi S."
        );
        // entities are separate
        assert!(s.cache_list("deals", None).unwrap().is_empty());
    }

    #[test]
    fn list_filters_case_insensitively() {
        let mut s = Store::open_in_memory().unwrap();
        s.cache_put(
            "contacts",
            &[
                json!({"id": "1", "name": "Ravi Sharma", "city": "Indore"}),
                json!({"id": "2", "name": "ANITA", "city": "Bhopal"}),
                json!({"id": "3", "name": "रवि गुप्ता", "city": "इंदौर"}),
            ],
        )
        .unwrap();
        assert_eq!(s.cache_list("contacts", Some("ravi")).unwrap().len(), 1);
        assert_eq!(s.cache_list("contacts", Some("RAVI")).unwrap().len(), 1);
        assert_eq!(s.cache_list("contacts", Some("anita")).unwrap().len(), 1);
        assert_eq!(s.cache_list("contacts", Some("रवि")).unwrap().len(), 1);
        assert_eq!(
            s.cache_list("contacts", Some("  ")).unwrap().len(),
            3,
            "blank q = no filter"
        );
        // LIKE wildcards are not special
        assert_eq!(s.cache_list("contacts", Some("%")).unwrap().len(), 0);
        assert!(s
            .cache_list("contacts", Some(&"x".repeat(MAX_QUERY_LEN + 1)))
            .is_err());
    }

    #[test]
    fn put_rejects_bad_input() {
        let mut s = Store::open_in_memory().unwrap();
        assert!(s.cache_put("users", &[json!({"id": "1"})]).is_err());
        assert!(s
            .cache_put("contacts; DROP TABLE cache", &[json!({"id": "1"})])
            .is_err());
        assert!(s
            .cache_put("contacts", &[json!({"name": "no id"})])
            .is_err());
        assert!(s.cache_put("contacts", &[json!("not an object")]).is_err());
        assert!(s
            .cache_put("contacts", &[json!({"id": "../../x"})])
            .is_err());
        let big = "x".repeat(MAX_ROW_BYTES + 1);
        assert!(s
            .cache_put("contacts", &[json!({"id": "1", "blob": big})])
            .is_err());
        // the whole call is capped too, not just each row
        let row = "y".repeat(MAX_ROW_BYTES - 100);
        let many: Vec<Value> = (0..(MAX_PUT_BYTES / row.len() + 1))
            .map(|i| json!({"id": format!("r{i}"), "blob": row}))
            .collect();
        assert!(s.cache_put("contacts", &many).is_err());
        // a bad row rejects the whole batch
        assert!(s
            .cache_put("contacts", &[json!({"id": "ok"}), json!({"nope": 1})])
            .is_err());
        assert_eq!(s.cache_count("contacts").unwrap(), 0);
        assert!(s.cache_list("tenants", None).is_err());
    }

    #[test]
    fn queue_is_idempotent_and_updates_cache() {
        let mut s = Store::open_in_memory().unwrap();
        s.cache_put(
            "contacts",
            &[json!({"id": "c1", "name": "Ravi", "city": "Indore"})],
        )
        .unwrap();
        let n = s
            .queue_op(op(
                "op-1",
                "contacts",
                "update",
                Some("c1"),
                json!({"name": "Ravi Kumar"}),
            ))
            .unwrap();
        assert_eq!(n, 1);
        // same op_id again: still one pending
        let n = s
            .queue_op(op(
                "op-1",
                "contacts",
                "update",
                Some("c1"),
                json!({"name": "Other"}),
            ))
            .unwrap();
        assert_eq!(n, 1);
        let row = s.cache_get("contacts", "c1").unwrap().unwrap();
        assert_eq!(row["name"], "Ravi Kumar");
        assert_eq!(row["city"], "Indore", "update merges into the cached row");
        assert_eq!(row["_pending"], true);

        // create with the client id inside data
        let n = s
            .queue_op(op(
                "op-2",
                "tasks",
                "create",
                None,
                json!({"id": "t-new", "title": "Call Ravi"}),
            ))
            .unwrap();
        assert_eq!(n, 2);
        assert!(s.cache_get("tasks", "t-new").unwrap().is_some());
        // delete removes from cache
        s.queue_op(op("op-3", "contacts", "delete", Some("c1"), Value::Null))
            .unwrap();
        assert!(s.cache_get("contacts", "c1").unwrap().is_none());

        let batch = s.next_batch(100).unwrap();
        let ids: Vec<_> = batch.iter().map(|o| o.op.op_id.as_str()).collect();
        assert_eq!(ids, ["op-1", "op-2", "op-3"], "oldest first");
        assert_eq!(
            batch[2].op.data,
            json!({}),
            "null data becomes an empty object"
        );
    }

    #[test]
    fn queue_validates() {
        let mut s = Store::open_in_memory().unwrap();
        assert!(s
            .queue_op(op("o1", "users", "create", None, json!({})))
            .is_err());
        assert!(s
            .queue_op(op("o1", "contacts", "upsert", None, json!({})))
            .is_err());
        assert!(s
            .queue_op(op("", "contacts", "create", None, json!({})))
            .is_err());
        assert!(s
            .queue_op(op("bad id!", "contacts", "create", None, json!({})))
            .is_err());
        assert!(
            s.queue_op(op("o1", "contacts", "update", None, json!({})))
                .is_err(),
            "update needs id"
        );
        assert!(
            s.queue_op(op("o1", "contacts", "delete", None, json!({})))
                .is_err(),
            "delete needs id"
        );
        assert!(s
            .queue_op(op("o1", "contacts", "create", None, json!([1, 2])))
            .is_err());
        assert_eq!(s.pending_count().unwrap(), 0);
        // total queued bytes are capped
        let big = "z".repeat(MAX_ROW_BYTES - 100);
        let mut n = 0;
        let err = loop {
            match s.queue_op(op(
                &format!("big{n}"),
                "calls",
                "create",
                None,
                json!({"b": big}),
            )) {
                Ok(_) => n += 1,
                Err(e) => break e,
            }
            assert!(n < 1000, "outbox byte cap never hit");
        };
        assert!(err.to_string().contains("too much data"), "{err}");
        assert!(n > 0 && (n as i64) * (MAX_ROW_BYTES as i64 - 100) <= MAX_OUTBOX_BYTES);
        s.clear_all().unwrap();
        // create without any id is fine (server assigns one)
        assert_eq!(
            s.queue_op(op(
                "o1",
                "khata",
                "create",
                None,
                json!({"amount_paise": 5000})
            ))
            .unwrap(),
            1
        );
    }

    #[test]
    fn failures_and_attempt_cap() {
        let mut s = Store::open_in_memory().unwrap();
        s.queue_op(op("a", "contacts", "create", None, json!({"name": "A"})))
            .unwrap();
        s.queue_op(op("b", "contacts", "create", None, json!({"name": "B"})))
            .unwrap();
        s.op_unsent("a", "offline").unwrap();
        let a = &s.next_batch(10).unwrap()[0];
        assert_eq!((a.attempts, a.last_error.as_deref()), (0, Some("offline")));
        for _ in 0..MAX_ATTEMPTS {
            s.op_failed("a", "phone is required").unwrap();
        }
        let batch = s.next_batch(10).unwrap();
        assert_eq!(batch.len(), 1, "op over the attempt cap is not resent");
        assert_eq!(batch[0].op.op_id, "b");
        assert_eq!(s.pending_count().unwrap(), 2, "but it is kept");
        assert_eq!(s.stuck_count().unwrap(), 1);
        s.op_done("b").unwrap();
        assert_eq!(s.pending_count().unwrap(), 1);
    }

    #[test]
    fn pull_upserts_and_deletes() {
        let mut s = Store::open_in_memory().unwrap();
        s.cache_put(
            "deals",
            &[
                json!({"id": "d1", "title": "Old"}),
                json!({"id": "d2", "title": "Gone"}),
            ],
        )
        .unwrap();
        let n = s
            .apply_pulled(
                "deals",
                &[
                    json!({"id": "d1", "title": "New", "updated_at": "2026-12-18T10:00:00Z", "deleted_at": null}),
                    json!({"id": "d2", "deleted_at": "2026-12-18T09:00:00Z"}),
                    json!({"id": "d3", "title": "Fresh"}),
                    json!({"no_id": true}),
                ],
                "2026-12-18T11:00:00Z",
            )
            .unwrap();
        assert_eq!(n, 3);
        assert_eq!(s.cache_get("deals", "d1").unwrap().unwrap()["title"], "New");
        assert!(s.cache_get("deals", "d2").unwrap().is_none());
        assert!(s.cache_get("deals", "d3").unwrap().is_some());
        assert!(s.apply_pulled("users", &[], "x").is_err());
    }

    #[test]
    fn meta_and_file_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub").join("dukaandesk.db");
        let key = DbKey::generate().unwrap();
        {
            let mut s = Store::open(&path, &key).unwrap();
            s.meta_set(META_LAST_SYNC, Some("2026-12-18T10:00:00Z"))
                .unwrap();
            s.queue_op(op("p1", "calls", "create", None, json!({"note": "hi"})))
                .unwrap();
        }
        let s = Store::open(&path, &key).unwrap();
        assert_eq!(
            s.meta_get(META_LAST_SYNC).unwrap().as_deref(),
            Some("2026-12-18T10:00:00Z")
        );
        assert_eq!(s.meta_get("missing").unwrap(), None);
        assert_eq!(s.pending_count().unwrap(), 1);
    }
}
