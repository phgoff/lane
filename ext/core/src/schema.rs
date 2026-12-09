use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Device family for a Lane frame.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "lowercase")]
pub enum DesignDevice {
    /// iOS mobile viewport (default 393x852).
    #[default]
    Ios,
    /// Web viewport (default 1280x832).
    Web,
    /// Desktop viewport (default 1440x900).
    Desktop,
}

/// Frame review decision. Built-in agent frame edits omit this field.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "lowercase")]
pub enum FrameStatus {
    /// Work in progress.
    #[default]
    Draft,
    /// Approved by reviewer.
    Approved,
    /// Rejected during review.
    Rejected,
}

/// Exclusive write-lock state preventing concurrent canvas and agent writes.
/// Serializes to camelCase in `.nsh/types`: `"idle" | "userEditing" | "agentTurnRunning"`.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "camelCase")]
pub enum WriteLockState {
    /// No active writer; safe to acquire.
    #[default]
    Idle,
    /// Local user canvas edit holds the write lock.
    UserEditing,
    /// An ACP agent turn holds the write lock.
    AgentTurnRunning,
}

/// Snapshot of which agent turn checkpoints sit at the top of the project undo/redo stacks.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTurnState {
    /// Turn ID at the top of the undo stack, if that step came from a chat turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_undo_turn_id: Option<String>,
    /// Turn ID at the top of the redo stack, if that step came from a chat turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_redo_turn_id: Option<String>,
    /// Turn IDs currently undone on the redo stack (so chat Undo/Redo buttons stay in sync).
    #[serde(default)]
    pub reverted_turn_ids: Vec<String>,
}

/// One canvas page inside a Lane project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct DesignCanvasPage {
    /// Stable kebab-case page identifier.
    pub id: String,
    /// Human-readable page title.
    pub title: String,
}

/// One HTML artboard frame inside a Lane project manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct DesignFrame {
    /// Stable kebab-case frame identifier.
    pub id: String,
    /// Page ID this frame belongs to.
    #[serde(default = "default_page_id")]
    pub page: String,
    /// Display title shown above the frame on the canvas.
    pub title: String,
    /// Project-relative path to the HTML file (e.g. pages/welcome.html).
    pub file: String,
    /// Device family (ios, web, desktop).
    #[serde(default)]
    pub device: DesignDevice,
    /// Hardware profile ID (e.g. iphone-15, web, mac-window).
    #[serde(default = "default_profile")]
    pub profile: String,
    /// Frame width in CSS pixels.
    pub width: i32,
    /// Frame height in CSS pixels.
    pub height: i32,
    /// Canvas X coordinate in CSS pixels.
    pub x: i32,
    /// Canvas Y coordinate in CSS pixels.
    pub y: i32,
    /// Review round number (>= 1).
    #[serde(default = "default_round", deserialize_with = "read_round")]
    pub round: i32,
    /// Optional design direction variant label.
    pub variant: Option<String>,
    /// Optional flow group name.
    pub flow: Option<String>,
    /// Optional 1-based order within a flow.
    pub order: Option<i32>,
    /// Linked catalog, canvas, or sibling reference IDs.
    #[serde(default)]
    pub references: Vec<String>,
    /// Adopted design notes from references.
    #[serde(default)]
    pub adopted: Vec<String>,
    /// Freeform design notes.
    pub notes: Option<String>,
    /// Human review status.
    #[serde(default)]
    pub status: FrameStatus,
    /// Whether the frame is hidden on the canvas.
    pub hidden: Option<bool>,
    /// Whether geometry editing is locked.
    pub locked: Option<bool>,
    /// Optional artboard background override (hex or CSS color).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    /// Optional artboard corner radius in CSS pixels (when not in device chrome mode).
    #[serde(default, rename = "borderRadius", skip_serializing_if = "Option::is_none")]
    pub border_radius: Option<i32>,
}

fn default_page_id() -> String {
    "page-1".to_string()
}

fn default_profile() -> String {
    "iphone-15".to_string()
}

fn read_round<'de, D: serde::Deserializer<'de>>(input: D) -> Result<i32, D::Error> {
    Ok(i32::deserialize(input)?.max(1))
}

fn default_round() -> i32 {
    1
}

#[derive(Debug, Clone, JsObject)]
pub struct FrameHtmlChange {
    pub file: String,
    pub html: String,
}

