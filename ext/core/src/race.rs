
use crate::acp;
use crate::audit::{audit_project_dir, AuditDiagnostic};
use crate::checkpoints::{safe_path, CheckpointStore, FileChanges};
use crate::schema::{DesignFrame, DesignProject};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::Duration;

const CANDIDATE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_IN_FLIGHT_RACE_TURNS: usize = 4;
const BASELINE_FILE: &str = "_baseline.json";
static ACTIVE_RUNS: LazyLock<Mutex<HashMap<PathBuf, RaceSession>>> = LazyLock::new(Mutex::default);

struct CachedCompletedRace {
    modified: Option<std::time::SystemTime>,
    len: u64,
    session: RaceSession,
}

static COMPLETED_RACE_CACHE: LazyLock<Mutex<HashMap<PathBuf, CachedCompletedRace>>> =
    LazyLock::new(Mutex::default);

struct RaceTurnLimiter {
    permits: Mutex<usize>,
    wake: Condvar,
}

impl RaceTurnLimiter {
    fn new(limit: usize) -> Self {
        Self { permits: Mutex::new(limit), wake: Condvar::new() }
    }

    fn acquire(&self) -> RaceTurnPermit<'_> {
        let mut permits = self.permits.lock().unwrap_or_else(|err| err.into_inner());
        while *permits == 0 {
            permits = self.wake.wait(permits).unwrap_or_else(|err| err.into_inner());
        }
        *permits -= 1;
        RaceTurnPermit { limiter: self }
    }
}

struct RaceTurnPermit<'a> {
    limiter: &'a RaceTurnLimiter,
}

impl Drop for RaceTurnPermit<'_> {
    fn drop(&mut self) {
        let mut permits = self.limiter.permits.lock().unwrap_or_else(|err| err.into_inner());
        *permits += 1;
        self.limiter.wake.notify_one();
    }
}

static RACE_TURN_LIMITER: LazyLock<RaceTurnLimiter> =
    LazyLock::new(|| RaceTurnLimiter::new(MAX_IN_FLIGHT_RACE_TURNS));

#[derive(PropEnum, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RaceCandidateStatus {
    Ready,
    Running,
    Completed,
    Promoted,
    Discarded,
    Failed,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct RaceSlotInput {
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct RaceCandidate {
    pub candidate_id: String,
    pub harness: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub workspace_dir: String,
    pub status: RaceCandidateStatus,
    pub audit_errors: u32,
    pub audit_warnings: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audit_diagnostics: Vec<AuditDiagnostic>,
    pub summary: String,
    #[serde(default)]
    pub revision: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_ms: Option<f64>,
    #[serde(default)]
    pub tool_calls: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct RaceSession {
    pub race_id: String,
    pub slug: String,
    pub prompt: String,
    pub created_ms: f64,
    pub status: String,
    pub winner_candidate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_frame_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_page_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_width: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_height: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_device: Option<String>,
    #[serde(default)]
    pub blind_mode: bool,
    #[serde(default)]
    pub blind_revealed: bool,
    pub candidates: Vec<RaceCandidate>,
}

#[derive(Serialize, Deserialize)]
struct RaceMetadata {
    #[serde(flatten)]
    session: RaceSession,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    winner_audit_summary: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct RaceBaseline {
    #[serde(default)]
    file_hashes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manifest: Option<DesignProject>,
}

fn next_race_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let ts = acp::now_ms() as u64;
    format!("race-{ts}-{n}")
}

fn clone_or_copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, CString};
        use std::os::unix::ffi::OsStrExt;

        extern "C" {
            fn clonefile(src: *const c_char, dst: *const c_char, flags: u32) -> i32;
        }

        if let (Ok(c_src), Ok(c_dst)) = (
            CString::new(src.as_os_str().as_bytes()),
            CString::new(dst.as_os_str().as_bytes()),
        ) {
            // SAFETY: c_src and c_dst are valid NUL-terminated C strings; flags=0 is valid.
            if unsafe { clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) } == 0 {
                return Ok(());
            }
        }
    }
    fs::copy(src, dst)
        .map(|_| ())
        .map_err(|e| format!("Failed copying {} -> {}: {e}", src.display(), dst.display()))
}

fn copy_dir_filtered(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    let entries = fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "_races" || name_str.starts_with('.') {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if from.is_dir() {
            copy_dir_filtered(&from, &to)?;
        } else if from.is_file() {
            clone_or_copy_file(&from, &to)?;
        }
    }
    Ok(())
}

fn race_json<T: Serialize>(value: &T) -> Result<String, String> {
    let body = serde_json::to_string_pretty(value)
        .map_err(|e| format!("Failed serializing race metadata: {e}"))?;
    Ok(format!("{body}\n"))
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    crate::atomic_write_file(path, &race_json(value)?, "race.json")
}

fn read_race(meta: &Path) -> Result<RaceSession, String> {
    read_race_metadata(meta).map(|metadata| metadata.session)
}

fn read_race_metadata(meta: &Path) -> Result<RaceMetadata, String> {
    let raw = fs::read_to_string(meta).map_err(|e| format!("Read {}: {e}", meta.display()))?;
    serde_json::from_str(&raw).map_err(|e| format!("Corrupt race.json: {e}"))
}

fn race_dir_for(proj_dir: &Path, race_id: &str) -> Result<PathBuf, String> {
    if race_id.is_empty()
        || race_id == "."
        || race_id.contains('/')
        || race_id.contains('\\')
        || race_id.contains("..")
    {
        return Err(format!("Invalid race id `{race_id}`"));
    }
    safe_path(proj_dir, &Path::new("_races").join(race_id))
}

fn candidate_dir(race_dir: &Path, candidate_id: &str) -> Result<PathBuf, String> {
    let path = Path::new(candidate_id);
    if path.file_name() != Some(path.as_os_str()) {
        return Err(format!("Invalid candidate id `{candidate_id}`"));
    }
    safe_path(race_dir, path)
}

fn settle_interrupted(session: &mut RaceSession) -> bool {
    let mut changed = session.status == "running";
    for candidate in &mut session.candidates {
        if candidate.status == RaceCandidateStatus::Running {
            candidate.status = RaceCandidateStatus::Failed;
            candidate.summary = "Candidate run interrupted".into();
            changed = true;
        }
    }
    if session.status == "running" {
        session.status = "completed".into();
    }
    changed
}

pub fn list_races_in_dir(proj_dir: &Path) -> Vec<RaceSession> {
    let mut active = ACTIVE_RUNS.lock().unwrap_or_else(|err| err.into_inner());
    let races_root = proj_dir.join("_races");
    let Ok(entries) = fs::read_dir(&races_root) else {
        return Vec::new();
    };
    let mut sessions = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let meta = dir.join("race.json");
        if let Some(session) = active.get(&dir) {
            sessions.push(session.clone());
            if session.status == "completed" && atomic_write_json(&meta, session).is_ok() {
                active.remove(&dir);
            }
        } else {
            let stamp = fs::metadata(&meta)
                .ok()
                .map(|m| (m.modified().ok(), m.len()));
            if let Some((modified, len)) = stamp {
                if let Ok(cache) = COMPLETED_RACE_CACHE.lock() {
                    if let Some(hit) = cache.get(&meta) {
                        if hit.modified == modified && hit.len == len {
                            sessions.push(hit.session.clone());
                            continue;
                        }
                    }
                }
            }
            if let Ok(mut session) = read_race(&meta) {
                if settle_interrupted(&mut session) {
                    let _ = atomic_write_json(&meta, &session);
                }
                if let Ok(m) = fs::metadata(&meta) {
                    if let Ok(mut cache) = COMPLETED_RACE_CACHE.lock() {
                        cache.insert(
                            meta,
                            CachedCompletedRace {
                                modified: m.modified().ok(),
                                len: m.len(),
                                session: session.clone(),
                            },
                        );
                    }
                }
                sessions.push(session);
            }
        }
    }
    sessions.sort_by(|a, b| {
        b.created_ms
            .partial_cmp(&a.created_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    sessions
}

pub fn start_race_in_dir(
    proj_dir: &Path,
    slug: &str,
    prompt: &str,
    harnesses: &[String],
) -> Result<RaceSession, String> {
    let slots: Vec<RaceSlotInput> = harnesses
        .iter()
        .map(|harness| RaceSlotInput {
            harness: harness.clone(),
            model: None,
            effort: None,
        })
        .collect();
    start_race_slots_in_dir(proj_dir, slug, prompt, &slots)
}

fn parse_target_screen(
    prompt: &str,
    proj_dir: &Path,
) -> (Option<String>, Option<String>, Option<String>) {
    let manifest = crate::checkpoints::read_manifest_only(proj_dir).ok();
    let mut explicit_page: Option<String> = None;
    let mut frame_id: Option<String> = None;
    let mut file: Option<String> = None;

    for line in prompt.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Target page:") {
            explicit_page = rest
                .split_once('[')
                .and_then(|(_, after)| after.split_once(']'))
                .map(|(id, _)| id.trim())
                .filter(|id| !id.is_empty())
                .map(str::to_string);
            continue;
        }
        let Some(rest) = trimmed.strip_prefix("Target screen:") else {
            continue;
        };
        let parsed_id = rest
            .split_once('[')
            .and_then(|(_, after)| after.split_once(']'))
            .map(|(id, _)| id.trim())
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let parsed_file = rest
            .split_once("] (")
            .and_then(|(_, after)| after.split_once(')'))
            .map(|(f, _)| f.trim())
            .filter(|f| !f.is_empty() && !f.contains(".."))
            .map(str::to_string);
        if parsed_id.is_some() || parsed_file.is_some() {
            frame_id = parsed_id;
            file = parsed_file;
        }
    }

    if frame_id.is_some() || file.is_some() {
        let matched_page = manifest.as_ref().and_then(|m| {
            m.frames
                .iter()
                .find(|f| {
                    frame_id.as_deref() == Some(f.id.as_str())
                        || file.as_deref() == Some(f.file.as_str())
                })
                .map(|f| f.page.clone())
        });
        let page_id = explicit_page
            .or(matched_page)
            .or_else(|| manifest.as_ref().and_then(|m| m.pages.first().map(|p| p.id.clone())));
        return (frame_id, file, page_id);
    }

    if let Some(m) = manifest {
        if let Some(first) = m.frames.iter().find(|f| f.hidden != Some(true)) {
            return (
                Some(first.id.clone()),
                Some(first.file.clone()),
                explicit_page.or_else(|| Some(first.page.clone())),
            );
        }
        return (
            None,
            None,
            explicit_page.or_else(|| m.pages.first().map(|p| p.id.clone())),
        );
    }
    (None, None, explicit_page)
}

fn parse_target_viewport(prompt: &str) -> Option<(crate::schema::DesignDevice, String, i32, i32)> {
    use crate::schema::DesignDevice;
    for line in prompt.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("Target viewport:") else {
            continue;
        };
        let spec = rest
            .split_once('[')
            .and_then(|(_, after)| after.split_once(']'))
            .map(|(s, _)| s.trim())?;
        let (dev_raw, prof_raw) = spec.split_once('/').unwrap_or((spec, ""));
        let device = match dev_raw.trim().to_ascii_lowercase().as_str() {
            "web" => DesignDevice::Web,
            "desktop" => DesignDevice::Desktop,
            "ios" => DesignDevice::Ios,
            _ => continue,
        };
        let profile = if prof_raw.trim().is_empty() {
            match device {
                DesignDevice::Web => "web",
                DesignDevice::Desktop => "mac-window",
                DesignDevice::Ios => "iphone-15",
            }
            .to_string()
        } else {
            prof_raw.trim().to_string()
        };
        let dims = rest
            .split_once('(')
            .and_then(|(_, after)| after.split_once(')'))
            .map(|(s, _)| s.trim())?;
        let (w_str, h_str) = dims.split_once('x').or_else(|| dims.split_once('×'))?;
        let width: i32 = w_str.trim().parse().ok()?;
        let height: i32 = h_str.trim().parse().ok()?;
        if (200..=4096).contains(&width) && (200..=8192).contains(&height) {
            return Some((device, profile, width, height));
        }
    }
    None
}

