
use crate::acp::now_ms;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(JsObject, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PersistedCommentReply {
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
}

#[derive(JsObject, Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PersistedComment {
    pub id: String,
    pub frame_id: String,
    pub author: String,
    pub body: String,
    pub resolved: bool,
    pub created_at: String,
    /// Optional normalized X coordinate (0..1) within the target frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    /// Optional normalized Y coordinate (0..1) within the target frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    /// Chronological thread replies (100% backwards-compatible with legacy JSON lacking `replies`).
    #[serde(default)]
    pub replies: Vec<PersistedCommentReply>,
}

fn next_comment_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let ts = now_ms() as u64;
    format!("c-{ts}-{n}")
}

fn next_reply_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let ts = now_ms() as u64;
    format!("r-{ts}-{n}")
}

fn comments_path(proj_dir: &Path) -> std::path::PathBuf {
    proj_dir.join("_system").join("comments.json")
}

fn normalize_coord(v: Option<f64>, clamp_unit: bool) -> Option<f64> {
    v.filter(|n| n.is_finite()).map(|n| {
        let clamped = if clamp_unit { n.clamp(0.0, 1.0) } else { n };
        (clamped * 10_000.0).round() / 10_000.0
    })
}

fn is_canvas_comment_target(frame_id: &str) -> bool {
    frame_id == "__canvas__" || frame_id.starts_with("page:") || frame_id.starts_with("canvas:")
}

fn atomic_write_comments(proj_dir: &Path, items: &[PersistedComment]) -> Result<(), String> {
    let path = comments_path(proj_dir);
    let body = serde_json::to_string_pretty(items)
        .map_err(|e| format!("Failed serializing comments: {e}"))?;
    crate::atomic_write_file(&path, &format!("{body}\n"), "comments.json")
}

pub fn list_comments_in_dir(proj_dir: &Path) -> Vec<PersistedComment> {
    let path = comments_path(proj_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<PersistedComment>>(&raw).unwrap_or_default()
}

pub fn add_comment_in_dir(
    proj_dir: &Path,
    frame_id: &str,
    author: &str,
    body: &str,
) -> Result<PersistedComment, String> {
    add_pinned_comment_in_dir(proj_dir, frame_id, author, body, None, None)
}

pub fn add_pinned_comment_in_dir(
    proj_dir: &Path,
    frame_id: &str,
    author: &str,
    body: &str,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<PersistedComment, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("Comment body cannot be empty".into());
    }
    let mut items = list_comments_in_dir(proj_dir);
    let clamp_unit = !is_canvas_comment_target(frame_id);
    let comment = PersistedComment {
        id: next_comment_id(),
        frame_id: frame_id.to_string(),
        author: if author.trim().is_empty() {
            "You".to_string()
        } else {
            author.trim().to_string()
        },
        body: trimmed.to_string(),
        resolved: false,
        created_at: format!("{}", now_ms() as u64),
        x: normalize_coord(x, clamp_unit),
        y: normalize_coord(y, clamp_unit),
        replies: Vec::new(),
    };
    items.insert(0, comment.clone());
    atomic_write_comments(proj_dir, &items)?;
    Ok(comment)
}

pub fn edit_comment_in_dir(
    proj_dir: &Path,
    comment_id: &str,
    body: &str,
) -> Result<Vec<PersistedComment>, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("Comment body cannot be empty".into());
    }
    let mut items = list_comments_in_dir(proj_dir);
    let mut found = false;
    for item in &mut items {
        if item.id == comment_id {
            item.body = trimmed.to_string();
            found = true;
            break;
        }
    }
    if !found {
        return Err(format!("Comment `{comment_id}` not found"));
    }
    atomic_write_comments(proj_dir, &items)?;
    Ok(items)
}

pub fn add_reply_in_dir(
    proj_dir: &Path,
    comment_id: &str,
    author: &str,
    body: &str,
) -> Result<Vec<PersistedComment>, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("Reply body cannot be empty".into());
    }
    let mut items = list_comments_in_dir(proj_dir);
    let mut found = false;
    for item in &mut items {
        if item.id == comment_id {
            item.replies.push(PersistedCommentReply {
                id: next_reply_id(),
                author: if author.trim().is_empty() {
                    "You".to_string()
                } else {
                    author.trim().to_string()
                },
                body: trimmed.to_string(),
                created_at: format!("{}", now_ms() as u64),
            });
            found = true;
            break;
        }
    }
    if !found {
        return Err(format!("Comment `{comment_id}` not found"));
    }
    atomic_write_comments(proj_dir, &items)?;
    Ok(items)
}

