mod acp;
mod acp_cards;
mod acp_catalog;
mod acp_process;
mod acp_questions;
mod acp_wire;
mod assets_ops;
mod audit;
mod builtin_mcp;
#[cfg(target_os = "macos")]
mod canvas_host;
mod canvas_scene;
mod checkpoints;
mod claude_cli;
mod codex_app_server;
mod comments;
mod components_lib;
mod db;
mod dtcg;
mod export_ops;
mod figma;
mod frame_server;
mod html_export;
mod import_ops;
mod kits;
mod mcp;
mod oplog;
mod paths;
mod playbooks;
mod race;
mod references;
mod repo_sync;
mod schema;
mod skills;
mod snapshots;
mod studio;

use acp::{
    AcpChatOptions, AcpHarnessCatalog, AcpHarnessInfo, AcpSelection, AcpTurnConfig,
    AcpTurnBatch, AcpTurnEvent, AcpTurnHandle, AcpTurnStatus, CachedAcpCatalog, PermissionDecision,
    TurnEvent, TurnRuntime,
};
use audit::AuditReport;
use checkpoints::{replace_files, text_change, CheckpointStore, FileChanges, ProjectSnapshot, DESIGN_MD};
use comments::PersistedComment;
use components_lib::ReusableComponentSummary;
use export_ops::{ExportPreviewResult, MultiExportResult};
use figma::{DesignImportResult, FigmaPreviewResult};
use html_export::HtmlExportResult;
use kits::{DesignKitSummary, KitInstallResult, SystemBoardStatus};
use mcp::McpToolInfo;
use paths::{ConfigFilePaths, LaneSettings, McpServerConfig};
use nsh_core::prelude::*;
use race::{RaceSession, RaceSlotInput};
use references::CanvasReference;
use repo_sync::{RepoProfile, RepoSyncResult};
use schema::{
    DesignCanvasPage, DesignDevice, DesignFrame, DesignProject, DesignProjectSummary, FrameStatus,
    FrameHtmlChange, HistoryTurnState, WriteLockState,
};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::UNIX_EPOCH;
use studio::{StudioTokensSnapshot, TokenMode};

const MAX_IN_MEMORY_TURNS: usize = 20;

#[derive(Default)]
struct CoreState {
    locks: HashMap<String, WriteLockState>,
    checkpoints: CheckpointStore,
    frame_server: Option<frame_server::FrameServer>,
    active_turns: HashMap<PathBuf, Vec<ProjectTurn>>,
    candidate_auto_approval: HashMap<PathBuf, bool>,
}

struct ProjectTurn {
    id: String,
    slug: String,
    auto_approve: bool,
    before: ProjectSnapshot,
}

fn finish_project_turn(dir: &Path, id: &str) -> Vec<String> {
    let Ok(mut guard) = state().lock() else { return Vec::new(); };
    let Some(turns) = guard.active_turns.get_mut(dir) else { return Vec::new(); };
    let Some(pos) = turns.iter().position(|turn| turn.id == id) else { return Vec::new(); };
    let turn = turns.remove(pos);
    let remaining = turns.len();
    if remaining == 0 {
        guard.active_turns.remove(dir);
        guard.locks.remove(&turn.slug);
    }
    let Ok(mut after) = ProjectSnapshot::capture(dir) else { return Vec::new(); };
    if after.get(checkpoints::TOKENS_JSON).is_some() &&
        turn.before.get(checkpoints::TOKENS_JSON) != after.get(checkpoints::TOKENS_JSON) {
        if let Ok(css) = studio::compiled_project_css(dir) {
            if Some(css.as_bytes()) != after.get(checkpoints::TOKENS_CSS) &&
                atomic_write_file(&dir.join(checkpoints::TOKENS_CSS), &css, "compiled tokens.css").is_ok() {
                if let Ok(compiled) = ProjectSnapshot::capture(dir) {
                    after = compiled;
                }
            }
        }
    }
    let changed = turn.before.changed_files(&after);
    if !changed.is_empty() && remaining == 0 {
        guard.checkpoints.record(dir, turn.before, Some(turn.id));
    }
    changed
}

type ProjectCacheMap = HashMap<PathBuf, (u64, DesignProjectSummary)>;

static FRAME_SERVER_ORIGIN: RwLock<Option<String>> = RwLock::new(None);

fn state() -> &'static Mutex<CoreState> {
    static STATE: OnceLock<Mutex<CoreState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(CoreState::default()))
}

fn project_cache() -> &'static RwLock<ProjectCacheMap> {
    static CACHE: OnceLock<RwLock<ProjectCacheMap>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn turns_store() -> &'static Arc<Mutex<HashMap<String, TurnRuntime>>> {
    static TURNS: OnceLock<Arc<Mutex<HashMap<String, TurnRuntime>>>> = OnceLock::new();
    TURNS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

fn next_turn_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| format!("Cannot allocate turn ID: {err}"))?;
    Ok(format!("turn-{:032x}", u128::from_be_bytes(bytes)))
}

fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn file_fingerprint(path: &Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else {
        return 0;
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    mtime.wrapping_mul(31).wrapping_add(meta.len())
}

fn dir_fingerprint(dir: &Path, ignored_file: Option<&str>) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut acc: u64 = 0;
    for entry in entries.flatten() {
        if ignored_file.is_some_and(|name| entry.file_name() == name) {
            continue;
        }
        let p = entry.path();
        if p.is_file() {
            acc = acc.wrapping_add(file_fingerprint(&p));
        }
    }
    acc
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub(crate) fn atomic_write_file(target: &Path, content: &str, label: &str) -> Result<(), String> {
    atomic_write_file_with_options(target, content, label, fs::OpenOptions::new())
}

pub(crate) fn atomic_write_file_with_options(
    target: &Path,
    content: &str,
    label: &str,
    mut options: fs::OpenOptions,
) -> Result<(), String> {
    use std::io::Write;

    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating parent dir for {label}: {e}"))?;
    }
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp = target.with_file_name(format!(".{file_name}.{pid}.{seq}.tmp"));
    let mut file = options.write(true).create_new(true).open(&tmp)
        .map_err(|e| format!("Create temp {label} failed: {e}"))?;
    if let Err(e) = file.write_all(content.as_bytes()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Write temp {label} failed: {e}"));
    }
    drop(file);
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Replace {label} failed: {e}"));
    }
    Ok(())
}

fn project_revision_in_dir(proj_dir: &Path) -> String {
    let m = file_fingerprint(&proj_dir.join("manifest.json"));
    let g = file_fingerprint(&proj_dir.join("guidelines.md"));
    let s = dir_fingerprint(&proj_dir.join("_system"), Some(oplog::FILE_NAME));
    let p = dir_fingerprint(&proj_dir.join("pages"), None);
    let d = file_fingerprint(&proj_dir.join(DESIGN_MD));
    format!("{m:x}-{g:x}-{d:x}-{s:x}-{p:x}")
}

/// Scans `root` using an `RwLock`-backed `(manifest_path, modified_ms)` cache without
/// holding any lock across `fs::read_dir` or `fs::read_to_string`.
fn list_projects_in_dir(
    root: &Path,
    cache: &RwLock<ProjectCacheMap>,
) -> Result<Vec<DesignProjectSummary>, String> {
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(Vec::new());
    };

    let mut candidates: Vec<(PathBuf, String, PathBuf, u64)> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let slug = file_name.to_string_lossy().into_owned();
        if slug.starts_with('_') || slug.starts_with('.') {
            continue;
        }
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let manifest_path = dir.join("manifest.json");
        let mtime = file_mtime_ms(&manifest_path);
        if mtime == 0 && !manifest_path.is_file() {
            continue;
        }
        seen.insert(manifest_path.clone());
        candidates.push((manifest_path, slug, dir, mtime));
    }

    let mut results: Vec<DesignProjectSummary> = Vec::with_capacity(candidates.len());
    let mut misses: Vec<(PathBuf, String, PathBuf, u64)> = Vec::new();
    let mut has_stale = false;
    {
        let guard = cache
            .read()
            .map_err(|_| "Project cache lock poisoned".to_string())?;
        if guard.len() > seen.len() {
            has_stale = true;
        }
        for (manifest_path, slug, dir, mtime) in candidates {
            if let Some((cached_mtime, cached_summary)) = guard.get(&manifest_path) {
                if *cached_mtime == mtime && mtime > 0 {
                    results.push(cached_summary.clone());
                    continue;
                }
            }
            misses.push((manifest_path, slug, dir, mtime));
        }
    }

    let mut fresh: Vec<(PathBuf, u64, DesignProjectSummary)> = Vec::with_capacity(misses.len());
    for (manifest_path, slug, dir, mtime) in misses {
        let Ok(raw) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        if let Ok(project) = serde_json::from_str::<DesignProject>(&raw) {
            let summary = DesignProjectSummary {
                slug,
                project,
                project_dir: dir.to_string_lossy().into_owned(),
            };
            results.push(summary.clone());
            fresh.push((manifest_path, mtime, summary));
        }
    }

    if !fresh.is_empty() || has_stale {
        if let Ok(mut guard) = cache.write() {
            for (path, mtime, summary) in fresh {
                guard.insert(path, (mtime, summary));
            }
            guard.retain(|k, _| seen.contains(k));
        }
    }

    results.sort_by(|a, b| a.project.name.cmp(&b.project.name));
    Ok(results)
}

fn slugify_name(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "untitled-project".to_string()
    } else {
        trimmed
    }
}

fn prune_finished_turns(map: &mut HashMap<String, TurnRuntime>, max_entries: usize) {
    if map.len() <= max_entries {
        return;
    }
    let mut finished: Vec<(String, f64)> = map
        .iter()
        .filter(|(_, rt)| {
            matches!(
                rt.status,
                AcpTurnStatus::Completed | AcpTurnStatus::Cancelled | AcpTurnStatus::Failed
            )
        })
        .map(|(k, rt)| (k.clone(), rt.started_ms))
        .collect();
    finished.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    let to_remove = map.len().saturating_sub(max_entries);
    for (id, _) in finished.into_iter().take(to_remove) {
        map.remove(&id);
    }
}

fn writable_state(slug: &str) -> Result<std::sync::MutexGuard<'static, CoreState>, String> {
    let guard = state().lock().map_err(|_| "Core state lock poisoned")?;
    if guard.locks.get(slug) == Some(&WriteLockState::AgentTurnRunning) {
        return Err("Write rejected: agent turn currently owns the project write lock".into());
    }
    Ok(guard)
}

fn ensure_writable(slug: &str) -> Result<(), String> {
    writable_state(slug).map(drop)
}

fn with_review_write<T>(slug: &str, write: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _guard = writable_state(slug)?;
    write()
}

fn apply_delta_changes(
    guard: &mut CoreState,
    dir: &Path,
    record: bool,
    changes: FileChanges,
) -> Result<bool, String> {
    let can_checkpoint =
        record && checkpoints::safe_path(dir, Path::new("manifest.json"))?.is_file();
    if can_checkpoint {
        guard.checkpoints.apply_promotion(dir, changes)
    } else {
        replace_files(dir, changes)?;
        Ok(false)
    }
}

fn validated_frame_rel_path(rel_file: &str) -> Result<PathBuf, String> {
    let trimmed = rel_file.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains('\\')
    {
        return Err(format!("Invalid frame file path `{rel_file}`"));
    }
    Ok(PathBuf::from(trimmed))
}

fn apply_studio_tokens(
    slug: &str,
    dir: &Path,
    mode: TokenMode,
    updates: impl FnOnce() -> Result<dtcg::Tokens, String>,
) -> Result<StudioTokensSnapshot, String> {
    let mut guard = writable_state(slug)?;
    let updates = updates()?;
    let mut doc = studio::token_document(dir)?;
    let theme = match mode {
        TokenMode::Light => "light",
        TokenMode::Dark => "dark",
    };
    for (key, hex) in updates {
        dtcg::set_theme_color(&mut doc, theme, &key, &hex)?;
    }
    let mut changes = FileChanges::new();
    let _resolved = studio::token_changes(dir, &doc, &mut changes)?;
    apply_delta_changes(&mut guard, dir, true, changes)?;
    studio::resolve_tokens_from_dir(dir, slug)
}

fn record_project_op(dir: &Path, kind: oplog::Kind, summary: &str) {
    let _ = oplog::append_op(
        dir,
        oplog::NewOp {
            project_revision: &project_revision_in_dir(dir),
            actor: oplog::Actor::User,
            kind,
            summary,
        },
    );
}

fn persist_project(
    slug: &str,
    next: DesignProject,
    files: Vec<FrameHtmlChange>,
    checkpoint: bool,
) -> Result<DesignProject, String> {
    next.validate_for_save()?;
    let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), slug)?;
    let serialized = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
    let mut changes = FileChanges::new();
    for file in files {
        if !file.file.to_ascii_lowercase().ends_with(".html") ||
            !next.frames.iter().any(|frame| frame.file == file.file) {
            return Err(format!("Invalid frame HTML path: {}", file.file));
        }
        text_change(&mut changes, file.file, file.html);
    }
    text_change(&mut changes, "manifest.json", format!("{serialized}\n"));
    let mut guard = writable_state(slug)?;
    apply_delta_changes(&mut guard, &dir, checkpoint, changes)?;
    record_project_op(&dir, oplog::Kind::Manifest, "Saved project manifest");
    Ok(next)
}

#[cfg(target_os = "macos")]
fn cg_modifier_held(mask: u64) -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceFlagsState(state: i32) -> u64;
    }
    const COMBINED_SESSION_STATE: i32 = 0;
    // SAFETY: the Core Graphics call takes a valid state ID and returns flags by value.
    unsafe { CGEventSourceFlagsState(COMBINED_SESSION_STATE) & mask != 0 }
}

