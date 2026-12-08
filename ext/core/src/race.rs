
use crate::acp;
use crate::audit::{audit_project_dir, AuditDiagnostic};
use crate::checkpoints::{safe_path, CheckpointStore, FileChanges};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::Duration;

const CANDIDATE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_IN_FLIGHT_RACE_TURNS: usize = 4;
static ACTIVE_RUNS: LazyLock<Mutex<HashMap<PathBuf, RaceSession>>> = LazyLock::new(Mutex::default);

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
    pub candidates: Vec<RaceCandidate>,
}

#[derive(Serialize, Deserialize)]
struct RaceMetadata {
    #[serde(flatten)]
    session: RaceSession,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    winner_audit_summary: Option<String>,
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

fn copy_dir_filtered_inner(src: &Path, dst: &Path, is_root: bool) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    let entries = fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "_races"
            || name_str.starts_with('.')
            || (is_root && name_str == "references")
        {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if from.is_dir() {
            copy_dir_filtered_inner(&from, &to, false)?;
        } else if from.is_file() {
            clone_or_copy_file(&from, &to)?;
        }
    }
    Ok(())
}

fn copy_dir_filtered(src: &Path, dst: &Path) -> Result<(), String> {
    copy_dir_filtered_inner(src, dst, true)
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
        } else if let Ok(mut session) = read_race(&meta) {
            if settle_interrupted(&mut session) {
                let _ = atomic_write_json(&meta, &session);
            }
            sessions.push(session);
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

    let mut candidates = Vec::with_capacity(slots.len());
    for (idx, (slot, harness)) in slots.iter().zip(harnesses).enumerate() {
        let base_label = harness.label;
        let clean_model = slot
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let clean_effort = slot
            .effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
            .map(str::to_string);
        let label = match (&clean_model, &clean_effort) {
            (Some(m), Some(e)) => format!("{base_label} · {m} · {e}"),
            (Some(m), None) => format!("{base_label} · {m}"),
            (None, Some(e)) => format!("{base_label} · {e}"),
            (None, None) => base_label.to_string(),
        };
        let cand_id = format!("cand-{}-{}", idx + 1, slot.harness);
        let cand_dir = race_dir.join(&cand_id);
        copy_dir_filtered(proj_dir, &cand_dir)?;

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
        candidates,
    };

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

fn collect_promotion_files(
    src: &Path,
    proj_dir: &Path,
    relative: &Path,
    changes: &mut FileChanges,
) -> Result<(), String> {
    let dir = src.join(relative);
    for entry in fs::read_dir(&dir).map_err(|err| format!("Read {}: {err}", dir.display()))? {
        let entry = entry.map_err(|err| err.to_string())?;
        let name = entry.file_name();
        if name == "_races" || name.to_string_lossy().starts_with('.') {
            continue;
        }
        let relative = relative.join(name);
        if relative == Path::new("_system/comments.json")
            || relative == Path::new("canvas-references.json")
            || relative == Path::new("_system").join(crate::oplog::FILE_NAME)
        {
            continue;
        }
        let kind = entry.file_type().map_err(|err| err.to_string())?;
        if kind.is_dir() {
            collect_promotion_files(src, proj_dir, &relative, changes)?;
        } else if kind.is_file() {
            let path = entry.path();
            if files_identical(&path, &proj_dir.join(&relative))? {
                continue;
            }
            let bytes = fs::read(&path).map_err(|err| format!("Read {}: {err}", path.display()))?;
            changes.insert(relative, Some(bytes));
        }
    }
    Ok(())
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
    let mut changes = FileChanges::new();
    collect_promotion_files(&winner_dir, proj_dir, Path::new(""), &mut changes)?;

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
    for candidate in &mut session.candidates {
        candidate.status = RaceCandidateStatus::Running;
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
                let (status, message) = acp::run_isolated_candidate_turn(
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
                );
                let report = audit_project_dir(&dir, &slug);
                (
                    status,
                    message,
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
                Ok((status, message, errors, warnings, diagnostics)) => {
                    let status = if status == acp::AcpTurnStatus::Completed {
                        RaceCandidateStatus::Completed
                    } else {
                        RaceCandidateStatus::Failed
                    };
                    session.candidates[index].audit_errors = errors;
                    session.candidates[index].audit_warnings = warnings;
                    session.candidates[index].audit_diagnostics = diagnostics;
                    let message: String = message.chars().take(90).collect();
                    finish_candidate(
                        session,
                        index,
                        status,
                        format!("{message} · {errors}E / {warnings}W"),
                    );
                }
                Err(_) => finish_candidate(
                    session,
                    index,
                    RaceCandidateStatus::Failed,
                    "Candidate worker panicked".into(),
                ),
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
    fn race_clone_skips_references_and_promotion_diffs_identical_files() {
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
        assert!(!cand_dir.join("references").exists());

        // Mutate one frame and add a new file under references/; leave assets/unchanged.png untouched.
        fs::write(cand_dir.join("pages/home.html"), "<!doctype html><body>Updated</body>").unwrap();
        fs::create_dir_all(cand_dir.join("references")).unwrap();
        fs::write(cand_dir.join("references/moodboard.png"), b"large-ref-bytes").unwrap();
        fs::write(cand_dir.join("references/new-ref.png"), b"added-ref").unwrap();

        let mut changes = FileChanges::new();
        collect_promotion_files(&cand_dir, &dir, Path::new(""), &mut changes).unwrap();
        assert!(changes.contains_key(Path::new("pages/home.html")));
        assert!(changes.contains_key(Path::new("references/new-ref.png")));
        assert!(!changes.contains_key(Path::new("assets/unchanged.png")));
        assert!(!changes.contains_key(Path::new("manifest.json")));
        assert!(!changes.contains_key(Path::new("references/moodboard.png")));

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
}