pub fn edit_reply_in_dir(
    proj_dir: &Path,
    comment_id: &str,
    reply_id: &str,
    body: &str,
) -> Result<Vec<PersistedComment>, String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err("Reply body cannot be empty".into());
    }
    let mut items = list_comments_in_dir(proj_dir);
    let mut found = false;
    for item in &mut items {
        if item.id == comment_id {
            for r in &mut item.replies {
                if r.id == reply_id {
                    r.body = trimmed.to_string();
                    found = true;
                    break;
                }
            }
            break;
        }
    }
    if !found {
        return Err(format!("Reply `{reply_id}` not found in comment `{comment_id}`"));
    }
    atomic_write_comments(proj_dir, &items)?;
    Ok(items)
}

pub fn delete_reply_in_dir(
    proj_dir: &Path,
    comment_id: &str,
    reply_id: &str,
) -> Result<Vec<PersistedComment>, String> {
    let mut items = list_comments_in_dir(proj_dir);
    let mut found = false;
    for item in &mut items {
        if item.id == comment_id {
            let before = item.replies.len();
            item.replies.retain(|r| r.id != reply_id);
            if item.replies.len() != before {
                found = true;
            }
            break;
        }
    }
    if !found {
        return Err(format!("Reply `{reply_id}` not found in comment `{comment_id}`"));
    }
    atomic_write_comments(proj_dir, &items)?;
    Ok(items)
}

pub fn delete_comment_in_dir(
    proj_dir: &Path,
    comment_id: &str,
) -> Result<Vec<PersistedComment>, String> {
    let mut items = list_comments_in_dir(proj_dir);
    let before = items.len();
    items.retain(|item| item.id != comment_id);
    if items.len() == before {
        return Err(format!("Comment `{comment_id}` not found"));
    }
    atomic_write_comments(proj_dir, &items)?;
    Ok(items)
}

pub fn toggle_comment_resolved_in_dir(
    proj_dir: &Path,
    comment_id: &str,
) -> Result<Vec<PersistedComment>, String> {
    let mut items = list_comments_in_dir(proj_dir);
    let mut found = false;
    for item in &mut items {
        if item.id == comment_id {
            item.resolved = !item.resolved;
            found = true;
            break;
        }
    }
    if !found {
        return Err(format!("Comment `{comment_id}` not found"));
    }
    atomic_write_comments(proj_dir, &items)?;
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lane-comments-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn comments_add_list_and_toggle_persist_atomically() {
        let dir = temp_dir("persist");
        assert!(list_comments_in_dir(&dir).is_empty());

        let c = add_comment_in_dir(&dir, "ios-home", "Reviewer", "Check contrast").unwrap();
        assert!(!c.resolved);
        assert_eq!(c.x, None);
        assert_eq!(c.y, None);
        assert!(c.replies.is_empty());
        assert_eq!(list_comments_in_dir(&dir).len(), 1);

        let updated = toggle_comment_resolved_in_dir(&dir, &c.id).unwrap();
        assert!(updated[0].resolved);

        let reread = list_comments_in_dir(&dir);
        assert!(reread[0].resolved);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn comment_edit_and_replies_crud_roundtrip() {
        let dir = temp_dir("replies");
        let c = add_comment_in_dir(&dir, "ios-home", "You", "Initial note").unwrap();

        let edited = edit_comment_in_dir(&dir, &c.id, "Updated note").unwrap();
        assert_eq!(edited[0].body, "Updated note");

        let with_reply = add_reply_in_dir(&dir, &c.id, "You", "First reply").unwrap();
        assert_eq!(with_reply[0].replies.len(), 1);
        let reply_id = with_reply[0].replies[0].id.clone();
        assert_eq!(with_reply[0].replies[0].body, "First reply");

        let edited_reply = edit_reply_in_dir(&dir, &c.id, &reply_id, "Edited reply").unwrap();
        assert_eq!(edited_reply[0].replies[0].body, "Edited reply");

        let after_del = delete_reply_in_dir(&dir, &c.id, &reply_id).unwrap();
        assert!(after_del[0].replies.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pinned_comments_round_trip_and_preserve_legacy_json() {
        let dir = temp_dir("pinned");
        fs::create_dir_all(dir.join("_system")).unwrap();
        let legacy = r#"[{"id":"c-legacy","frame_id":"ios-home","author":"Alex","body":"Legacy note","resolved":false,"created_at":"100"}]"#;
        fs::write(dir.join("_system/comments.json"), legacy).unwrap();

        let loaded = list_comments_in_dir(&dir);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "c-legacy");
        assert_eq!(loaded[0].x, None);
        assert_eq!(loaded[0].y, None);
        assert!(loaded[0].replies.is_empty());

        let pinned = add_pinned_comment_in_dir(
            &dir,
            "ios-home",
            "You",
            "Tighten button padding",
            Some(0.42567),
            Some(1.4),
        )
        .unwrap();
        assert_eq!(pinned.x, Some(0.4257));
        assert_eq!(pinned.y, Some(1.0));

        let all = list_comments_in_dir(&dir);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, pinned.id);
        assert_eq!(all[1].id, "c-legacy");
        let _ = fs::remove_dir_all(&dir);
    }
}