#[cfg(windows)]
fn win_key_held(vk: u16) -> bool {
    // SAFETY: `GetAsyncKeyState` is a pure read-only Win32 query taking a virtual-key code.
    unsafe {
        (windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(i32::from(vk)) as u16)
            & 0x8000
            != 0
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_hex_rgb(spec: &str) -> Option<(f32, f32, f32)> {
    let raw = spec.split('|').next()?.trim();
    let hex = raw.strip_prefix('#').unwrap_or(raw);
    if hex.len() < 6 {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
    Some((f32::from(r) / 255.0, f32::from(g) / 255.0, f32::from(b) / 255.0))
}

#[cfg(any(target_os = "linux", test))]
fn find_composer_skill_token_ranges(text: &str) -> Vec<(i32, i32)> {
    const SKILL_PREFIX: [char; 7] = ['/', 's', 'k', 'i', 'l', 'l', ':'];
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < len {
        let leading_ok = i == 0 || chars[i - 1].is_whitespace() || chars[i - 1] == '(';
        if leading_ok {
            let prefix_len = if chars[i] == '$' {
                1
            } else if i + SKILL_PREFIX.len() < len && chars[i..i + SKILL_PREFIX.len()] == SKILL_PREFIX {
                SKILL_PREFIX.len()
            } else {
                0
            };
            if prefix_len > 0 {
                let name_start = i + prefix_len;
                if name_start < len && chars[name_start].is_ascii_alphabetic() {
                    let mut end = name_start + 1;
                    while end < len
                        && (chars[end].is_ascii_alphanumeric() || matches!(chars[end], '.' | '_' | '-'))
                    {
                        end += 1;
                    }
                    let trailing_ok = end == len
                        || chars[end].is_whitespace()
                        || matches!(chars[end], '.' | ',' | '!' | '?' | ';' | ':' | ')' | ']');
                    if trailing_ok {
                        if let (Ok(s), Ok(e)) = (i32::try_from(i), i32::try_from(end)) {
                            out.push((s, e));
                        }
                        i = end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out
}

#[cfg(target_os = "linux")]
fn focus_gtk_descendant(widget: &nsh_platform_linux::gtk4::Widget) -> bool {
    use nsh_platform_linux::gtk4::prelude::WidgetExt;
    let mut child = widget.first_child();
    while let Some(c) = child {
        if c.is_focusable() && c.grab_focus() {
            return true;
        }
        if focus_gtk_descendant(&c) {
            return true;
        }
        child = c.next_sibling();
    }
    false
}

#[cfg(target_os = "linux")]
fn find_gtk_text_view(
    widget: &nsh_platform_linux::gtk4::Widget,
) -> Option<nsh_platform_linux::gtk4::TextView> {
    use nsh_platform_linux::gtk4::{prelude::*, TextView};
    if let Ok(tv) = widget.clone().downcast::<TextView>() {
        return Some(tv);
    }
    let mut child = widget.first_child();
    while let Some(c) = child {
        if let Some(found) = find_gtk_text_view(&c) {
            return Some(found);
        }
        child = c.next_sibling();
    }
    None
}

#[cfg(target_os = "linux")]
fn apply_gtk_skill_highlight(
    buf: &nsh_platform_linux::gtk4::TextBuffer,
    tag: &nsh_platform_linux::gtk4::TextTag,
) {
    use nsh_platform_linux::gtk4::prelude::TextBufferExt;
    let start = buf.start_iter();
    let end = buf.end_iter();
    buf.remove_tag(tag, &start, &end);
    let text = buf.text(&start, &end, false);
    for (s, e) in find_composer_skill_token_ranges(text.as_str()) {
        let s_iter = buf.iter_at_offset(s);
        let e_iter = buf.iter_at_offset(e);
        buf.apply_tag(tag, &s_iter, &e_iter);
    }
}

#[cfg(target_os = "linux")]
fn attach_gtk_composer_highlight(
    widget: &nsh_platform_linux::gtk4::Widget,
    accent_spec: &str,
) {
    use nsh_platform_linux::gtk4::{self as gtk, gdk, glib, prelude::*};
    use std::cell::RefCell;

    const TAG_NAME: &str = "lane-skill-token";
    thread_local! {
        static STYLED_BUFFERS: RefCell<Vec<glib::WeakRef<gtk::TextBuffer>>> = const { RefCell::new(Vec::new()) };
    }

    let Some(tv) = find_gtk_text_view(widget) else {
        return;
    };
    let buf = tv.buffer();
    let table = buf.tag_table();
    let tag = table.lookup(TAG_NAME).unwrap_or_else(|| {
        let t = gtk::TextTag::new(Some(TAG_NAME));
        table.add(&t);
        t
    });
    let (r, g, b) = parse_hex_rgb(accent_spec).unwrap_or((0.141, 0.388, 0.922));
    tag.set_foreground_rgba(Some(&gdk::RGBA::new(r, g, b, 1.0)));
    apply_gtk_skill_highlight(&buf, &tag);

    let needs_hook = STYLED_BUFFERS.with(|slot| {
        let mut list = slot.borrow_mut();
        list.retain(|w| w.upgrade().is_some());
        if list.iter().any(|w| w.upgrade().as_ref() == Some(&buf)) {
            false
        } else {
            list.push(buf.downgrade());
            true
        }
    });
    if needs_hook {
        buf.connect_changed(|b| {
            if let Some(tag) = b.tag_table().lookup(TAG_NAME) {
                apply_gtk_skill_highlight(b, &tag);
            }
        });
    }
}

/// Registers native macOS components (the Metal GPU canvas surface) with the NSH host.
#[cfg(target_os = "macos")]
#[native_components(macos)]
fn register_native_components(components: &nsh_platform_macos::Components) {
    canvas_host::register(components);
}

/// In-process Lane core module exported to TSX as `lane/core`.
#[module]
pub struct DesignCore;

#[module]
impl DesignCore {
    /// Returns the renderer mode requested by the benchmark or host environment.
    pub fn renderer_mode() -> String {
        std::env::var("LANE_RENDERER_MODE").unwrap_or_default()
    }

    /// Returns the perf report directory when macOS E2E frame-pacing telemetry is enabled.
    pub fn perf_report_dir() -> String {
        std::env::var("LANE_PERF_REPORT_DIR").unwrap_or_default()
    }

    /// Moves native keyboard focus into a hosted `<WebView>` widget on Linux GTK4 so
    /// double-clicking a text element routes typing immediately to WebKitGTK `contentEditable`.
    pub fn focus_webview_node(
        node: nsh_core::element::NodeRef,
        cx: &mut nsh_core::element::ModuleCx,
    ) {
        #[cfg(target_os = "linux")]
        {
            let id = node.0;
            drop(cx.run_on_main_thread(move || {
                if let Some(widget) = nsh_platform_linux::native_view(id) {
                    focus_gtk_descendant(&widget);
                }
            }));
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (node, cx);
        }
    }

    /// Styles inline `$skill` and `/skill:` tokens inside a hosted Linux GTK4 composer `TextView`.
    pub fn style_composer_node(
        node: nsh_core::element::NodeRef,
        accent_hex: String,
        cx: &mut nsh_core::element::ModuleCx,
    ) {
        #[cfg(target_os = "linux")]
        {
            let id = node.0;
            drop(cx.run_on_main_thread(move || {
                if let Some(widget) = nsh_platform_linux::native_view(id) {
                    attach_gtk_composer_highlight(&widget, &accent_hex);
                }
            }));
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (node, accent_hex, cx);
        }
    }

    /// Reads the primary shortcut modifier (Command on macOS, Control on Windows).
    pub fn command_key_held() -> bool {
        #[cfg(target_os = "macos")]
        {
            cg_modifier_held(1 << 20)
        }
        #[cfg(windows)]
        {
            win_key_held(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_CONTROL)
        }
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        {
            false
        }
    }

    /// Reads Shift directly from OS input state so Shift+Click / Shift+Drag
    /// works reliably even when PressEvent omits `modifiers`.
    pub fn shift_key_held() -> bool {
        #[cfg(target_os = "macos")]
        {
            cg_modifier_held(1 << 17)
        }
        #[cfg(windows)]
        {
            win_key_held(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_SHIFT)
        }
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        {
            false
        }
    }

    /// Returns the resolved absolute path of `designRoot` from
    /// `LANE_PROJECTS_DIR`, `settings.json`, or `<HOME>/Lane/projects`.
    pub fn resolve_design_root() -> String {
        paths::resolve_design_root().to_string_lossy().into_owned()
    }

    /// Starts the embedded `127.0.0.1` loopback HTTP frame server if not yet running,
    /// and returns its origin (e.g. `http://127.0.0.1:54321`).
    pub fn start_frame_server() -> Result<String, String> {
        if acp_process::is_shutting_down() {
            return Err("Lane is shutting down".to_string());
        }
        let mut guard = state()
            .lock()
            .map_err(|_| "Core state lock poisoned".to_string())?;
        if let Some(server) = &guard.frame_server {
            return Ok(server.origin.clone());
        }
        let server = frame_server::start_loopback_server(paths::resolve_design_root())?;
        let origin = server.origin.clone();
        guard.frame_server = Some(server);
        if let Ok(mut slot) = FRAME_SERVER_ORIGIN.write() {
            *slot = Some(origin.clone());
        }
        // Lazily warm one offscreen WKWebView XPC host while the user browses Projects
        // so first cold project open skips macOS WebKit process cold-boot (~400ms saved).
        snapshots::prewarm_capture_host();
        Ok(origin)
    }

    /// Returns the active loopback frame server origin, or null if not started.
    pub fn frame_server_origin() -> Option<String> {
        FRAME_SERVER_ORIGIN.read().ok().and_then(|g| g.clone())
    }

    /// Restarts the loopback frame HTTP server against the currently configured `designRoot`.
    pub fn restart_frame_server() -> Result<String, String> {
        if acp_process::is_shutting_down() {
            return Err("Lane is shutting down".to_string());
        }
        let mut guard = state()
            .lock()
            .map_err(|_| "Core state lock poisoned".to_string())?;
        let server = frame_server::start_loopback_server(paths::resolve_design_root())?;
        let origin = server.origin.clone();
        guard.frame_server = Some(server);
        if let Ok(mut slot) = FRAME_SERVER_ORIGIN.write() {
            *slot = Some(origin.clone());
        }
        drop(guard);
        if let Ok(mut cache) = project_cache().write() {
            cache.clear();
        }
        Ok(origin)
    }

    /// Terminates all tracked child processes, cancels active turns, flushes durable SQLite state, and stops the loopback frame server.
    pub fn shutdown() {
        db::flush_all();
        acp_process::shutdown_all_children();
        let turn_handles: Vec<_> = {
            let guard = turns_store().lock().unwrap_or_else(|e| e.into_inner());
            guard
                .values()
                .map(|rt| {
                    rt.cancelled.store(true, Ordering::Release);
                    rt.changed.notify(usize::MAX);
                    (
                        Arc::clone(&rt.child),
                        rt.permission_waiters.values().cloned().collect::<Vec<_>>(),
                        rt.question.clone(),
                    )
                })
                .collect()
        };
        for (child_slot, waiters, question) in turn_handles {
            if let Some(q) = question {
                q.wake();
            }
            for waiter in waiters {
                waiter.wake();
            }
            let mut slot = child_slot.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(child) = slot.as_mut() {
                acp_process::kill_child_tree(child);
            }
        }
        let server = {
            let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
            guard.frame_server.take()
        };
        if let Ok(mut slot) = FRAME_SERVER_ORIGIN.write() {
            *slot = None;
        }
        drop(server);
    }

    /// Resets any warm persistent ACP sessions cached for `slug`.
    pub fn acp_reset_session(slug: String) {
        acp::reset_warm_sessions_for_slug(&slug);
    }

    /// Resets any warm persistent ACP session cached for `(slug, chat_id)` across harnesses.
    pub fn acp_reset_chat_session(slug: String, chat_id: String) {
        acp_process::reset_warm_session(&slug, &chat_id);
    }

    /// Scans `designRoot` with an `RwLock`-backed `(manifest_path, modified_ms)` cache and
    /// returns every valid project `manifest.json` without holding locks across disk I/O.
    pub fn list_projects() -> Result<Vec<DesignProjectSummary>, String> {
        let root = paths::resolve_design_root();
        list_projects_in_dir(&root, project_cache())
    }

    /// Scaffolds a new standalone project on disk (`manifest.json`, `pages/screen-1.html`,
    /// `_system/tokens.css`) and returns its `DesignProjectSummary`.
    pub fn create_project_on_disk(name: String) -> Result<DesignProjectSummary, String> {
        create_project_in_dir(&paths::resolve_design_root(), &name)
    }

    /// Duplicates an existing project directory on disk (`pages/`, `_system/`, `assets/`,
    /// `references/`, design brief, and `manifest.json` with a fresh `<Name> Copy` title
    /// and unique slug), omitting ephemeral `_races/` and `_snapshots/` caches.
    pub fn duplicate_project_on_disk(slug: String) -> Result<DesignProjectSummary, String> {
        let root = paths::resolve_design_root();
        duplicate_project_in_dir(&root, &slug)
    }

    /// Computes a fast mtime + size revision fingerprint across `manifest.json`, `_system/*`,
    /// `guidelines.md`, and `pages/*.html` so the workspace detects external edits immediately.
    pub fn project_revision(slug: String) -> Result<String, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(project_revision_in_dir(&proj_dir))
    }

    /// Returns independent frame revisions for preview URLs, including shared stylesheet changes.
    pub fn project_file_revisions(slug: String) -> Result<String, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let revisions = frame_server::project_file_revisions(&dir)?;
        serde_json::to_string(&revisions).map_err(|err| err.to_string())
    }

    /// Atomically saves inspector HTML and optionally starts a new undo step.
    pub fn save_frame_html(slug: String, rel_file: String, html: String, record_checkpoint: bool) -> Result<String, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let rel_path = validated_frame_rel_path(&rel_file)?;
        let mut guard = writable_state(&slug)?;
        let mut changes = FileChanges::new();
        text_change(&mut changes, rel_path, html);
        apply_delta_changes(&mut guard, &dir, record_checkpoint, changes)?;
        record_project_op(&dir, oplog::Kind::FrameHtml, &format!("Saved {rel_file}"));
        frame_server::frame_revision_in_dir(&dir, &rel_file)
    }

    /// Reads raw HTML for a frame file under `slug` (used by Duplicate & Copy/Paste).
    pub fn load_frame_html(slug: String, rel_file: String) -> Result<String, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        frame_server::load_frame_html_in_dir(&proj_dir, &rel_file)
    }

    /// Opens the native Save dialog off the main thread. An empty result means the user cancelled.
    pub async fn pick_save_path(default_name: String, default_dir: String) -> Result<String, String> {
        blocking(move || -> Result<String, String> {
            let resolved_dir = resolve_picker_dir(&default_dir, &paths::user_home());
            #[cfg(target_os = "macos")]
            {
                use std::ffi::{c_char, c_void, CString};

                extern "C" {
                    fn lane_pick_save_path(
                        default_name_utf8: *const c_char,
                        default_dir_utf8: *const c_char,
                        ctx: *mut c_void,
                        callback: extern "C" fn(*mut c_void, *const u8, usize),
                    );
                }

                extern "C" fn rx(ctx: *mut c_void, ptr: *const u8, len: usize) {
                    if ctx.is_null() || ptr.is_null() || len == 0 {
                        return;
                    }
                    // SAFETY: `ctx` points to our local `Vec<u8>` alive for the duration of `lane_pick_save_path`.
                    let out = unsafe { &mut *(ctx as *mut Vec<u8>) };
                    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
                    out.extend_from_slice(bytes);
                }

                let c_name = CString::new(default_name.trim().replace('\0', "")).unwrap_or_default();
                let dir_str = resolved_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let c_dir = CString::new(dir_str.replace('\0', "")).unwrap_or_default();
                let mut raw = Vec::<u8>::new();
                // SAFETY: C strings and `raw` stay valid until `lane_pick_save_path` returns.
                unsafe {
                    lane_pick_save_path(
                        c_name.as_ptr(),
                        c_dir.as_ptr(),
                        (&raw mut raw).cast::<c_void>(),
                        rx,
                    );
                }
                if raw.is_empty() {
                    return Ok(String::new());
                }
                String::from_utf8(raw).map_err(|err| format!("Decode selected save path: {err}"))
            }
            #[cfg(not(target_os = "macos"))]
            {
                let mut dialog = rfd::FileDialog::new().set_title("Export");
                if let Some(dir_path) = resolved_dir {
                    dialog = dialog.set_directory(&dir_path);
                }
                let trimmed_name = default_name.trim();
                if !trimmed_name.is_empty() {
                    dialog = dialog.set_file_name(trimmed_name);
                    if let Some(ext) = Path::new(trimmed_name)
                        .extension()
                        .and_then(|e| e.to_str())
                        .filter(|e| !e.is_empty())
                    {
                        let ext_lower = ext.to_ascii_lowercase();
                        let label = match ext_lower.as_str() {
                            "html" | "htm" => "HTML Document",
                            "png" => "PNG Image",
                            "svg" => "SVG Image",
                            "json" => "JSON File",
                            "css" => "CSS Stylesheet",
                            _ => "Export File",
                        };
                        dialog = dialog.add_filter(label, &[ext_lower.as_str()]);
                    }
                }
                Ok(dialog
                    .save_file()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default())
            }
        })
        .await
        .map_err(|err| format!("Open save dialog failed: {err}"))?
    }

    /// Opens a native file-open dialog to attach one or more files. Empty when cancelled.
    pub async fn pick_open_files(prompt: String, default_dir: String) -> Result<Vec<String>, String> {
        #[cfg(target_os = "macos")]
        {
            use std::ffi::{c_char, c_void, CString};

            extern "C" {
                fn pick_open_files(
                    prompt_utf8: *const c_char,
                    default_dir_utf8: *const c_char,
                    ctx: *mut c_void,
                    callback: extern "C" fn(*mut c_void, *const u8, usize),
                );
            }

            extern "C" fn rx(ctx: *mut c_void, ptr: *const u8, len: usize) {
                if ctx.is_null() || ptr.is_null() || len == 0 {
                    return;
                }
                // SAFETY: `ctx` points to our local `Vec<u8>` alive for the duration of `pick_open_files`.
                let out = unsafe { &mut *(ctx as *mut Vec<u8>) };
                let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
                out.extend_from_slice(bytes);
            }

            blocking(move || -> Result<Vec<String>, String> {
                let c_prompt = CString::new(prompt.replace('\0', "")).unwrap_or_default();
                let dir_str = resolve_picker_dir(&default_dir, &paths::user_home())
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let c_dir = CString::new(dir_str.replace('\0', "")).unwrap_or_default();
                let mut raw = Vec::<u8>::new();
                // SAFETY: C strings and `raw` stay valid until `pick_open_files` returns.
                unsafe {
                    pick_open_files(
                        c_prompt.as_ptr(),
                        c_dir.as_ptr(),
                        (&raw mut raw).cast::<c_void>(),
                        rx,
                    );
                }
                if raw.is_empty() {
                    return Ok(Vec::new());
                }
                serde_json::from_slice::<Vec<String>>(&raw)
                    .map_err(|err| format!("Parse selected files: {err}"))
            })
            .await
            .map_err(|err| format!("Open file picker failed: {err}"))?
        }
        #[cfg(not(target_os = "macos"))]
        {
            blocking(move || -> Result<Vec<String>, String> {
                let title = if prompt.trim().is_empty() {
                    "Attach Files"
                } else {
                    prompt.trim()
                };
                let mut dialog = rfd::FileDialog::new().set_title(title);
                let trimmed_dir = default_dir.trim();
                if !trimmed_dir.is_empty() {
                    let dir_path = paths::expand_home(trimmed_dir, &paths::user_home());
                    if dir_path.is_dir() {
                        dialog = dialog.set_directory(&dir_path);
                    }
                }
                Ok(dialog
                    .pick_files()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect())
            })
            .await
            .map_err(|err| format!("Open file picker failed: {err}"))?
        }
    }

    /// Opens a native folder chooser dialog. An empty result means the user cancelled.
    pub async fn pick_directory(prompt: String, default_dir: String) -> Result<String, String> {
        blocking(move || -> Result<String, String> {
            let title = if prompt.trim().is_empty() {
                "Choose Folder".to_string()
            } else {
                prompt.trim().to_string()
            };
            let resolved_dir = resolve_picker_dir(&default_dir, &paths::user_home());
            #[cfg(target_os = "macos")]
            {
                const SCRIPT: &str = r#"
on run argv
    set promptText to item 1 of argv
    set defaultDir to item 2 of argv
    try
        if defaultDir is "" then
            return POSIX path of (choose folder with prompt promptText)
        end if
        return POSIX path of (choose folder with prompt promptText default location (POSIX file defaultDir))
    on error messageText number errorNumber
        if errorNumber is -128 then return ""
        error messageText number errorNumber
    end try
end run
"#;
                let dir_arg = resolved_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let output = std::process::Command::new("/usr/bin/osascript")
                    .args(["-e", SCRIPT, "--", &title, &dir_arg])
                    .output()
                    .map_err(|err| format!("Open macOS folder dialog: {err}"))?;
                if !output.status.success() {
                    return Err(format!(
                        "macOS folder dialog: {}",
                        String::from_utf8_lossy(&output.stderr).trim()
                    ));
                }
                let raw = String::from_utf8(output.stdout).map_err(|err| err.to_string())?;
                let trimmed = raw.trim_end_matches(['\r', '\n']);
                let cleaned = if trimmed.len() > 1 {
                    trimmed.trim_end_matches('/')
                } else {
                    trimmed
                };
                Ok(cleaned.to_owned())
            }
            #[cfg(not(target_os = "macos"))]
            {
                let mut dialog = rfd::FileDialog::new().set_title(&title);
                if let Some(dir_path) = resolved_dir {
                    dialog = dialog.set_directory(&dir_path);
                }
                Ok(dialog
                    .pick_folder()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default())
            }
        })
        .await
        .map_err(|err| format!("Open folder picker failed: {err}"))?
    }

    /// Opens an existing local directory or exported preview file (`.html`, `.htm`, `.svg`, `.png`) in the OS browser or file manager.
    pub fn open_in_browser(path: String) -> Result<bool, String> {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("Path cannot be empty.".into());
        }
        let target = paths::expand_home(trimmed, &paths::user_home());
        if !target.exists() {
            return Err(format!("Path does not exist: {}", target.display()));
        }
        let allowed_file = target
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .is_some_and(|ext| matches!(ext.as_str(), "html" | "htm" | "svg" | "png"));
        if !target.is_dir() && !allowed_file {
            return Err(
                "Only directories or .html, .htm, .svg, and .png files can be opened.".into(),
            );
        }
        #[cfg(target_os = "macos")]
        let mut cmd = {
            let mut c = std::process::Command::new("open");
            c.arg(&target);
            c
        };
        #[cfg(target_os = "windows")]
        let mut cmd = {
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "start", ""]).arg(&target);
            c
        };
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        let mut cmd = {
            let mut c = std::process::Command::new("xdg-open");
            c.arg(&target);
            c
        };
        cmd.spawn()
            .map_err(|err| format!("Open path in browser failed: {err}"))?;
        Ok(true)
    }

    /// Unregisters WebKit's default drag-destination types on canvas WKWebViews so OS file drops reach `canvas-viewport`.
    pub fn prepare_canvas_file_drops() -> bool {
        #[cfg(target_os = "macos")]
        {
            extern "C" {
                fn prepare_canvas_file_drops();
            }
            // SAFETY: Dispatches read/cleanup of AppKit views on the main queue.
            unsafe { prepare_canvas_file_drops() };
            true
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    /// Styles inline `$skill` tokens inside a native macOS composer `NSTextView` using non-destructive rendering attributes.
    pub fn style_composer_tokens(view_id: String, accent_hex: String) -> bool {
        #[cfg(target_os = "macos")]
        {
            use std::ffi::{c_char, CString};

            extern "C" {
                fn style_composer_tokens(view_id: *const c_char, accent_hex: *const c_char);
            }
            let Ok(c_view_id) = CString::new(view_id) else {
                return false;
            };
            let Ok(c_accent) = CString::new(accent_hex) else {
                return false;
            };
            // SAFETY: Both pointers are valid null-terminated C strings copied synchronously inside `style_composer_tokens`.
            unsafe { style_composer_tokens(c_view_id.as_ptr(), c_accent.as_ptr()) };
            true
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (view_id, accent_hex);
            false
        }
    }

    /// Returns a JSON audit of AppKit file-drop registration on `canvas-viewport` and its ancestors.
    pub fn audit_canvas_drag_targets() -> String {
        #[cfg(target_os = "macos")]
        {
            use std::ffi::c_void;

            extern "C" {
                fn audit_canvas_drag_targets(
                    ctx: *mut c_void,
                    callback: extern "C" fn(*mut c_void, *const u8, usize),
                );
            }
            extern "C" fn rx(ctx: *mut c_void, ptr: *const u8, len: usize) {
                if ctx.is_null() || ptr.is_null() || len == 0 {
                    return;
                }
                // SAFETY: `ctx` points to our local `Vec<u8>` alive for the call duration.
                let out = unsafe { &mut *(ctx as *mut Vec<u8>) };
                let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
                out.extend_from_slice(bytes);
            }
            let mut raw = Vec::<u8>::new();
            // SAFETY: `raw` remains valid until `audit_canvas_drag_targets` returns.
            unsafe { audit_canvas_drag_targets((&raw mut raw).cast::<c_void>(), rx) };
            String::from_utf8(raw).unwrap_or_else(|_| "{}".to_owned())
        }
        #[cfg(not(target_os = "macos"))]
        {
            "{}".to_owned()
        }
    }

    /// Removes a selected DOM element and records a project undo checkpoint.
    pub fn delete_frame_element(
        slug: String,
        rel_file: String,
        selector: String,
        expected_revision: Option<String>,
    ) -> Result<String, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        let raw = fs::read(checkpoints::safe_path(&dir, Path::new("manifest.json"))?)
            .map_err(|e| e.to_string())?;
        let manifest: DesignProject = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
        let frame = manifest
            .frames
            .iter()
            .find(|frame| frame.file == rel_file)
            .ok_or("Frame is no longer on the canvas")?;
        if frame.locked == Some(true) {
            return Err("Frame is locked".into());
        }
        if let Some(expected) = expected_revision {
            if frame_server::frame_revision_in_dir(&dir, &rel_file)? != expected {
                return Err(
                    "Frame changed on disk. Select the element again after it reloads.".into(),
                );
            }
        }
        let rel_path = validated_frame_rel_path(&rel_file)?;
        let next_html = html_export::delete_element(&dir, &rel_file, &selector)?;
        let mut changes = FileChanges::new();
        text_change(&mut changes, rel_path, next_html);
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(
            &dir,
            oplog::Kind::FrameHtml,
            &format!("Removed an element from {rel_file}"),
        );
        frame_server::frame_revision_in_dir(&dir, &rel_file)
    }

    /// Exports a selected frame or multiple frames, returning the path and unresolved URL warnings.
    pub fn export_html(
        slug: String,
        frame_ids: Vec<String>,
        start: String,
        dest_path: Option<String>,
    ) -> Result<HtmlExportResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        let project = checkpoints::read_manifest_only(&dir)?;
        let frames = project.frames.iter().filter(|frame| frame_ids.contains(&frame.id)).cloned().collect::<Vec<_>>();
        if frames.len() != frame_ids.len() {
            return Err("Some selected frames are no longer on the canvas".into());
        }
        frame_server::export_html_in_dir(&dir, &slug, &project, &frames, &start, dest_path.as_deref())
    }

    /// Exports a frame to PNG off the main thread, returning the output path.
    pub async fn export_frame_png(
        slug: String,
        rel_file: String,
        dest_path: Option<String>,
        width: u32,
        height: u32,
    ) -> Result<String, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        blocking(move || {
            frame_server::export_frame_png_in_dir(
                &proj_dir,
                &slug,
                &rel_file,
                dest_path.as_deref(),
                width,
                height,
            )
        })
        .await
        .map_err(|err| format!("PNG export failed: {err}"))?
    }

    /// Saves or clears the user's Figma Personal Access Token in Lane settings.
    pub fn set_figma_token(token: String) -> Result<bool, String> {
        let trimmed = token.trim().to_string();
        acp::update_preferences(|settings| {
            let changed = settings.figma_token != trimmed;
            settings.figma_token = trimmed;
            changed
        })?;
        Ok(true)
    }

    /// Previews top-level frames from a live Figma file/node URL using the REST API.
    pub async fn figma_preview_url(
        url_or_key: String,
        token: Option<String>,
    ) -> Result<FigmaPreviewResult, String> {
        blocking(move || figma::fetch_figma_file_preview(&url_or_key, token.as_deref()))
            .await
            .map_err(|err| format!("Figma preview failed: {err}"))?
    }

    /// Imports selected frames (and optional color tokens) from a live Figma URL without holding the state lock during network I/O.
    pub async fn figma_import_url(
        slug: String,
        page_id: String,
        url_or_key: String,
        token: Option<String>,
        node_ids: Vec<String>,
        sync_tokens: bool,
    ) -> Result<DesignImportResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let fetch_ids = node_ids.clone();
        let payload = blocking(move || {
            figma::fetch_figma_import_payload(&url_or_key, token.as_deref(), &fetch_ids)
        })
        .await
        .map_err(|err| format!("Figma import failed: {err}"))??;

        let mut guard = writable_state(&slug)?;
        let (changes, result) =
            figma::build_figma_payload_changes(&dir, &page_id, &payload, &node_ids, sync_tokens)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(
            &dir,
            oplog::Kind::Manifest,
            &format!("Imported {} frame(s) from Figma", result.frames.len()),
        );
        Ok(result)
    }

    /// Previews frames from an offline pasted or loaded Figma JSON payload.
    pub fn figma_preview_json(json_str: String) -> Result<FigmaPreviewResult, String> {
        figma::preview_figma_json(&json_str)
    }

    /// Imports selected frames (and optional color tokens) from offline Figma JSON with an atomic undo checkpoint.
    pub fn figma_import_json(
        slug: String,
        page_id: String,
        json_str: String,
        node_ids: Vec<String>,
        sync_tokens: bool,
    ) -> Result<DesignImportResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        let (changes, result) =
            figma::build_figma_json_changes(&dir, &page_id, &json_str, &node_ids, sync_tokens)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(
            &dir,
            oplog::Kind::Manifest,
            &format!("Imported {} frame(s) from Figma JSON", result.frames.len()),
        );
        Ok(result)
    }

    /// Imports local SVG, HTML, Figma JSON, DTCG/Tokens Studio JSON, or CSS token files into a project with an atomic undo checkpoint.
    pub fn import_files(
        slug: String,
        page_id: String,
        paths: Vec<String>,
    ) -> Result<DesignImportResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        let (changes, result) = import_ops::build_import_files_changes(&dir, &page_id, &paths)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(&dir, oplog::Kind::Manifest, "Imported design files");
        Ok(result)
    }

    /// Imports pasted SVG, HTML, Figma JSON, DTCG JSON, or CSS tokens markup into a project with an atomic undo checkpoint.
    pub fn import_markup(
        slug: String,
        page_id: String,
        title: String,
        kind: String,
        content: String,
    ) -> Result<DesignImportResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        let (changes, result) =
            import_ops::build_import_markup_changes(&dir, &page_id, &title, &kind, &content)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(&dir, oplog::Kind::Manifest, "Imported design markup");
        Ok(result)
    }

    /// Generates frame code or Figma-pasteable pure vector SVG for preview/copy (`figma-svg`, `react-tailwind`, `swiftui`, `html`).
    pub fn export_frame_code(
        slug: String,
        frame_id: String,
        format: String,
        theme: String,
    ) -> Result<ExportPreviewResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        let project = checkpoints::read_manifest_only(&dir)?;
        let frame = project
            .frames
            .iter()
            .find(|f| f.id == frame_id)
            .ok_or_else(|| format!("Unknown frame `{frame_id}`"))?;
        export_ops::export_frame_code_in_dir(&dir, frame, &format, &theme)
    }

    /// Generates project design tokens in `css`, `tailwind`, `dtcg`, `swiftui`, or `figma-variables` format.
    pub fn export_tokens_code(slug: String, format: String) -> Result<ExportPreviewResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        export_ops::export_tokens_code_in_dir(&dir, &format)
    }

    /// Atomically writes exported text content to `dest_path` (creating parent directories if needed).
    pub fn export_write_text(dest_path: String, content: String) -> Result<String, String> {
        export_ops::write_exported_text(&dest_path, &content)
    }

    /// Exports multiple frames into `dest_dir` in `figma-svg`, `react-tailwind`, `swiftui`, `html`, or `png` format.
    pub fn export_frames_batch(
        slug: String,
        frame_ids: Vec<String>,
        format: String,
        theme: String,
        dest_dir: String,
    ) -> Result<MultiExportResult, String> {
        if frame_ids.is_empty() {
            return Err("Select at least one frame to export.".into());
        }
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        let project = checkpoints::read_manifest_only(&dir)?;
        let mut frames = Vec::with_capacity(frame_ids.len());
        for id in &frame_ids {
            let frame = project
                .frames
                .iter()
                .find(|f| &f.id == id)
                .ok_or_else(|| format!("Unknown frame `{id}`"))?;
            frames.push(frame.clone());
        }
        export_ops::export_frames_batch_in_dir(&dir, &slug, &frames, &format, &theme, &dest_dir)
    }

    /// Inspects a local repository's framework, styling stack, components directory, token candidates, and Git branch.
    pub fn repo_inspect(repo_path: String) -> Result<RepoProfile, String> {
        repo_sync::inspect_repo(&repo_path)
    }

    /// Links or unlinks a local repository path on a project's `manifest.json` with an undo checkpoint.
    pub fn repo_link(slug: String, repo_path: Option<String>) -> Result<DesignProject, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let next_repo = match repo_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(repo_sync::inspect_repo(raw)?.repo_path),
            None => None,
        };
        let mut guard = writable_state(&slug)?;
        let mut project = checkpoints::read_manifest_only(&dir)?;
        project.linked_repo = next_repo;
        project.updated = Some(format!("{}", acp::now_ms() as u64));
        project.validate_for_save()?;
        let serialized = serde_json::to_string_pretty(&project).map_err(|e| e.to_string())?;
        let mut changes = FileChanges::new();
        text_change(&mut changes, "manifest.json", format!("{serialized}\n"));
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        let summary = if project.linked_repo.is_some() {
            "Linked repository"
        } else {
            "Unlinked repository"
        };
        record_project_op(&dir, oplog::Kind::Manifest, summary);
        Ok(project)
    }

    /// Pulls design tokens from a linked (or provided) local repository with an atomic undo checkpoint.
    pub fn repo_pull_tokens(
        slug: String,
        repo_path: Option<String>,
    ) -> Result<DesignImportResult, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        let resolved_repo = match repo_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => raw.to_string(),
            None => checkpoints::read_manifest_only(&dir)?
                .linked_repo
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "Link a local repository first.".to_string())?,
        };
        let (changes, result) = repo_sync::build_repo_token_pull_changes(&dir, &resolved_repo)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(&dir, oplog::Kind::Tokens, "Pulled tokens from linked repository");
        Ok(result)
    }

    /// Exports selected frames (and optional tokens) into a linked (or provided) local repository.
    pub fn repo_export_frames(
        slug: String,
        frame_ids: Vec<String>,
        format: String,
        theme: String,
        include_tokens: bool,
        repo_path: Option<String>,
    ) -> Result<RepoSyncResult, String> {
        if frame_ids.is_empty() {
            return Err("Select at least one frame to export.".into());
        }
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        let project = checkpoints::read_manifest_only(&dir)?;
        let resolved_repo = match repo_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => raw.to_string(),
            None => project
                .linked_repo
                .clone()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "Link a local repository first.".to_string())?,
        };
        let mut frames = Vec::with_capacity(frame_ids.len());
        for id in &frame_ids {
            let frame = project
                .frames
                .iter()
                .find(|f| &f.id == id)
                .ok_or_else(|| format!("Unknown frame `{id}`"))?;
            frames.push(frame.clone());
        }
        repo_sync::export_frames_to_repo_in_dir(
            &dir,
            &slug,
            &frames,
            &resolved_repo,
            &format,
            &theme,
            include_tokens,
        )
    }

    /// Lists reusable HTML components stored under `<project>/_components/`.
    pub fn components_list(slug: String) -> Result<Vec<ReusableComponentSummary>, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        components_lib::list_components_in_dir(&dir)
    }

    /// Saves a selected element from a frame into `<project>/_components/<id>.html` with an undo checkpoint.
    pub fn components_save_from_frame(
        slug: String,
        rel_file: String,
        selector: String,
        name: String,
    ) -> Result<ReusableComponentSummary, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _ = validated_frame_rel_path(&rel_file)?;
        let mut guard = writable_state(&slug)?;
        let (changes, summary) =
            components_lib::build_save_element_component_changes(&dir, &rel_file, &selector, &name)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(
            &dir,
            oplog::Kind::FrameHtml,
            &format!("Saved component {}", summary.id),
        );
        Ok(summary)
    }

    /// Inserts a reusable component directive into a frame with an undo checkpoint and returns the new frame revision.
    pub fn components_insert(
        slug: String,
        rel_file: String,
        component_id: String,
    ) -> Result<String, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _ = validated_frame_rel_path(&rel_file)?;
        let mut guard = writable_state(&slug)?;
        if let Ok(manifest) = checkpoints::read_manifest_only(&dir) {
            if manifest
                .frames
                .iter()
                .any(|f| f.file == rel_file && f.locked == Some(true))
            {
                return Err("Frame is locked".into());
            }
        }
        let changes = components_lib::build_insert_component_changes(&dir, &rel_file, &component_id)?;
        apply_delta_changes(&mut guard, &dir, true, changes)?;
        record_project_op(
            &dir,
            oplog::Kind::FrameHtml,
            &format!("Inserted component {component_id} into {rel_file}"),
        );
        frame_server::frame_revision_in_dir(&dir, &rel_file)
    }

    /// Deletes a reusable component from `<project>/_components/`.
    pub fn components_delete(slug: String, component_id: String) -> Result<bool, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let _guard = writable_state(&slug)?;
        let deleted = components_lib::delete_component_in_dir(&dir, &component_id)?;
        if deleted {
            record_project_op(
                &dir,
                oplog::Kind::FrameHtml,
                &format!("Deleted component {component_id}"),
            );
        }
        Ok(deleted)
    }

    /// Returns the PNG thumbnail keys cached for this project.
    pub fn snapshot_list(slug: String) -> Result<String, String> {
        let keys = snapshots::list_snapshots(&paths::resolve_cache_root(), &slug)?;
        serde_json::to_string(&keys).map_err(|err| err.to_string())
    }

    /// Returns base thumbnail keys that already have all vertical Retina `-r*` tiles on disk.
    pub fn snapshot_list_tiled(slug: String) -> Result<String, String> {
        let keys = snapshots::list_tiled_snapshots(&paths::resolve_cache_root(), &slug)?;
        serde_json::to_string(&keys).map_err(|err| err.to_string())
    }

    /// Returns both base thumbnail keys and tiled keys from a single cached directory scan.
    pub fn snapshot_index(slug: String) -> Result<String, String> {
        let index = snapshots::list_snapshot_index(&paths::resolve_cache_root(), &slug)?;
        serde_json::to_string(&index).map_err(|err| err.to_string())
    }

    /// Waits off the main thread until `key` lands in the snapshot cache (or `timeout_ms` elapses).
    pub async fn snapshot_wait_ready(
        slug: String,
        key: String,
        timeout_ms: u32,
    ) -> Result<bool, String> {
        let cache_root = paths::resolve_cache_root();
        blocking(move || snapshots::wait_for_snapshot_ready(&cache_root, &slug, &key, timeout_ms))
            .await
            .map_err(|err| format!("Snapshot wait failed: {err}"))?
    }

    /// Pauses or resumes background WebKit snapshot captures during active canvas gestures.
    pub fn set_capture_paused(paused: bool) {
        snapshots::set_capture_paused(paused);
    }

    /// Invalidates a cached snapshot key inside the active Metal canvas texture pool.
    pub fn canvas_invalidate_key(key: String) {
        snapshots::invalidate_metal_key(&key);
    }

    /// Stores a base64 PNG and returns its immutable thumbnail key.
    pub fn snapshot_save(slug: String, key: String, png_base64: String) -> Result<String, String> {
        snapshots::save_base64_snapshot(&paths::resolve_cache_root(), &slug, &key, &png_base64)
    }

    /// Returns hardware cursor coordinates `{x, y}` inside the named AppKit view (immune to CALayer.transform).
    pub fn cursor_in_view(test_id: String) -> Option<String> {
        if acp_process::is_shutting_down() {
            return None;
        }
        snapshots::cursor_in_view(&test_id).map(|(x, y)| format!("{{\"x\":{x},\"y\":{y}}}"))
    }

    /// Syncs the mounted frames inside the native 120Hz infinite-vector WKWebView stage.
    pub fn vector_stage_sync(stage_host_test_id: String, origin_url: String, frames_json: String) {
        snapshots::vector_stage_sync(&stage_host_test_id, &origin_url, &frames_json);
    }

    /// Updates camera pan/zoom & rounded frame clip mask on the native 120Hz vector stage.
    pub fn vector_stage_set_camera(
        stage_host_test_id: String,
        pan_x: f64,
        pan_y: f64,
        zoom: f64,
        vp_w: f64,
        vp_h: f64,
        active: bool,
    ) {
        snapshots::vector_stage_set_camera(
            &stage_host_test_id,
            pan_x,
            pan_y,
            zoom,
            vp_w,
            vp_h,
            active,
        );
    }

    /// Evaluates visual-only bridge JS (hover/selection/theme/style preview) inside a vector stage frame.
    pub fn vector_stage_eval(stage_host_test_id: String, frame_id: String, script: String) {
        snapshots::vector_stage_eval(&stage_host_test_id, &frame_id, &script);
    }

    /// Tears down and releases the native vector stage WKWebView for a workspace tab.
    pub fn vector_stage_destroy(stage_host_test_id: String) {
        snapshots::vector_stage_destroy(&stage_host_test_id);
    }

    /// Updates the live GPU marquee rectangle and frame selection highlight on the active Metal canvas.
    pub fn metal_canvas_set_marquee(active: bool, x: f64, y: f64, w: f64, h: f64) {
        snapshots::set_metal_marquee(active, x, y, w, h);
    }

    /// Caches a thumbnail for the requested frame revision, or returns an empty key when unavailable.
    pub fn snapshot_capture_frame(
        slug: String,
        frame_id: String,
        revision: String,
        theme: String,
    ) -> Result<String, String> {
        snapshots::schedule_canvas_capture(Self::frame_server_origin(), slug, frame_id, revision, theme)
    }

    /// Caches a thumbnail for a mounted race candidate WebView.
    #[allow(clippy::too_many_arguments)]
    pub fn snapshot_capture_race_candidate(
        slug: String,
        race_id: String,
        candidate_id: String,
        file: String,
        theme: String,
        width: i32,
        height: i32,
        revision: u32,
    ) -> Result<String, String> {
        snapshots::schedule_race_canvas_capture(
            Self::frame_server_origin(),
            snapshots::RaceCaptureRequest {
                slug,
                race_id,
                candidate_id,
                file,
                theme,
                width,
                height,
                revision,
            },
        )
    }

    /// Clones cached light/dark thumbnails from a copied source frame revision to a target frame revision.
    #[allow(clippy::too_many_arguments)]
    pub fn snapshot_clone_frame(
        source_slug: String,
        source_frame_id: String,
        source_revision: String,
        target_slug: String,
        target_frame_id: String,
        target_revision: String,
        width: i32,
        height: i32,
    ) -> Result<String, String> {
        let keys = snapshots::clone_frame_snapshots(
            &paths::resolve_cache_root(),
            &snapshots::FrameSnapshotRef {
                slug: &source_slug,
                frame_id: &source_frame_id,
                revision: &source_revision,
            },
            &snapshots::FrameSnapshotRef {
                slug: &target_slug,
                frame_id: &target_frame_id,
                revision: &target_revision,
            },
            width,
            height,
        )?;
        serde_json::to_string(&keys).map_err(|err| err.to_string())
    }

    /// Returns up to `limit` recent operations in sequence order as JSON.
    pub fn oplog_tail(slug: String, limit: u32) -> Result<String, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let entries = oplog::tail_ops(&dir, limit as usize)?;
        serde_json::to_string(&entries).map_err(|err| err.to_string())
    }

    /// Reads the independent Lane settings file.
    pub fn get_settings() -> Result<LaneSettings, String> {
        paths::read_settings_config()
    }

    /// Persists Lane settings atomically and clears cached agent sessions and projects.
    pub fn save_settings(settings: LaneSettings) -> Result<LaneSettings, String> {
        acp::save_settings(&settings)?;
        if let Ok(mut cache) = project_cache().write() {
            cache.clear();
        }
        Ok(settings)
    }

    /// Changes the default for future turns while leaving warm agent sessions intact.
    pub fn set_auto_approve(enabled: bool) -> Result<bool, String> {
        acp::update_preferences(|settings| {
            let changed = settings.auto_approve != enabled;
            settings.auto_approve = enabled;
            changed
        })?;
        Ok(enabled)
    }

    /// Toggles a `${harness}:${model}` key in `settings.json`'s `favoriteModels` list
    /// without resetting warm ACP sessions or model caches.
    pub fn toggle_favorite_model(key: String) -> Result<Vec<String>, String> {
        let trimmed = key.trim().to_string();
        if trimmed.is_empty() {
            return Err("Favorite model key cannot be empty".into());
        }
        let settings = acp::update_preferences(|settings| {
            if let Some(pos) = settings.favorite_models.iter().position(|k| k == &trimmed) {
                settings.favorite_models.remove(pos);
            } else {
                settings.favorite_models.push(trimmed);
            }
            true
        })?;
        Ok(settings.favorite_models)
    }

    /// Persists the last selected chat harness, model, and reasoning effort in `settings.json`
    /// without resetting warm ACP sessions or model caches.
    pub fn set_last_chat_selection(
        harness: String,
        model: String,
        effort: String,
    ) -> Result<bool, String> {
        let trimmed_harness = harness.trim().to_string();
        if trimmed_harness.is_empty() {
            return Err("Chat agent cannot be empty".into());
        }
        let trimmed_model = model.trim().to_string();
        let trimmed_effort = {
            let e = effort.trim();
            if e.is_empty() {
                "default".to_string()
            } else {
                e.to_string()
            }
        };
        let default_placeholder = format!("{trimmed_harness}/default");
        let remember_for_harness =
            !trimmed_model.is_empty() && trimmed_model != default_placeholder;

        acp::update_preferences(|settings| {
            let mut changed = false;
            if settings.last_chat_harness != trimmed_harness {
                settings.last_chat_harness = trimmed_harness.clone();
                changed = true;
            }
            if settings.last_chat_model != trimmed_model {
                settings.last_chat_model = trimmed_model.clone();
                changed = true;
            }
            if settings.last_chat_reasoning_effort != trimmed_effort {
                settings.last_chat_reasoning_effort = trimmed_effort.clone();
                changed = true;
            }
            if remember_for_harness
                && settings.last_models_by_harness.get(&trimmed_harness) != Some(&trimmed_model)
            {
                settings
                    .last_models_by_harness
                    .insert(trimmed_harness.clone(), trimmed_model.clone());
                changed = true;
            }
            changed
        })?;
        Ok(true)
    }

    /// Lists disk-persisted review comments for `slug` (`_system/comments.json`).
    pub fn comments_list(slug: String) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(comments::list_comments_in_dir(&proj_dir))
    }

    /// Appends a review comment to `<proj>/_system/comments.json` atomically.
    pub fn comments_add(
        slug: String,
        frame_id: String,
        author: String,
        body: String,
    ) -> Result<PersistedComment, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::add_comment_in_dir(&proj_dir, &frame_id, &author, &body)
        })
    }

    /// Appends a pinned review comment with normalized `(x, y)` coordinates in `0..1` to
    /// `<proj>/_system/comments.json` atomically (keeping `comments_add` backwards-compatible).
    pub fn comments_add_pinned(
        slug: String,
        frame_id: String,
        author: String,
        body: String,
        x: Option<f64>,
        y: Option<f64>,
    ) -> Result<PersistedComment, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::add_pinned_comment_in_dir(&proj_dir, &frame_id, &author, &body, x, y)
        })
    }

    /// Lists canvas references from `<proj>/canvas-references.json` (or `<proj>/references/`).
    pub fn references_list(slug: String) -> Result<Vec<CanvasReference>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(references::list_references_in_dir(&proj_dir))
    }

    /// Atomically saves canvas references to `<proj>/canvas-references.json`.
    pub fn references_save(
        slug: String,
        items: Vec<CanvasReference>,
    ) -> Result<Vec<CanvasReference>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            references::save_references_in_dir(&proj_dir, &items)
        })
    }

    /// Imports a local image file into `<proj>/references/`, records it in
    /// `<proj>/canvas-references.json`, and returns the updated reference list.
    pub fn references_import_file(
        slug: String,
        source_path: String,
        page: String,
        x: i32,
        y: i32,
    ) -> Result<Vec<CanvasReference>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            references::import_reference_file_in_dir(&proj_dir, Path::new(&source_path), &page, x, y)
        })
    }

    /// Imports image contents from a drop that supplies no local file URL.
    pub fn references_import_image(
        slug: String,
        filename: String,
        base64: String,
        page: String,
        x: i32,
        y: i32,
    ) -> Result<Vec<CanvasReference>, String> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let image = STANDARD.decode(base64).map_err(|e| format!("Invalid reference image: {e}"))?;
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            references::import_reference_image_in_dir(&proj_dir, Path::new(&filename), image, &page, x, y)
        })
    }

    /// Toggles `resolved` on a persisted comment in `<proj>/_system/comments.json`.
    pub fn comments_toggle_resolved(
        slug: String,
        comment_id: String,
    ) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::toggle_comment_resolved_in_dir(&proj_dir, &comment_id)
        })
    }

    /// Removes a comment from `<proj>/_system/comments.json` atomically.
    pub fn comments_delete(
        slug: String,
        comment_id: String,
    ) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::delete_comment_in_dir(&proj_dir, &comment_id)
        })
    }

    /// Edits the body text of an existing comment atomically.
    pub fn comments_edit(
        slug: String,
        comment_id: String,
        body: String,
    ) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::edit_comment_in_dir(&proj_dir, &comment_id, &body)
        })
    }

    /// Appends a reply to an existing comment thread atomically.
    pub fn comments_add_reply(
        slug: String,
        comment_id: String,
        author: String,
        body: String,
    ) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::add_reply_in_dir(&proj_dir, &comment_id, &author, &body)
        })
    }

    /// Edits the body text of a reply inside a comment thread atomically.
    pub fn comments_edit_reply(
        slug: String,
        comment_id: String,
        reply_id: String,
        body: String,
    ) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::edit_reply_in_dir(&proj_dir, &comment_id, &reply_id, &body)
        })
    }

    /// Deletes a reply from a comment thread atomically.
    pub fn comments_delete_reply(
        slug: String,
        comment_id: String,
        reply_id: String,
    ) -> Result<Vec<PersistedComment>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        with_review_write(&slug, || {
            comments::delete_reply_in_dir(&proj_dir, &comment_id, &reply_id)
        })
    }

    /// Returns the current write-lock state for a project slug.
    pub fn write_lock_state(slug: String) -> WriteLockState {
        state()
            .lock()
            .ok()
            .and_then(|g| g.locks.get(&slug).copied())
            .unwrap_or(WriteLockState::Idle)
    }

    /// Attempts to acquire the project write lock. Fails if another actor holds it.
    pub fn acquire_write_lock(
        slug: String,
        owner: WriteLockState,
    ) -> Result<WriteLockState, String> {
        let mut guard = state()
            .lock()
            .map_err(|_| "Core state lock poisoned".to_string())?;
        let current = guard
            .locks
            .get(&slug)
            .copied()
            .unwrap_or(WriteLockState::Idle);
        if current != WriteLockState::Idle && current != owner {
            return Err(format!("Project {slug} write lock held by {current:?}"));
        }
        guard.locks.insert(slug, owner);
        Ok(owner)
    }

    /// Releases the project write lock back to `Idle`.
    pub fn release_write_lock(slug: String) -> Result<(), String> {
        let mut guard = state()
            .lock()
            .map_err(|_| "Core state lock poisoned".to_string())?;
        guard.locks.insert(slug, WriteLockState::Idle);
        Ok(())
    }

    /// Persists a manifest as a new project history step.
    pub fn save_manifest(slug: String, next: DesignProject) -> Result<DesignProject, String> {
        persist_project(&slug, next, vec![], true)
    }

    /// Persists a manifest, optionally coalescing with the previous edit.
    pub fn save_manifest_coalesced(
        slug: String,
        next: DesignProject,
        record_checkpoint: bool,
    ) -> Result<DesignProject, String> {
        persist_project(&slug, next, vec![], record_checkpoint)
    }

    /// Publishes the manifest and new HTML files as a single history step.
    pub fn save_manifest_with_frames(
        slug: String,
        next: DesignProject,
        files: Vec<FrameHtmlChange>,
    ) -> Result<DesignProject, String> {
        persist_project(&slug, next, files, true)
    }

    /// Restores an undo or redo snapshot, optionally requiring the named chat turn.
    pub fn restore_project(
        slug: String,
        redo: bool,
        turn_id: Option<String>,
    ) -> Result<Option<DesignProject>, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        let restored = guard.checkpoints.restore(&dir, redo, turn_id.as_deref())?;
        if restored.is_some() {
            let summary = if redo {
                "Redid project change"
            } else {
                "Undid project change"
            };
            record_project_op(&dir, oplog::Kind::Undo, summary);
        }
        Ok(restored)
    }

    /// Reports whether the project has an undo step.
    pub fn can_undo(slug: String) -> bool {
        let Ok(dir) = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug) else { return false; };
        state().lock().is_ok_and(|g| g.checkpoints.can_restore(&dir, false))
    }

    /// Reports whether the project has a redo step.
    pub fn can_redo(slug: String) -> bool {
        let Ok(dir) = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug) else { return false; };
        state().lock().is_ok_and(|g| g.checkpoints.can_restore(&dir, true))
    }

    /// Reports which chat-turn checkpoints are currently actionable or reverted in project history.
    pub fn history_turn_state(slug: String) -> HistoryTurnState {
        let Ok(dir) = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug) else {
            return HistoryTurnState::default();
        };
        state()
            .lock()
            .map(|g| g.checkpoints.turn_state(&dir))
            .unwrap_or_default()
    }


    /// Connects an MCP draft over stdio or Streamable HTTP and lists its tools.
    pub async fn mcp_test_server(server: McpServerConfig) -> Result<Vec<McpToolInfo>, String> {
        blocking(move || mcp::test_server(&server)).await
            .map_err(|err| format!("MCP test failed: {err}"))?
    }

    /// Returns the files in Lane's independent config directory.
    pub fn config_file_paths() -> ConfigFilePaths {
        paths::config_file_paths()
    }

    /// Returns the active shared asset directory.
    pub fn resolve_asset_root() -> String {
        paths::resolve_asset_root().to_string_lossy().into_owned()
    }

    /// Returns the active cache directory.
    pub fn resolve_cache_root() -> String {
        paths::resolve_cache_root().to_string_lossy().into_owned()
    }


    /// Lists all supported local ACP coding-agent harnesses and their resolved commands.
    pub fn acp_list_harnesses() -> Vec<AcpHarnessInfo> {
        acp::list_harnesses()
    }

    /// Probes an ACP harness for live models & reasoning efforts (15-min disk/memory cache, offline fallback).
    pub fn acp_probe_harness(slug: String, harness: String) -> Result<AcpHarnessCatalog, String> {
        acp::probe_harness_catalog(&slug, &harness)
    }

    /// Returns disk-cached ACP catalogs immediately without spawning any subprocesses.
    pub fn acp_read_catalog_cache() -> Vec<CachedAcpCatalog> {
        acp::read_cached_harness_catalogs()
    }

    /// Bypasses TTL and forces a background ACP probe for `harness`.
    pub fn acp_refresh_harness(slug: String, harness: String) -> Result<AcpHarnessCatalog, String> {
        acp::refresh_harness_catalog(&slug, &harness)
    }

    /// Lists discovered project and personal SKILL.md entries as JSON.
    pub fn list_skills(project_slug: String) -> Result<String, String> {
        let skills = skills::list_skills_for_project(&project_slug);
        serde_json::to_string(&skills).map_err(|e| format!("Failed to serialize skills: {e}"))
    }

    /// Reads a discovered skill by name (e.g. `frontend-design`, `$frontend-design`) or verified path as JSON.
    pub fn read_skill(path_or_name: String, project_slug: String) -> Result<String, String> {
        let doc = skills::read_skill_for_project(&path_or_name, &project_slug)?;
        serde_json::to_string(&doc).map_err(|e| format!("Failed to serialize skill document: {e}"))
    }

    /// Reads the saved chat sessions and active session ID from durable SQLite (`state.db`), auto-migrating legacy cache JSON.
    pub fn load_chat_history(slug: String) -> Result<Option<String>, String> {
        db::load_chat_history_json(&slug)
    }

    /// Incrementally saves the project's chat history into durable SQLite (`state.db`) on a background writer thread.
    pub fn save_chat_history(slug: String, history_json: String) -> Result<(), String> {
        db::save_chat_history_json(&slug, history_json)
    }

    /// Searches saved chat history across all projects (or one project) via SQLite FTS5.
    pub fn search_chat_history(
        query: String,
        slug: Option<String>,
        limit: Option<i32>,
    ) -> Result<String, String> {
        let clean_slug = slug.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let max_hits = limit.unwrap_or(20).clamp(1, 100) as usize;
        db::search_chat_history_json(&query, clean_slug, max_hits)
    }

    /// Starts an asynchronous ACP turn in the project's directory, acquiring the project
    /// write lock (`agentTurnRunning`), recording a pre-turn checkpoint, and streaming events.
    pub fn acp_start_turn(
        slug: String,
        harness: String,
        prompt: String,
        auto_approve: bool,
        chat_id: String,
        options: AcpChatOptions,
    ) -> Result<AcpTurnHandle, String> {
        if acp_process::is_shutting_down() {
            return Err("Lane is shutting down".to_string());
        }
        let (settings_generation, settings) = acp::settings_snapshot()?;
        acp::resolve_harness(&harness, &settings)
            .ok_or_else(|| format!("Unknown ACP agent: {harness}"))?;
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        let turn_id = next_turn_id()?;
        {
            let mut guard = state().lock().map_err(|_| "Core state lock poisoned")?;
            let lock = guard.locks.get(&slug).copied().unwrap_or_default();
            if lock != WriteLockState::Idle && lock != WriteLockState::AgentTurnRunning {
                return Err(format!("Cannot start ACP turn: project {slug} write lock is {lock:?}"));
            }
            acp::ensure_project_workspace(&proj_dir, &slug)?;
            let before = checkpoints::snapshot_project(&proj_dir)?.unwrap_or_default();
            guard
                .active_turns
                .entry(proj_dir.clone())
                .or_default()
                .push(ProjectTurn {
                    id: turn_id.clone(),
                    slug: slug.clone(),
                    auto_approve,
                    before,
                });
            guard.locks.insert(slug.clone(), WriteLockState::AgentTurnRunning);
        }

        let mut runtime = TurnRuntime::new(
            slug.clone(),
            harness.clone(),
            prompt.clone(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(None)),
        );
        runtime.emit(
            &turn_id,
            TurnEvent::Status(format!("Started {harness:?} turn (auto_approve={auto_approve})")),
        );

        {
            let mut guard = turns_store()
                .lock()
                .map_err(|_| "Turn store lock poisoned".to_string())?;
            guard.insert(turn_id.clone(), runtime);
            prune_finished_turns(&mut guard, MAX_IN_MEMORY_TURNS);
        }

        acp::spawn_acp_turn_thread(
            Arc::clone(turns_store()),
            AcpTurnConfig {
                turn_id: turn_id.clone(),
                slug: slug.clone(),
                chat_id,
                harness: harness.clone(),
                prompt,
                selection: AcpSelection { model: options.model, effort: options.effort },
                transcript: options.transcript,
                handoff_summary: options.handoff_summary,
                restart_session: options.restart_session,
                auto_approve,
                settings,
                settings_generation,
                project_dir: proj_dir,
            },
            true,
            |_| {},
        );

        Ok(AcpTurnHandle {
            turn_id,
            slug,
            harness,
            status: AcpTurnStatus::Running,
        })
    }

    /// Returns all streamed events for `turn_id` with `seq > after_seq`.
    pub fn acp_poll_events(turn_id: String, after_seq: u32) -> Vec<AcpTurnEvent> {
        turns_store()
            .lock()
            .ok()
            .and_then(|g| {
                g.get(&turn_id).map(|rt| rt.events.get(after_seq as usize..).unwrap_or_default().to_vec())
            })
            .unwrap_or_default()
    }

    /// Wait for new events or a visible status change, returning the complete unread tail.
    pub async fn acp_next_batch(turn_id: String, after_seq: u32, observed: AcpTurnStatus) -> AcpTurnBatch {
        loop {
            let listener = {
                let turns = turns_store().lock().unwrap_or_else(|err| err.into_inner());
                let Some(turn) = turns.get(&turn_id) else {
                    return AcpTurnBatch { status: AcpTurnStatus::Failed, events: Vec::new() };
                };
                let status = turn.visible_status();
                let events = turn.events.get(after_seq as usize..).unwrap_or_default();
                if !events.is_empty() || status != observed || matches!(status,
                    AcpTurnStatus::Completed | AcpTurnStatus::Cancelled | AcpTurnStatus::Failed)
                {
                    return AcpTurnBatch { status, events: events.to_vec() };
                }
                // Subscribe under the same lock writers use to publish events and status.
                turn.changed.listen()
            };
            listener.await;
        }
    }

    /// Returns the current lifecycle status of `turn_id`.
    pub fn acp_turn_status(turn_id: String) -> AcpTurnStatus {
        turns_store()
            .lock()
            .ok()
            .and_then(|g| g.get(&turn_id).map(TurnRuntime::visible_status))
            .unwrap_or(AcpTurnStatus::Failed)
    }

    /// Records a human decision for a pending ACP permission request and wakes the turn thread.
    pub fn acp_respond_permission(
        turn_id: String,
        permission_id: String,
        decision: PermissionDecision,
    ) -> Result<(), String> {
        acp::respond_permission(turns_store(), &turn_id, &permission_id, decision)
    }

    /// Sends an answer to the active agent question.
    pub fn acp_respond_question(
        turn_id: String,
        question_id: String,
        response: String,
    ) -> Result<(), String> {
        acp_questions::respond(turns_store(), &turn_id, &question_id, &response)
    }

    /// Injects guidance into a compatible running ACP turn. False means the client should queue it.
    pub fn acp_steer(turn_id: String, message_id: u32, prompt: String) -> bool {
        acp_process::steer_turn(turns_store(), &turn_id, message_id, prompt)
    }

    /// Signals a running ACP turn to cancel, kills its child process immediately, and wakes waiters.
    pub fn acp_cancel_turn(turn_id: String) -> Result<(), String> {
        acp::cancel_turn(turns_store(), &turn_id)
    }


    /// Reads the 16 semantic color roles and WCAG contrast metrics from `_system/tokens.css`.
    pub fn studio_read_tokens(slug: String) -> Result<StudioTokensSnapshot, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        studio::resolve_tokens_from_dir(&proj_dir, &slug)
    }

    /// Updates a single semantic color role in `_system/tokens.css` for Light or Dark mode.
    pub fn studio_apply_token(
        slug: String,
        mode: TokenMode,
        key: String,
        hex: String,
    ) -> Result<StudioTokensSnapshot, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        apply_studio_tokens(&slug, &dir, mode, || {
            let valid_role = matches!(
                key.as_str(),
                "bg" | "surface-1"
                    | "surface-2"
                    | "surface-inset"
                    | "surface-overlay"
                    | "text-primary"
                    | "text-secondary"
                    | "text-muted"
                    | "border-subtle"
                    | "border-strong"
                    | "control-bg"
                    | "control-border"
                    | "action-primary-bg"
                    | "action-primary-text"
                    | "accent"
                    | "accent-text"
            );
            if !valid_role {
                return Err(format!("Unknown semantic color role `{key}`"));
            }
            let normalized = studio::normalize_hex(&hex)
                .ok_or_else(|| format!("Invalid hex color `{hex}` (expected #RRGGBB)"))?;
            Ok(dtcg::Tokens::from([(key.clone(), normalized)]))
        })
    }

    /// Derives a complete 16-role OKLCH palette from `seed_hex` (guaranteeing >=7:1 primary
    /// and >=4.5:1 secondary contrast) and writes `_system/tokens.css`.
    pub fn studio_derive_palette(
        slug: String,
        seed_hex: String,
        mode: TokenMode,
    ) -> Result<StudioTokensSnapshot, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        apply_studio_tokens(&slug, &dir, mode, || studio::derive_oklch_palette(&seed_hex, mode))
    }

    /// Lists available central UI kits (such as `ios-27-glass`) and whether each is installed.
    pub fn kits_list(slug: String) -> Result<Vec<DesignKitSummary>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(kits::list_kits_for_dir(&proj_dir))
    }

    /// Installs or refreshes a central UI kit into `_system/system.css` idempotently.
    pub fn kits_install(slug: String, kit_id: String) -> Result<KitInstallResult, String> {
        ensure_writable(&slug)?;
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        kits::install_kit_in_dir(&proj_dir, &kit_id)
    }

    /// Returns System Board file, kit, and contract-lock status for `slug`.
    pub fn system_board_status(slug: String) -> Result<SystemBoardStatus, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(kits::read_system_board_status(&proj_dir, &slug))
    }

    /// Runs optical WCAG contrast, stylesheet contract, iOS safe-area, and anti-slop audits.
    pub fn audit_project(slug: String) -> Result<AuditReport, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(audit::audit_project_dir(&proj_dir, &slug))
    }


    /// Lists recorded multi-model race sessions for `slug`, newest first.
    pub fn race_list(slug: String) -> Result<Vec<RaceSession>, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        Ok(race::list_races_in_dir(&proj_dir))
    }

    /// Creates isolated candidate workspaces for 2+ harnesses under `<proj>/_races/<race_id>/`
    /// and scores each candidate with the optical/contract auditor.
    pub fn race_start(
        slug: String,
        prompt: String,
        harnesses: Vec<String>,
    ) -> Result<RaceSession, String> {
        ensure_writable(&slug)?;
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        race::start_race_in_dir(&proj_dir, &slug, &prompt, &harnesses)
    }

    /// Creates isolated candidate workspaces for configured `{ harness, model, effort }` race slots off the main thread.
    pub async fn race_start_slots(
        slug: String,
        prompt: String,
        slots: Vec<RaceSlotInput>,
    ) -> Result<RaceSession, String> {
        ensure_writable(&slug)?;
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        blocking(move || race::start_race_slots_in_dir(&proj_dir, &slug, &prompt, &slots))
            .await
            .map_err(|err| format!("Start race failed: {err}"))?
    }

    /// Runs all candidates in `race_id` in parallel inside their isolated workspaces
    /// without holding the main project write lock, then re-audits and updates `race.json`.
    pub fn race_run_candidates(
        slug: String,
        race_id: String,
        auto_approve: bool,
    ) -> Result<RaceSession, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        race::run_race_candidates_in_dir(&proj_dir, &slug, &race_id, auto_approve)
    }

    /// Promotes a winning candidate into the main workspace and records an Undo checkpoint.
    pub fn race_promote_winner(
        slug: String,
        race_id: String,
        candidate_id: String,
    ) -> Result<RaceSession, String> {
        let dir = paths::project_dir_for_slug(&paths::resolve_design_root(), &slug)?;
        let mut guard = writable_state(&slug)?;
        race::promote_winner_in_dir(&dir, &race_id, &candidate_id, &mut guard.checkpoints)
    }

    /// Persists a custom canvas position for a race section under `<proj>/_races/<race_id>/race.json`.
    pub fn race_move(slug: String, race_id: String, x: f64, y: f64) -> Result<RaceSession, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        race::move_race_in_dir(&proj_dir, &race_id, x, y)
    }

    /// Toggles Blind Arena masking or reveals blinded candidate labels for a race session.
    pub fn race_set_blind_mode(
        slug: String,
        race_id: String,
        blind_mode: bool,
        blind_revealed: bool,
    ) -> Result<RaceSession, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        race::set_blind_mode_in_dir(&proj_dir, &race_id, blind_mode, blind_revealed)
    }

    /// Renders and exports a shareable 16:9 Race Card PNG under `<proj>/_races/<race_id>/` off the main thread.
    pub async fn race_export_card(slug: String, race_id: String, theme: String) -> Result<String, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        let origin = Self::frame_server_origin();
        blocking(move || {
            race::export_race_card_in_dir(&proj_dir, &slug, &race_id, &theme, origin.as_deref())
        })
        .await
        .map_err(|err| format!("Race card export failed: {err}"))?
    }

    /// Discards and removes a race directory under `<proj>/_races/<race_id>/`.
    pub fn race_discard(slug: String, race_id: String) -> Result<bool, String> {
        let root = paths::resolve_design_root();
        let proj_dir = paths::project_dir_for_slug(&root, &slug)?;
        let _guard = writable_state(&slug)?;
        race::discard_race_in_dir(&proj_dir, &race_id)
    }
}