fn device_as_str(device: crate::schema::DesignDevice) -> &'static str {
    match device {
        crate::schema::DesignDevice::Ios => "ios",
        crate::schema::DesignDevice::Web => "web",
        crate::schema::DesignDevice::Desktop => "desktop",
    }
}

fn apply_target_viewport_to_manifest(
    cand_dir: &Path,
    target_frame_id: Option<&str>,
    target_file: Option<&str>,
    device: crate::schema::DesignDevice,
    profile: &str,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let manifest_path = cand_dir.join("manifest.json");
    let Ok(mut manifest) = crate::checkpoints::read_manifest_only(cand_dir) else {
        return Ok(());
    };
    let target_idx = manifest
        .frames
        .iter()
        .position(|f| target_frame_id.is_some_and(|id| f.id == id))
        .or_else(|| {
            manifest
                .frames
                .iter()
                .position(|f| target_file.is_some_and(|file| f.file == file))
        });
    if let Some(frame) = target_idx.and_then(|idx| manifest.frames.get_mut(idx)) {
        frame.device = device;
        frame.profile = profile.to_string();
        frame.width = width;
        frame.height = height;
        let body = serde_json::to_string_pretty(&manifest)
            .map_err(|e| format!("Serialize candidate manifest: {e}"))?;
        crate::atomic_write_file(&manifest_path, &format!("{body}\n"), "candidate manifest.json")?;
    }
    Ok(())
}

fn hash_dir_files(dir: &Path, hasher: &mut std::collections::hash_map::DefaultHasher) {
    use std::hash::Hash;
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.starts_with('.') || name == "_races" {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_dir() {
                hash_dir_files(&path, hasher);
            } else if meta.is_file() {
                name.hash(hasher);
                meta.len().hash(hasher);
                if let Ok(mtime) = meta.modified() {
                    if let Ok(dur) = mtime.duration_since(std::time::UNIX_EPOCH) {
                        dur.as_nanos().hash(hasher);
                    }
                }
            }
        }
    }
}

fn workspace_fingerprint(dir: &Path) -> u64 {
    use std::hash::Hasher;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    hash_dir_files(&dir.join("pages"), &mut hasher);
    hash_dir_files(&dir.join("_system"), &mut hasher);
    hasher.finish()
}

pub fn start_race_slots_in_dir(
    proj_dir: &Path,
    slug: &str,
    prompt: &str,
    slots: &[RaceSlotInput],
) -> Result<RaceSession, String> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return Err("Race prompt cannot be empty".into());
    }
    if slots.len() < 2 {
        return Err("Select at least 2 slots to start a multi-model race".into());
    }

    let settings = crate::paths::read_settings_config()?;
    let harnesses = slots.iter().map(|slot| {
        acp::resolve_harness(&slot.harness, &settings)
            .ok_or_else(|| format!("Unknown ACP agent: {}", slot.harness))
    }).collect::<Result<Vec<_>, _>>()?;
    let race_id = next_race_id();
    let race_dir = race_dir_for(proj_dir, &race_id)?;
    fs::create_dir_all(&race_dir)
        .map_err(|e| format!("Failed creating race workspace: {e}"))?;
    let baseline = capture_baseline(proj_dir)?;

    let (target_frame_id, target_file, target_page_id) = parse_target_screen(trimmed, proj_dir);
    let target_viewport = parse_target_viewport(trimmed);
    let mut candidates = Vec::with_capacity(slots.len());
    for (idx, (slot, harness)) in slots.iter().zip(harnesses).enumerate() {
        let base_label = harness.label;
        let clean_model = slot
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let display_model = clean_model.as_deref().map(|m| {
            let prefix = format!("{}/", slot.harness);
            m.strip_prefix(&prefix).unwrap_or(m)
        });
        let clean_effort = slot
            .effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
            .map(str::to_string);
        let label = match (display_model, &clean_effort) {
            (Some(m), Some(e)) => format!("{base_label} · {m} · {e}"),
            (Some(m), None) => format!("{base_label} · {m}"),
            (None, Some(e)) => format!("{base_label} · {e}"),
            (None, None) => base_label.to_string(),
        };
        let cand_id = format!("cand-{}-{}", idx + 1, slot.harness);
        let cand_dir = race_dir.join(&cand_id);
        copy_dir_filtered(proj_dir, &cand_dir)?;
        if let Some((device, ref profile, width, height)) = target_viewport {
            apply_target_viewport_to_manifest(
                &cand_dir,
                target_frame_id.as_deref(),
                target_file.as_deref(),
                device,
                profile,
                width,
                height,
            )?;
        }

        let report = audit_project_dir(&cand_dir, slug);
        candidates.push(RaceCandidate {
            candidate_id: cand_id,
            harness: slot.harness.clone(),
            label,
            model: clean_model,
            effort: clean_effort,
            workspace_dir: cand_dir.to_string_lossy().into_owned(),
            status: RaceCandidateStatus::Ready,
            audit_errors: report.error_count,
            audit_warnings: report.warning_count,
            audit_diagnostics: report.diagnostics.into_iter().take(12).collect(),
            summary: format!(
                "Isolated candidate ready · {}E / {}W",
                report.error_count, report.warning_count
            ),
            revision: 0,
            started_ms: None,
            finished_ms: None,
            elapsed_ms: None,
            tool_calls: 0,
            activity: None,
        });
    }

    let session = RaceSession {
        race_id,
        slug: slug.to_string(),
        prompt: trimmed.to_string(),
        created_ms: acp::now_ms(),
        status: "active".to_string(),
        winner_candidate_id: None,
        canvas_x: None,
        canvas_y: None,
        target_frame_id,
        target_file,
        target_page_id,
        target_width: target_viewport.as_ref().map(|v| v.2),
        target_height: target_viewport.as_ref().map(|v| v.3),
        target_device: target_viewport.as_ref().map(|v| device_as_str(v.0).to_string()),
        blind_mode: false,
        blind_revealed: false,
        candidates,
    };

    atomic_write_json(&race_dir.join(BASELINE_FILE), &baseline)?;
    atomic_write_json(&race_dir.join("race.json"), &session)?;
    Ok(session)
}

fn files_identical(a: &Path, b: &Path) -> Result<bool, String> {
    use std::io::Read;

    let Ok(meta_b) = fs::symlink_metadata(b) else {
        return Ok(false);
    };
    if !meta_b.is_file() {
        return Ok(false);
    }
    let meta_a = fs::metadata(a).map_err(|err| format!("Inspect {}: {err}", a.display()))?;
    if meta_a.len() != meta_b.len() {
        return Ok(false);
    }
    let mut file_a = fs::File::open(a).map_err(|err| format!("Open {}: {err}", a.display()))?;
    let mut file_b = fs::File::open(b).map_err(|err| format!("Open {}: {err}", b.display()))?;
    let mut buf_a = [0u8; 16 * 1024];
    let mut buf_b = [0u8; 16 * 1024];
    loop {
        let n_a = file_a
            .read(&mut buf_a)
            .map_err(|err| format!("Read {}: {err}", a.display()))?;
        if n_a == 0 {
            return Ok(true);
        }
        let mut read_b = 0;
        while read_b < n_a {
            let n_b = file_b
                .read(&mut buf_b[read_b..n_a])
                .map_err(|err| format!("Read {}: {err}", b.display()))?;
            if n_b == 0 {
                return Ok(false);
            }
            read_b += n_b;
        }
        if buf_a[..n_a] != buf_b[..n_a] {
            return Ok(false);
        }
    }
}

