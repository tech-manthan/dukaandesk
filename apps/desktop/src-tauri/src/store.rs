//! SQLite offline store: a cache of server rows, an outbox of offline changes, and a small
//! key/value `meta` table (last_sync, api_base).
//!
//! All SQL uses bound parameters; entity names are checked against the allow-list before
//! they reach any query.

use crate::error::{Error, Result};
use crate::validate::{
    self, validate_action, validate_entity, validate_id, MAX_PENDING_OPS, MAX_QUERY_LEN,
    MAX_ROWS_PER_PUT, MAX_ROW_BYTES,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;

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
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Store { conn })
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
        {
            let mut s = Store::open(&path).unwrap();
            s.meta_set(META_LAST_SYNC, Some("2026-12-18T10:00:00Z"))
                .unwrap();
            s.queue_op(op("p1", "calls", "create", None, json!({"note": "hi"})))
                .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(
            s.meta_get(META_LAST_SYNC).unwrap().as_deref(),
            Some("2026-12-18T10:00:00Z")
        );
        assert_eq!(s.meta_get("missing").unwrap(), None);
        assert_eq!(s.pending_count().unwrap(), 1);
    }
}