/// Registers Lane's in-process Rust core for TSX imports from `"lane/core"`.
#[native_module("lane/core")]
fn native(registry: &mut Registry) {
    registry.module::<DesignCore>();
}

fn create_project_in_dir(root: &Path, name: &str) -> Result<DesignProjectSummary, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Project name cannot be empty".into());
    }
    let project = DesignProject {
        name: trimmed.to_string(),
        summary: Some("Created in Lane.".to_string()),
        rounds: None,
        updated: Some(format!("{}", acp::now_ms() as u64)),
        archived: None,
        linked_repo: None,
        pages: vec![DesignCanvasPage {
            id: "page-1".into(),
            title: "Page 1".into(),
        }],
        frames: vec![DesignFrame {
            id: "screen-1".into(),
            page: "page-1".into(),
            title: "Screen 1".into(),
            file: "pages/screen-1.html".into(),
            device: DesignDevice::Ios,
            profile: "iphone-15".into(),
            width: 393,
            height: 852,
            x: 0,
            y: 0,
            round: 1,
            variant: None,
            flow: Some("Primary".into()),
            order: Some(1),
            references: Vec::new(),
            adopted: Vec::new(),
            notes: Some("Initial screen scaffolded by Lane.".into()),
            status: FrameStatus::Draft,
            hidden: None,
            locked: None,
            background: None,
            border_radius: None,
        }],
    };
    publish_project(root, project, |proj_dir| {
        let safe_title = escape_html(trimmed);
        let starter_html = format!(
            "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\" />\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\" />\n  <title>{safe_title} — Screen 1</title>\n  <link rel=\"stylesheet\" href=\"../_system/tokens.css\" />\n  <link rel=\"stylesheet\" href=\"../_system/system.css\" />\n  <style>\n    body {{ margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: var(--color-bg); color: var(--color-text-primary); padding: max(20px, env(safe-area-inset-top)) 20px max(24px, env(safe-area-inset-bottom)); }}\n    h1 {{ font-size: 24px; margin: 0 0 8px; }}\n    p {{ font-size: 14px; color: var(--color-text-secondary); margin: 0; }}\n  </style>\n</head>\n<body>\n  <h1>{safe_title}</h1>\n  <p>Double-click any text element to edit inline, or open Agent Chat.</p>\n</body>\n</html>\n"
        );
        frame_server::save_frame_html_in_dir(proj_dir, "pages/screen-1.html", &starter_html)?;
        studio::init_default_palette_in_dir(proj_dir, &slugify_name(trimmed))?;
        atomic_write_file(
            &proj_dir.join(DESIGN_MD),
            &acp::default_design_md(trimmed),
            DESIGN_MD,
        )?;
        atomic_write_file(
            &proj_dir.join("_system/system.css"),
            &kits::starter_system_css(),
            "system.css",
        )?;
        Ok(())
    })
}