/// Root manifest.json schema for a Lane project.
/// Uses BTreeMap (not HashMap) because NSH JsValue requires deterministic ordered maps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct DesignProject {
    /// Human-readable project name.
    pub name: String,
    /// Optional short summary.
    pub summary: Option<String>,
    /// Optional round labels keyed by round number.
    pub rounds: Option<BTreeMap<String, String>>,
    /// ISO-8601 timestamp of last update.
    pub updated: Option<String>,
    /// Whether this project is archived from the main Recent projects list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    /// Optional local repository path linked for token pull and code export.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_repo: Option<String>,
    /// Canvas pages (always at least one).
    #[serde(default = "default_pages", deserialize_with = "read_pages")]
    pub pages: Vec<DesignCanvasPage>,
    /// Ordered frames across all pages.
    #[serde(default)]
    pub frames: Vec<DesignFrame>,
}

impl DesignProject {
    pub(crate) fn validate_for_save(&self) -> Result<(), String> {
        if self.pages.is_empty() {
            return Err("Add a canvas page before saving the project.".into());
        }
        if let Some(frame) = self.frames.iter().find(|frame| frame.round < 1) {
            return Err(format!("Set the review round for frame {} to at least 1.", frame.id));
        }
        Ok(())
    }
}

fn read_pages<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Vec<DesignCanvasPage>, D::Error> {
    let pages = Vec::deserialize(input)?;
    Ok(if pages.is_empty() { default_pages() } else { pages })
}

fn default_pages() -> Vec<DesignCanvasPage> {
    vec![DesignCanvasPage {
        id: "page-1".to_string(),
        title: "Page 1".to_string(),
    }]
}

/// Project metadata returned when scanning designRoot on disk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct DesignProjectSummary {
    /// Directory slug under designRoot.
    pub slug: String,
    /// Parsed manifest.json payload.
    pub project: DesignProject,
    /// Absolute path to the project directory.
    pub project_dir: String,
}

/// Reads the project design brief, falling back to the pre-DTCG guidelines file.
pub fn read_design_md(dir: &std::path::Path) -> Result<Option<String>, String> {
    for name in [crate::checkpoints::DESIGN_MD, "guidelines.md"] {
        let path = crate::checkpoints::safe_path(dir, std::path::Path::new(name))?;
        match std::fs::read_to_string(path) {
            Ok(text) => return Ok(Some(text)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Read {name}: {error}")),
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_manifest_with_empty_pages_or_round_zero_opens_at_page_and_round_one() {
        let raw = serde_json::json!({
            "name": "Legacy", "pages": [],
            "frames": [{"id":"cart", "title":"Cart", "file":"cart.html", "round":0,
                        "x":0, "y":0, "width":393, "height":852}]
        });
        let mut project: DesignProject = serde_json::from_value(raw).unwrap();
        assert_eq!(project.pages, default_pages());
        assert_eq!(project.frames[0].round, 1);
        assert!(project.validate_for_save().is_ok());
        project.frames[0].round = -1;
        assert!(project.validate_for_save().unwrap_err().contains("review round"));
        project.frames[0].round = 1;
        project.pages.clear();
        assert!(project.validate_for_save().unwrap_err().contains("canvas page"));
    }

    #[test]
    fn parses_minimal_manifest_with_defaults() {
        let raw = r#"{
            "name": "Checkout Flow",
            "rounds": { "1": "Initial exploration" },
            "frames": [
                {
                    "id": "cart",
                    "title": "Cart",
                    "file": "pages/cart.html",
                    "width": 393,
                    "height": 852,
                    "x": 0,
                    "y": 0
                }
            ]
        }"#;
        let parsed: DesignProject = serde_json::from_str(raw).expect("valid manifest");
        assert_eq!(parsed.name, "Checkout Flow");
        assert_eq!(parsed.pages.len(), 1);
        assert_eq!(parsed.pages[0].id, "page-1");
        assert_eq!(parsed.frames[0].device, DesignDevice::Ios);
        assert_eq!(parsed.frames[0].status, FrameStatus::Draft);
        assert_eq!(parsed.frames[0].round, 1);
        assert_eq!(
            parsed.rounds.as_ref().unwrap().get("1").map(String::as_str),
            Some("Initial exploration")
        );
    }
}