fn relative_key(relative: &Path) -> String {
    relative
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn is_ignored_promotion_path(relative: &Path) -> bool {
    relative == Path::new("_system/comments.json")
        || relative == Path::new("canvas-references.json")
        || relative == Path::new("_system").join(crate::oplog::FILE_NAME)
}

fn sha256_file_hex(path: &Path) -> Result<String, String> {
    use std::fmt::Write as _;
    use std::io::Read;

    let mut file = fs::File::open(path).map_err(|err| format!("Open {}: {err}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|err| format!("Read {}: {err}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    Ok(out)
}

fn collect_baseline_hashes(
    root: &Path,
    relative: &Path,
    hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let dir = root.join(relative);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(());
    };
    for entry in entries {
        let entry = entry.map_err(|err| err.to_string())?;
        let name = entry.file_name();
        if name == "_races" || name.to_string_lossy().starts_with('.') {
            continue;
        }
        let rel = relative.join(name);
        if is_ignored_promotion_path(&rel) {
            continue;
        }
        let kind = entry.file_type().map_err(|err| err.to_string())?;
        if kind.is_dir() {
            collect_baseline_hashes(root, &rel, hashes)?;
        } else if kind.is_file() {
            hashes.insert(relative_key(&rel), sha256_file_hex(&entry.path())?);
        }
    }
    Ok(())
}

fn capture_baseline(proj_dir: &Path) -> Result<RaceBaseline, String> {
    let mut file_hashes = BTreeMap::new();
    collect_baseline_hashes(proj_dir, Path::new(""), &mut file_hashes)?;
    let manifest = crate::checkpoints::read_manifest_only(proj_dir).ok();
    Ok(RaceBaseline { file_hashes, manifest })
}

fn read_baseline(race_dir: &Path) -> Option<RaceBaseline> {
    let raw = fs::read_to_string(race_dir.join(BASELINE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

struct PromotionContext<'a> {
    proj_dir: &'a Path,
    winner_dir: &'a Path,
    prev_winner_dir: Option<PathBuf>,
    sibling_dirs: Vec<PathBuf>,
    baseline: Option<RaceBaseline>,
    target_frame_id: Option<&'a str>,
    target_file: Option<&'a str>,
}

fn is_target_file(ctx: &PromotionContext<'_>, relative: &Path) -> bool {
    let Some(target) = ctx.target_file else {
        return false;
    };
    relative_key(relative) == target.replace('\\', "/")
}

fn is_reverting_previous_winner(
    ctx: &PromotionContext<'_>,
    relative: &Path,
    winner_path: &Path,
) -> Result<bool, String> {
    let Some(prev_dir) = &ctx.prev_winner_dir else {
        return Ok(false);
    };
    let prev_path = prev_dir.join(relative);
    if !prev_path.is_file() || files_identical(winner_path, &prev_path)? {
        return Ok(false);
    }
    files_identical(&prev_path, &ctx.proj_dir.join(relative))
}

fn all_siblings_identical(
    ctx: &PromotionContext<'_>,
    relative: &Path,
    winner_path: &Path,
) -> Result<bool, String> {
    if ctx.sibling_dirs.is_empty() {
        return Ok(false);
    }
    for sib in &ctx.sibling_dirs {
        if !files_identical(winner_path, &sib.join(relative))? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn should_apply_candidate_file(
    ctx: &PromotionContext<'_>,
    relative: &Path,
    winner_path: &Path,
) -> Result<bool, String> {
    if is_target_file(ctx, relative) {
        return Ok(true);
    }
    if let Some(baseline) = &ctx.baseline {
        let key = relative_key(relative);
        let winner_hash = sha256_file_hex(winner_path)?;
        if baseline.file_hashes.get(&key) != Some(&winner_hash) {
            return Ok(true);
        }
        return is_reverting_previous_winner(ctx, relative, winner_path);
    }
    if is_reverting_previous_winner(ctx, relative, winner_path)? {
        return Ok(true);
    }
    Ok(!all_siblings_identical(ctx, relative, winner_path)?)
}

fn collect_promotion_files(
    ctx: &PromotionContext<'_>,
    relative: &Path,
    changes: &mut FileChanges,
) -> Result<(), String> {
    let dir = ctx.winner_dir.join(relative);
    for entry in fs::read_dir(&dir).map_err(|err| format!("Read {}: {err}", dir.display()))? {
        let entry = entry.map_err(|err| err.to_string())?;
        let name = entry.file_name();
        if name == "_races" || name.to_string_lossy().starts_with('.') {
            continue;
        }
        let rel = relative.join(name);
        if rel == Path::new("manifest.json") || is_ignored_promotion_path(&rel) {
            continue;
        }
        let kind = entry.file_type().map_err(|err| err.to_string())?;
        if kind.is_dir() {
            collect_promotion_files(ctx, &rel, changes)?;
        } else if kind.is_file() {
            let path = entry.path();
            if files_identical(&path, &ctx.proj_dir.join(&rel))? {
                continue;
            }
            if !should_apply_candidate_file(ctx, &rel, &path)? {
                continue;
            }
            let bytes = fs::read(&path).map_err(|err| format!("Read {}: {err}", path.display()))?;
            changes.insert(rel, Some(bytes));
        }
    }
    Ok(())
}

fn find_frame<'a>(frames: &'a [DesignFrame], id: &str, file: &str) -> Option<&'a DesignFrame> {
    frames.iter().find(|f| f.id == id).or_else(|| frames.iter().find(|f| f.file == file))
}

fn find_frame_index(frames: &[DesignFrame], id: &str, file: &str) -> Option<usize> {
    frames
        .iter()
        .position(|f| f.id == id)
        .or_else(|| frames.iter().position(|f| f.file == file))
}

fn merge_frame_entry(
    live: &DesignFrame,
    winner: &DesignFrame,
    base: Option<&DesignFrame>,
) -> DesignFrame {
    let mut merged = winner.clone();
    if let Some(b) = base {
        if winner.x == b.x && winner.y == b.y {
            merged.x = live.x;
            merged.y = live.y;
        }
        if winner.hidden == b.hidden {
            merged.hidden = live.hidden;
        }
        if winner.locked == b.locked {
            merged.locked = live.locked;
        }
        if winner.status == b.status {
            merged.status = live.status;
        }
    }
    merged
}

fn merge_manifest_header(
    merged: &mut DesignProject,
    winner: &DesignProject,
    base: Option<&DesignProject>,
    prev: Option<&DesignProject>,
    siblings: &[DesignProject],
) {
    let name_changed = match base {
        Some(b) => winner.name != b.name,
        None => !siblings.is_empty() && siblings.iter().any(|s| s.name != winner.name),
    };
    let name_revert = prev.is_some_and(|p| p.name != winner.name && p.name == merged.name);
    if name_changed || name_revert {
        merged.name = winner.name.clone();
    }

    let summary_changed = match base {
        Some(b) => winner.summary != b.summary,
        None => !siblings.is_empty() && siblings.iter().any(|s| s.summary != winner.summary),
    };
    let summary_revert = prev.is_some_and(|p| p.summary != winner.summary && p.summary == merged.summary);
    if summary_changed || summary_revert {
        merged.summary = winner.summary.clone();
    }

    let rounds_changed = match base {
        Some(b) => winner.rounds != b.rounds,
        None => !siblings.is_empty() && siblings.iter().any(|s| s.rounds != winner.rounds),
    };
    let rounds_revert = prev.is_some_and(|p| p.rounds != winner.rounds && p.rounds == merged.rounds);
    if rounds_changed || rounds_revert {
        merged.rounds = winner.rounds.clone();
    }
}

fn merge_manifest_for_promotion(
    ctx: &PromotionContext<'_>,
    changes: &mut FileChanges,
) -> Result<(), String> {
    let winner_manifest = crate::checkpoints::read_manifest_only(ctx.winner_dir)?;
    let Ok(proj_manifest) = crate::checkpoints::read_manifest_only(ctx.proj_dir) else {
        let path = ctx.winner_dir.join("manifest.json");
        let bytes = fs::read(&path).map_err(|err| format!("Read {}: {err}", path.display()))?;
        changes.insert(PathBuf::from("manifest.json"), Some(bytes));
        return Ok(());
    };
    let base_manifest = ctx.baseline.as_ref().and_then(|b| b.manifest.as_ref());
    let prev_manifest = ctx
        .prev_winner_dir
        .as_deref()
        .and_then(|d| crate::checkpoints::read_manifest_only(d).ok());
    let sibling_manifests: Vec<DesignProject> = ctx
        .sibling_dirs
        .iter()
        .filter_map(|d| crate::checkpoints::read_manifest_only(d).ok())
        .collect();

    let target_missing = ctx
        .target_frame_id
        .zip(ctx.target_file)
        .is_some_and(|(id, file)| {
            find_frame(&winner_manifest.frames, id, file).is_some()
                && find_frame(&proj_manifest.frames, id, file).is_none()
        });

    if !target_missing {
        if let Some(base) = base_manifest {
            if winner_manifest == *base && prev_manifest.as_ref().is_none_or(|p| p == base) {
                return Ok(());
            }
        } else if !sibling_manifests.is_empty()
            && sibling_manifests.iter().all(|s| s == &winner_manifest)
        {
            return Ok(());
        }
    }

    let mut merged = proj_manifest.clone();
    merge_manifest_header(
        &mut merged,
        &winner_manifest,
        base_manifest,
        prev_manifest.as_ref(),
        &sibling_manifests,
    );
    for page in &winner_manifest.pages {
        if !merged.pages.iter().any(|p| p.id == page.id) {
            merged.pages.push(page.clone());
        }
    }
    if let (Some(base), Some(prev)) = (base_manifest, prev_manifest.as_ref()) {
        merged.frames.retain(|lf| {
            let added_only_by_prev = find_frame(&base.frames, &lf.id, &lf.file).is_none()
                && find_frame(&winner_manifest.frames, &lf.id, &lf.file).is_none()
                && find_frame(&prev.frames, &lf.id, &lf.file) == Some(lf);
            !added_only_by_prev
        });
    }
    for wf in &winner_manifest.frames {
        let bf = base_manifest.and_then(|b| find_frame(&b.frames, &wf.id, &wf.file));
        let pf = prev_manifest
            .as_ref()
            .and_then(|p| find_frame(&p.frames, &wf.id, &wf.file));
        let is_target = ctx.target_frame_id == Some(wf.id.as_str())
            || ctx.target_file == Some(wf.file.as_str());
        let winner_changed = match base_manifest {
            Some(_) => bf != Some(wf),
            None => !(sibling_manifests
                .iter()
                .all(|s| find_frame(&s.frames, &wf.id, &wf.file) == Some(wf))
                && !sibling_manifests.is_empty()),
        };
        if let Some(idx) = find_frame_index(&merged.frames, &wf.id, &wf.file) {
            let reverting_prev = pf.is_some_and(|p| p != wf && *p == merged.frames[idx]);
            if winner_changed || reverting_prev {
                merged.frames[idx] = merge_frame_entry(&merged.frames[idx], wf, bf);
            }
        } else {
            let newly_added = match base_manifest {
                Some(_) => bf.is_none(),
                None => !(sibling_manifests
                    .iter()
                    .all(|s| find_frame(&s.frames, &wf.id, &wf.file).is_some())
                    && !sibling_manifests.is_empty()),
            };
            if newly_added || is_target {
                merged.frames.push(wf.clone());
            }
        }
    }

    if merged != proj_manifest {
        let mut body = serde_json::to_string_pretty(&merged)
            .map_err(|err| format!("Serialize merged manifest.json: {err}"))?;
        body.push('\n');
        changes.insert(PathBuf::from("manifest.json"), Some(body.into_bytes()));
    }
    Ok(())
}

fn collect_candidate_promotion_changes(
    ctx: &PromotionContext<'_>,
    changes: &mut FileChanges,
) -> Result<(), String> {
    collect_promotion_files(ctx, Path::new(""), changes)?;
    merge_manifest_for_promotion(ctx, changes)
}

pub fn promote_winner_in_dir(
    proj_dir: &Path,
    race_id: &str,
    candidate_id: &str,
    checkpoints: &mut CheckpointStore,
) -> Result<RaceSession, String> {
    let mut active = ACTIVE_RUNS.lock().map_err(|_| "Race state lock poisoned")?;
    let race_dir = race_dir_for(proj_dir, race_id)?;
    let meta_path = race_dir.join("race.json");
    let pending = active.get(&race_dir);
    if pending.is_some_and(|session| {
        session.candidates.iter().any(|candidate| candidate.status == RaceCandidateStatus::Running)
    }) {
        return Err("Wait for the race to finish before promoting a candidate".into());
    }
    let mut metadata = match pending {
        Some(session) => RaceMetadata {
            session: session.clone(),
            winner_audit_summary: None,
        },
        None => read_race_metadata(&meta_path)?,
    };
    let session = &mut metadata.session;
    let winner = session
        .candidates
        .iter()
        .find(|candidate| candidate.candidate_id == candidate_id)
        .ok_or_else(|| format!("Candidate `{candidate_id}` not found in race `{race_id}`"))?;
    if matches!(
        winner.status,
        RaceCandidateStatus::Running | RaceCandidateStatus::Failed
    ) {
        return Err(format!(
            "Candidate `{candidate_id}` is not ready to promote"
        ));
    }
    let winner_dir = candidate_dir(&race_dir, candidate_id)?;
    crate::checkpoints::read_manifest_only(&winner_dir)?;
    let prev_winner_dir = session
        .winner_candidate_id
        .as_deref()
        .filter(|prev| *prev != candidate_id)
        .and_then(|prev| candidate_dir(&race_dir, prev).ok());
    let sibling_dirs = session
        .candidates
        .iter()
        .filter(|cand| cand.candidate_id != candidate_id)
        .filter_map(|cand| candidate_dir(&race_dir, &cand.candidate_id).ok())
        .collect();
    let promo_ctx = PromotionContext {
        proj_dir,
        winner_dir: &winner_dir,
        prev_winner_dir,
        sibling_dirs,
        baseline: read_baseline(&race_dir),
        target_frame_id: session.target_frame_id.as_deref(),
        target_file: session.target_file.as_deref(),
    };
    let mut changes = FileChanges::new();
    collect_candidate_promotion_changes(&promo_ctx, &mut changes)?;

    if session.winner_candidate_id.as_deref() != Some(candidate_id) {
        let previous_summary = metadata.winner_audit_summary.replace(winner.summary.clone());
        if let Some(previous_winner) = session
            .candidates
            .iter_mut()
            .find(|candidate| Some(&candidate.candidate_id) == session.winner_candidate_id.as_ref())
        {
            previous_winner.summary = previous_summary.unwrap_or_else(|| {
                format!(
                    "{}E / {}W",
                    previous_winner.audit_errors, previous_winner.audit_warnings
                )
            });
        }
    }
    session.status = "promoted".to_string();
    session.winner_candidate_id = Some(candidate_id.to_string());
    if session.blind_mode {
        session.blind_revealed = true;
    }
    for cand in &mut session.candidates {
        if cand.candidate_id == candidate_id {
            cand.status = RaceCandidateStatus::Promoted;
            cand.summary = "Active winner on workspace".to_string();
        } else if cand.status != RaceCandidateStatus::Failed {
            cand.status = RaceCandidateStatus::Completed;
        }
    }

    let relative_meta = Path::new("_races").join(race_id).join("race.json");
    crate::text_change(&mut changes, relative_meta, race_json(&metadata)?);
    if checkpoints.apply_promotion(proj_dir, changes)? {
        crate::record_project_op(proj_dir, crate::oplog::Kind::RacePromote, "Promoted race candidate");
    }
    active.remove(&race_dir);
    Ok(metadata.session)
}

pub fn move_race_in_dir(
    proj_dir: &Path,
    race_id: &str,
    x: f64,
    y: f64,
) -> Result<RaceSession, String> {
    if !x.is_finite() || !y.is_finite() {
        return Err("Race canvas coordinates must be finite".into());
    }
    let rx = x.round();
    let ry = y.round();
    let mut active = ACTIVE_RUNS.lock().map_err(|_| "Race state lock poisoned")?;
    let race_dir = race_dir_for(proj_dir, race_id)?;
    let meta_path = race_dir.join("race.json");
    let mut metadata = read_race_metadata(&meta_path)?;
    metadata.session.canvas_x = Some(rx);
    metadata.session.canvas_y = Some(ry);
    atomic_write_json(&meta_path, &metadata)?;
    if let Some(running) = active.get_mut(&race_dir) {
        running.canvas_x = Some(rx);
        running.canvas_y = Some(ry);
        return Ok(running.clone());
    }
    Ok(metadata.session)
}

pub fn set_blind_mode_in_dir(
    proj_dir: &Path,
    race_id: &str,
    blind_mode: bool,
    blind_revealed: bool,
) -> Result<RaceSession, String> {
    let mut active = ACTIVE_RUNS.lock().map_err(|_| "Race state lock poisoned")?;
    let race_dir = race_dir_for(proj_dir, race_id)?;
    let meta_path = race_dir.join("race.json");
    let mut metadata = match active.get(&race_dir) {
        Some(session) => RaceMetadata {
            session: session.clone(),
            winner_audit_summary: None,
        },
        None => read_race_metadata(&meta_path)?,
    };
    metadata.session.blind_mode = blind_mode;
    metadata.session.blind_revealed = if blind_mode { blind_revealed } else { false };
    atomic_write_json(&meta_path, &metadata)?;
    if let Some(running) = active.get_mut(&race_dir) {
        running.blind_mode = metadata.session.blind_mode;
        running.blind_revealed = metadata.session.blind_revealed;
        return Ok(running.clone());
    }
    Ok(metadata.session)
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn format_card_elapsed(ms: Option<f64>) -> String {
    let Some(ms) = ms.filter(|v| v.is_finite() && *v > 0.0) else {
        return String::new();
    };
    let secs = ms / 1000.0;
    if secs < 60.0 {
        if secs < 10.0 {
            format!("{secs:.1}s")
        } else {
            format!("{:.0}s", secs.round())
        }
    } else {
        let mins = (secs / 60.0).floor() as u64;
        let rem = (secs % 60.0).round() as u64;
        format!("{mins}m {rem:02}s")
    }
}

fn compact_card_effort(raw: Option<&str>) -> Option<String> {
    let effort = raw?.trim();
    if effort.is_empty() || effort.eq_ignore_ascii_case("default") {
        return None;
    }
    let clean = effort
        .strip_prefix("Thinking:")
        .or_else(|| effort.strip_prefix("thinking:"))
        .unwrap_or(effort)
        .trim();
    if clean.is_empty() || clean.eq_ignore_ascii_case("default") {
        return None;
    }
    let label = match clean.to_ascii_lowercase().as_str() {
        "minimal" => "Minimal".to_owned(),
        "low" => "Low".to_owned(),
        "medium" => "Medium".to_owned(),
        "high" => "High".to_owned(),
        "xhigh" | "max" => "Max".to_owned(),
        _ => {
            let mut chars = clean.chars();
            let first = chars.next()?;
            format!("{}{}", first.to_uppercase(), chars.as_str())
        }
    };
    Some(label)
}

fn humanize_card_model_slug(slug: &str) -> String {
    let mut clean = slug.trim();
    if clean.len() > 9 {
        if let Some((head, tail)) = clean.rsplit_once('-') {
            if tail.len() == 8 && tail.chars().all(|c| c.is_ascii_digit()) {
                clean = head;
            }
        }
    }
    for suffix in ["-preview", "-latest", "-Preview", "-Latest"] {
        if let Some(stripped) = clean.strip_suffix(suffix) {
            clean = stripped;
            break;
        }
    }
    let parts: Vec<&str> = clean.split('-').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return slug.trim().to_owned();
    }
    let mut words: Vec<String> = Vec::with_capacity(parts.len());
    let mut i = 0;
    while i < parts.len() {
        let part = parts[i];
        let lower = part.to_ascii_lowercase();
        if part.chars().all(|c| c.is_ascii_digit())
            && i + 1 < parts.len()
            && (1..=2).contains(&parts[i + 1].len())
            && parts[i + 1].chars().all(|c| c.is_ascii_digit())
        {
            words.push(format!("{part}.{}", parts[i + 1]));
            i += 2;
            continue;
        }
        let word = match lower.as_str() {
            "gpt" => "GPT".to_owned(),
            "glm" => "GLM".to_owned(),
            "kimi" => "Kimi".to_owned(),
            "deepseek" => "DeepSeek".to_owned(),
            "qwen" => "Qwen".to_owned(),
            "grok" => "Grok".to_owned(),
            "o1" | "o3" | "o4" | "4o" => lower,
            _ if part.len() >= 2
                && part[..part.len() - 1].chars().all(|c| c.is_ascii_digit())
                && part.ends_with(['b', 'B']) =>
            {
                part.to_ascii_uppercase()
            }
            _ => {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            }
        };
        words.push(word);
        i += 1;
    }
    let joined = words.join(" ");
    if let Some(rest) = joined.strip_prefix("GPT ") {
        if rest.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return format!("GPT-{rest}");
        }
    }
    joined
}

fn compact_card_model_name(raw: &str, harness: &str, harness_name: &str) -> String {
    let mut text = raw.trim().to_owned();
    for suffix in [" (recommended)", " (Recommended)", " (default)", " (Default)"] {
        if let Some(stripped) = text.strip_suffix(suffix) {
            text = stripped.trim().to_owned();
        }
    }
    let harness_prefix = format!("{harness}/");
    if let Some(stripped) = text.strip_prefix(&harness_prefix) {
        text = stripped.trim().to_owned();
    } else if !text.contains(' ') {
        if let Some((_, rhs)) = text.split_once('/') {
            text = rhs.trim().to_owned();
        }
    } else if let Some((lhs, rhs)) = text.split_once('/') {
        let provider = lhs.trim().to_ascii_lowercase();
        if matches!(
            provider.as_str(),
            "anthropic" | "openai" | "google" | "xai" | "openrouter" | "antigravity"
                | "claude" | "codex" | "codex-business" | "opencode" | "grok" | "pi"
        ) {
            text = rhs.trim().to_owned();
        }
    }
    if !text.contains(' ') && !text.contains('/') && text.contains('-') {
        text = humanize_card_model_slug(&text);
    }
    let harness_default = format!("{harness_name} Default");
    if text.eq_ignore_ascii_case(&harness_default)
        || matches!(
            text.to_ascii_lowercase().as_str(),
            "antigravity default" | "claude code default" | "codex default"
                | "grok build default" | "opencode default" | "pi default"
        )
    {
        return "Default".to_owned();
    }
    for vendor in ["Anthropic ", "OpenAI ", "Google ", "xAI "] {
        if let Some(stripped) = text.strip_prefix(vendor) {
            text = stripped.trim().to_owned();
            break;
        }
    }
    if let Some(rest) = text.strip_prefix("Claude ").or_else(|| text.strip_prefix("claude ")) {
        let lower_rest = rest.to_ascii_lowercase();
        if lower_rest.starts_with("opus")
            || lower_rest.starts_with("sonnet")
            || lower_rest.starts_with("haiku")
            || rest.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            text = rest.trim().to_owned();
        }
    }
    if let Some(rest) = text.strip_prefix("Gemini ").or_else(|| text.strip_prefix("gemini ")) {
        if rest.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            text = rest.trim().to_owned();
        }
    }
    if let Some(stripped) = text.strip_suffix(" Preview").or_else(|| text.strip_suffix(" preview")) {
        text = stripped.trim().to_owned();
    }
    if text.is_empty() { raw.trim().to_owned() } else { text }
}

fn candidate_card_label(
    session: &RaceSession,
    cand: &RaceCandidate,
    idx: usize,
) -> (String, Option<String>, String) {
    if session.blind_mode && !session.blind_revealed {
        let letter = (b'A' + (idx.min(25) as u8)) as char;
        return (format!("Contender {letter}"), None, "Blind arena".into());
    }
    let harness_name = cand.label.split(" · ").next().unwrap_or(&cand.label).trim();
    let effort = compact_card_effort(cand.effort.as_deref());
    if let Some(raw_model) = cand.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        let clean = compact_card_model_name(raw_model, &cand.harness, harness_name);
        (clean, effort, harness_name.to_owned())
    } else {
        (harness_name.to_owned(), effort, String::new())
    }
}