fn copy_project_dir_contents(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("Create duplicate project dir: {e}"))?;
    let entries = fs::read_dir(src).map_err(|e| format!("Read source project dir: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Read source project entry: {e}"))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "_races" || name_str == "_snapshots" || name_str == ".DS_Store" {
            continue;
        }
        let meta =
            fs::symlink_metadata(entry.path()).map_err(|e| format!("Inspect {name_str}: {e}"))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let target = dst.join(&name);
        if meta.is_dir() {
            copy_project_dir_contents(&entry.path(), &target)?;
        } else if meta.is_file() {
            fs::copy(entry.path(), &target).map_err(|e| format!("Copy {name_str}: {e}"))?;
        }
    }
    Ok(())
}

fn duplicate_project_in_dir(root: &Path, slug: &str) -> Result<DesignProjectSummary, String> {
    let src_dir = paths::project_dir_for_slug(root, slug)?;
    let manifest_raw = fs::read_to_string(src_dir.join("manifest.json"))
        .map_err(|e| format!("Read source manifest: {e}"))?;
    let mut project: DesignProject =
        serde_json::from_str(&manifest_raw).map_err(|e| format!("Parse source manifest: {e}"))?;

    project.name = format!("{} Copy", project.name.trim());
    project.archived = None;
    project.updated = Some(format!("{}", acp::now_ms() as u64));
    publish_project(root, project, |dst| {
        copy_project_dir_contents(&src_dir, dst)
    })
}

