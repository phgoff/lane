use crate::paths;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, LazyLock, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA_VERSION: i32 = 1;
const LEGACY_CHAT_HISTORY_VERSION: u32 = 1;
const MAX_FTS_BODY_CHARS: usize = 32_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatSearchHit {
    pub slug: String,
    pub session_id: String,
    pub title: String,
    pub snippet: String,
    pub updated_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawChatHistoryPayload {
    sessions: Vec<Box<RawValue>>,
    #[serde(default)]
    active_session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyChatHistoryFile {
    version: u32,
    sessions: Vec<Box<RawValue>>,
    #[serde(default)]
    active_session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionHeader {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    updated_at: Option<f64>,
    #[serde(default)]
    messages: Vec<MessageTextExtract>,
}

#[derive(Deserialize)]
struct MessageTextExtract {
    #[serde(default)]
    text: String,
}

static DB_CONN: LazyLock<Mutex<Option<(PathBuf, Connection)>>> = LazyLock::new(Mutex::default);

struct WriterQueue {
    pending: BTreeMap<(PathBuf, String), String>,
    in_flight: Option<(PathBuf, String)>,
}

struct ChatWriter {
    state: Mutex<WriterQueue>,
    wake_worker: Condvar,
    wake_flush: Condvar,
}

static CHAT_WRITER: OnceLock<ChatWriter> = OnceLock::new();

fn chat_writer() -> &'static ChatWriter {
    CHAT_WRITER.get_or_init(|| {
        let writer = ChatWriter {
            state: Mutex::new(WriterQueue {
                pending: BTreeMap::new(),
                in_flight: None,
            }),
            wake_worker: Condvar::new(),
            wake_flush: Condvar::new(),
        };
        let _ = std::thread::Builder::new()
            .name("lane-sqlite-writer".into())
            .spawn(run_writer_loop);
        writer
    })
}

fn run_writer_loop() {
    let writer = chat_writer();
    loop {
        let next = {
            let mut guard = writer.state.lock().unwrap_or_else(|e| e.into_inner());
            while guard.pending.is_empty() {
                guard = writer.wake_worker.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
            let key = guard.pending.keys().next().cloned();
            let item = key.and_then(|k| guard.pending.remove(&k).map(|payload| (k, payload)));
            if let Some((ref k, _)) = item {
                guard.in_flight = Some(k.clone());
            }
            item
        };
        if let Some(((db_path, slug), payload)) = next {
            let _ = save_chat_history_sync(&db_path, &slug, &payload);
            let mut guard = writer.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.in_flight = None;
            writer.wake_flush.notify_all();
        }
    }
}

fn flush_pending_for(db_path: &Path, slug: &str) {
    let Some(writer) = CHAT_WRITER.get() else {
        return;
    };
    let key = (db_path.to_path_buf(), slug.to_string());
    let mut guard = writer.state.lock().unwrap_or_else(|e| e.into_inner());
    while guard.pending.contains_key(&key) || guard.in_flight.as_ref() == Some(&key) {
        guard = writer.wake_flush.wait(guard).unwrap_or_else(|e| e.into_inner());
    }
}

pub fn flush_all() {
    let Some(writer) = CHAT_WRITER.get() else {
        return;
    };
    let mut guard = writer.state.lock().unwrap_or_else(|e| e.into_inner());
    while !guard.pending.is_empty() || guard.in_flight.is_some() {
        guard = writer.wake_flush.wait(guard).unwrap_or_else(|e| e.into_inner());
    }
}

pub fn state_db_path() -> PathBuf {
    paths::config_dir().join("state.db")
}

fn legacy_chat_history_path(cache_root: &Path, slug: &str) -> Result<PathBuf, String> {
    Ok(paths::project_dir_for_slug(&cache_root.join("design"), slug)?.join("chat-history.json"))
}

fn validate_slug(slug: &str) -> Result<(), String> {
    let _ = paths::project_dir_for_slug(Path::new("/"), slug)?;
    Ok(())
}

fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;",
    )
    .map_err(|e| format!("Configure state.db pragmas: {e}"))?;

    let version: i32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("Read state.db schema version: {e}"))?;

    if version < SCHEMA_VERSION {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS chat_projects (
                slug TEXT PRIMARY KEY,
                active_session_id TEXT,
                updated_ms INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS chat_sessions (
                slug TEXT NOT NULL,
                session_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                updated_ms INTEGER NOT NULL DEFAULT 0,
                content_hash TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (slug, session_id)
             );
             CREATE INDEX IF NOT EXISTS idx_chat_sessions_slug_pos
                ON chat_sessions (slug, position);
             CREATE VIRTUAL TABLE IF NOT EXISTS chat_sessions_fts USING fts5(
                slug UNINDEXED,
                session_id UNINDEXED,
                title,
                body,
                tokenize = 'unicode61'
             );
             PRAGMA user_version = 1;",
        )
        .map_err(|e| format!("Initialize state.db schema: {e}"))?;
    }
    Ok(())
}