fn load_candidate_thumb_bytes(
    cache_root: &Path,
    slug: &str,
    race_id: &str,
    cand: &RaceCandidate,
    theme: &str,
    width: i32,
    height: i32,
) -> Option<Vec<u8>> {
    for rev in [cand.revision, 0] {
        if let Ok(key) = crate::snapshots::race_snapshot_key_for_revision(
            race_id,
            &cand.candidate_id,
            rev,
            theme,
            width,
            height,
        ) {
            if let Ok(path) = crate::snapshots::resolve_snapshot_path(cache_root, slug, &key) {
                if let Ok(bytes) = fs::read(&path) {
                    if !bytes.is_empty() {
                        return Some(bytes);
                    }
                }
            }
        }
    }
    None
}

fn build_race_card_html(
    session: &RaceSession,
    theme: &str,
    cand_w: i32,
    cand_h: i32,
    thumbs: &[Option<String>],
) -> String {
    let dark = theme == "dark";
    let (bg, surface, card, border, fg, muted, accent, live_bg, live_fg) = if dark {
        ("#09090B", "#111114", "#18181B", "#27272A", "#FAFAFA", "#A1A1AA", "#558AF8", "rgba(34,197,94,0.14)", "#4ADE80")
    } else {
        ("#FFFFFF", "#F8FAFC", "#FFFFFF", "#E4E4E7", "#09090B", "#71717A", "#2463EB", "rgba(22,163,74,0.10)", "#15803D")
    };
    let prompt_clean = session
        .prompt
        .split("\n\n")
        .next()
        .unwrap_or(&session.prompt)
        .trim();
    let cols = session.candidates.len().clamp(2, 4);
    let mut cards_html = String::new();
    for (idx, cand) in session.candidates.iter().take(4).enumerate() {
        let (title, effort, subtitle) = candidate_card_label(session, cand, idx);
        let is_winner = session.winner_candidate_id.as_deref() == Some(cand.candidate_id.as_str());
        let elapsed = format_card_elapsed(cand.elapsed_ms);
        let audit_text = if cand.audit_errors > 0 {
            format!("{}E · {}W", cand.audit_errors, cand.audit_warnings)
        } else if cand.audit_warnings > 0 {
            format!("{}W", cand.audit_warnings)
        } else {
            "Clean".into()
        };
        let thumb_html = match thumbs.get(idx).and_then(Option::as_deref) {
            Some(uri) => format!(r#"<img src="{uri}" alt="{}" />"#, escape_html(&title)),
            None => format!(
                r#"<div class="empty-shot"><span>{}</span><small>{cand_w} × {cand_h}</small></div>"#,
                escape_html(&title)
            ),
        };
        let winner_pill = if is_winner {
            r#"<span class="winner-pill">Winner</span>"#
        } else {
            ""
        };
        let effort_html = match effort.as_deref() {
            Some(label) => format!(r#"<span class="cand-effort">{}</span>"#, escape_html(label)),
            None => String::new(),
        };
        let elapsed_html = if elapsed.is_empty() {
            String::new()
        } else {
            format!(r#"<span class="meta-pill">{}</span>"#, escape_html(&elapsed))
        };
        let subtitle_html = if subtitle.is_empty() {
            String::new()
        } else {
            format!(r#"<div class="cand-sub">{}</div>"#, escape_html(&subtitle))
        };
        let winner_cls = if is_winner { " card-winner" } else { "" };
        cards_html.push_str(&format!(
            r#"<div class="cand-card{winner_cls}">
  <div class="cand-head">
    <div class="cand-ident">
      <div class="cand-title-row"><span class="cand-title">{}</span>{effort_html}{winner_pill}</div>
      {subtitle_html}
    </div>
    <div class="cand-metrics">{elapsed_html}<span class="audit-pill">{}</span></div>
  </div>
  <div class="shot-wrap">{thumb_html}</div>
</div>"#,
            escape_html(&title),
            escape_html(&audit_text),
        ));
    }
    let mode_pill = if session.blind_mode && !session.blind_revealed {
        "Blind arena"
    } else if session.blind_mode {
        "Blind revealed"
    } else {
        "Race board"
    };
    format!(
        r#"<!doctype html>
<html lang="en" data-theme="{theme}">
<head>
<meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  html, body {{
    width: 1440px; height: 810px; overflow: hidden;
    background: {bg}; color: {fg};
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }}
  .canvas {{
    width: 100%; height: 100%; padding: 34px 40px 28px;
    display: flex; flex-direction: column; gap: 22px;
    background: radial-gradient(1200px 420px at 50% -80px, rgba(36,99,235,0.08), transparent 65%), {bg};
  }}
  .top {{ display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; }}
  .brand-row {{ display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }}
  .badge {{
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
    border-radius: 999px; border: 1px solid {border}; background: {card};
    font-size: 12px; font-weight: 600; color: {fg};
  }}
  .badge-dot {{ width: 7px; height: 7px; border-radius: 999px; background: {accent}; }}
  .mode-pill {{
    padding: 4px 10px; border-radius: 999px; border: 1px solid {border};
    background: {surface}; font-size: 12px; font-weight: 500; color: {muted};
  }}
  .prompt {{
    font-size: 26px; font-weight: 650; letter-spacing: -0.025em; line-height: 1.22;
    color: {fg}; max-width: 1040px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }}
  .dims {{
    font-size: 12px; font-weight: 500; color: {muted}; font-variant-numeric: tabular-nums;
    padding: 6px 12px; border-radius: 999px; border: 1px solid {border}; background: {card};
    white-space: nowrap;
  }}
  .grid {{
    flex: 1; min-height: 0;
    display: grid; grid-template-columns: repeat({cols}, minmax(0, 1fr)); gap: 20px;
  }}
  .cand-card {{
    display: flex; flex-direction: column; min-height: 0;
    border-radius: 16px; border: 1px solid {border}; background: {surface};
    padding: 14px; gap: 12px;
  }}
  .card-winner {{ border-color: {accent}; box-shadow: 0 0 0 1px {accent}, 0 14px 36px -16px rgba(36,99,235,0.28); }}
  .cand-head {{ display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }}
  .cand-ident {{ min-width: 0; flex: 1; }}
  .cand-title-row {{ display: flex; align-items: baseline; gap: 6px; min-width: 0; }}
  .cand-title {{
    font-size: 15px; font-weight: 650; letter-spacing: -0.015em; color: {fg};
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }}
  .cand-effort {{
    font-size: 12px; font-weight: 500; color: {muted}; opacity: 0.65;
    white-space: nowrap; flex-shrink: 0;
  }}
  .cand-sub {{ font-size: 12px; color: {muted}; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
  .winner-pill {{
    padding: 2px 8px; border-radius: 999px; background: {live_bg}; color: {live_fg};
    font-size: 11px; font-weight: 600;
  }}
  .cand-metrics {{ display: flex; align-items: center; gap: 6px; flex-shrink: 0; }}
  .meta-pill, .audit-pill {{
    padding: 3px 8px; border-radius: 999px; border: 1px solid {border}; background: {card};
    font-size: 11.5px; font-weight: 500; font-variant-numeric: tabular-nums; color: {muted};
  }}
  .shot-wrap {{
    flex: 1; min-height: 0; border-radius: 10px; overflow: hidden;
    border: 1px solid {border}; background: {card};
    display: flex; align-items: flex-start; justify-content: center;
  }}
  .shot-wrap img {{ width: 100%; height: 100%; object-fit: cover; object-position: top center; display: block; }}
  .empty-shot {{
    width: 100%; height: 100%; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 6px; color: {muted};
    font-size: 14px; font-weight: 500;
  }}
  .empty-shot small {{ font-size: 12px; opacity: 0.7; font-variant-numeric: tabular-nums; }}
  .foot {{
    display: flex; align-items: center; justify-content: space-between;
    font-size: 12px; color: {muted}; padding-top: 2px;
  }}
  .foot strong {{ color: {fg}; font-weight: 600; }}
</style>
</head>
<body>
<div class="canvas">
  <div class="top">
    <div>
      <div class="brand-row">
        <span class="badge"><span class="badge-dot"></span>Lane</span>
        <span class="mode-pill">{mode_pill}</span>
        <span class="mode-pill">{} contenders</span>
      </div>
      <div class="prompt">{}</div>
    </div>
    <div class="dims">{cand_w} × {cand_h}</div>
  </div>
  <div class="grid">{cards_html}</div>
  <div class="foot">
    <span><strong>Lane</strong> · Multi-agent visual design IDE for macOS</span>
    <span>github.com/phgoff/lane</span>
  </div>
</div>
</body>
</html>"#,
        session.candidates.len(),
        escape_html(prompt_clean),
    )
}

fn composite_fallback_race_card_png(
    theme: &str,
    thumb_bytes: &[Option<Vec<u8>>],
) -> Result<Vec<u8>, String> {
    use image::{imageops::FilterType, Rgba, RgbaImage};
    let (w, h) = (1440u32, 810u32);
    let bg = if theme == "dark" {
        Rgba([9, 9, 11, 255])
    } else {
        Rgba([255, 255, 255, 255])
    };
    let card_bg = if theme == "dark" {
        Rgba([24, 24, 27, 255])
    } else {
        Rgba([244, 244, 245, 255])
    };
    let mut img = RgbaImage::from_pixel(w, h, bg);
    let count = thumb_bytes.len().clamp(1, 4) as u32;
    let pad = 40u32;
    let gap = 20u32;
    let top = 124u32;
    let bottom = 56u32;
    let slot_w = (w - pad * 2 - gap * (count - 1)) / count;
    let slot_h = h - top - bottom;
    for (idx, maybe_bytes) in thumb_bytes.iter().take(4).enumerate() {
        let sx = pad + (idx as u32) * (slot_w + gap);
        for yy in top..(top + slot_h) {
            for xx in sx..(sx + slot_w) {
                img.put_pixel(xx, yy, card_bg);
            }
        }
        if let Some(bytes) = maybe_bytes {
            if let Ok(decoded) = image::load_from_memory(bytes) {
                let resized = decoded.resize(slot_w, slot_h, FilterType::Triangle).into_rgba8();
                let ox = sx + (slot_w.saturating_sub(resized.width())) / 2;
                image::imageops::overlay(&mut img, &resized, i64::from(ox), i64::from(top));
            }
        }
    }
    let mut out = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|e| format!("Encode fallback race card PNG: {e}"))?;
    Ok(out)
}

/// Exports a shareable 16:9 Race Card PNG (Light or Dark) under `<proj>/_races/<race_id>/race-card-<theme>.png`.
pub fn export_race_card_in_dir(
    proj_dir: &Path,
    slug: &str,
    race_id: &str,
    theme: &str,
    origin: Option<&str>,
) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let clean_theme = if theme.eq_ignore_ascii_case("dark") {
        "dark"
    } else {
        "light"
    };
    let race_dir = race_dir_for(proj_dir, race_id)?;
    let session = read_race(&race_dir.join("race.json"))?;
    if session.candidates.is_empty() {
        return Err("Race has no candidates to export".into());
    }

    let manifest = crate::checkpoints::read_manifest_only(proj_dir).ok();
    let target_frame = manifest.as_ref().and_then(|m| {
        session
            .target_frame_id
            .as_deref()
            .and_then(|id| m.frames.iter().find(|f| f.id == id))
            .or_else(|| {
                session
                    .target_file
                    .as_deref()
                    .and_then(|file| m.frames.iter().find(|f| f.file == file))
            })
            .or_else(|| m.frames.iter().find(|f| f.hidden != Some(true)))
    });
    let cand_w = session
        .target_width
        .or_else(|| target_frame.map(|f| f.width))
        .unwrap_or(393);
    let cand_h = session
        .target_height
        .or_else(|| target_frame.map(|f| f.height))
        .unwrap_or(852);
    let cache_root = crate::paths::resolve_cache_root();

    let mut raw_thumbs: Vec<Option<Vec<u8>>> = Vec::with_capacity(session.candidates.len());
    let mut data_uris: Vec<Option<String>> = Vec::with_capacity(session.candidates.len());
    for cand in &session.candidates {
        let mut bytes = load_candidate_thumb_bytes(
            &cache_root,
            slug,
            race_id,
            cand,
            clean_theme,
            cand_w,
            cand_h,
        );
        if bytes.is_none() {
            if let Some(orig) = origin {
                let file = session
                    .target_file
                    .as_deref()
                    .or_else(|| target_frame.map(|f| f.file.as_str()))
                    .unwrap_or("pages/screen-1.html");
                let url = format!("{orig}/design-race/{slug}/{race_id}/{}/{file}", cand.candidate_id);
                bytes = crate::snapshots::capture_url_to_png_bytes(
                    &format!("card-shot-{race_id}-{}", cand.candidate_id),
                    &url,
                    clean_theme,
                    cand_w,
                    cand_h,
                );
            }
        }
        let uri = bytes.as_deref().map(|b| {
            let mime = if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
                "image/jpeg"
            } else {
                "image/png"
            };
            format!("data:{mime};base64,{}", STANDARD.encode(b))
        });
        raw_thumbs.push(bytes);
        data_uris.push(uri);
    }

    let card_dir = race_dir.join("_card");
    fs::create_dir_all(&card_dir)
        .map_err(|e| format!("Create race card directory: {e}"))?;
    let card_html_name = format!("card-{clean_theme}.html");
    let card_html_path = card_dir.join(&card_html_name);
    let html = build_race_card_html(&session, clean_theme, cand_w, cand_h, &data_uris);
    crate::atomic_write_file(&card_html_path, &html, "race card html")?;

    let png_bytes = origin
        .and_then(|orig| {
            let url = format!("{orig}/design-race/{slug}/{race_id}/_card/{card_html_name}");
            crate::snapshots::capture_url_to_png_bytes(
                &format!("race-card-{race_id}-{clean_theme}"),
                &url,
                clean_theme,
                1440,
                810,
            )
        })
        .map_or_else(|| composite_fallback_race_card_png(clean_theme, &raw_thumbs), Ok)?;

    let out_path = race_dir.join(format!("race-card-{clean_theme}.png"));
    fs::write(&out_path, &png_bytes)
        .map_err(|e| format!("Write {}: {e}", out_path.display()))?;
    Ok(out_path.to_string_lossy().into_owned())
}

pub fn discard_race_in_dir(proj_dir: &Path, race_id: &str) -> Result<bool, String> {
    let mut active = ACTIVE_RUNS.lock().map_err(|_| "Race state lock poisoned")?;
    let race_dir = race_dir_for(proj_dir, race_id)?;
    if !race_dir.exists() {
        return Ok(false);
    }
    fs::remove_dir_all(&race_dir)
        .map_err(|e| format!("Failed discarding race `{race_id}`: {e}"))?;
    active.remove(&race_dir);
    Ok(true)
}

fn finish_candidate(
    session: &mut RaceSession,
    index: usize,
    status: RaceCandidateStatus,
    summary: String,
) {
    let candidate = &mut session.candidates[index];
    candidate.status = status;
    candidate.summary = summary;
    if session
        .candidates
        .iter()
        .all(|candidate| candidate.status != RaceCandidateStatus::Running)
    {
        session.status = "completed".into();
    }
}

/// Runs each isolated workspace and publishes its result as soon as that candidate finishes.
pub fn run_race_candidates_in_dir(
    proj_dir: &Path,
    slug: &str,
    race_id: &str,
    auto_approve: bool,
) -> Result<RaceSession, String> {
    let mut active = ACTIVE_RUNS.lock().map_err(|_| "Race state lock poisoned")?;
    let race_dir = race_dir_for(proj_dir, race_id)?;
    if let Some(session) = active.get(&race_dir) {
        return Ok(session.clone());
    }
    let meta_path = race_dir.join("race.json");
    let mut session = read_race(&meta_path)?;
    if session.status == "promoted" {
        return Err("This race has already been promoted".into());
    }
    if session.candidates.is_empty() {
        return Err("Race has no candidates".into());
    }
    let (settings_generation, settings) = crate::acp::settings_snapshot()?;
    let candidate_dirs = session
        .candidates
        .iter()
        .map(|candidate| candidate_dir(&race_dir, &candidate.candidate_id))
        .collect::<Result<Vec<_>, _>>()?;
    session.status = "running".into();
    let run_started_ms = acp::now_ms();
    for candidate in &mut session.candidates {
        candidate.status = RaceCandidateStatus::Running;
        candidate.started_ms = Some(run_started_ms);
        candidate.finished_ms = None;
        candidate.elapsed_ms = Some(0.0);
        candidate.tool_calls = 0;
        candidate.activity = Some("Queued…".into());
        candidate.summary = format!("Running {} in isolated workspace…", candidate.label);
    }
    atomic_write_json(&meta_path, &session)?;

    let candidates = session.candidates.clone().into_iter().zip(candidate_dirs);
    for (index, (candidate, dir)) in candidates.enumerate() {
        let slug = slug.to_owned();
        let chat_id = format!("{race_id}-{}", candidate.candidate_id);
        let prompt = session.prompt.clone();
        let worker_race = race_dir.clone();
        let worker_settings = settings.clone();
        let worker = std::thread::Builder::new().spawn(move || {
            let outcome = std::panic::catch_unwind(|| {
                let _permit = RACE_TURN_LIMITER.acquire();
                let started_ms = acp::now_ms();
                let mut last_fp = workspace_fingerprint(&dir);
                if let Ok(mut active) = ACTIVE_RUNS.lock() {
                    if let Some(sess) = active.get_mut(&worker_race) {
                        let cand = &mut sess.candidates[index];
                        cand.started_ms = Some(started_ms);
                        cand.elapsed_ms = Some(0.0);
                        cand.activity = Some("Starting agent…".into());
                    }
                }
                let progress_race = worker_race.clone();
                let progress_dir = dir.clone();
                let (status, message, tool_calls) = acp::run_isolated_candidate_turn_with_progress(
                    acp::AcpTurnConfig {
                        turn_id: format!("{chat_id}-{}", acp::now_ms() as u64),
                        slug: slug.clone(),
                        chat_id,
                        harness: candidate.harness,
                        prompt,
                        selection: acp::AcpSelection {
                            model: candidate.model,
                            effort: candidate.effort,
                        },
                        transcript: None,
                        handoff_summary: None,
                        restart_session: false,
                        auto_approve,
                        settings: worker_settings,
                        settings_generation,
                        project_dir: dir.clone(),
                    },
                    CANDIDATE_TIMEOUT,
                    move |progress| {
                        let now = acp::now_ms();
                        let fp = workspace_fingerprint(&progress_dir);
                        let file_changed = fp != last_fp;
                        if file_changed {
                            last_fp = fp;
                        }
                        if let Ok(mut active) = ACTIVE_RUNS.lock() {
                            if let Some(sess) = active.get_mut(&progress_race) {
                                let cand = &mut sess.candidates[index];
                                cand.elapsed_ms = Some((now - started_ms).max(0.0));
                                cand.tool_calls = progress.tool_calls;
                                cand.activity = progress.activity;
                                if file_changed {
                                    cand.revision = cand.revision.saturating_add(1);
                                }
                            }
                        }
                    },
                );
                let finished_ms = acp::now_ms();
                let elapsed_ms = (finished_ms - started_ms).max(0.0);
                let report = audit_project_dir(&dir, &slug);
                (
                    status,
                    message,
                    tool_calls,
                    finished_ms,
                    elapsed_ms,
                    report.error_count,
                    report.warning_count,
                    report.diagnostics.into_iter().take(12).collect::<Vec<_>>(),
                )
            });
            let mut active = ACTIVE_RUNS.lock().unwrap_or_else(|err| err.into_inner());
            let Some(session) = active.get_mut(&worker_race) else {
                return;
            };
            match outcome {
                Ok((status, message, tool_calls, finished_ms, elapsed_ms, errors, warnings, diagnostics)) => {
                    let status = if status == acp::AcpTurnStatus::Completed {
                        RaceCandidateStatus::Completed
                    } else {
                        RaceCandidateStatus::Failed
                    };
                    let cand = &mut session.candidates[index];
                    cand.audit_errors = errors;
                    cand.audit_warnings = warnings;
                    cand.audit_diagnostics = diagnostics;
                    cand.tool_calls = tool_calls;
                    cand.finished_ms = Some(finished_ms);
                    cand.elapsed_ms = Some(elapsed_ms);
                    cand.activity = None;
                    cand.revision = cand.revision.saturating_add(1).max(1);
                    let message: String = message.chars().take(90).collect();
                    finish_candidate(
                        session,
                        index,
                        status,
                        format!("{message} · {errors}E / {warnings}W"),
                    );
                }
                Err(_) => {
                    let cand = &mut session.candidates[index];
                    cand.activity = None;
                    cand.finished_ms = Some(acp::now_ms());
                    if let Some(s) = cand.started_ms {
                        cand.elapsed_ms = Some((acp::now_ms() - s).max(0.0));
                    }
                    cand.revision = cand.revision.saturating_add(1).max(1);
                    finish_candidate(
                        session,
                        index,
                        RaceCandidateStatus::Failed,
                        "Candidate worker panicked".into(),
                    );
                }
            }
            let written = atomic_write_json(&worker_race.join("race.json"), session).is_ok();
            if written && session.status == "completed" {
                active.remove(&worker_race);
            }
        });
        if let Err(err) = worker {
            finish_candidate(
                &mut session,
                index,
                RaceCandidateStatus::Failed,
                format!("Start candidate worker: {err}"),
            );
        }
    }

    let written = session
        .candidates
        .iter()
        .all(|candidate| candidate.status == RaceCandidateStatus::Running)
        || atomic_write_json(&meta_path, &session).is_ok();
    if session.status == "running" || !written {
        active.insert(race_dir, session.clone());
    }
    Ok(session)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_proj(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lane-race-{tag}-{nanos}"));
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::create_dir_all(dir.join("_system")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"RaceDemo","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top:env(safe-area-inset-top)\">v1</body>",
        )
        .unwrap();
        dir
    }

    #[test]
    fn race_start_creates_isolated_workspaces_and_lists_back() {
        let dir = temp_proj("start");
        let session = start_race_in_dir(
            &dir,
            "race-demo",
            "Explore two spacing variants",
            &["opencode".into(), "claude".into()],
        )
        .unwrap();
        assert_eq!(session.candidates.len(), 2);
        for c in &session.candidates {
            let cdir = PathBuf::from(&c.workspace_dir);
            assert!(cdir.join("manifest.json").is_file());
            assert!(!cdir.join("_races").exists());
        }
        let listed = list_races_in_dir(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].race_id, session.race_id);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn race_promotion_preserves_candidates_and_copies_assets() {
        let dir = temp_proj("switch-winner");
        let mut session = start_race_in_dir(
            &dir,
            "race-demo",
            "Compare two designs",
            &["opencode".into(), "codex".into()],
        )
        .unwrap();
        session.status = "completed".into();
        for (index, candidate) in session.candidates.iter_mut().enumerate() {
            candidate.status = RaceCandidateStatus::Completed;
            candidate.audit_warnings = index as u32 + 1;
            candidate.summary = format!("Audit summary for {}", candidate.label);
            let assets = Path::new(&candidate.workspace_dir).join("assets/images");
            fs::create_dir_all(&assets).unwrap();
            fs::write(assets.join("cover.png"), candidate.candidate_id.as_bytes()).unwrap();
        }
        let metadata = dir.join("_races").join(&session.race_id).join("race.json");
        atomic_write_json(&metadata, &session).unwrap();
        let first = &session.candidates[0];
        let second = &session.candidates[1];
        let mut checkpoints = CheckpointStore::default();
        let mut promote = |candidate: &RaceCandidate| {
            promote_winner_in_dir(&dir, &session.race_id, &candidate.candidate_id, &mut checkpoints).unwrap()
        };

        let promoted = promote(first);
        assert_eq!(promoted.candidates[1].status, RaceCandidateStatus::Completed);
        assert_eq!(promoted.candidates[1].summary, second.summary);
        assert_eq!(promoted.candidates[1].audit_warnings, second.audit_warnings);
        assert_eq!(
            promoted.candidates[0].summary,
            "Active winner on workspace"
        );
        assert_eq!(
            fs::read_to_string(dir.join("assets/images/cover.png")).unwrap(),
            first.candidate_id
        );

        let switched = promote(second);
        assert_eq!(switched.candidates[0].status, RaceCandidateStatus::Completed);
        assert_eq!(switched.candidates[0].audit_warnings, first.audit_warnings);
        assert_eq!(switched.candidates[0].summary, first.summary);
        assert_eq!(switched.candidates[1].status, RaceCandidateStatus::Promoted);
        assert_eq!(
            fs::read_to_string(dir.join("assets/images/cover.png")).unwrap(),
            second.candidate_id
        );
        assert_eq!(
            promote(second).candidates[1].status,
            RaceCandidateStatus::Promoted
        );

        let mut legacy = switched;
        legacy.candidates[0].status = RaceCandidateStatus::Discarded;
        atomic_write_json(&metadata, &legacy).unwrap();
        assert_eq!(
            promote(first).candidates[0].status,
            RaceCandidateStatus::Promoted
        );
        let _ = fs::remove_dir_all(&dir);
    }

    fn assert_switch_winner_and_discard(
        dir: &Path,
        session: &RaceSession,
        metadata: &Path,
        checkpoints: &mut CheckpointStore,
    ) {
        let other = &session.candidates[1];
        checkpoints.restore(dir, false, None).unwrap().unwrap();
        fs::write(
            Path::new(&other.workspace_dir).join("assets/cover.png"),
            "sibling asset",
        ).unwrap();
        let switched = promote_winner_in_dir(dir, &session.race_id, &other.candidate_id, checkpoints).unwrap();
        assert_eq!(switched.candidates[1].status, RaceCandidateStatus::Promoted);
        assert!(discard_race_in_dir(dir, &session.race_id).unwrap());
        checkpoints.restore(dir, false, None).unwrap().unwrap();
        assert_eq!(fs::read_to_string(dir.join("assets/cover.png")).unwrap(), "original asset");
        checkpoints.restore(dir, true, None).unwrap().unwrap();
        assert_eq!(fs::read_to_string(dir.join("assets/cover.png")).unwrap(), "sibling asset");
        assert!(!metadata.exists());
    }

    #[test]
    fn race_promote_winner_can_undo_and_redo_project_and_race_metadata() {
        use crate::checkpoints::ProjectSnapshot;
        let dir = temp_proj("promote");
        fs::write(dir.join("_system/system.css"), "body { margin: 0; }").unwrap();
        fs::create_dir(dir.join("assets")).unwrap();
        fs::write(dir.join("assets/cover.png"), "original asset").unwrap();
        crate::record_project_op(&dir, crate::oplog::Kind::Manifest, "Saved before race");
        let mut session = start_race_in_dir(
            &dir,
            "race-demo",
            "Polish checkout CTA",
            &["opencode".into(), "codex".into()],
        )
        .unwrap();
        session.status = "completed".into();
        for candidate in &mut session.candidates {
            candidate.status = RaceCandidateStatus::Completed;
        }
        let metadata = dir.join("_races").join(&session.race_id).join("race.json");
        atomic_write_json(&metadata, &session).unwrap();
        let race_before = fs::read(&metadata).unwrap();

        let winner = &session.candidates[0];
        let dir_before = ProjectSnapshot::capture(&dir).unwrap();
        let workspace = Path::new(&winner.workspace_dir);
        let mut manifest = dir_before.manifest().unwrap();
        manifest.name = "Winner".into();
        fs::write(
            workspace.join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        fs::write(
            workspace.join("pages/home.html"),
            "<!doctype html><body>WINNER_V2</body>",
        )
        .unwrap();
        fs::write(workspace.join("pages/new.html"), "<h1>New</h1>").unwrap();
        fs::write(workspace.join("assets/cover.png"), "winner asset").unwrap();
        fs::write(workspace.join("assets/extra.png"), "new asset").unwrap();
        fs::write(workspace.join("_system/system.css"), "body { margin: 1em; }").unwrap();
        fs::write(workspace.join("_system/comments.json"), "[]").unwrap();
        fs::write(dir.join("_system/comments.json"), "[\"new comment\"]").unwrap();
        crate::record_project_op(&dir, crate::oplog::Kind::FrameHtml, "Saved during race");

        let mut checkpoints = CheckpointStore::default();
        let promoted = promote_winner_in_dir(&dir, &session.race_id, &winner.candidate_id, &mut checkpoints).unwrap();
        assert_eq!(promoted.status, "promoted");
        assert_eq!(
            promoted.winner_candidate_id.as_deref(),
            Some(winner.candidate_id.as_str())
        );
        assert_eq!(promoted.candidates[0].status, RaceCandidateStatus::Promoted);
        let race_after = fs::read(&metadata).unwrap();
        let log = crate::oplog::tail_ops(&dir, 10).unwrap();
        assert_eq!(log.iter().map(|op| op.summary.as_str()).collect::<Vec<_>>(),
            ["Saved before race", "Saved during race", "Promoted race candidate"]);

        let main_html = fs::read_to_string(dir.join("pages/home.html")).unwrap();
        assert!(main_html.contains("WINNER_V2"));
        assert_eq!(
            fs::read_to_string(dir.join("_system/comments.json")).unwrap(),
            "[\"new comment\"]"
        );

        let undo = checkpoints.restore(&dir, false, None).unwrap().unwrap();
        assert_eq!(undo.name, "RaceDemo");
        assert_eq!(
            fs::read_to_string(dir.join("_system/system.css")).unwrap(),
            "body { margin: 0; }"
        );
        assert_eq!(fs::read(&metadata).unwrap(), race_before);
        assert_eq!(ProjectSnapshot::capture(&dir).unwrap(), dir_before);
        assert!(!dir.join("pages/new.html").exists());
        assert_eq!(fs::read_to_string(dir.join("assets/cover.png")).unwrap(), "original asset");
        assert!(!dir.join("assets/extra.png").exists());
        assert!(workspace.join("pages/new.html").is_file());
        let other = &session.candidates[1];
        assert!(Path::new(&other.workspace_dir).join("pages/home.html").is_file());
        let redo = checkpoints.restore(&dir, true, None).unwrap().unwrap();
        assert_eq!(redo.name, "Winner");
        assert_eq!(
            fs::read_to_string(dir.join("pages/home.html")).unwrap(),
            main_html
        );
        assert_eq!(
            fs::read_to_string(dir.join("_system/system.css")).unwrap(),
            "body { margin: 1em; }"
        );
        assert_eq!(fs::read(&metadata).unwrap(), race_after);
        assert!(dir.join("pages/new.html").is_file());
        assert_eq!(fs::read_to_string(dir.join("assets/cover.png")).unwrap(), "winner asset");
        assert_eq!(fs::read_to_string(dir.join("assets/extra.png")).unwrap(), "new asset");

        assert_switch_winner_and_discard(&dir, &session, &metadata, &mut checkpoints);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn race_promotion_leaves_live_sibling_workers_registered() {
        let dir = temp_proj("live-sibling");
        let mut session = start_race_in_dir(&dir, "race-demo", "Compare designs", &["opencode".into(), "codex".into()]).unwrap();
        session.status = "running".into();
        session.candidates[0].status = RaceCandidateStatus::Completed;
        session.candidates[1].status = RaceCandidateStatus::Running;
        let worker_dir = dir.join("_races").join(&session.race_id);
        atomic_write_json(&worker_dir.join("race.json"), &session).unwrap();
        ACTIVE_RUNS.lock().unwrap().insert(worker_dir.clone(), session.clone());
        let result = promote_winner_in_dir(&dir, &session.race_id, &session.candidates[0].candidate_id, &mut CheckpointStore::default());
        let registered = ACTIVE_RUNS.lock().unwrap().remove(&worker_dir);
        let disk = read_race(&worker_dir.join("race.json")).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert!(result.is_err());
        assert!(registered.is_some());
        assert_eq!(disk.candidates[1].status, RaceCandidateStatus::Running);
    }

    #[test]
    fn race_recovers_interrupted_candidates_without_losing_completed_results() {
        let dir = temp_proj("interrupted");
        let mut session = start_race_in_dir(
            &dir,
            "race-demo",
            "Test recovery",
            &["opencode".into(), "codex".into()],
        )
        .unwrap();
        session.status = "running".into();
        for candidate in &mut session.candidates {
            candidate.status = RaceCandidateStatus::Running;
        }
        finish_candidate(
            &mut session,
            1,
            RaceCandidateStatus::Completed,
            "Finished".into(),
        );
        assert_eq!(session.status, "running");
        let metadata = dir.join("_races").join(&session.race_id).join("race.json");
        atomic_write_json(&metadata, &session).unwrap();
        let recovered = list_races_in_dir(&dir).pop().unwrap();
        assert_eq!(recovered.status, "completed");
        assert_eq!(recovered.candidates[0].status, RaceCandidateStatus::Failed);
        assert_eq!(
            recovered.candidates[1].status,
            RaceCandidateStatus::Completed
        );
        assert_eq!(read_race(&metadata).unwrap().status, "completed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn race_discard_removes_race_directory() {
        let dir = temp_proj("discard");
        let session = start_race_in_dir(
            &dir,
            "race-demo",
            "Test discard",
            &["opencode".into(), "pi".into()],
        )
        .unwrap();
        assert!(discard_race_in_dir(&dir, &session.race_id).unwrap());
        assert!(list_races_in_dir(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn race_turn_limiter_bounds_active_workers() {
        use std::sync::{atomic::AtomicUsize, Arc};

        let limiter = Arc::new(RaceTurnLimiter::new(2));
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let workers = (0..8)
            .map(|_| {
                let limiter = Arc::clone(&limiter);
                let active = Arc::clone(&active);
                let peak = Arc::clone(&peak);
                std::thread::spawn(move || {
                    let _permit = limiter.acquire();
                    let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(current, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(5));
                    active.fetch_sub(1, Ordering::SeqCst);
                })
            })
            .collect::<Vec<_>>();
        for worker in workers {
            worker.join().unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn race_clone_includes_references_and_promotion_diffs_identical_files() {
        let dir = temp_proj("cow-diff");
        fs::create_dir_all(dir.join("references")).unwrap();
        fs::write(dir.join("references/moodboard.png"), b"large-ref-bytes").unwrap();
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(dir.join("assets/unchanged.png"), b"same-asset-bytes").unwrap();

        let session = start_race_in_dir(
            &dir,
            "race-demo",
            "Check CoW clone and diffed promotion",
            &["opencode".into(), "claude".into()],
        )
        .unwrap();
        let cand_dir = PathBuf::from(&session.candidates[0].workspace_dir);
        assert!(cand_dir.join("assets/unchanged.png").is_file());
        // Contenders must be able to read attached project references via APFS CoW clone.
        assert!(cand_dir.join("references/moodboard.png").is_file());

        // Mutate one frame and add a new file under references/; leave assets/unchanged.png and moodboard.png untouched.
        fs::write(cand_dir.join("pages/home.html"), "<!doctype html><body>Updated</body>").unwrap();
        fs::write(cand_dir.join("references/new-ref.png"), b"added-ref").unwrap();

        let race_dir = dir.join("_races").join(&session.race_id);
        let promo_ctx = PromotionContext {
            proj_dir: &dir,
            winner_dir: &cand_dir,
            prev_winner_dir: None,
            sibling_dirs: vec![PathBuf::from(&session.candidates[1].workspace_dir)],
            baseline: read_baseline(&race_dir),
            target_frame_id: session.target_frame_id.as_deref(),
            target_file: session.target_file.as_deref(),
        };
        let mut changes = FileChanges::new();
        collect_candidate_promotion_changes(&promo_ctx, &mut changes).unwrap();
        assert!(changes.contains_key(Path::new("pages/home.html")));
        assert!(changes.contains_key(Path::new("references/new-ref.png")));
        assert!(!changes.contains_key(Path::new("assets/unchanged.png")));
        assert!(!changes.contains_key(Path::new("manifest.json")));
        assert!(!changes.contains_key(Path::new("references/moodboard.png")));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn race_target_viewport_overrides_candidate_manifest_dimensions() {
        let dir = temp_proj("web-viewport");
        let prompt = "clone this web\n\nTarget screen: Home [f1] (pages/home.html).\n\nTarget viewport: Desktop Web [web/desktop-1440] (1440x900). Design for desktop web.";
        let session = start_race_in_dir(
            &dir,
            "race-demo",
            prompt,
            &["opencode".into(), "claude".into()],
        )
        .unwrap();
        assert_eq!(session.target_width, Some(1440));
        assert_eq!(session.target_height, Some(900));
        assert_eq!(session.target_device.as_deref(), Some("web"));

        for cand in &session.candidates {
            let cand_manifest = crate::checkpoints::read_manifest_only(Path::new(&cand.workspace_dir)).unwrap();
            let frame = cand_manifest.frames.iter().find(|f| f.id == "f1").unwrap();
            assert_eq!(frame.device, crate::schema::DesignDevice::Web);
            assert_eq!(frame.profile, "desktop-1440");
            assert_eq!(frame.width, 1440);
            assert_eq!(frame.height, 900);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_race_persists_canvas_position_and_rejects_non_finite() {
        let dir = temp_proj("move-pos");
        let session = start_race_in_dir(
            &dir,
            "race-demo",
            "Position test",
            &["opencode".into(), "claude".into()],
        )
        .unwrap();
        assert_eq!(session.canvas_x, None);
        assert_eq!(session.canvas_y, None);

        let moved = move_race_in_dir(&dir, &session.race_id, 2400.6, -120.4).unwrap();
        assert_eq!(moved.canvas_x, Some(2401.0));
        assert_eq!(moved.canvas_y, Some(-120.0));

        let listed = list_races_in_dir(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].canvas_x, Some(2401.0));
        assert_eq!(listed[0].canvas_y, Some(-120.0));

        assert!(move_race_in_dir(&dir, &session.race_id, f64::NAN, 0.0).is_err());
        assert!(move_race_in_dir(&dir, &session.race_id, 0.0, f64::INFINITY).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn race_tracks_target_screen_strips_model_prefix_and_reveals_blind_mode_on_promote() {
        let dir = temp_proj("blind-target");
        let prompt = "Redesign hero\n\nTarget screen: Home [f1] (pages/home.html). Make changes to this screen.";
        let session = start_race_slots_in_dir(
            &dir,
            "race-demo",
            prompt,
            &[
                RaceSlotInput {
                    harness: "grok".into(),
                    model: Some("grok/grok-4".into()),
                    effort: Some("high".into()),
                },
                RaceSlotInput {
                    harness: "claude".into(),
                    model: Some("claude/sonnet-4".into()),
                    effort: None,
                },
            ],
        )
        .unwrap();
        assert_eq!(session.target_frame_id.as_deref(), Some("f1"));
        assert_eq!(session.target_file.as_deref(), Some("pages/home.html"));
        assert_eq!(session.target_page_id.as_deref(), Some("p1"));
        assert_eq!(session.candidates[0].label, "Grok Build · grok-4 · high");
        assert_eq!(session.candidates[1].label, "Claude Code · sonnet-4");
        assert!(!session.blind_mode);

        let blinded = set_blind_mode_in_dir(&dir, &session.race_id, true, false).unwrap();
        assert!(blinded.blind_mode);
        assert!(!blinded.blind_revealed);

        let mut checkpoints = CheckpointStore::default();
        let promoted = promote_winner_in_dir(
            &dir,
            &session.race_id,
            &session.candidates[0].candidate_id,
            &mut checkpoints,
        )
        .unwrap();
        assert!(promoted.blind_mode);
        assert!(promoted.blind_revealed);

        let card_path = export_race_card_in_dir(&dir, "race-demo", &session.race_id, "dark", None).unwrap();
        let card_bytes = fs::read(&card_path).unwrap();
        assert!(card_bytes.starts_with(&[0x89, b'P', b'N', b'G']));
        let card_html = fs::read_to_string(
            dir.join("_races").join(&session.race_id).join("_card/card-dark.html"),
        )
        .unwrap();
        assert!(card_html.contains("Grok 4"));
        assert!(card_html.contains(r#"<span class="cand-effort">High</span>"#));
        assert!(!card_html.contains("Grok Build · high"));
        assert!(card_html.contains("Sonnet 4"));
        assert!(card_html.contains("Winner"));
        assert!(card_html.contains("Blind revealed"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn compact_card_labels_strip_vendor_prefixes_and_separate_effort() {
        assert_eq!(compact_card_model_name("Claude Opus 5.5", "claude", "Claude Code"), "Opus 5.5");
        assert_eq!(compact_card_model_name("Gemini 4 Neon", "antigravity", "Pro"), "4 Neon");
        assert_eq!(compact_card_model_name("Grok Build Default", "grok", "Grok Build"), "Default");
        assert_eq!(compact_card_model_name("Default (recommended)", "claude", "Claude Code"), "Default");
        assert_eq!(compact_card_model_name("anthropic/claude-opus-4-6", "claude", "Claude Code"), "Opus 4.6");
        assert_eq!(compact_card_model_name("google/gemini-3.1-pro-preview", "antigravity", "Pro"), "3.1 Pro");
        assert_eq!(compact_card_model_name("OpenCode / Big Pickle", "opencode", "OpenCode"), "Big Pickle");
        assert_eq!(compact_card_model_name("codex-business/gpt-6.2-sol", "codex-business-pool", "Codex"), "GPT-6.2 Sol");
        assert_eq!(compact_card_effort(Some("medium")).as_deref(), Some("Medium"));
        assert_eq!(compact_card_effort(Some("xhigh")).as_deref(), Some("Max"));
        assert_eq!(compact_card_effort(Some("Thinking: off")).as_deref(), Some("Off"));
        assert_eq!(compact_card_effort(Some("default")), None);
        assert_eq!(compact_card_effort(None), None);
    }

    fn run_post_race_switch_scenario(slug: &str, legacy_without_baseline: bool) {
        let dir = temp_proj(slug);
        fs::write(dir.join("_system/tokens.css"), ":root { --font-sans: system-ui; }\n").unwrap();
        fs::write(dir.join("design.md"), "# Initial 1-screen design\n").unwrap();

        let prompt = "clone this\n\nTarget screen: Home [f1] (pages/home.html). Make changes to this screen.";
        let mut session = start_race_in_dir(
            &dir,
            slug,
            prompt,
            &["opencode".into(), "claude".into()],
        )
        .unwrap();
        session.status = "completed".into();
        for cand in &mut session.candidates {
            cand.status = RaceCandidateStatus::Completed;
        }
        let race_dir = dir.join("_races").join(&session.race_id);
        atomic_write_json(&race_dir.join("race.json"), &session).unwrap();
        if legacy_without_baseline {
            let _ = fs::remove_file(race_dir.join(BASELINE_FILE));
        }

        // Candidate 0 (Hydrogen) only edits pages/home.html.
        let hydrogen = &session.candidates[0];
        let hydrogen_dir = PathBuf::from(&hydrogen.workspace_dir);
        fs::write(hydrogen_dir.join("pages/home.html"), "<!doctype html><body>HYDROGEN</body>").unwrap();

        // Candidate 1 (Neon) edits pages/home.html AND _system/tokens.css.
        let neon = &session.candidates[1];
        let neon_dir = PathBuf::from(&neon.workspace_dir);
        fs::write(neon_dir.join("pages/home.html"), "<!doctype html><body>NEON</body>").unwrap();
        fs::write(neon_dir.join("_system/tokens.css"), ":root { --font-sans: Inter; }\n").unwrap();

        let mut checkpoints = CheckpointStore::default();
        promote_winner_in_dir(&dir, &session.race_id, &neon.candidate_id, &mut checkpoints).unwrap();
        assert_eq!(fs::read_to_string(dir.join("pages/home.html")).unwrap(), "<!doctype html><body>NEON</body>");
        assert_eq!(fs::read_to_string(dir.join("_system/tokens.css")).unwrap(), ":root { --font-sans: Inter; }\n");

        // User adds 2 new screens after the race, renames/moves f1, and updates design.md.
        let mut live_manifest = crate::checkpoints::read_manifest_only(&dir).unwrap();
        live_manifest.frames[0].title = "Gmail Plugin".into();
        live_manifest.frames[0].x = 120;
        let mut second_frame = live_manifest.frames[0].clone();
        second_frame.id = "screen-2".into();
        second_frame.title = "Google Publisher".into();
        second_frame.file = "pages/screen-2.html".into();
        second_frame.x = 560;
        let mut third_frame = live_manifest.frames[0].clone();
        third_frame.id = "screen-3".into();
        third_frame.title = "Google Calendar".into();
        third_frame.file = "pages/screen-3.html".into();
        third_frame.x = 1000;
        live_manifest.frames.push(second_frame);
        live_manifest.frames.push(third_frame);
        fs::write(dir.join("pages/screen-2.html"), "<!doctype html><body>PUBLISHER</body>").unwrap();
        fs::write(dir.join("pages/screen-3.html"), "<!doctype html><body>CALENDAR</body>").unwrap();
        fs::write(dir.join("manifest.json"), serde_json::to_string_pretty(&live_manifest).unwrap()).unwrap();
        fs::write(dir.join("design.md"), "# Updated 3-screen design\n").unwrap();

        // Now switch from Neon -> Hydrogen: must preserve screen-2/screen-3, live title/x, and design.md!
        promote_winner_in_dir(&dir, &session.race_id, &hydrogen.candidate_id, &mut checkpoints).unwrap();
        let after_switch = crate::checkpoints::read_manifest_only(&dir).unwrap();
        let frame_ids: Vec<&str> = after_switch.frames.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(frame_ids, vec!["f1", "screen-2", "screen-3"]);
        assert_eq!(after_switch.frames[0].title, "Gmail Plugin");
        assert_eq!(after_switch.frames[0].x, 120);
        assert_eq!(fs::read_to_string(dir.join("pages/home.html")).unwrap(), "<!doctype html><body>HYDROGEN</body>");
        assert_eq!(fs::read_to_string(dir.join("design.md")).unwrap(), "# Updated 3-screen design\n");
        assert_eq!(fs::read_to_string(dir.join("_system/tokens.css")).unwrap(), ":root { --font-sans: system-ui; }\n");

        // User edits tokens.css manually, then switches back to Neon & back to Hydrogen -> manual edit survives when untouched!
        if !legacy_without_baseline {
            fs::write(dir.join("_system/tokens.css"), ":root { --font-sans: Custom; }\n").unwrap();
            promote_winner_in_dir(&dir, &session.race_id, &neon.candidate_id, &mut checkpoints).unwrap();
            assert_eq!(fs::read_to_string(dir.join("_system/tokens.css")).unwrap(), ":root { --font-sans: Inter; }\n");
            fs::write(dir.join("_system/tokens.css"), ":root { --font-sans: UserPostSwitch; }\n").unwrap();
            promote_winner_in_dir(&dir, &session.race_id, &hydrogen.candidate_id, &mut checkpoints).unwrap();
            assert_eq!(
                fs::read_to_string(dir.join("_system/tokens.css")).unwrap(),
                ":root { --font-sans: UserPostSwitch; }\n"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn switching_race_winner_preserves_post_race_frames_and_newer_project_files() {
        run_post_race_switch_scenario("post-race-switch-baseline", false);
        run_post_race_switch_scenario("post-race-switch-legacy", true);
    }

    #[test]
    fn promoting_viewport_override_race_updates_target_frame_without_dropping_newer_frames() {
        let dir = temp_proj("viewport-post-frames");
        let prompt = "Redesign desktop\n\nTarget screen: Home [f1] (pages/home.html).\n\nTarget viewport: Desktop Web [web/desktop-1440] (1440x900).";
        let mut session = start_race_in_dir(&dir, "vp-demo", prompt, &["opencode".into(), "claude".into()]).unwrap();
        session.status = "completed".into();
        for cand in &mut session.candidates {
            cand.status = RaceCandidateStatus::Completed;
        }
        atomic_write_json(&dir.join("_races").join(&session.race_id).join("race.json"), &session).unwrap();

        // Add a second frame to the main project after starting the race, and move f1 on the canvas.
        let mut live = crate::checkpoints::read_manifest_only(&dir).unwrap();
        live.frames[0].x = 240;
        let mut extra = live.frames[0].clone();
        extra.id = "screen-2".into();
        extra.title = "Extra".into();
        extra.file = "pages/extra.html".into();
        extra.x = 700;
        live.frames.push(extra);
        fs::write(dir.join("pages/extra.html"), "<!doctype html><body>EXTRA</body>").unwrap();
        fs::write(dir.join("manifest.json"), serde_json::to_string_pretty(&live).unwrap()).unwrap();

        let winner = &session.candidates[0];
        fs::write(Path::new(&winner.workspace_dir).join("pages/home.html"), "<!doctype html><body>DESKTOP</body>").unwrap();

        let mut checkpoints = CheckpointStore::default();
        promote_winner_in_dir(&dir, &session.race_id, &winner.candidate_id, &mut checkpoints).unwrap();
        let after = crate::checkpoints::read_manifest_only(&dir).unwrap();
        assert_eq!(after.frames.len(), 2);
        assert_eq!(after.frames[0].id, "f1");
        assert_eq!(after.frames[0].width, 1440);
        assert_eq!(after.frames[0].height, 900);
        assert_eq!(after.frames[0].x, 240);
        assert_eq!(after.frames[1].id, "screen-2");

        let _ = fs::remove_dir_all(&dir);
    }
}