#[cfg(unix)]
fn rename_project_noreplace(src: &Path, dest: &Path) -> Result<(), std::io::Error> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    use rustix::io::Errno;

    match renameat_with(CWD, src, CWD, dest, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(()),
        Err(Errno::EXIST) => Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "destination already exists",
        )),
        Err(e) => Err(std::io::Error::from_raw_os_error(e.raw_os_error())),
    }
}

#[cfg(windows)]
fn rename_project_noreplace(src: &Path, dest: &Path) -> Result<(), std::io::Error> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS,
    };
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;

    let src_w: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dest_w: Vec<u16> = dest
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: Both slices are valid NUL-terminated UTF-16 paths for the duration of the call.
    let ok = unsafe { MoveFileW(src_w.as_ptr(), dest_w.as_ptr()) };
    if ok != 0 {
        return Ok(());
    }
    // SAFETY: Reading thread-local Win32 error immediately after a failed Win32 call.
    let err = unsafe { GetLastError() };
    if err == ERROR_ALREADY_EXISTS || err == ERROR_FILE_EXISTS {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "destination already exists",
        ));
    }
    Err(std::io::Error::from_raw_os_error(err as i32))
}

#[cfg(all(not(unix), not(windows)))]
fn rename_project_noreplace(src: &Path, dest: &Path) -> Result<(), std::io::Error> {
    if dest.exists() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "destination already exists",
        ));
    }
    fs::rename(src, dest)
}