fn with_connection<T>(
    db_path: &Path,
    f: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut guard = DB_CONN.lock().unwrap_or_else(|e| e.into_inner());
    let needs_open = guard
        .as_ref()
        .is_none_or(|(opened, _)| opened.as_path() != db_path);
    if needs_open {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Create state.db directory {}: {e}", parent.display()))?;
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("Open {}: {e}", db_path.display()))?;
        init_schema(&conn)?;
        *guard = Some((db_path.to_path_buf(), conn));
    }
    let Some((_, conn)) = guard.as_mut() else {
        return Err("state.db connection unavailable".into());
    };
    f(conn)
}

fn extract_fts_body(messages: &[MessageTextExtract]) -> String {
    let mut out = String::new();
    for msg in messages {
        let trimmed = msg.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(trimmed);
        if out.len() >= MAX_FTS_BODY_CHARS {
            break;
        }
    }
    if out.chars().count() > MAX_FTS_BODY_CHARS {
        out.chars().take(MAX_FTS_BODY_CHARS).collect()
    } else {
        out
    }
}

fn save_chat_history_sync(db_path: &Path, slug: &str, history_json: &str) -> Result<usize, String> {
    let parsed: RawChatHistoryPayload =
        serde_json::from_str(history_json).map_err(|e| format!("Invalid chat history: {e}"))?;
    let now = now_ms_i64();

    with_connection(db_path, |conn| {
        let tx = conn
            .transaction()
            .map_err(|e| format!("Begin chat history transaction: {e}"))?;

        let mut existing: HashMap<String, (i64, String)> = HashMap::new();
        {
            let mut stmt = tx
                .prepare("SELECT session_id, position, content_hash FROM chat_sessions WHERE slug = ?1")
                .map_err(|e| format!("Prepare existing chat sessions query: {e}"))?;
            let rows = stmt
                .query_map(params![slug], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (row.get::<_, i64>(1)?, row.get::<_, String>(2)?),
                    ))
                })
                .map_err(|e| format!("Query existing chat sessions: {e}"))?;
            for row in rows.flatten() {
                existing.insert(row.0, row.1);
            }
        }

        let mut kept_ids: HashSet<String> = HashSet::with_capacity(parsed.sessions.len());
        let mut written = 0usize;

        for (idx, raw_session) in parsed.sessions.iter().enumerate() {
            let raw_str = raw_session.get();
            let header: SessionHeader = serde_json::from_str(raw_str).unwrap_or(SessionHeader {
                id: String::new(),
                title: String::new(),
                updated_at: None,
                messages: Vec::new(),
            });
            let session_id = if header.id.trim().is_empty() {
                format!("session-{idx}")
            } else {
                header.id
            };
            let pos = idx as i64;
            let content_hash = sha256_hex(raw_str.as_bytes());
            kept_ids.insert(session_id.clone());

            if existing
                .get(&session_id)
                .is_some_and(|(old_pos, old_hash)| *old_pos == pos && *old_hash == content_hash)
            {
                continue;
            }

            let updated_ms = header.updated_at.map_or(now, |v| v as i64);
            let fts_body = extract_fts_body(&header.messages);
            tx.execute(
                "INSERT INTO chat_sessions (slug, session_id, position, title, updated_ms, content_hash, payload_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(slug, session_id) DO UPDATE SET
                   position = excluded.position,
                   title = excluded.title,
                   updated_ms = excluded.updated_ms,
                   content_hash = excluded.content_hash,
                   payload_json = excluded.payload_json",
                params![slug, &session_id, pos, &header.title, updated_ms, &content_hash, raw_str],
            )
            .map_err(|e| format!("Upsert chat session: {e}"))?;

            tx.execute(
                "DELETE FROM chat_sessions_fts WHERE slug = ?1 AND session_id = ?2",
                params![slug, &session_id],
            )
            .map_err(|e| format!("Delete stale FTS entry: {e}"))?;

            tx.execute(
                "INSERT INTO chat_sessions_fts (slug, session_id, title, body) VALUES (?1, ?2, ?3, ?4)",
                params![slug, &session_id, &header.title, &fts_body],
            )
            .map_err(|e| format!("Insert FTS entry: {e}"))?;
            written += 1;
        }

        for old_id in existing.keys() {
            if kept_ids.contains(old_id) {
                continue;
            }
            tx.execute(
                "DELETE FROM chat_sessions WHERE slug = ?1 AND session_id = ?2",
                params![slug, old_id],
            )
            .map_err(|e| format!("Delete removed chat session: {e}"))?;
            tx.execute(
                "DELETE FROM chat_sessions_fts WHERE slug = ?1 AND session_id = ?2",
                params![slug, old_id],
            )
            .map_err(|e| format!("Delete removed FTS entry: {e}"))?;
        }

        tx.execute(
            "INSERT INTO chat_projects (slug, active_session_id, updated_ms)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(slug) DO UPDATE SET
               active_session_id = excluded.active_session_id,
               updated_ms = excluded.updated_ms",
            params![slug, parsed.active_session_id.as_deref(), now],
        )
        .map_err(|e| format!("Upsert chat project: {e}"))?;

        tx.commit().map_err(|e| format!("Commit chat history: {e}"))?;
        Ok(written)
    })
}

fn load_chat_history_from_db(db_path: &Path, slug: &str) -> Result<Option<String>, String> {
    with_connection(db_path, |conn| {
        let project_row: Option<Option<String>> = conn
            .query_row(
                "SELECT active_session_id FROM chat_projects WHERE slug = ?1",
                params![slug],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Query chat project: {e}"))?;

        let Some(active_session_id) = project_row else {
            return Ok(None);
        };

        let mut stmt = conn
            .prepare("SELECT payload_json FROM chat_sessions WHERE slug = ?1 ORDER BY position ASC")
            .map_err(|e| format!("Prepare chat sessions load: {e}"))?;
        let rows = stmt
            .query_map(params![slug], |row| row.get::<_, String>(0))
            .map_err(|e| format!("Query chat sessions: {e}"))?;

        let mut out = String::with_capacity(4096);
        out.push_str("{\"sessions\":[");
        let mut first = true;
        for row in rows {
            let payload = row.map_err(|e| format!("Read chat session row: {e}"))?;
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str(&payload);
        }
        out.push_str("],\"activeSessionId\":");
        let active_json = serde_json::to_string(&active_session_id).map_err(|e| e.to_string())?;
        out.push_str(&active_json);
        out.push('}');
        Ok(Some(out))
    })
}

fn migrate_legacy_chat_history(
    db_path: &Path,
    cache_root: &Path,
    slug: &str,
) -> Result<Option<String>, String> {
    let legacy_path = legacy_chat_history_path(cache_root, slug)?;
    let raw = match fs::read_to_string(&legacy_path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Read legacy chat history failed: {err}")),
    };
    let stored: LegacyChatHistoryFile =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid legacy chat history: {e}"))?;
    if stored.version != LEGACY_CHAT_HISTORY_VERSION {
        return Err(format!("Unsupported chat history version: {}", stored.version));
    }
    let mut normalized = String::with_capacity(raw.len());
    normalized.push_str("{\"sessions\":[");
    for (idx, sess) in stored.sessions.iter().enumerate() {
        if idx > 0 {
            normalized.push(',');
        }
        normalized.push_str(sess.get());
    }
    normalized.push_str("],\"activeSessionId\":");
    let active_json = serde_json::to_string(&stored.active_session_id).map_err(|e| e.to_string())?;
    normalized.push_str(&active_json);
    normalized.push('}');

    let _ = save_chat_history_sync(db_path, slug, &normalized)?;
    Ok(Some(normalized))
}

pub fn load_chat_history_json(slug: &str) -> Result<Option<String>, String> {
    validate_slug(slug)?;
    let db_path = state_db_path();
    let cache_root = paths::resolve_cache_root();
    load_chat_history_json_at(&db_path, &cache_root, slug)
}

pub fn load_chat_history_json_at(
    db_path: &Path,
    cache_root: &Path,
    slug: &str,
) -> Result<Option<String>, String> {
    validate_slug(slug)?;
    flush_pending_for(db_path, slug);
    if let Some(json) = load_chat_history_from_db(db_path, slug)? {
        return Ok(Some(json));
    }
    migrate_legacy_chat_history(db_path, cache_root, slug)
}

pub fn save_chat_history_json(slug: &str, history_json: String) -> Result<(), String> {
    validate_slug(slug)?;
    let db_path = state_db_path();
    save_chat_history_json_at(&db_path, slug, history_json)
}

pub fn save_chat_history_json_at(
    db_path: &Path,
    slug: &str,
    history_json: String,
) -> Result<(), String> {
    validate_slug(slug)?;
    let _: RawChatHistoryPayload =
        serde_json::from_str(&history_json).map_err(|e| format!("Invalid chat history: {e}"))?;
    let writer = chat_writer();
    {
        let mut guard = writer.state.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .pending
            .insert((db_path.to_path_buf(), slug.to_string()), history_json);
        writer.wake_worker.notify_one();
    }
    Ok(())
}

fn build_fts_query(raw: &str) -> Option<String> {
    let terms: Vec<String> = raw
        .split_whitespace()
        .map(|part| part.replace('"', ""))
        .filter(|part| !part.is_empty())
        .map(|part| format!("\"{part}\"*"))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

pub fn search_chat_history_json(
    query: &str,
    slug_filter: Option<&str>,
    limit: usize,
) -> Result<String, String> {
    if let Some(slug) = slug_filter {
        validate_slug(slug)?;
    }
    let hits = search_chat_history_at(&state_db_path(), query, slug_filter, limit)?;
    serde_json::to_string(&hits).map_err(|e| format!("Serialize chat search hits: {e}"))
}

pub fn search_chat_history_at(
    db_path: &Path,
    query: &str,
    slug_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<ChatSearchHit>, String> {
    let Some(fts_query) = build_fts_query(query) else {
        return Ok(Vec::new());
    };
    flush_all();
    let max_rows = limit.clamp(1, 100) as i64;
    with_connection(db_path, |conn| {
        let mut hits = Vec::new();
        if let Some(slug) = slug_filter {
            let mut stmt = conn
                .prepare(
                    "SELECT f.slug, f.session_id, s.title,
                            snippet(chat_sessions_fts, 3, '', '', '…', 16), s.updated_ms
                     FROM chat_sessions_fts f
                     JOIN chat_sessions s ON s.slug = f.slug AND s.session_id = f.session_id
                     WHERE chat_sessions_fts MATCH ?1 AND f.slug = ?2
                     ORDER BY rank, s.updated_ms DESC
                     LIMIT ?3",
                )
                .map_err(|e| format!("Prepare FTS query: {e}"))?;
            let rows = stmt
                .query_map(params![&fts_query, slug, max_rows], |row| {
                    Ok(ChatSearchHit {
                        slug: row.get(0)?,
                        session_id: row.get(1)?,
                        title: row.get(2)?,
                        snippet: row.get(3)?,
                        updated_ms: row.get(4)?,
                    })
                })
                .map_err(|e| format!("Execute FTS query: {e}"))?;
            for row in rows.flatten() {
                hits.push(row);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT f.slug, f.session_id, s.title,
                            snippet(chat_sessions_fts, 3, '', '', '…', 16), s.updated_ms
                     FROM chat_sessions_fts f
                     JOIN chat_sessions s ON s.slug = f.slug AND s.session_id = f.session_id
                     WHERE chat_sessions_fts MATCH ?1
                     ORDER BY rank, s.updated_ms DESC
                     LIMIT ?2",
                )
                .map_err(|e| format!("Prepare FTS query: {e}"))?;
            let rows = stmt
                .query_map(params![&fts_query, max_rows], |row| {
                    Ok(ChatSearchHit {
                        slug: row.get(0)?,
                        session_id: row.get(1)?,
                        title: row.get(2)?,
                        snippet: row.get(3)?,
                        updated_ms: row.get(4)?,
                    })
                })
                .map_err(|e| format!("Execute FTS query: {e}"))?;
            for row in rows.flatten() {
                hits.push(row);
            }
        }
        Ok(hits)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lane-db-{label}-{}-{}",
            std::process::id(),
            now_ms_i64()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sqlite_chat_history_round_trips_diffs_incrementally_and_searches_fts5() {
        let root = temp_dir("roundtrip");
        let db_path = root.join("state.db");
        let cache_root = root.join("cache");

        assert!(load_chat_history_json_at(&db_path, &cache_root, "demo").unwrap().is_none());

        let first = json!({
            "sessions": [
                {
                    "id": "chat-1",
                    "title": "Hero redesign",
                    "updatedAt": 1000,
                    "messages": [
                        { "id": "m1", "role": "user", "text": "Build an editorial typography hero" }
                    ]
                },
                {
                    "id": "chat-2",
                    "title": "Checkout polish",
                    "updatedAt": 2000,
                    "messages": [
                        { "id": "m2", "role": "user", "text": "Tighten Apple Pay button spacing" }
                    ]
                }
            ],
            "activeSessionId": "chat-1"
        });
        let written1 = save_chat_history_sync(&db_path, "demo", &first.to_string()).unwrap();
        assert_eq!(written1, 2);

        // Mutate only chat-2 -> incremental diff must write ONLY 1 session!
        let second = json!({
            "sessions": [
                first["sessions"][0].clone(),
                {
                    "id": "chat-2",
                    "title": "Checkout polish",
                    "updatedAt": 3000,
                    "messages": [
                        { "id": "m2", "role": "user", "text": "Tighten Apple Pay button spacing" },
                        { "id": "m3", "role": "assistant", "text": "Updated checkout contrast and tactile states" }
                    ]
                }
            ],
            "activeSessionId": "chat-2"
        });
        let written2 = save_chat_history_sync(&db_path, "demo", &second.to_string()).unwrap();
        assert_eq!(written2, 1);

        let loaded: serde_json::Value = serde_json::from_str(
            &load_chat_history_json_at(&db_path, &cache_root, "demo").unwrap().unwrap(),
        )
        .unwrap();
        assert_eq!(loaded, second);

        // FTS5 full-text search across messages.
        let hits = search_chat_history_at(&db_path, "tactile", Some("demo"), 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "chat-2");

        // Async queued save + read-after-write flush consistency.
        let third = json!({
            "sessions": [first["sessions"][0].clone()],
            "activeSessionId": "chat-1"
        });
        save_chat_history_json_at(&db_path, "demo", third.to_string()).unwrap();
        let after_delete: serde_json::Value = serde_json::from_str(
            &load_chat_history_json_at(&db_path, &cache_root, "demo").unwrap().unwrap(),
        )
        .unwrap();
        assert_eq!(after_delete, third);
        assert!(search_chat_history_at(&db_path, "tactile", Some("demo"), 10).unwrap().is_empty());

        // Path traversal rejected.
        assert!(load_chat_history_json_at(&db_path, &cache_root, "../escape").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sqlite_migrates_legacy_cache_chat_history_automatically() {
        let root = temp_dir("migrate");
        let db_path = root.join("state.db");
        let cache_root = root.join("cache");
        let legacy_file = cache_root.join("design/relay/chat-history.json");
        fs::create_dir_all(legacy_file.parent().unwrap()).unwrap();
        let legacy = json!({
            "version": 1,
            "sessions": [
                {
                    "id": "legacy-1",
                    "title": "Relay integrations",
                    "updatedAt": 5000,
                    "messages": [{ "id": "m1", "role": "user", "text": "Migrate my old chats safely" }]
                }
            ],
            "activeSessionId": "legacy-1"
        });
        fs::write(&legacy_file, legacy.to_string()).unwrap();

        let loaded_raw = load_chat_history_json_at(&db_path, &cache_root, "relay")
            .unwrap()
            .unwrap();
        let loaded: serde_json::Value = serde_json::from_str(&loaded_raw).unwrap();
        assert_eq!(loaded["activeSessionId"], "legacy-1");
        assert_eq!(loaded["sessions"][0]["id"], "legacy-1");

        // Remove legacy JSON and confirm data now lives durably in SQLite state.db!
        fs::remove_file(&legacy_file).unwrap();
        let loaded_again = load_chat_history_json_at(&db_path, &cache_root, "relay")
            .unwrap()
            .unwrap();
        assert_eq!(loaded_again, loaded_raw);

        let hits = search_chat_history_at(&db_path, "Migrate", None, 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].slug, "relay");

        let _ = fs::remove_dir_all(&root);
    }
}