fn publish_project(
    root: &Path,
    project: DesignProject,
    populate: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<DesignProjectSummary, String> {
    fs::create_dir_all(root).map_err(|e| format!("Failed creating designRoot: {e}"))?;
    let stage = tempfile::Builder::new()
        .prefix(".project-")
        .tempdir_in(root)
        .map_err(|e| format!("Create project staging directory: {e}"))?;
    populate(stage.path())?;
    let serialized = serde_json::to_string_pretty(&project)
        .map_err(|e| format!("Serialize manifest failed: {e}"))?;
    atomic_write_file(
        &stage.path().join("manifest.json"),
        &format!("{serialized}\n"),
        "manifest",
    )?;

    let base_slug = slugify_name(&project.name);
    let mut slug = base_slug.clone();
    for suffix in 2u64.. {
        let dest = paths::project_dir_for_slug(root, &slug)?;
        match rename_project_noreplace(stage.path(), &dest) {
            Ok(()) => {
                // The original path is free for reuse after the rename.
                let _ = stage.keep();
                return Ok(DesignProjectSummary {
                    slug,
                    project,
                    project_dir: dest.to_string_lossy().into_owned(),
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                slug = format!("{base_slug}-{suffix}");
            }
            Err(e) => return Err(format!("Publish project {}: {e}", dest.display())),
        }
    }
    Err("No available project slug".into())
}

fn resolve_picker_dir(default_dir: &str, home: &Path) -> Option<PathBuf> {
    let trimmed = default_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = paths::expand_home(trimmed, home);
    candidate.is_dir().then_some(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Instant, SystemTime};

    #[test]
    fn resolve_picker_dir_expands_tilde_and_rejects_missing_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let downloads = tmp.path().join("Downloads");
        fs::create_dir_all(&downloads).unwrap();
        assert_eq!(resolve_picker_dir("~/Downloads", tmp.path()), Some(downloads.clone()));
        assert_eq!(resolve_picker_dir("  ~/Downloads  ", tmp.path()), Some(downloads));
        assert_eq!(resolve_picker_dir("~/DoesNotExist", tmp.path()), None);
        assert_eq!(resolve_picker_dir("   ", tmp.path()), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_autofill_heuristics_disabled_at_load() {
        unsafe extern "C" {
            fn lane_autofill_heuristics_disabled() -> bool;
        }
        // SAFETY: Reads volatile NSUserDefaults registered by the macos_dialogs.m constructor.
        assert!(unsafe { lane_autofill_heuristics_disabled() });
    }

    #[test]
    fn concurrent_review_writes_preserve_acknowledged_replies() {
        let project = tempfile::tempdir().unwrap();
        let path = project.path();
        let comment = comments::add_comment_in_dir(path, "page:page-2", "Reviewer", &"A".repeat(128 * 1024)).unwrap();
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for i in 0..8 {
                let barrier = &barrier;
                let comment_id = &comment.id;
                scope.spawn(move || {
                    barrier.wait();
                    with_review_write("review-test", || {
                        comments::add_reply_in_dir(path, comment_id, "Reviewer", &format!("Reply {i}"))
                    }).unwrap();
                });
            }
        });
        let threads = comments::list_comments_in_dir(path);
        assert_eq!(threads[0].frame_id, "page:page-2");
        assert_eq!(threads[0].replies.len(), 8);
    }

    #[test]
    fn palette_derive_respects_agent_lock_and_updates_one_theme() {
        let project = tempfile::tempdir().unwrap();
        let dir = project.path();
        let slug = "palette-derive-write-lock-test";
        fs::write(dir.join("manifest.json"), "{}").unwrap();
        studio::apply_token_in_dir(dir, slug, TokenMode::Dark, "accent", "#2080E0").unwrap();
        studio::apply_token_in_dir(dir, slug, TokenMode::Light, "text-primary", "#FFFFFF").unwrap();
        assert!(!audit::audit_project_dir(dir, slug).passed);
        let snapshot = ProjectSnapshot::capture(dir).unwrap();
        let dark_before = studio::token_document(dir).unwrap()["dark"].clone();
        let derive = || {
            apply_studio_tokens(slug, dir, TokenMode::Light, || {
                studio::derive_oklch_palette("#16A34A", TokenMode::Light)
            })
        };

        DesignCore::acquire_write_lock(slug.into(), WriteLockState::AgentTurnRunning).unwrap();
        let blocked = derive();
        DesignCore::release_write_lock(slug.into()).unwrap();
        assert!(blocked.err().unwrap().contains("project write lock"));
        assert!(ProjectSnapshot::capture(dir).unwrap() == snapshot);

        let derived = derive().unwrap();
        let doc = studio::token_document(dir).unwrap();
        assert_eq!(doc["dark"], dark_before);
        assert_ne!(doc["light"], serde_json::Value::Null);
        let css = fs::read_to_string(dir.join(checkpoints::TOKENS_CSS)).unwrap();
        let accent = derived.roles.iter().find(|role| role.key == "accent").unwrap();
        assert!(css.contains(&format!("--color-accent: {};", accent.light_hex)));
        assert!(css.contains("--color-accent: #2080E0;"));
        let report = audit::audit_project_dir(dir, slug);
        assert!(report.passed, "{:?}", report.diagnostics);
    }

    #[test]
    fn recording_an_operation_preserves_the_current_project_revision() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        fs::write(dir.join("manifest.json"), "{}").unwrap();
        let revision = project_revision_in_dir(dir);

        record_project_op(dir, oplog::Kind::Manifest, "Saved project manifest");
        let entries = oplog::tail_ops(dir, 1).unwrap();
        assert_eq!(entries[0].project_revision, revision);
        assert_eq!(project_revision_in_dir(dir), revision);
    }

    #[test]
    fn preference_edits_refresh_settings_without_invalidating_warm_sessions() {
        const MARKER: &str = "LANE_TEST_PREFS";
        if std::env::var_os(MARKER).is_some() {
            let generation = || acp::SETTINGS_GENERATION.load(std::sync::atomic::Ordering::Acquire);
            let original = generation();
            let initial = DesignCore::get_settings().unwrap();
            DesignCore::set_auto_approve(!initial.auto_approve).unwrap();
            DesignCore::toggle_favorite_model("fixture:model".into()).unwrap();
            DesignCore::set_last_chat_selection(
                "custom-codex".into(),
                "openai/gpt-5.4".into(),
                "low".into(),
            )
            .unwrap();
            assert_eq!(generation(), original);
            let cached = acp::cached_settings().unwrap();
            assert_eq!(cached.auto_approve, !initial.auto_approve);
            assert!(cached.favorite_models.iter().any(|model| model == "fixture:model"));
            assert_eq!(cached.last_chat_harness, "custom-codex");
            assert_eq!(cached.last_chat_model, "openai/gpt-5.4");
            assert_eq!(cached.last_chat_reasoning_effort, "low");
            assert_eq!(
                cached.last_models_by_harness.get("custom-codex").map(String::as_str),
                Some("openai/gpt-5.4")
            );
            let reloaded = DesignCore::get_settings().unwrap();
            assert_eq!(reloaded.last_chat_harness, "custom-codex");
            assert_eq!(reloaded.last_chat_model, "openai/gpt-5.4");
            assert_eq!(reloaded.last_chat_reasoning_effort, "low");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "tests::preference_edits_refresh_settings_without_invalidating_warm_sessions"])
            .env(MARKER, "1")
            .env("LANE_CONFIG_DIR", dir.path())
            .output().unwrap();
        assert!(child.status.success(), "{}", String::from_utf8_lossy(&child.stdout));
    }

    #[cfg(unix)]
    #[test]
    fn turn_journals_survive_a_process_restart() {
        const MARKER: &str = "LANE_TEST_RESTART_TURN";
        if let Ok(prompt) = std::env::var(MARKER) {
            let handle = DesignCore::acp_start_turn(
                "demo".into(), "offline-fixture".into(), prompt.clone(), false, "chat".into(),
                AcpChatOptions {
                    model: None,
                    effort: None,
                    transcript: None,
                    handoff_summary: None,
                    restart_session: false,
                },
            ).unwrap();
            let journal = paths::resolve_cache_root().join("design/demo/turns")
                .join(format!("{}.json", handle.turn_id));
            let deadline = Instant::now() + std::time::Duration::from_secs(8);
            loop {
                if fs::read(&journal).ok()
                    .and_then(|body| serde_json::from_slice::<acp::TurnJournalRecord>(&body).ok())
                    .is_some_and(|record| record.prompt == prompt && record.status == AcpTurnStatus::Failed)
                {
                    return;
                }
                assert!(Instant::now() < deadline, "waiting for journal {}", journal.display());
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("settings.json"), r#"{"customHarnesses":[{"id":"offline-fixture","label":"Offline","command":"/usr/bin/false","injectMcp":false}]}"#).unwrap();
        for prompt in ["first run", "second run"] {
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "tests::turn_journals_survive_a_process_restart"])
                .env(MARKER, prompt)
                .env("LANE_CONFIG_DIR", dir.path())
                .env("LANE_CACHE_DIR", dir.path().join("cache"))
                .env("LANE_PROJECTS_DIR", dir.path().join("projects"))
                .output().unwrap();
            assert!(child.status.success(), "{}", String::from_utf8_lossy(&child.stdout));
        }
        let mut prompts: Vec<_> = fs::read_dir(dir.path().join("cache/design/demo/turns")).unwrap()
            .map(|entry| serde_json::from_slice::<acp::TurnJournalRecord>(
                &fs::read(entry.unwrap().path()).unwrap()).unwrap().prompt)
            .collect();
        prompts.sort();
        assert_eq!(prompts, ["first run", "second run"]);
    }

    #[test]
    fn chat_history_round_trips_and_replaces_per_project() {
        let root = std::env::temp_dir().join(format!(
            "lane-chat-history-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db_path = root.join("state.db");
        let cache_root = root.join("cache");
        assert!(db::load_chat_history_json_at(&db_path, &cache_root, "demo").unwrap().is_none());
        let first = serde_json::json!({
            "sessions": [{
                "id": "chat-1",
                "title": "Saved chat",
                "messages": [{"id": "msg-1", "role": "assistant", "content": "Saved reply"}]
            }],
            "activeSessionId": "chat-1"
        });
        db::save_chat_history_json_at(&db_path, "demo", first.to_string()).unwrap();
        let loaded: serde_json::Value = serde_json::from_str(
            &db::load_chat_history_json_at(&db_path, &cache_root, "demo").unwrap().unwrap(),
        )
        .unwrap();
        assert_eq!(loaded, first);
        assert!(db::load_chat_history_json_at(&db_path, &cache_root, "other").unwrap().is_none());

        db::save_chat_history_json_at(
            &db_path,
            "demo",
            serde_json::json!({ "sessions": [], "activeSessionId": null }).to_string(),
        )
        .unwrap();
        let emptied: serde_json::Value = serde_json::from_str(
            &db::load_chat_history_json_at(&db_path, &cache_root, "demo").unwrap().unwrap(),
        )
        .unwrap();
        assert_eq!(emptied["sessions"].as_array().unwrap().len(), 0);
        assert!(db::load_chat_history_json_at(&db_path, &cache_root, "../other").is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn perf_budgets_hold_for_warm_scan_revision_audit_and_oklch() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("lane-perf-{nanos}"));
        fs::create_dir_all(&root).unwrap();

        for i in 0..50 {
            let slug = format!("project-{i:02}");
            let dir = root.join(&slug);
            fs::create_dir_all(dir.join("pages")).unwrap();
            let frame_count = if i == 0 { 15 } else { 1 };
            let mut frames = Vec::with_capacity(frame_count);
            for f in 0..frame_count {
                let rel = format!("pages/screen-{f}.html");
                let html = format!(
                    "<!doctype html><html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top:env(safe-area-inset-top)\"><h1>Screen {f}</h1></body></html>"
                );
                fs::write(dir.join(&rel), html).unwrap();
                frames.push(DesignFrame {
                    id: format!("screen-{f}"),
                    page: "page-1".into(),
                    title: format!("Screen {f}"),
                    file: rel,
                    device: DesignDevice::Ios,
                    profile: "iphone-15".into(),
                    width: 393,
                    height: 852,
                    x: (f as i32) * 420,
                    y: 0,
                    round: 1,
                    variant: None,
                    flow: None,
                    order: Some((f as i32) + 1),
                    references: Vec::new(),
                    adopted: Vec::new(),
                    notes: None,
                    status: FrameStatus::Draft,
                    hidden: None,
                    locked: None,
                    background: None,
                    border_radius: None,
                });
            }
            let proj = DesignProject {
                name: format!("Project {i:02}"),
                summary: None,
                rounds: None,
                updated: None,
                archived: None,
                linked_repo: None,
                pages: vec![DesignCanvasPage {
                    id: "page-1".into(),
                    title: "Page 1".into(),
                }],
                frames,
            };
            fs::write(
                dir.join("manifest.json"),
                serde_json::to_string(&proj).unwrap(),
            )
            .unwrap();
        }

        let big_proj = root.join("project-00");
        let _ = studio::derive_palette_in_dir(&big_proj, "project-00", "#2563EB", TokenMode::Light)
            .unwrap();

        let cache: RwLock<ProjectCacheMap> = RwLock::new(HashMap::new());
        let cold = list_projects_in_dir(&root, &cache).unwrap();
        assert_eq!(cold.len(), 50);

        // Warm one-time LazyLock regexes and steady-state caches before measuring budgets
        // (under cargo-nextest each test runs in a fresh process).
        let _ = project_revision_in_dir(&big_proj);
        let warm_report = audit::audit_project_dir(&big_proj, "project-00");
        assert!(warm_report.passed);
        let _ = studio::derive_oklch_palette("#2563EB", TokenMode::Light).unwrap();

        let t_scan = Instant::now();
        let warm = list_projects_in_dir(&root, &cache).unwrap();
        let scan_ms = t_scan.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(warm.len(), 50);

        let t_rev = Instant::now();
        let rev = project_revision_in_dir(&big_proj);
        let rev_ms = t_rev.elapsed().as_secs_f64() * 1000.0;
        assert!(!rev.is_empty());

        let t_audit = Instant::now();
        let report = audit::audit_project_dir(&big_proj, "project-00");
        let audit_ms = t_audit.elapsed().as_secs_f64() * 1000.0;
        assert!(report.passed);

        let t_oklch = Instant::now();
        let pal = studio::derive_oklch_palette("#2563EB", TokenMode::Light).unwrap();
        let oklch_ms = t_oklch.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(pal.len(), 16);

        // Strict Rust perf budgets even in unoptimized debug builds, scaled gently on shared CI VMs.
        let ci_scale = if std::env::var_os("CI").is_some() { 4.0 } else { 1.0 };
        assert!(scan_ms < 10.0 * ci_scale, "warm 50-project scan took {scan_ms:.2}ms");
        assert!(rev_ms < 3.0 * ci_scale, "15-frame revision took {rev_ms:.2}ms");
        assert!(audit_ms < 15.0 * ci_scale, "15-frame audit took {audit_ms:.2}ms");
        assert!(oklch_ms < 1.0 * ci_scale, "OKLCH palette derivation took {oklch_ms:.2}ms");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn project_publication_hides_partial_copy_and_releases_failed_name() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("original");
        fs::create_dir(&source).unwrap();
        let manifest = r#"{"name":"Original"}"#;
        fs::write(source.join("manifest.json"), manifest).unwrap();
        let mut project: DesignProject = serde_json::from_str(manifest).unwrap();
        project.name.push_str(" Copy");
        let cache = RwLock::new(ProjectCacheMap::new());
        let mut visible = Vec::new();
        let result = publish_project(root.path(), project, |dst| {
            copy_project_dir_contents(&source, dst)?;
            // Let the gallery scan after the source manifest, before the last asset.
            visible = list_projects_in_dir(root.path(), &cache)?;
            fs::copy(source.join("removed-asset.png"), dst.join("asset.png"))
                .map(|_| ())
                .map_err(|err| format!("Copy asset.png: {err}"))
        });
        assert!(result.unwrap_err().contains("Copy asset.png"));
        let slugs: Vec<_> = visible.iter().map(|row| row.slug.as_str()).collect();
        assert_eq!(slugs, ["original"]);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        assert_eq!(
            duplicate_project_in_dir(root.path(), "original")
                .unwrap()
                .slug,
            "original-copy"
        );
    }

    #[test]
    fn project_publication_interleaved_writers_keep_separate_contents() {
        let root = tempfile::tempdir().unwrap();
        let project: DesignProject = serde_json::from_str(r#"{"name":"Same"}"#).unwrap();
        let second = project.clone();
        let mut inner = None;
        let outer = publish_project(root.path(), project, |dst| {
            // Finish the other writer while the first writer is preparing its content.
            inner = Some(publish_project(root.path(), second, |other| {
                fs::create_dir_all(other).unwrap();
                fs::write(other.join("owner"), "second").unwrap();
                Ok(())
            })?);
            fs::create_dir_all(dst).unwrap();
            fs::write(dst.join("owner"), "first").unwrap();
            Ok(())
        })
        .unwrap();
        let inner = inner.unwrap();
        assert_ne!(outer.slug, inner.slug);
        for (summary, owner) in [(outer, "first"), (inner, "second")] {
            assert_eq!(
                fs::read_to_string(root.path().join(summary.slug).join("owner")).unwrap(),
                owner
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn project_publication_respects_occupied_names_including_dangling_links() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("original");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("manifest.json"), r#"{"name":"Original"}"#).unwrap();
        let occupied = root.path().join("original-copy");
        symlink("missing-target", &occupied).unwrap();
        fs::create_dir(root.path().join("original-copy-2")).unwrap();
        let occupied_file = root.path().join("original-copy-3");
        fs::write(&occupied_file, "keep").unwrap();
        let copy = duplicate_project_in_dir(root.path(), "original").unwrap();
        assert_eq!(copy.slug, "original-copy-4");
        let created = create_project_in_dir(root.path(), "Original Copy").unwrap();
        assert_eq!(created.slug, "original-copy-5");
        let dir = Path::new(&created.project_dir);
        assert_eq!(dir, root.path().join(&created.slug));
        for file in [
            "manifest.json",
            "pages/screen-1.html",
            DESIGN_MD,
            "_system/tokens.css",
            "_system/system.css",
        ] {
            assert!(dir.join(file).is_file(), "missing {file}");
        }
        assert_eq!(fs::read_to_string(occupied_file).unwrap(), "keep");
        assert_eq!(
            fs::read_link(occupied).unwrap(),
            Path::new("missing-target")
        );
        assert!(!root.path().join("missing-target").exists());
        assert_eq!(
            fs::read_dir(root.path().join("original-copy-2"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn duplicate_project_copies_pages_and_clears_archived_without_races() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("lane-dup-{nanos}"));
        let src = root.join("coffee-shop");
        fs::create_dir_all(src.join("pages")).unwrap();
        fs::create_dir_all(src.join("assets")).unwrap();
        fs::create_dir_all(src.join("_races/race-1")).unwrap();
        fs::write(src.join("pages/home.html"), "<h1>Coffee</h1>").unwrap();
        fs::write(src.join("assets/cup.png"), b"png").unwrap();
        fs::write(src.join("_races/race-1/race.json"), "{}").unwrap();
        fs::create_dir(src.join("_snapshots")).unwrap();
        fs::write(src.join(".DS_Store"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(src.join("assets/cup.png"), src.join("linked.png")).unwrap();
        let manifest = DesignProject {
            name: "Coffee Shop".into(),
            summary: Some("Roastery".into()),
            rounds: None,
            updated: Some("1000".into()),
            archived: Some(true),
            linked_repo: None,
            pages: vec![DesignCanvasPage {
                id: "page-1".into(),
                title: "Page 1".into(),
            }],
            frames: vec![],
        };
        fs::write(
            src.join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let copy = duplicate_project_in_dir(&root, "coffee-shop").unwrap();
        assert_eq!(copy.slug, "coffee-shop-copy");
        assert_eq!(copy.project.name, "Coffee Shop Copy");
        assert_eq!(copy.project.archived, None);
        let copy_dir = root.join(&copy.slug);
        assert_eq!(
            fs::read_to_string(copy_dir.join("pages/home.html")).unwrap(),
            "<h1>Coffee</h1>"
        );
        assert_eq!(fs::read(copy_dir.join("assets/cup.png")).unwrap(), b"png");
        for omitted in ["_races", "_snapshots", ".DS_Store", "linked.png"] {
            assert_eq!(
                fs::symlink_metadata(copy_dir.join(omitted)).unwrap_err().kind(),
                std::io::ErrorKind::NotFound,
            );
        }

        let copy2 = duplicate_project_in_dir(&root, "coffee-shop").unwrap();
        assert_eq!(copy2.slug, "coffee-shop-copy-2");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delta_checkpoints_undo_redo_and_origin_is_lock_free() {
        let project = tempfile::tempdir().unwrap();
        let dir = project.path();
        let slug = "delta-checkpoint-test";
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(dir.join("manifest.json"), r#"{"name":"Before"}"#).unwrap();
        fs::write(dir.join("pages/home.html"), "<h1>v1</h1>").unwrap();
        studio::init_default_palette_in_dir(dir, slug).unwrap();
        let tokens_before = fs::read_to_string(dir.join(checkpoints::TOKENS_JSON)).unwrap();

        // 1. Delta checkpoint for a single HTML file
        {
            let mut guard = writable_state(slug).unwrap();
            let mut changes = FileChanges::new();
            text_change(&mut changes, "pages/home.html", "<h1>v2</h1>".into());
            assert!(apply_delta_changes(&mut guard, dir, true, changes).unwrap());
        }
        assert_eq!(fs::read_to_string(dir.join("pages/home.html")).unwrap(), "<h1>v2</h1>");

        // 2. Delta checkpoint for studio tokens
        apply_studio_tokens(slug, dir, TokenMode::Light, || {
            studio::derive_oklch_palette("#16A34A", TokenMode::Light)
        })
        .unwrap();
        let tokens_after = fs::read_to_string(dir.join(checkpoints::TOKENS_JSON)).unwrap();
        assert_ne!(tokens_after, tokens_before);

        // Undo tokens, then undo HTML, then redo both
        {
            let mut guard = writable_state(slug).unwrap();
            let restored = guard.checkpoints.restore(dir, false, None).unwrap().unwrap();
            assert_eq!(restored.name, "Before");
            assert_eq!(fs::read_to_string(dir.join(checkpoints::TOKENS_JSON)).unwrap(), tokens_before);
            assert_eq!(fs::read_to_string(dir.join("pages/home.html")).unwrap(), "<h1>v2</h1>");

            let restored2 = guard.checkpoints.restore(dir, false, None).unwrap().unwrap();
            assert_eq!(restored2.name, "Before");
            assert_eq!(fs::read_to_string(dir.join("pages/home.html")).unwrap(), "<h1>v1</h1>");

            // Redo HTML, then redo tokens
            guard.checkpoints.restore(dir, true, None).unwrap().unwrap();
            assert_eq!(fs::read_to_string(dir.join("pages/home.html")).unwrap(), "<h1>v2</h1>");
            guard.checkpoints.restore(dir, true, None).unwrap().unwrap();
            assert_eq!(fs::read_to_string(dir.join(checkpoints::TOKENS_JSON)).unwrap(), tokens_after);
        }

        // 3. frame_server_origin() never blocks on state().lock()
        {
            let _held = state().lock().unwrap();
            let _ = DesignCore::frame_server_origin();
        }
    }

    #[test]
    fn composer_skill_token_ranges_and_hex_parse_match_unicode_offsets() {
        assert_eq!(parse_hex_rgb("#2463eb|#242426").map(|(r, g, b)| (r.round() as i32, (g * 255.0).round() as u8, (b * 255.0).round() as u8)), Some((0, 0x63, 0xeb)));
        assert_eq!(parse_hex_rgb("bad"), None);

        let text = "Use $better-ui and (/skill:unslop) or foo$bar + café $design.v2!";
        let ranges = find_composer_skill_token_ranges(text);
        let chars: Vec<char> = text.chars().collect();
        let tokens: Vec<String> = ranges
            .into_iter()
            .map(|(s, e)| chars[s as usize..e as usize].iter().collect())
            .collect();
        assert_eq!(tokens, vec!["$better-ui", "/skill:unslop", "$design.v2"]);
    }
}
