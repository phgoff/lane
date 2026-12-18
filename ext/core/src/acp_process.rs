use crate::acp::{
    build_turn_prompt, is_placeholder_request, normalize_reasoning_effort, now_ms, redact_secrets,
    run_acp_protocol_with_session, snapshot_prompt_state, write_turn_journal, AcpEventKind,
    AcpProtocolContext, AcpSession, AcpTurnConfig, AcpTurnEvent, AcpTurnStatus,
    PermissionDecision, TurnEvent, TurnJournalRecord, TurnPromptInput, TurnPromptState,
    SETTINGS_GENERATION,
};
use crate::acp_catalog::{
    configured_model_for, harness_path, is_codex_harness, protocol_for_harness, resolve_harness,
    strip_prefix_ignoring_case, HarnessProtocol,
};
use crate::acp_wire::{Id, Prompt, Request as WireRequest};
use crate::claude_cli::{
    claude_runtime_args, run_claude_protocol_with_session, ClaudeSession,
};
use crate::codex_app_server::{run_codex_protocol_with_session, CodexSession};
use crate::paths::{
    augmented_path_env, expand_home, resolve_binary_in_paths, user_home, CustomAcpHarness,
    LaneSettings,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

/// Single-response waiter shared by permission approvals and interactive form questions.
pub(crate) struct OneShotWaiter<T> {
    slot: Mutex<Option<T>>,
    ready: Condvar,
}

impl<T> Default for OneShotWaiter<T> {
    fn default() -> Self {
        Self { slot: Mutex::new(None), ready: Condvar::new() }
    }
}

impl<T> OneShotWaiter<T> {
    pub(crate) fn set(&self, value: T, already_msg: &str) -> Result<(), String> {
        let mut slot = self.slot.lock().map_err(|_| "Waiter lock poisoned".to_string())?;
        if slot.is_some() {
            return Err(already_msg.into());
        }
        *slot = Some(value);
        self.ready.notify_all();
        Ok(())
    }

    pub(crate) fn wake(&self) {
        if let Ok(_slot) = self.slot.lock() {
            self.ready.notify_all();
        }
    }

    pub(crate) fn wait<R>(
        &self,
        cancelled: &AtomicBool,
        timeout: Option<Duration>,
        map: impl FnOnce(Option<&T>) -> R,
    ) -> Result<R, &'static str> {
        let pending = |slot: &mut Option<T>| slot.is_none() && !cancelled.load(Ordering::Acquire);
        let guard = self.slot.lock().map_err(|_| "Waiter lock poisoned")?;
        let guard = match timeout {
            Some(dur) => self.ready.wait_timeout_while(guard, dur, pending).map(|(g, _)| g).map_err(|_| "Waiter lock poisoned")?,
            None => self.ready.wait_while(guard, pending).map_err(|_| "Waiter lock poisoned")?,
        };
        // Keep the value in the slot until cleanup so concurrent duplicate replies still see it.
        Ok(map(guard.as_ref()))
    }
}

pub type PermissionWaiter = Arc<OneShotWaiter<PermissionDecision>>;

pub(crate) fn with_turn<R>(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, f: impl FnOnce(&mut TurnRuntime) -> R) -> Option<R> {
    turns.lock().ok()?.get_mut(turn_id).map(f)
}

pub(crate) fn record_error(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, msg: String) {
    with_turn(turns, turn_id, |rt| rt.emit(turn_id, TurnEvent::Error(msg)));
}

pub(crate) fn normalize_prefixed_model(model: &str, prefix: &str) -> String {
    let mut bare = model.trim();
    while let Some(rest) = strip_prefix_ignoring_case(bare, prefix) { bare = rest; }
    format!("{prefix}{bare}")
}

pub(crate) fn strip_ansi_codes(input: &str) -> String {
    static ANSI_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|.)").unwrap()
    });
    ANSI_RE.replace_all(input, "").into_owned()
}

pub(crate) fn is_tracing_diagnostic_line(line: &str) -> bool {
    static TRACING_TS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\b").unwrap()
    });
    let t = line.trim();
    TRACING_TS.is_match(t)
        || ["codex_models_manager::", "codex_core::session::session: failed to load skill", "rmcp::transport::worker:"]
            .iter().any(|n| t.contains(n))
}

const READ_ONLY_TOOLS: &[&str] = &[
    "list_projects", "get_context", "get_design_spec", "get_design_tokens",
    "get_design_screenshot", "compile_asset_prompt", "extract_reference_palette",
];

const READ_ONLY_FS_TOOLS: &[&str] = &[
    "read_file", "read", "view_file", "view_file_outline", "view_code_item",
    "list_dir", "list_files", "find_by_name", "grep_search", "grep", "glob",
    "search_files", "ls", "cat",
];

fn bare_mcp_tool_name<'a>(tool_name: &'a str, known: &[&'static str]) -> &'a str {
    let t = tool_name.trim();
    if known.contains(&t) { return t; }
    for delim in ["__", ":", "/", "."] {
        if let Some((_, rest)) = t.rsplit_once(delim) {
            if !rest.is_empty() { return rest; }
        }
    }
    known.iter().copied().find(|&k| t.strip_suffix(k).is_some_and(|p| p.ends_with('_') && p.len() > 1)).unwrap_or(t)
}

fn is_read_only_tool(tool_name: &str) -> bool {
    let trimmed = tool_name.trim();
    if READ_ONLY_TOOLS.contains(&bare_mcp_tool_name(trimmed, READ_ONLY_TOOLS)) {
        return true;
    }
    let head = trimmed
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    READ_ONLY_FS_TOOLS.contains(&bare_mcp_tool_name(&head, READ_ONLY_FS_TOOLS))
}

fn has_parent_traversal(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn is_too_broad_external_root(path: &Path, home: &Path) -> bool {
    if path == Path::new("/") || path == home {
        return true;
    }
    let lower = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    let trimmed = lower.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/users" || trimmed == "/home" {
        return true;
    }
    for prefix in ["/users/", "/home/"] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            // Require at least one subdirectory under /Users/<name> or /home/<name>.
            if !rest.contains('/') {
                return true;
            }
        }
    }
    false
}

fn push_allowed_root(out: &mut Vec<PathBuf>, candidate: PathBuf, home: &Path) {
    if has_parent_traversal(&candidate) || is_too_broad_external_root(&candidate, home) {
        return;
    }
    if !out.iter().any(|p| p == &candidate) {
        out.push(candidate.clone());
    }
    if let Ok(canon) = fs::canonicalize(&candidate) {
        if !is_too_broad_external_root(&canon, home) && !out.iter().any(|p| p == &canon) {
            out.push(canon);
        }
    }
}

fn clean_path_token(raw: &str) -> &str {
    raw.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';')
    })
    .trim_end_matches(['.', ':'])
}

fn looks_like_external_path(tok: &str) -> bool {
    if tok.starts_with("~/") || tok.starts_with("~\\") {
        return true;
    }
    if tok.starts_with('/') && !tok.starts_with("//") {
        let lower = tok.to_ascii_lowercase();
        return ["/users/", "/home/", "/volumes/", "/opt/", "/tmp/", "/var/", "/private/"]
            .iter()
            .any(|prefix| lower.starts_with(prefix));
    }
    let bytes = tok.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

pub(crate) fn extract_prompt_external_paths(text: &str, home: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for raw_tok in text.split_whitespace() {
        let cleaned = clean_path_token(raw_tok);
        let candidate_str = cleaned.strip_prefix("file://").unwrap_or(cleaned);
        if !looks_like_external_path(candidate_str) {
            continue;
        }
        let expanded = expand_home(candidate_str, home);
        if has_parent_traversal(&expanded) {
            continue;
        }
        let is_file = expanded.is_file()
            || (expanded.extension().is_some() && !expanded.is_dir());
        push_allowed_root(&mut out, expanded.clone(), home);
        if is_file {
            if let Some(parent) = expanded.parent() {
                push_allowed_root(&mut out, parent.to_path_buf(), home);
            }
        }
    }
    out
}

pub(crate) fn collect_allowed_read_roots(
    work_dir: &Path,
    user_prompt: &str,
    transcript: Option<&str>,
) -> Vec<PathBuf> {
    let home = user_home();
    let mut roots = Vec::new();
    if let Ok(raw) = fs::read(work_dir.join("manifest.json")) {
        if let Ok(manifest) = serde_json::from_slice::<crate::schema::DesignProject>(&raw) {
            if let Some(repo) = manifest.linked_repo.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                push_allowed_root(&mut roots, expand_home(repo, &home), &home);
            }
        }
    }
    for path in extract_prompt_external_paths(user_prompt, &home) {
        push_allowed_root(&mut roots, path, &home);
    }
    if let Some(history) = transcript {
        for path in extract_prompt_external_paths(history, &home) {
            push_allowed_root(&mut roots, path, &home);
        }
    }
    roots
}

fn is_under_allowed_read_root(raw_path: &str, allowed_read_roots: &[PathBuf]) -> bool {
    if allowed_read_roots.is_empty() {
        return false;
    }
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let expanded = expand_home(trimmed, &user_home());
    if has_parent_traversal(&expanded) {
        return false;
    }
    if allowed_read_roots.iter().any(|root| expanded.starts_with(root)) {
        return true;
    }
    fs::canonicalize(&expanded)
        .ok()
        .is_some_and(|canon| allowed_read_roots.iter().any(|root| canon.starts_with(root)))
}

fn is_protected_home_scan(tool_name: &str) -> bool {
    let lower = tool_name.to_ascii_lowercase();
    if !["find ", "rg ", "grep ", "ls ", "fd ", "mdfind "].iter().any(|c| lower.contains(c)) {
        return false;
    }
    const TCC: &[&str] = &["/desktop", "/documents", "/pictures", "/music"];
    const PROTECTED: &[&str] = &[
        " ~", "~/", "$home", "${home}", "/desktop", "/documents", "/pictures", "/music",
        "/movies", "/downloads", "/library/cloudstorage", "/library/mobile documents", "photos library",
    ];
    if PROTECTED.iter().any(|t| lower.contains(t)) {
        return !(lower.contains("~/lane") && !TCC.iter().any(|f| lower.contains(f)));
    }
    lower.find("/users/").is_some_and(|idx| {
        let seg = lower[idx + "/users/".len()..].split(|c: char| c.is_whitespace() || c == '"' || c == '\'').next().unwrap_or("");
        seg.trim_end_matches('/').matches('/').count() == 0
    })
}

fn is_protected_home_scan_with_roots(tool_name: &str, allowed_read_roots: &[PathBuf]) -> bool {
    if !is_protected_home_scan(tool_name) {
        return false;
    }
    if allowed_read_roots.is_empty() {
        return true;
    }
    let lower = tool_name.to_ascii_lowercase();
    if lower.contains("$home") || lower.contains("${home}") || lower.split_whitespace().any(|t| t == "~" || t == "~/") {
        return true;
    }
    let home = user_home();
    let referenced = extract_prompt_external_paths(tool_name, &home);
    referenced.is_empty()
        || !referenced
            .iter()
            .all(|p| allowed_read_roots.iter().any(|root| p.starts_with(root)))
}

fn is_absolute_or_unsafe_rel(rel: &str) -> bool {
    let bytes = rel.as_bytes();
    let has_windows_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    rel.contains("..")
        || rel.starts_with('/')
        || rel.starts_with('\\')
        || has_windows_drive
        || Path::new(rel).is_absolute()
}

pub fn evaluate_permission_with_roots(
    tool_name: &str,
    target_rel_path: Option<&str>,
    auto_approve: bool,
    allowed_read_roots: &[PathBuf],
) -> Option<PermissionDecision> {
    if is_protected_home_scan_with_roots(tool_name, allowed_read_roots) {
        return Some(PermissionDecision::Deny);
    }
    if let Some(target) = target_rel_path {
        if is_absolute_or_unsafe_rel(target) {
            if is_read_only_tool(tool_name) && is_under_allowed_read_root(target, allowed_read_roots) {
                return Some(PermissionDecision::AllowOnce);
            }
            return Some(PermissionDecision::Deny);
        }
    }
    if READ_ONLY_TOOLS.contains(&bare_mcp_tool_name(tool_name, READ_ONLY_TOOLS)) {
        return Some(PermissionDecision::AllowOnce);
    }
    auto_approve.then_some(PermissionDecision::AllowOnce)
}

pub fn evaluate_permission(tool_name: &str, target_rel_path: Option<&str>, auto_approve: bool) -> Option<PermissionDecision> {
    evaluate_permission_with_roots(tool_name, target_rel_path, auto_approve, &[])
}

#[derive(Clone)]
pub(crate) struct AcpStdin(Arc<Mutex<ChildStdin>>);

impl AcpStdin {
    fn new(stdin: ChildStdin) -> Self { Self(Arc::new(Mutex::new(stdin))) }
}

impl Write for AcpStdin {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().map_err(|_| io::Error::other("ACP stdin lock poisoned"))?.write(bytes)
    }
    fn write_all(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.0.lock().map_err(|_| io::Error::other("ACP stdin lock poisoned"))?.write_all(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.lock().map_err(|_| io::Error::other("ACP stdin lock poisoned"))?.flush()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SteeringProtocol {
    None,
    OpenCodeRpc,
    PromptSupersede,
    CodexTurnSteer,
    ClaudeStreamUser,
}

impl SteeringProtocol {
    pub(crate) fn for_agent(name: &str) -> Self {
        let lower = name.to_ascii_lowercase();
        if lower == "opencode" { Self::OpenCodeRpc }
        else if lower.contains("antigravity") { Self::PromptSupersede }
        else { Self::None }
    }
}

#[derive(Clone)]
pub(crate) struct SteeringChannel {
    session_id: String,
    expected_turn_id: Option<String>,
    stdin: AcpStdin,
    protocol: SteeringProtocol,
    in_flight_prompts: Arc<Mutex<VecDeque<u32>>>,
}

impl SteeringChannel {
    pub(crate) fn new(session_id: String, stdin: AcpStdin, protocol: SteeringProtocol, in_flight_prompts: Arc<Mutex<VecDeque<u32>>>) -> Self {
        Self { session_id, expected_turn_id: None, stdin, protocol, in_flight_prompts }
    }

    pub(crate) fn with_expected_turn(mut self, turn_id: String) -> Self {
        self.expected_turn_id = Some(turn_id);
        self
    }
}

fn write_steer_json_line(stdin: &mut AcpStdin, payload: &Value) -> bool {
    let Ok(mut bytes) = serde_json::to_vec(payload) else {
        return false;
    };
    bytes.push(b'\n');
    stdin.write_all(&bytes).and_then(|_| stdin.flush()).is_ok()
}

pub fn steer_turn(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, message_id: u32, prompt: String) -> bool {
    let Some(mut ch) = turns.lock().ok().and_then(|turns| {
        turns.get(turn_id)
            .filter(|t| t.visible_status() == AcpTurnStatus::Running && !t.cancelled.load(Ordering::Acquire))
            .and_then(|t| t.steering.clone())
    }) else { return false };
    match ch.protocol {
        SteeringProtocol::OpenCodeRpc => {
            WireRequest::Steer(Prompt::new(&ch.session_id, &prompt))
                .send(&mut ch.stdin, format!("steer-{message_id}"))
                .is_ok()
        }
        SteeringProtocol::PromptSupersede => {
            if let Ok(mut pending) = ch.in_flight_prompts.lock() { pending.push_back(message_id); }
            if WireRequest::Prompt(Prompt::new(&ch.session_id, &prompt))
                .send(&mut ch.stdin, format!("steer-{message_id}"))
                .is_err()
            {
                if let Ok(mut pending) = ch.in_flight_prompts.lock() { pending.retain(|id| *id != message_id); }
                return false;
            }
            with_turn(turns, turn_id, |rt| rt.emit(turn_id, TurnEvent::SteerOutcome { message_id, injected: true }));
            true
        }
        SteeringProtocol::CodexTurnSteer => {
            let Some(expected_turn_id) = ch.expected_turn_id.as_deref() else {
                return false;
            };
            let frame = json!({
                "jsonrpc": "2.0",
                "id": format!("steer-{message_id}"),
                "method": "turn/steer",
                "params": {
                    "threadId": ch.session_id,
                    "expectedTurnId": expected_turn_id,
                    "input": [{ "type": "text", "text": prompt }]
                }
            });
            write_steer_json_line(&mut ch.stdin, &frame)
        }
        SteeringProtocol::ClaudeStreamUser => {
            let frame = json!({
                "type": "user",
                "message": { "role": "user", "content": prompt },
                "parent_tool_use_id": null,
                "priority": "now",
                "session_id": ch.session_id
            });
            if !write_steer_json_line(&mut ch.stdin, &frame) {
                return false;
            }
            with_turn(turns, turn_id, |rt| rt.emit(turn_id, TurnEvent::SteerOutcome { message_id, injected: true }));
            true
        }
        SteeringProtocol::None => false,
    }
}

pub struct TurnRuntime {
    pub slug: String,
    pub harness: String,
    pub prompt: String,
    pub started_ms: f64,
    pub status: AcpTurnStatus,
    pub events: Vec<AcpTurnEvent>,
    pub changed: event_listener::Event,
    pub permission_waiters: HashMap<String, PermissionWaiter>,
    pub question: Option<Arc<crate::acp_questions::PendingQuestion>>,
    pub(crate) steering: Option<SteeringChannel>,
    pub(crate) allowed_read_roots: Vec<PathBuf>,
    pub cancelled: Arc<AtomicBool>,
    pub child: Arc<Mutex<Option<Child>>>,
}

impl TurnRuntime {
    pub(crate) fn new(slug: String, harness: String, prompt: String, cancelled: Arc<AtomicBool>, child: Arc<Mutex<Option<Child>>>) -> Self {
        Self {
            slug, harness, prompt, started_ms: now_ms(), status: AcpTurnStatus::Running,
            events: Vec::new(), changed: event_listener::Event::new(),
            permission_waiters: HashMap::new(), question: None, steering: None,
            allowed_read_roots: Vec::new(), cancelled, child,
        }
    }

    pub(crate) fn visible_status(&self) -> AcpTurnStatus {
        match self.status {
            AcpTurnStatus::Running if self.question.is_some() => AcpTurnStatus::WaitingAnswer,
            AcpTurnStatus::Running if !self.permission_waiters.is_empty() => AcpTurnStatus::WaitingPermission,
            status => status,
        }
    }

    pub(crate) fn emit(&mut self, turn_id: &str, event: TurnEvent) {
        let seq = (self.events.len() as u32) + 1;
        self.events.push(event.into_wire(seq, turn_id));
        self.changed.notify(usize::MAX);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct WarmSessionKey { slug: String, chat_id: String, harness: String, settings_gen: u64 }

enum WarmProtocolSession {
    Acp(AcpSession),
    Codex(CodexSession),
    Claude(ClaudeSession),
}

struct WarmAcpSession {
    child: Child,
    stdin: AcpStdin,
    stdout_reader: BufReader<ChildStdout>,
    session: WarmProtocolSession,
    last_used: Instant,
    prompt_state: TurnPromptState,
    mcp_config_file: Option<tempfile::NamedTempFile>,
}

type WarmSessionPool = HashMap<WarmSessionKey, WarmAcpSession>;

static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static ACTIVE_CHILD_PGIDS: OnceLock<Mutex<HashSet<i32>>> = OnceLock::new();
#[cfg(unix)]
const SIGNAL_PGID_SLOTS: usize = 64;
#[cfg(unix)]
static SIGNAL_SAFE_PGIDS: [std::sync::atomic::AtomicI32; SIGNAL_PGID_SLOTS] =
    [const { std::sync::atomic::AtomicI32::new(0) }; SIGNAL_PGID_SLOTS];
#[cfg(unix)]
static SIGNAL_HANDLERS_INSTALLED: OnceLock<()> = OnceLock::new();

fn active_child_pgids() -> &'static Mutex<HashSet<i32>> {
    ACTIVE_CHILD_PGIDS.get_or_init(|| Mutex::new(HashSet::new()))
}

#[cfg(unix)]
fn kill_process_group(pgid: i32) {
    extern "C" { fn kill(pid: i32, sig: i32) -> i32; }
    if pgid > 0 {
        // Every tracked child runs in its own process group (`process_group(0)`).
        // SAFETY: `pgid > 0` targets only this child's dedicated process group with SIGKILL.
        unsafe { let _ = kill(-pgid, 9); }
    }
}

#[cfg(unix)]
extern "C" fn handle_termination_signal(sig: i32) {
    extern "C" {
        fn signal(sig: i32, handler: usize) -> usize;
        fn raise(sig: i32) -> i32;
    }
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    for slot in &SIGNAL_SAFE_PGIDS {
        let pgid = slot.swap(0, Ordering::SeqCst);
        if pgid > 0 {
            kill_process_group(pgid);
        }
    }
    // Restore default disposition and re-raise so the host exits with the original signal.
    // SAFETY: `signal(sig, SIG_DFL)` and `raise(sig)` are POSIX async-signal-safe.
    unsafe {
        let _ = signal(sig, 0);
        let _ = raise(sig);
    }
}

#[cfg(unix)]
fn install_termination_signal_handlers() {
    SIGNAL_HANDLERS_INSTALLED.get_or_init(|| {
        extern "C" { fn signal(sig: i32, handler: usize) -> usize; }
        const SIGINT: i32 = 2;
        const SIGTERM: i32 = 15;
        const SIG_DFL: usize = 0;
        let handler = handle_termination_signal as *const () as usize;
        for sig in [SIGINT, SIGTERM] {
            // Only hook signals still using the default handler so we never clobber a host handler.
            // SAFETY: `handle_termination_signal` uses only async-signal-safe operations.
            unsafe {
                let prev = signal(sig, handler);
                if prev != SIG_DFL {
                    let _ = signal(sig, prev);
                }
            }
        }
    });
}

#[cfg(unix)]
fn register_signal_pgid(pgid: i32) {
    install_termination_signal_handlers();
    for slot in &SIGNAL_SAFE_PGIDS {
        if slot.compare_exchange(0, pgid, Ordering::SeqCst, Ordering::Relaxed).is_ok() {
            return;
        }
    }
}

#[cfg(unix)]
fn unregister_signal_pgid(pgid: i32) {
    for slot in &SIGNAL_SAFE_PGIDS {
        let _ = slot.compare_exchange(pgid, 0, Ordering::SeqCst, Ordering::Relaxed);
    }
}

#[cfg(windows)]
mod win_jobs {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    /// Owned Win32 Job Object handle configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    pub(super) struct WinJobHandle(HANDLE);

    // SAFETY: Win32 kernel HANDLEs are process-wide tokens safe to move across threads.
    unsafe impl Send for WinJobHandle {}

    impl WinJobHandle {
        pub(super) fn terminate_and_close(self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned Job Object handle; terminating it kills the assigned
                // child and all descendants before `Drop` closes the handle.
                unsafe {
                    let _ = TerminateJobObject(self.0, 1);
                }
            }
        }
    }

    impl Drop for WinJobHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is uniquely owned by this `WinJobHandle`.
                unsafe {
                    let _ = CloseHandle(self.0);
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }

    static ACTIVE_JOBS: OnceLock<Mutex<HashMap<u32, WinJobHandle>>> = OnceLock::new();

    fn jobs() -> &'static Mutex<HashMap<u32, WinJobHandle>> {
        ACTIVE_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn create_kill_on_close_job_for_pid(pid: u32) -> Option<WinJobHandle> {
        // SAFETY: Null attributes and null name create an unnamed Job Object.
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return None;
        }
        let handle = WinJobHandle(job);
        // SAFETY: `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` is a plain C struct safe to zero-init.
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `info` is valid for `JobObjectExtendedLimitInformation`.
        let set_ok = unsafe {
            SetInformationJobObject(
                handle.0,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if set_ok == 0 {
            return None;
        }
        // SAFETY: Opens a handle with permissions needed by `AssignProcessToJobObject`.
        let proc_handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
        if proc_handle.is_null() {
            return None;
        }
        // SAFETY: Both handles are valid; `proc_handle` is closed immediately after assignment.
        let assigned = unsafe { AssignProcessToJobObject(handle.0, proc_handle) };
        unsafe {
            let _ = CloseHandle(proc_handle);
        }
        (assigned != 0).then_some(handle)
    }

    pub(super) fn register_pid(pid: u32) {
        if let Some(job) = create_kill_on_close_job_for_pid(pid) {
            let mut guard = jobs().lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(pid, job);
        }
    }

    pub(super) fn terminate_pid(pid: u32) {
        let removed = {
            let mut guard = jobs().lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&pid)
        };
        if let Some(job) = removed {
            job.terminate_and_close();
        }
    }

    pub(super) fn unregister_pid(pid: u32) {
        let mut guard = jobs().lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&pid);
    }

    pub(super) fn terminate_all() {
        let all: Vec<WinJobHandle> = {
            let mut guard = jobs().lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, job)| job).collect()
        };
        for job in all {
            job.terminate_and_close();
        }
    }
}

pub(crate) fn is_shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::Acquire)
}

fn register_child_pgid_in(flag: &AtomicBool, pgids: &Mutex<HashSet<i32>>, pid: u32) {
    let Ok(pgid) = i32::try_from(pid) else { return };
    if pgid <= 0 { return; }
    let mut guard = pgids.lock().unwrap_or_else(|e| e.into_inner());
    if flag.load(Ordering::SeqCst) {
        drop(guard);
        #[cfg(unix)]
        kill_process_group(pgid);
        #[cfg(windows)]
        win_jobs::terminate_pid(pid);
        return;
    }
    guard.insert(pgid);
}

fn unregister_child_pgid_in(pgids: &Mutex<HashSet<i32>>, pid: u32) {
    let Ok(pgid) = i32::try_from(pid) else { return };
    if pgid <= 0 { return; }
    let mut guard = pgids.lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(&pgid);
}

fn shutdown_children_in(flag: &AtomicBool, pgids: &Mutex<HashSet<i32>>, clear_warm: impl FnOnce()) {
    flag.store(true, Ordering::SeqCst);
    clear_warm();
    let remaining: Vec<i32> = {
        let mut guard = pgids.lock().unwrap_or_else(|e| e.into_inner());
        flag.store(true, Ordering::SeqCst);
        guard.drain().collect()
    };
    #[cfg(unix)]
    for pgid in remaining {
        kill_process_group(pgid);
    }
    #[cfg(windows)]
    {
        for pgid in remaining {
            if let Ok(pid) = u32::try_from(pgid) {
                win_jobs::terminate_pid(pid);
            }
        }
        win_jobs::terminate_all();
    }
    #[cfg(all(not(unix), not(windows)))]
    let _ = remaining;
}

pub(crate) fn register_child_pgid(pid: u32) {
    #[cfg(unix)]
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 { register_signal_pgid(pgid); }
    }
    #[cfg(windows)]
    win_jobs::register_pid(pid);
    register_child_pgid_in(&SHUTTING_DOWN, active_child_pgids(), pid);
}

pub(crate) fn unregister_child_pgid(pid: u32) {
    #[cfg(unix)]
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 { unregister_signal_pgid(pgid); }
    }
    #[cfg(windows)]
    win_jobs::unregister_pid(pid);
    unregister_child_pgid_in(active_child_pgids(), pid);
}

pub(crate) fn shutdown_all_children() {
    #[cfg(unix)]
    for slot in &SIGNAL_SAFE_PGIDS {
        slot.store(0, Ordering::SeqCst);
    }
    shutdown_children_in(&SHUTTING_DOWN, active_child_pgids(), clear_warm_sessions);
}

pub(crate) fn kill_child_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(unix)]
    if let Ok(pgid) = i32::try_from(pid) {
        kill_process_group(pgid);
    }
    #[cfg(windows)]
    win_jobs::terminate_pid(pid);
    let _ = child.kill();
    unregister_child_pgid(pid);
}

pub(crate) fn terminate_child(mut child: Child) {
    kill_child_tree(&mut child);
    let _ = child.wait();
}

fn install_child(slot: &Mutex<Option<Child>>, cancelled: &AtomicBool, mut child: Child) {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if cancelled.load(Ordering::Acquire) { kill_child_tree(&mut child); }
    *guard = Some(child);
}

fn take_child(slot: &Mutex<Option<Child>>) -> Option<Child> {
    slot.lock().unwrap_or_else(|e| e.into_inner()).take()
}

fn warm_sessions() -> &'static Mutex<WarmSessionPool> {
    static POOL: OnceLock<Mutex<WarmSessionPool>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn park_warm_session(key: WarmSessionKey, mut warm: WarmAcpSession) {
    if !is_shutting_down() && matches!(warm.child.try_wait(), Ok(None)) {
        if let Ok(mut pool) = warm_sessions().lock() {
            if !is_shutting_down() && SETTINGS_GENERATION.load(Ordering::SeqCst) == key.settings_gen {
                let replaced = pool.insert(key, warm);
                prune_warm_sessions(&mut pool);
                if let Some(old) = replaced { terminate_child(old.child); }
                return;
            }
        }
    }
    terminate_child(warm.child);
}

fn prune_warm_sessions(pool: &mut WarmSessionPool) {
    let (ttl, now) = (Duration::from_secs(1800), Instant::now());
    let expired: Vec<_> = pool.iter_mut()
        .filter_map(|(k, s)| (now.duration_since(s.last_used) > ttl || !matches!(s.child.try_wait(), Ok(None))).then(|| k.clone()))
        .collect();
    for k in expired { if let Some(s) = pool.remove(&k) { terminate_child(s.child); } }
    while pool.len() > 6 {
        let Some(oldest) = pool.iter().min_by_key(|(_, s)| s.last_used).map(|(k, _)| k.clone()) else { break };
        if let Some(s) = pool.remove(&oldest) { terminate_child(s.child); }
    }
}

pub fn reset_warm_sessions_for_slug(slug: &str) {
    let removed: Vec<_> = warm_sessions()
        .lock()
        .map(|mut pool| {
            let keys: Vec<_> = pool.keys().filter(|k| k.slug == slug).cloned().collect();
            keys.into_iter().filter_map(|k| pool.remove(&k)).collect()
        })
        .unwrap_or_default();
    for session in removed {
        terminate_child(session.child);
    }
}

pub(crate) fn reset_warm_session(slug: &str, chat_id: &str) {
    let removed: Vec<_> = warm_sessions()
        .lock()
        .map(|mut pool| {
            let keys: Vec<_> = pool
                .keys()
                .filter(|k| k.slug == slug && k.chat_id == chat_id)
                .cloned()
                .collect();
            keys.into_iter().filter_map(|k| pool.remove(&k)).collect()
        })
        .unwrap_or_default();
    for session in removed {
        terminate_child(session.child);
    }
}

pub(crate) fn clear_warm_sessions() {
    let mut removed: Vec<_> = warm_sessions()
        .lock()
        .map(|mut pool| pool.drain().map(|(_, s)| s).collect())
        .unwrap_or_default();
    for session in &mut removed {
        kill_child_tree(&mut session.child);
    }
    for mut session in removed {
        let _ = session.child.wait();
    }
}

fn args_override_codex_key(args: &[String], target_key: &str) -> bool {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let spec = if arg == "-c" || arg == "--config" { iter.next().map(String::as_str) } else { arg.strip_prefix("--config=") };
        if spec.and_then(|s| s.split_once('=')).is_some_and(|(k, _)| k.trim() == target_key) { return true; }
    }
    false
}

#[derive(Default)]
pub(crate) struct SpawnHarnessOptions<'a> {
    pub(crate) effort: Option<&'a str>,
    pub(crate) settings_default_effort: Option<&'a str>,
    pub(crate) selected_model: Option<&'a str>,
    pub(crate) probe_only: bool,
    pub(crate) mcp_servers: Option<&'a Value>,
}

pub(crate) struct SpawnedHarness {
    pub(crate) child: Child,
    pub(crate) mcp_config_file: Option<tempfile::NamedTempFile>,
}

fn codex_app_server_args(harness: &CustomAcpHarness, options: &SpawnHarnessOptions<'_>) -> Vec<String> {
    let mut args = harness.args.clone();
    if !args.iter().any(|a| a == "app-server") {
        args.push("app-server".into());
    }
    if !args
        .iter()
        .any(|a| a == "--stdio" || a == "--listen" || a.starts_with("--listen="))
    {
        args.push("--stdio".into());
    }
    if !args_override_codex_key(&args, "features.plugins") {
        args.push("-c".into());
        args.push("features.plugins=false".into());
    }
    if options.probe_only && !args_override_codex_key(&args, "mcp_servers") {
        args.push("-c".into());
        args.push("mcp_servers={}".into());
    }
    args
}

fn write_claude_mcp_config_file(
    mcp_servers: &Value,
) -> Result<Option<tempfile::NamedTempFile>, String> {
    let Some(cfg) = crate::claude_cli::build_claude_mcp_config(mcp_servers) else {
        return Ok(None);
    };
    let mut file = tempfile::Builder::new()
        .prefix("lane-claude-mcp-")
        .suffix(".json")
        .tempfile()
        .map_err(|e| format!("Create Claude MCP config file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(file.path(), fs::Permissions::from_mode(0o600));
    }
    let body = serde_json::to_vec(&cfg).map_err(|e| format!("Encode Claude MCP config: {e}"))?;
    file.write_all(&body)
        .and_then(|_| file.flush())
        .map_err(|e| format!("Write Claude MCP config: {e}"))?;
    Ok(Some(file))
}

fn apply_codex_runtime_config(cmd: &mut Command, harness: &CustomAcpHarness, options: &SpawnHarnessOptions<'_>) {
    if !args_override_codex_key(&harness.args, "features.plugins") {
        cmd.arg("-c").arg("features.plugins=false");
    }
    if options.probe_only && !args_override_codex_key(&harness.args, "mcp_servers") {
        cmd.arg("-c").arg("mcp_servers={}");
    }
    if !args_override_codex_key(&harness.args, "model") {
        let chosen = options.selected_model.map(str::trim).filter(|m| !m.is_empty()).or_else(|| configured_model_for(harness));
        if let Some(raw) = chosen {
            let eff = harness.model_prefix().map_or_else(|| raw.to_string(), |p| normalize_prefixed_model(raw, p));
            cmd.arg("-c").arg(format!("model=\"{}\"", eff.replace('\\', "\\\\").replace('"', "\\\"")));
        }
    }
    if !args_override_codex_key(&harness.args, "model_reasoning_effort") {
        let explicit = [options.effort, options.settings_default_effort].into_iter().flatten()
            .filter(|e| !e.trim().eq_ignore_ascii_case("default")).find_map(normalize_reasoning_effort);
        if let Some(effort) = explicit {
            cmd.arg("-c").arg(format!("model_reasoning_effort=\"{effort}\""));
        }
    }
}

fn is_grok_harness(harness: &CustomAcpHarness) -> bool {
    if harness.id == "grok" {
        return true;
    }
    let cmd = harness.command.trim();
    if cmd.is_empty() {
        return false;
    }
    let file = Path::new(cmd).file_name().and_then(|name| name.to_str()).unwrap_or(cmd);
    let stem = file.strip_suffix(".exe").or_else(|| file.strip_suffix(".EXE")).unwrap_or(file);
    stem.eq_ignore_ascii_case("grok")
}

fn grok_runtime_args(harness: &CustomAcpHarness, options: &SpawnHarnessOptions<'_>) -> Vec<String> {
    let mut args = harness.args.clone();
    if options.probe_only {
        return args;
    }
    let has_model_flag = args.iter().any(|a| a == "-m" || a == "--model" || a.starts_with("--model="));
    let has_effort_flag = args.iter().any(|a| {
        a == "--reasoning-effort"
            || a == "--effort"
            || a.starts_with("--reasoning-effort=")
            || a.starts_with("--effort=")
    });
    let mut insert_args: Vec<String> = Vec::new();
    if !has_model_flag {
        let chosen = options
            .selected_model
            .map(str::trim)
            .filter(|m| !m.is_empty() && *m != "grok/default" && *m != "default");
        if let Some(raw) = chosen {
            let model = raw.strip_prefix("grok/").unwrap_or(raw);
            if !model.is_empty() {
                insert_args.push("-m".into());
                insert_args.push(model.to_owned());
            }
        }
    }
    if !has_effort_flag {
        let explicit = [options.effort, options.settings_default_effort]
            .into_iter()
            .flatten()
            .filter(|e| !e.trim().eq_ignore_ascii_case("default"))
            .find_map(normalize_reasoning_effort);
        if let Some(effort) = explicit {
            insert_args.push("--reasoning-effort".into());
            insert_args.push(effort.to_owned());
        }
    }
    if insert_args.is_empty() {
        return args;
    }
    // `grok agent [OPTIONS] stdio` requires `-m` / `--reasoning-effort` before `stdio`.
    if let Some(stdio_pos) = args.iter().position(|a| a == "stdio") {
        args.splice(stdio_pos..stdio_pos, insert_args);
    } else {
        args.extend(insert_args);
    }
    args
}

fn is_antigravity_harness(harness: &CustomAcpHarness) -> bool {
    if harness.id == "antigravity" {
        return true;
    }
    let cmd = harness.command.trim();
    if cmd.is_empty() {
        return false;
    }
    let file = Path::new(cmd).file_name().and_then(|name| name.to_str()).unwrap_or(cmd);
    let stem = file.strip_suffix(".exe").or_else(|| file.strip_suffix(".EXE")).unwrap_or(file);
    stem.eq_ignore_ascii_case("agy")
        || stem.eq_ignore_ascii_case("antigravity")
        || stem.eq_ignore_ascii_case("antigravity-acp")
}

fn antigravity_gemini_dir(args: &[String]) -> Option<&str> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let dir = if arg == "--gemini-dir" {
            iter.next().map(String::as_str)
        } else {
            arg.strip_prefix("--gemini-dir=")
        };
        if let Some(value) = dir.map(str::trim).filter(|value| !value.is_empty()) {
            return Some(value);
        }
    }
    None
}

fn has_env_key(env: &BTreeMap<String, String>, key: &str) -> bool {
    env.keys().any(|existing| existing.eq_ignore_ascii_case(key))
}

fn apply_antigravity_profile_isolation(cmd: &mut Command, harness: &CustomAcpHarness) {
    let gemini_dir = antigravity_gemini_dir(&harness.args);
    let has_custom_home = harness
        .env
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case("GEMINI_HOME") && !v.trim().is_empty());
    if gemini_dir.is_none() && !has_custom_home {
        return;
    }
    if !has_env_key(&harness.env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE") {
        cmd.env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1");
    }
    if !has_env_key(&harness.env, "AGY_ACP_FORCE_FILE_STORAGE") {
        cmd.env("AGY_ACP_FORCE_FILE_STORAGE", "1");
    }
    if let Some(dir) = gemini_dir {
        if !has_env_key(&harness.env, "GEMINI_HOME") {
            cmd.env("GEMINI_HOME", dir);
        }
    }
}

#[cfg(all(test, unix))]
pub(crate) fn spawn_harness_process(harness: &CustomAcpHarness, work_dir: &Path, stderr: Stdio, effort: Option<&str>) -> Result<Child, String> {
    spawn_harness_process_with_options(harness, work_dir, stderr, &SpawnHarnessOptions { effort, ..SpawnHarnessOptions::default() })
        .map(|s| s.child)
}

pub(crate) fn spawn_harness_process_with_options(harness: &CustomAcpHarness, work_dir: &Path, stderr: Stdio, options: &SpawnHarnessOptions<'_>) -> Result<SpawnedHarness, String> {
    if is_shutting_down() {
        return Err("Lane is shutting down".into());
    }
    let path = harness_path(harness);
    let program = resolve_binary_in_paths(&harness.command, path)
        .ok_or_else(|| format!("ACP command is missing or not executable: {}", harness.command))?;
    let protocol = protocol_for_harness(harness);
    let mut mcp_config_file: Option<tempfile::NamedTempFile> = None;
    let spawn_args = match protocol {
        HarnessProtocol::CodexAppServer => codex_app_server_args(harness, options),
        HarnessProtocol::ClaudeStreamJson => {
            if !options.probe_only {
                if let Some(servers) = options.mcp_servers {
                    mcp_config_file = write_claude_mcp_config_file(servers)?;
                }
            }
            let mcp_path = mcp_config_file
                .as_ref()
                .map(|f| f.path().to_string_lossy().into_owned());
            claude_runtime_args(harness, options, mcp_path.as_deref())
        }
        HarnessProtocol::Acp => {
            if is_grok_harness(harness) {
                grok_runtime_args(harness, options)
            } else {
                harness.args.clone()
            }
        }
    };
    let mut cmd = crate::paths::configure_command_for_program(&program, &spawn_args);
    #[cfg(unix)]
    { use std::os::unix::process::CommandExt; cmd.process_group(0); }
    cmd.envs(&harness.env).env("PATH", augmented_path_env(path))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(stderr);
    if work_dir.is_dir() { cmd.current_dir(work_dir); }
    if protocol == HarnessProtocol::Acp && is_codex_harness(harness) {
        apply_codex_runtime_config(&mut cmd, harness, options);
    }
    if is_antigravity_harness(harness) { apply_antigravity_profile_isolation(&mut cmd, harness); }
    let child = cmd.spawn().map_err(|err| format!("Could not start {}: {err}", harness.label))?;
    register_child_pgid(child.id());
    if is_shutting_down() {
        terminate_child(child);
        return Err("Lane is shutting down".into());
    }
    Ok(SpawnedHarness { child, mcp_config_file })
}

pub(crate) fn mcp_servers_for(harness: &CustomAcpHarness, settings: &LaneSettings) -> Value {
    if harness.inject_mcp { crate::mcp::acp_servers(&settings.mcp_servers) } else { json!([]) }
}

fn render_command() -> Option<String> {
    #[cfg(not(unix))]
    {
        None
    }
    #[cfg(unix)]
    {
        const SCRIPT: &str = include_str!("../../../scripts/render-design-frame.sh");
        crate::frame_server::find_chromium_binary()?;
        let dir = crate::paths::resolve_cache_root().join("agent-tools");
        let helper = dir.join("render-design-frame.sh");
        fs::create_dir_all(&dir).ok()?;
        if fs::read(&helper).ok().as_deref() != Some(SCRIPT.as_bytes()) {
            crate::atomic_write_file(&helper, SCRIPT, "frame renderer").ok()?;
        }
        Some(format!("sh '{}'", helper.to_str()?.replace('\'', "'\"'\"'")))
    }
}

pub(crate) fn builtin_url_for(work_dir: &Path) -> Option<String> {
    let origin = crate::DesignCore::start_frame_server().ok()?;
    crate::builtin_mcp::session_url(&origin, &crate::paths::resolve_design_root(), work_dir)
}

pub(crate) fn with_builtin_server(mut servers: Value, url: Option<String>) -> Value {
    if let (Some(url), Some(rows)) = (url, servers.as_array_mut()) {
        rows.retain(|s| s["name"] != "lane");
        rows.insert(0, json!({"type":"http", "name":"lane", "url":url, "headers":[]}));
    }
    servers
}

fn register_permission(turn: &mut TurnRuntime, turn_id: &str, permission_id: &str, label: String, tool_name: &str) -> PermissionWaiter {
    let waiter = Arc::new(OneShotWaiter::default());
    turn.permission_waiters.insert(permission_id.to_string(), Arc::clone(&waiter));
    turn.emit(turn_id, TurnEvent::PermissionRequest { permission_id: permission_id.into(), tool_name: tool_name.into(), label });
    waiter
}

fn wait_for_permission(waiter: &PermissionWaiter, cancelled: &AtomicBool, timeout: Option<Duration>) -> Result<Option<PermissionDecision>, &'static str> {
    waiter.wait(cancelled, timeout, |d| d.copied())
}

fn remove_permission(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, permission_id: &str) {
    with_turn(turns, turn_id, |turn| {
        turn.permission_waiters.remove(permission_id);
        turn.changed.notify(usize::MAX);
    });
}

struct ApprovalSpec<'a> {
    permission_id: &'a str,
    label: String,
    tool_name: &'a str,
    timeout: Option<Duration>,
    require_live_turn: bool,
}

fn wait_for_approval(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, spec: ApprovalSpec<'_>) -> Result<(Option<PermissionDecision>, bool), &'static str> {
    let (waiter, cancelled) = {
        let mut guard = turns.lock().map_err(|_| "Turn store lock poisoned")?;
        let turn = guard.get_mut(turn_id).ok_or("Agent turn ended")?;
        if spec.require_live_turn && (turn.cancelled.load(Ordering::Acquire) || !matches!(turn.visible_status(), AcpTurnStatus::Running | AcpTurnStatus::WaitingPermission)) {
            return Err("Agent turn ended");
        }
        (register_permission(turn, turn_id, spec.permission_id, spec.label, spec.tool_name), Arc::clone(&turn.cancelled))
    };
    let decision = wait_for_permission(&waiter, &cancelled, spec.timeout);
    remove_permission(turns, turn_id, spec.permission_id);
    Ok((decision?, cancelled.load(Ordering::Acquire)))
}

pub(crate) fn request_permission(ctx: &AcpProtocolContext<'_>, request_id: &Id, tool_name: &str, target_path: Option<&str>) -> Result<PermissionDecision, AcpTurnStatus> {
    let allowed_read_roots = ctx
        .turns
        .lock()
        .ok()
        .and_then(|guard| guard.get(ctx.turn_id).map(|rt| rt.allowed_read_roots.clone()))
        .unwrap_or_default();
    if let Some(decision) = evaluate_permission_with_roots(tool_name, target_path, ctx.auto_approve, &allowed_read_roots) {
        with_turn(ctx.turns, ctx.turn_id, |rt| rt.emit(ctx.turn_id, TurnEvent::PolicyDecision { tool_name: tool_name.to_string(), decision }));
        return Ok(decision);
    }
    let permission_id = format!("perm-{request_id}");
    let label = match target_path {
        Some(path) => format!("Approve `{tool_name}` on `{path}`?"),
        None => format!("Approve `{tool_name}`?"),
    };
    let spec = ApprovalSpec { permission_id: &permission_id, label, tool_name, timeout: None, require_live_turn: false };
    match wait_for_approval(ctx.turns, ctx.turn_id, spec) {
        Ok((_, true)) => Err(AcpTurnStatus::Cancelled),
        Ok((decision, false)) => Ok(decision.unwrap_or(PermissionDecision::Deny)),
        Err(err) => {
            if err != "Agent turn ended" { record_error(ctx.turns, ctx.turn_id, err.into()); }
            Err(AcpTurnStatus::Failed)
        }
    }
}

pub fn approve_builtin_write(turn_id: &str) -> Result<(), String> {
    static NEXT_PERMISSION: AtomicU64 = AtomicU64::new(1);
    let id = format!("mcp-{}", NEXT_PERMISSION.fetch_add(1, Ordering::Relaxed));
    let (decision, cancelled) = wait_for_approval(crate::turns_store(), turn_id, ApprovalSpec {
        permission_id: &id, label: "Approve Lane project changes?".into(),
        tool_name: "apply_changes", timeout: Some(Duration::from_secs(60)), require_live_turn: true,
    })?;
    if !cancelled && matches!(decision, Some(PermissionDecision::AllowOnce | PermissionDecision::AllowAlways)) {
        Ok(())
    } else {
        Err("Lane changes were not approved".into())
    }
}

pub fn respond_permission(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, permission_id: &str, decision: PermissionDecision) -> Result<(), String> {
    let mut guard = turns.lock().map_err(|_| "Turn store lock poisoned")?;
    let turn = guard.get_mut(turn_id).ok_or("Agent turn ended")?;
    if turn.status != AcpTurnStatus::Running { return Err("Agent turn ended".into()); }
    if turn.cancelled.load(Ordering::Acquire) { return Err("Agent turn cancelled".into()); }
    let waiter = turn.permission_waiters.get(permission_id).ok_or("This permission request is no longer open.")?;
    waiter.set(decision, "This permission request already has a response.")?;
    turn.emit(turn_id, TurnEvent::PermissionRecorded { permission_id: permission_id.into(), decision });
    Ok(())
}

pub fn cancel_turn(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str) -> Result<(), String> {
    let (child, waiters, question) = {
        let guard = turns.lock().map_err(|_| "Turn store lock poisoned")?;
        let rt = guard.get(turn_id).ok_or_else(|| format!("Unknown turn: {turn_id}"))?;
        rt.cancelled.store(true, Ordering::Release);
        (Arc::clone(&rt.child), rt.permission_waiters.values().cloned().collect::<Vec<_>>(), rt.question.clone())
    };
    if let Some(q) = question { q.wake(); }
    for waiter in waiters { waiter.wake(); }
    let mut slot = child.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(child) = slot.as_mut() { kill_child_tree(child); }
    Ok(())
}

struct TurnExecution {
    turns: Arc<Mutex<HashMap<String, TurnRuntime>>>,
    cfg: AcpTurnConfig,
    reuse_session: bool,
    cancelled: Arc<AtomicBool>,
    child_slot: Arc<Mutex<Option<Child>>>,
    pool_key: WarmSessionKey,
    cwd_str: String,
    mcp_servers: Value,
    has_mcp: bool,
    render_cmd: Option<String>,
    profile: Option<CustomAcpHarness>,
}

struct SessionAttempt<'a> {
    child: Child,
    stdin: AcpStdin,
    stdout_reader: BufReader<ChildStdout>,
    existing_session: Option<WarmProtocolSession>,
    prev_prompt_state: Option<&'a TurnPromptState>,
    transcript: Option<&'a str>,
    mcp_config_file: Option<tempfile::NamedTempFile>,
}

impl TurnExecution {
    fn execute_session_attempt(&self, mut attempt: SessionAttempt<'_>) -> AcpTurnStatus {
        install_child(&self.child_slot, &self.cancelled, attempt.child);
        let allowed_read_roots = collect_allowed_read_roots(
            &self.cfg.project_dir,
            &self.cfg.prompt,
            self.cfg.transcript.as_deref(),
        );
        with_turn(&self.turns, &self.cfg.turn_id, |rt| {
            rt.allowed_read_roots = allowed_read_roots;
        });
        let (enriched_prompt, pre_turn_state) = build_turn_prompt(&TurnPromptInput {
            work_dir: &self.cfg.project_dir,
            slug: &self.cfg.slug,
            user_prompt: &self.cfg.prompt,
            previous: attempt.prev_prompt_state,
            has_mcp: self.has_mcp,
            transcript: attempt.transcript,
            handoff_summary: self.cfg.handoff_summary.as_deref(),
            render_command: self.render_cmd.as_deref(),
        });
        let proto_ctx = AcpProtocolContext {
            turns: &self.turns,
            turn_id: &self.cfg.turn_id,
            mcp_servers: &self.mcp_servers,
            configured_model: self.profile.as_ref().and_then(configured_model_for),
            allow_unadvertised_model: self.profile.as_ref().is_some_and(is_codex_harness),
            model_prefix: self.profile.as_ref().and_then(CustomAcpHarness::model_prefix),
            cwd: &self.cwd_str,
            prompt: &enriched_prompt,
            selection: &self.cfg.selection,
            interactive: self.reuse_session,
            steering_stdin: Some(attempt.stdin.clone()),
            auto_approve: self.cfg.auto_approve,
            cancelled: &self.cancelled,
        };
        let protocol = self
            .profile
            .as_ref()
            .map_or(HarnessProtocol::Acp, protocol_for_harness);
        let (status, next_sess) = match protocol {
            HarnessProtocol::CodexAppServer => {
                let existing = match attempt.existing_session {
                    Some(WarmProtocolSession::Codex(s)) => Some(s),
                    _ => None,
                };
                let (st, sess) = run_codex_protocol_with_session(
                    &mut attempt.stdout_reader,
                    &mut attempt.stdin,
                    &proto_ctx,
                    existing,
                );
                (st, sess.map(WarmProtocolSession::Codex))
            }
            HarnessProtocol::ClaudeStreamJson => {
                let existing = match attempt.existing_session {
                    Some(WarmProtocolSession::Claude(s)) => Some(s),
                    _ => None,
                };
                let (st, sess) = run_claude_protocol_with_session(
                    &mut attempt.stdout_reader,
                    &mut attempt.stdin,
                    &proto_ctx,
                    existing,
                );
                (st, sess.map(WarmProtocolSession::Claude))
            }
            HarnessProtocol::Acp => {
                let existing = match attempt.existing_session {
                    Some(WarmProtocolSession::Acp(s)) => Some(s),
                    _ => None,
                };
                let (st, sess) = run_acp_protocol_with_session(
                    &mut attempt.stdout_reader,
                    &mut attempt.stdin,
                    &proto_ctx,
                    existing,
                );
                (st, sess.map(WarmProtocolSession::Acp))
            }
        };
        if let Some(child) = take_child(&self.child_slot) {
            if self.reuse_session && status == AcpTurnStatus::Completed {
                if let Some(session) = next_sess {
                    park_warm_session(self.pool_key.clone(), WarmAcpSession {
                        child,
                        stdin: attempt.stdin,
                        stdout_reader: attempt.stdout_reader,
                        session,
                        last_used: Instant::now(),
                        prompt_state: snapshot_prompt_state(&self.cfg.project_dir, pre_turn_state.outline_revision),
                        mcp_config_file: attempt.mcp_config_file,
                    });
                    return status;
                }
            }
            terminate_child(child);
        }
        drop(attempt.mcp_config_file);
        status
    }
}

fn spawn_stderr_drainer(err_pipe: ChildStderr, turns: Arc<Mutex<HashMap<String, TurnRuntime>>>, turn_id: String, profile: &CustomAcpHarness) -> Arc<Mutex<Vec<String>>> {
    let tail = Arc::new(Mutex::new(Vec::new()));
    let tail_ref = Arc::clone(&tail);
    let mut env_values: Vec<_> = profile.env.values().filter(|v| v.len() >= 4).cloned().collect();
    env_values.sort_by_key(|v| std::cmp::Reverse(v.len()));
    thread::spawn(move || {
        for line in BufReader::new(err_pipe).lines().map_while(Result::ok) {
            let stripped = strip_ansi_codes(&line);
            let trimmed = stripped.trim();
            if trimmed.is_empty() { continue; }
            let cleaned = redact_secrets(&env_values.iter().fold(trimmed.to_string(), |acc, v| acc.replace(v, "[REDACTED]")));
            if let Ok(mut buf) = tail_ref.lock() {
                if buf.len() >= 64 { buf.remove(0); }
                buf.push(cleaned.clone());
            }
            with_turn(&turns, &turn_id, |rt| rt.emit(&turn_id, TurnEvent::Stderr(cleaned)));
        }
    });
    tail
}

fn surface_fatal_stderr(turns: &Mutex<HashMap<String, TurnRuntime>>, turn_id: &str, stderr_tail: &Mutex<Vec<String>>) {
    let has_rpc_error = turns.lock().ok().is_some_and(|g| {
        g.get(turn_id).is_some_and(|rt| rt.events.iter().any(|ev| {
            ev.kind == AcpEventKind::Error && !ev.message.contains("ACP closed stdout before replying")
        }))
    });
    if has_rpc_error { return; }
    let fatal = stderr_tail.lock().ok().and_then(|lines| {
        lines.iter().rev().find(|l| !is_tracing_diagnostic_line(l)).or_else(|| lines.last()).cloned()
    });
    if let Some(detail) = fatal { record_error(turns, turn_id, detail); }
}

/// Spawns the ACP harness process in `project_dir`, drains stderr in a detached thread,
/// runs `run_acp_protocol_with_session`, writes the redacted turn journal, and invokes `on_finish`.
pub fn spawn_acp_turn_thread<F>(turns: Arc<Mutex<HashMap<String, TurnRuntime>>>, mut config: AcpTurnConfig, reuse_session: bool, on_finish: F)
where
    F: FnOnce(&str) + Send + 'static,
{
    let (cancelled, child_slot) = turns.lock().ok()
        .and_then(|m| m.get(&config.turn_id).map(|t| (Arc::clone(&t.cancelled), Arc::clone(&t.child))))
        .unwrap_or_else(|| (Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None))));

    thread::spawn(move || {
        let profile = resolve_harness(&config.harness, &config.settings);
        if config.selection.model.is_none() {
            config.selection.model = profile.as_ref().and_then(configured_model_for).map(str::to_string);
        }
        let builtin_url = profile.as_ref().filter(|p| p.inject_mcp).and_then(|_| builtin_url_for(&config.project_dir));
        let exec = TurnExecution {
            has_mcp: builtin_url.is_some(),
            mcp_servers: with_builtin_server(profile.as_ref().map_or_else(|| json!([]), |p| mcp_servers_for(p, &config.settings)), builtin_url),
            cwd_str: config.project_dir.to_string_lossy().into_owned(),
            pool_key: WarmSessionKey {
                slug: config.slug.clone(), chat_id: config.chat_id.clone(),
                harness: config.harness.clone(), settings_gen: config.settings_generation,
            },
            render_cmd: render_command(),
            turns, cfg: config, reuse_session, cancelled, child_slot, profile,
        };

        let requested_effort = if is_placeholder_request(&exec.cfg.prompt)
            && exec.cfg.selection.effort.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("medium"))
        { Some("low") } else { exec.cfg.selection.effort.as_deref() };

        let mut final_status = AcpTurnStatus::Failed;
        let warm_opt = reuse_session.then(warm_sessions).and_then(|p| p.lock().ok()).and_then(|mut pool| {
            prune_warm_sessions(&mut pool);
            pool.remove(&exec.pool_key)
        });
        if let Some(mut warm) = warm_opt {
            let effort_compatible = match &warm.session {
                WarmProtocolSession::Claude(cs) => cs.matches_effort(requested_effort),
                _ => true,
            };
            if !exec.cfg.restart_session && effort_compatible && matches!(warm.child.try_wait(), Ok(None)) {
                with_turn(&exec.turns, &exec.cfg.turn_id, |rt| rt.emit(&exec.cfg.turn_id, TurnEvent::Phase("Reusing warm agent session")));
                final_status = exec.execute_session_attempt(SessionAttempt {
                    child: warm.child,
                    stdin: warm.stdin,
                    stdout_reader: warm.stdout_reader,
                    existing_session: Some(warm.session),
                    prev_prompt_state: Some(&warm.prompt_state),
                    transcript: None,
                    mcp_config_file: warm.mcp_config_file,
                });
            } else {
                terminate_child(warm.child);
                drop(warm.mcp_config_file);
            }
        }

        if final_status == AcpTurnStatus::Failed && !exec.cancelled.load(Ordering::SeqCst) && !is_shutting_down() {
            if let Some(profile) = exec.profile.as_ref() {
                with_turn(&exec.turns, &exec.cfg.turn_id, |rt| rt.emit(&exec.cfg.turn_id, TurnEvent::Phase("Connecting agent")));
                let default_eff = (!exec.cfg.settings.default_reasoning_effort.trim().eq_ignore_ascii_case("default"))
                    .then_some(exec.cfg.settings.default_reasoning_effort.as_str());
                let spawn_opts = SpawnHarnessOptions {
                    effort: requested_effort, settings_default_effort: default_eff,
                    selected_model: exec.cfg.selection.model.as_deref(), probe_only: false,
                    mcp_servers: Some(&exec.mcp_servers),
                };
                match spawn_harness_process_with_options(profile, &exec.cfg.project_dir, Stdio::piped(), &spawn_opts) {
                    Ok(mut spawned) => {
                        let (stdin, stdout, stderr) = (spawned.child.stdin.take(), spawned.child.stdout.take(), spawned.child.stderr.take());
                        let stderr_tail = stderr.map(|p| spawn_stderr_drainer(p, Arc::clone(&exec.turns), exec.cfg.turn_id.clone(), profile));
                        if let (Some(stdin), Some(stdout)) = (stdin, stdout) {
                            final_status = exec.execute_session_attempt(SessionAttempt {
                                child: spawned.child,
                                stdin: AcpStdin::new(stdin),
                                stdout_reader: BufReader::new(stdout),
                                existing_session: None,
                                prev_prompt_state: None,
                                transcript: exec.cfg.transcript.as_deref(),
                                mcp_config_file: spawned.mcp_config_file,
                            });
                        } else {
                            terminate_child(spawned.child);
                            drop(spawned.mcp_config_file);
                        }
                        if final_status == AcpTurnStatus::Failed && !exec.cancelled.load(Ordering::Acquire) {
                            if let Some(tail) = stderr_tail { surface_fatal_stderr(&exec.turns, &exec.cfg.turn_id, &tail); }
                        }
                    }
                    Err(err) => record_error(&exec.turns, &exec.cfg.turn_id, err),
                }
            }
        }

        if exec.cancelled.load(Ordering::Acquire) && final_status != AcpTurnStatus::Completed {
            final_status = AcpTurnStatus::Cancelled;
        }
        if final_status == AcpTurnStatus::Completed && exec.cfg.project_dir.is_dir() {
            let report = crate::audit::audit_project_dir(&exec.cfg.project_dir, &exec.cfg.slug);
            if report.error_count > 0 || report.warning_count > 0 {
                with_turn(&exec.turns, &exec.cfg.turn_id, |rt| {
                    rt.emit(&exec.cfg.turn_id, TurnEvent::Audit { errors: report.error_count, warnings: report.warning_count });
                });
            }
        }

        let changed_files = crate::finish_project_turn(&exec.cfg.project_dir, &exec.cfg.turn_id);
        let journal = with_turn(&exec.turns, &exec.cfg.turn_id, |rt| {
            if !changed_files.is_empty() {
                rt.emit(&exec.cfg.turn_id, TurnEvent::Checkpoint);
                for path in changed_files { rt.emit(&exec.cfg.turn_id, TurnEvent::Change(path)); }
            }
            rt.status = final_status;
            rt.emit(&exec.cfg.turn_id, TurnEvent::Status(format!("Turn finished with status {final_status:?}")));
            TurnJournalRecord {
                turn_id: exec.cfg.turn_id.clone(), slug: rt.slug.clone(), harness: rt.harness.clone(),
                prompt: rt.prompt.clone(), status: final_status, started_ms: rt.started_ms,
                finished_ms: Some(now_ms()), event_count: rt.events.len(),
            }
        });
        if let Some(record) = journal {
            if let Err(err) = write_turn_journal(&record) {
                eprintln!("ACP turn journal {}: {}", record.turn_id, redact_secrets(&err));
            }
        }
        on_finish(&exec.cfg.slug);
    });
}

#[derive(Clone, Debug, Default)]
pub struct CandidateProgress {
    pub tool_calls: u32,
    pub activity: Option<String>,
}

pub fn run_isolated_candidate_turn_with_progress<F>(
    config: AcpTurnConfig,
    timeout: Duration,
    mut on_progress: F,
) -> (AcpTurnStatus, String, u32)
where
    F: FnMut(CandidateProgress),
{
    let turns = Arc::new(Mutex::new(HashMap::new()));
    let turn_id = config.turn_id.clone();
    if let Ok(mut guard) = turns.lock() {
        guard.insert(turn_id.clone(), TurnRuntime::new(
            config.slug.clone(), config.harness.clone(), config.prompt.clone(),
            Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None)),
        ));
    }
    let (done, finished) = std::sync::mpsc::channel();
    let candidate_dir = fs::canonicalize(&config.project_dir).ok();
    if let (Some(dir), Ok(mut core)) = (&candidate_dir, crate::state().lock()) {
        core.candidate_auto_approval.insert(dir.clone(), config.auto_approve);
    }
    spawn_acp_turn_thread(Arc::clone(&turns), config, false, move |_| { let _ = done.send(()); });

    let deadline = Instant::now() + timeout;
    let tick = Duration::from_millis(350);
    let result = loop {
        let now = Instant::now();
        if now >= deadline {
            break Err(std::sync::mpsc::RecvTimeoutError::Timeout);
        }
        let wait = (deadline - now).min(tick);
        match finished.recv_timeout(wait) {
            Ok(()) => break Ok(()),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                break Err(std::sync::mpsc::RecvTimeoutError::Disconnected);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(guard) = turns.lock() {
                    if let Some(rt) = guard.get(&turn_id) {
                        on_progress(extract_candidate_progress(&rt.events));
                    }
                }
            }
        }
    };

    if result.is_err() { let _ = cancel_turn(&turns, &turn_id); }
    if let (Some(dir), Ok(mut core)) = (&candidate_dir, crate::state().lock()) {
        core.candidate_auto_approval.remove(dir);
    }
    let final_progress = turns
        .lock()
        .ok()
        .and_then(|g| g.get(&turn_id).map(|rt| extract_candidate_progress(&rt.events)))
        .unwrap_or_default();
    if let Err(err) = result {
        let msg = match err {
            std::sync::mpsc::RecvTimeoutError::Timeout => format!("Candidate timed out after {} seconds", timeout.as_secs()),
            std::sync::mpsc::RecvTimeoutError::Disconnected => "Candidate worker exited unexpectedly".into(),
        };
        return (AcpTurnStatus::Failed, msg, final_progress.tool_calls);
    }
    turns.lock().ok()
        .and_then(|g| g.get(&turn_id).map(|rt| {
            let msg = summarize_candidate_events(&rt.events).unwrap_or_else(|| format!("Candidate finished ({:?})", rt.status));
            (rt.status, msg, final_progress.tool_calls)
        }))
        .unwrap_or((AcpTurnStatus::Failed, "Candidate runtime unavailable".into(), final_progress.tool_calls))
}

fn friendly_tool_activity(tool: &str, message: &str) -> String {
    let lower = tool.trim().to_ascii_lowercase();
    let label = if lower.contains("screenshot") {
        "Inspecting screenshot"
    } else if lower.contains("generate_asset") || lower.contains("generate_image") {
        "Generating visual asset"
    } else if lower.contains("apply_changes") || lower.contains("write") || lower.contains("edit") {
        "Editing screen HTML"
    } else if lower.contains("token") {
        "Reading design tokens"
    } else if lower.contains("read") || lower.contains("context") || lower.contains("spec") {
        "Inspecting project"
    } else if lower.contains("bash") || lower.contains("shell") || lower.contains("command") {
        "Running command"
    } else {
        let clean = tool.trim().rsplit(['/', ':']).next().unwrap_or(tool).trim();
        if !clean.is_empty() {
            return clean.chars().take(42).collect();
        }
        let msg = message.trim();
        if !msg.is_empty() {
            return msg.chars().take(42).collect();
        }
        "Working"
    };
    label.to_owned()
}

fn extract_candidate_progress(events: &[AcpTurnEvent]) -> CandidateProgress {
    let mut seen_tool_ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut tool_calls = 0u32;
    let mut activity: Option<String> = None;
    for ev in events {
        match ev.kind {
            AcpEventKind::Tool => {
                let is_new = match ev.tool_id.as_deref() {
                    Some(id) if !id.is_empty() => seen_tool_ids.insert(id),
                    _ => true,
                };
                if is_new {
                    tool_calls = tool_calls.saturating_add(1);
                }
                let raw = ev.tool_name.as_deref().unwrap_or("");
                activity = Some(friendly_tool_activity(raw, &ev.message));
            }
            AcpEventKind::Status => {
                let trimmed = ev.message.trim();
                if !trimmed.is_empty() {
                    activity = Some(trimmed.chars().take(44).collect());
                }
            }
            AcpEventKind::Text if !ev.message.trim().is_empty() => {
                activity = Some("Writing output…".into());
            }
            _ => {}
        }
    }
    CandidateProgress {
        tool_calls,
        activity: activity.or_else(|| Some("Starting agent…".into())),
    }
}

fn summarize_candidate_events(events: &[AcpTurnEvent]) -> Option<String> {
    let mut text_chunks: Vec<&str> = Vec::new();
    for ev in events.iter().rev() {
        match ev.kind {
            AcpEventKind::Text => text_chunks.push(ev.message.as_str()),
            AcpEventKind::Error if text_chunks.is_empty() && !ev.message.trim().is_empty() => return Some(ev.message.trim().to_string()),
            AcpEventKind::Tool | AcpEventKind::Status if !text_chunks.is_empty() => break,
            _ => {}
        }
    }
    text_chunks.reverse();
    let cleaned = text_chunks.concat().lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("```")).collect::<Vec<_>>().join(" ");
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::{normalize_reasoning_effort as codex_reasoning_effort, AcpSelection};

    fn test_runtime(harness: &str, prompt: &str) -> TurnRuntime {
        TurnRuntime::new("demo".into(), harness.into(), prompt.into(), Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None)))
    }

    #[test]
    fn idle_turn_wakes_for_a_chunk_status_change_and_terminal_tail() {
        use std::future::Future;
        use std::sync::atomic::AtomicUsize;
        use std::task::{Context, Poll, Wake, Waker};

        #[derive(Default)]
        struct WakeCount(AtomicUsize);
        impl Wake for WakeCount {
            fn wake(self: Arc<Self>) { self.0.fetch_add(1, Ordering::Relaxed); }
        }

        let id = "test-wait-for-batch";
        let turns = crate::turns_store();
        turns.lock().unwrap().insert(id.into(), test_runtime("fixture", ""));
        let count = Arc::new(WakeCount::default());
        let waker = Waker::from(count.clone());
        let mut cx = Context::from_waker(&waker);
        let wait = |after, observed| Box::pin(crate::DesignCore::acp_next_batch(id.into(), after, observed));
        let mut pending = wait(0, AcpTurnStatus::Running);
        assert!(pending.as_mut().poll(&mut cx).is_pending());
        assert_eq!(count.0.load(Ordering::Relaxed), 0);
        {
            let mut guard = turns.lock().unwrap();
            let turn = guard.get_mut(id).unwrap();
            turn.emit(id, TurnEvent::Text("a".into()));
            register_permission(turn, id, "p", "Approve?".into(), "edit");
        }
        assert_eq!(count.0.load(Ordering::Relaxed), 1);
        let Poll::Ready(batch) = pending.as_mut().poll(&mut cx) else { panic!("missed chunk") };
        assert_eq!(batch.status, AcpTurnStatus::WaitingPermission);
        assert_eq!(batch.events.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2]);
        let mut pending = wait(2, batch.status);
        assert!(pending.as_mut().poll(&mut cx).is_pending());
        remove_permission(turns, id, "p");
        let Poll::Ready(batch) = pending.as_mut().poll(&mut cx) else { panic!("missed status") };
        assert_eq!(batch.status, AcpTurnStatus::Running);
        assert!(batch.events.is_empty());
        {
            let mut guard = turns.lock().unwrap();
            let turn = guard.get_mut(id).unwrap();
            turn.status = AcpTurnStatus::Completed;
            turn.emit(id, TurnEvent::Status("done".into()));
        }
        let Poll::Ready(batch) = wait(2, batch.status).as_mut().poll(&mut cx) else { panic!("missed tail") };
        assert_eq!(batch.status, AcpTurnStatus::Completed);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0].seq, 3);
        turns.lock().unwrap().remove(id);
    }

    #[test]
    fn answering_a_question_keeps_an_overlapping_permission_pending() {
        let id = "test-overlapping-question-and-permission";
        let turns = crate::turns_store();
        let mut runtime = test_runtime("codex", "Edit");
        let cancelled = Arc::clone(&runtime.cancelled);
        register_permission(&mut runtime, id, "p", "Approve?".into(), "edit");
        turns.lock().unwrap().insert(id.into(), runtime);
        let worker = thread::spawn(move || {
            crate::acp_questions::ask(
                &AcpProtocolContext {
                    turns, turn_id: id, mcp_servers: &json!([]), configured_model: None,
                    allow_unadvertised_model: false, model_prefix: None,
                    cwd: "/tmp", prompt: "", selection: &crate::AcpSelection::default(),
                    interactive: true, steering_stdin: None, auto_approve: false, cancelled: &cancelled,
                },
                "s",
                &json!({"sessionId":"s","mode":"form","message":"Choose",
                    "requestedSchema":{"type":"object","properties":{"confirm":{"type":"boolean"}},
                        "required":["confirm"]}}),
            )
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        let question_id = loop {
            if let Some(question) = turns.lock().unwrap()[id].events.iter()
                .find_map(|event| event.question.as_ref().map(|q| q.id.clone()))
            {
                break question;
            }
            assert!(Instant::now() < deadline);
            thread::yield_now();
        };
        assert_eq!(crate::DesignCore::acp_turn_status(id.into()), AcpTurnStatus::WaitingAnswer);
        assert!(crate::acp_questions::respond(turns, id, "old-question", r#"{"action":"decline"}"#).is_err());
        assert!(crate::acp_questions::respond(turns, id, &question_id, r#"{"action":"accept","content":{}}"#).is_err());
        crate::acp_questions::respond(turns, id, &question_id, r#"{"action":"decline"}"#).unwrap();
        assert_eq!(worker.join().unwrap(), json!({"action":"decline"}));
        assert!(crate::acp_questions::respond(turns, id, &question_id, r#"{"action":"decline"}"#).is_err());
        assert_eq!(crate::DesignCore::acp_turn_status(id.into()), AcpTurnStatus::WaitingPermission);
        remove_permission(turns, id, "p");
        assert_eq!(crate::DesignCore::acp_turn_status(id.into()), AcpTurnStatus::Running);
        turns.lock().unwrap().remove(id);
    }

    #[test]
    fn a_permission_accepts_only_the_first_live_response() {
        use PermissionDecision::{AllowOnce, Deny};
        let mut runtime = test_runtime("codex", "Edit");
        let waiter = register_permission(&mut runtime, "turn", "p", "Approve?".into(), "edit");
        let cancelled = Arc::clone(&runtime.cancelled);
        let turns = Mutex::new(HashMap::from([("turn".to_string(), runtime)]));
        respond_permission(&turns, "turn", "p", Deny).unwrap();
        assert!(respond_permission(&turns, "turn", "p", AllowOnce).is_err());
        assert_eq!(wait_for_permission(&waiter, &cancelled, None), Ok(Some(Deny)));
        remove_permission(&turns, "turn", "p");
        assert!(respond_permission(&turns, "turn", "p", AllowOnce).is_err());
        register_permission(turns.lock().unwrap().get_mut("turn").unwrap(), "turn", "q", "Approve?".into(), "edit");
        cancel_turn(&turns, "turn").unwrap();
        assert!(respond_permission(&turns, "turn", "q", AllowOnce).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_wakes_a_pending_permission_and_kills_the_child() {
        let turn_id = "cancel-turn";
        let cancelled = Arc::new(AtomicBool::new(false));
        let child = Arc::new(Mutex::new(Some(Command::new("sleep").arg("30").spawn().unwrap())));
        let mut runtime = TurnRuntime::new("demo".into(), "codex".into(), "Update the design".into(), Arc::clone(&cancelled), Arc::clone(&child));
        let waiter = register_permission(&mut runtime, turn_id, "perm-1", "Approve changes?".into(), "write_design_files");
        let turns = Mutex::new(HashMap::from([(turn_id.to_string(), runtime)]));
        let (finished, result) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || { let _ = finished.send(wait_for_permission(&waiter, &cancelled, None)); });
        cancel_turn(&turns, turn_id).unwrap();
        assert_eq!(result.recv_timeout(Duration::from_secs(2)).unwrap(), Ok(None));
        worker.join().unwrap();
        assert!(!take_child(&child).unwrap().wait().unwrap().success());
    }

    #[test]
    fn permission_policy_allows_shared_system_when_auto_approve_on() {
        assert_eq!(evaluate_permission("get_context", None, false), Some(PermissionDecision::AllowOnce));
        assert_eq!(evaluate_permission("write_design_files", Some("../secrets.json"), true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("write_design_files", Some("/etc/passwd"), true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("write_design_files", Some(r"C:\Users\secret.txt"), true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("write_design_files", Some(r"\\server\share\secret.txt"), true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("write_design_files", Some("_system/tokens.css"), true), Some(PermissionDecision::AllowOnce));
        assert_eq!(evaluate_permission("write_design_files", Some("_system/tokens.css"), false), None);
    }

    #[test]
    fn ansi_stderr_tracing_lines_are_stripped_and_not_emitted_as_chat_errors() {
        let raw = "\x1b[2m2026-12-04T09:32:34.983931Z\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2mcodex_models_manager::cache\x1b[0m: failed to load models cache: unknown variant `max`";
        let stripped = strip_ansi_codes(raw);
        assert!(!stripped.contains('\x1b'));
        assert!(stripped.contains("codex_models_manager::cache"));
        assert!(is_tracing_diagnostic_line(&stripped));
        assert!(!is_tracing_diagnostic_line("fatal: authentication failed"));

        assert_eq!(codex_reasoning_effort("max"), Some("xhigh"));
        assert_eq!(codex_reasoning_effort("xhigh"), Some("xhigh"));
        assert_eq!(codex_reasoning_effort("low"), Some("low"));
        assert_eq!(codex_reasoning_effort("default"), None);
        assert_eq!(normalize_prefixed_model("openai/openai/gpt-5-mini", "openai/"), "openai/gpt-5-mini");

        #[cfg(unix)]
        {
            let dir = tempfile::tempdir().unwrap();
            let script = r#"
printf '\033[2m2026-12-04T09:32:34Z\033[0m \033[31mERROR\033[0m codex_models_manager::cache: failed to load models cache\n' >&2
read -r init
echo '{"id":1,"result":{"protocolVersion":1}}'
read -r session
echo '{"id":2,"result":{"sessionId":"s1"}}'
read -r prompt
echo '{"method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Model metadata for `gpt-5-mini` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.Clean reply."}}}}'
echo '{"id":3,"result":{"stopReason":"end_turn"}}'
"#;
            let settings = LaneSettings {
                custom_harnesses: vec![CustomAcpHarness {
                    id: "stderr-fixture".into(), label: "Stderr Fixture".into(),
                    command: "/bin/sh".into(), args: vec!["-c".into(), script.into()],
                    inject_mcp: false, ..CustomAcpHarness::default()
                }],
                ..LaneSettings::default()
            };
            let turns = Arc::new(Mutex::new(HashMap::new()));
            let turn_id = "turn-stderr-clean".to_string();
            turns.lock().unwrap().insert(turn_id.clone(), test_runtime("stderr-fixture", "Hello"));
            let (done_tx, done_rx) = std::sync::mpsc::channel();
            spawn_acp_turn_thread(
                Arc::clone(&turns),
                AcpTurnConfig {
                    turn_id: turn_id.clone(), slug: "demo".into(), chat_id: "chat-1".into(),
                    harness: "stderr-fixture".into(), prompt: "Hello".into(),
                    selection: AcpSelection::default(), transcript: None, handoff_summary: None, restart_session: false,
                    auto_approve: true, settings, settings_generation: 0, project_dir: dir.path().to_path_buf(),
                },
                false,
                move |_| { let _ = done_tx.send(()); },
            );
            done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let guard = turns.lock().unwrap();
            let rt = &guard[&turn_id];
            assert_eq!(rt.status, AcpTurnStatus::Completed);
            assert!(!rt.events.iter().any(|ev| ev.kind == AcpEventKind::Error), "{:?}", rt.events);
            let text: String = rt.events.iter().filter(|ev| ev.kind == AcpEventKind::Text).map(|ev| ev.message.as_str()).collect();
            assert_eq!(text, "Clean reply.");
            let stderr_diag = rt.events.iter()
                .find(|ev| ev.kind == AcpEventKind::Status && ev.tool_name.as_deref() == Some("stderr"))
                .expect("stderr should be captured in hidden diagnostics");
            assert!(!stderr_diag.message.contains('\x1b'));
        }
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_prompt_supersede_steering_works_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("agy-steer-fixture.py");
        fs::write(
            &script,
            r#"import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    mid = msg["id"]
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":1,"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.25"}}}), flush=True)
    elif method == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"sessionId":"agy-sess-1"}}), flush=True)
    elif method == "session/prompt":
        if isinstance(mid, int):
            print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Working... "}}}}), flush=True)
            steer_line = sys.stdin.readline()
            steer_msg = json.loads(steer_line)
            assert steer_msg["method"] == "session/prompt"
            assert steer_msg["id"] == "steer-7"
            print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"stopReason":"end_turn"}}), flush=True)
            print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Steered ok!"}}}}), flush=True)
            print(json.dumps({"jsonrpc":"2.0","id":steer_msg["id"],"result":{"stopReason":"end_turn","usage":{"inputTokens":120,"outputTokens":40,"cachedReadTokens":80,"totalTokens":240}}}), flush=True)
            break
"#,
        ).unwrap();
        let settings = LaneSettings {
            custom_harnesses: vec![CustomAcpHarness {
                id: "antigravity-custom".into(), label: "Antigravity Custom".into(), command: "python3".into(),
                args: vec![script.to_string_lossy().into_owned()], inject_mcp: false,
                ..CustomAcpHarness::default()
            }],
            ..LaneSettings::default()
        };
        let turns = Arc::new(Mutex::new(HashMap::new()));
        let turn_id = "turn-agy-steer".to_string();
        turns.lock().unwrap().insert(turn_id.clone(), test_runtime("antigravity-custom", "Remove loading bar"));
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        spawn_acp_turn_thread(
            Arc::clone(&turns),
            AcpTurnConfig {
                turn_id: turn_id.clone(), slug: "demo".into(), chat_id: "chat-agy-1".into(),
                harness: "antigravity-custom".into(), prompt: "Remove loading bar".into(),
                selection: AcpSelection::default(), transcript: None, handoff_summary: None, restart_session: true,
                auto_approve: true, settings, settings_generation: 0, project_dir: dir.path().to_path_buf(),
            },
            true,
            move |_| { let _ = done_tx.send(()); },
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut steered = false;
        while Instant::now() < deadline {
            if steer_turn(&turns, &turn_id, 7, "at the bottom".into()) { steered = true; break; }
            thread::sleep(Duration::from_millis(15));
        }
        assert!(steered, "Antigravity ACP turn must accept mid-turn steering");
        done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let guard = turns.lock().unwrap();
        let rt = &guard[&turn_id];
        assert_eq!(rt.status, AcpTurnStatus::Completed);
        assert!(rt.events.iter().any(|ev| ev.kind == AcpEventKind::Status && ev.tool_name.as_deref() == Some("steerInjected") && ev.message == "7"));
        let text: String = rt.events.iter().filter(|ev| ev.kind == AcpEventKind::Text).map(|ev| ev.message.as_str()).collect();
        assert_eq!(text, "Working... Steered ok!");
        assert!(rt.events.iter().any(|ev| ev.kind == AcpEventKind::Status && ev.tool_name.as_deref() == Some("usage") && ev.message.contains("240")));
    }

    #[test]
    fn codex_runtime_config_sets_plugins_model_and_effort_unless_overridden() {
        let harness = CustomAcpHarness {
            id: "custom-codex".into(), label: "Team Codex".into(), command: "codex-acp".into(),
            model_prefix: Some("openai/".into()), ..CustomAcpHarness::default()
        };
        let mut cmd = Command::new("codex-acp");
        apply_codex_runtime_config(
            &mut cmd, &harness,
            &SpawnHarnessOptions { effort: Some("max"), settings_default_effort: Some("low"), selected_model: Some("gpt-5.4"), probe_only: false, mcp_servers: None },
        );
        let args: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(args.contains(&"features.plugins=false".to_string()), "{args:?}");
        assert!(!args.contains(&"mcp_servers={}".to_string()), "{args:?}");
        assert!(args.contains(&"model=\"openai/gpt-5.4\"".to_string()), "{args:?}");
        assert!(args.contains(&"model_reasoning_effort=\"xhigh\"".to_string()), "{args:?}");
    }

    #[test]
    fn antigravity_profile_isolation_sets_file_token_storage_only_for_isolated_profiles() {
        let env_map = |cmd: &Command| -> HashMap<String, Option<String>> {
            cmd.get_envs()
                .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|val| val.to_string_lossy().into_owned())))
                .collect()
        };

        // Default single-account built-in Antigravity keeps standard OS keychain behavior.
        let standard = CustomAcpHarness {
            id: "antigravity".into(), label: "Antigravity".into(), command: "agy".into(),
            args: vec!["acp".into()], ..CustomAcpHarness::default()
        };
        assert!(is_antigravity_harness(&standard));
        let mut standard_cmd = Command::new("agy");
        apply_antigravity_profile_isolation(&mut standard_cmd, &standard);
        assert!(env_map(&standard_cmd).is_empty());

        // Multi-account custom harness with --gemini-dir gets file token storage + GEMINI_HOME.
        let isolated = CustomAcpHarness {
            id: "antigravity-profile-2".into(), label: "Profile 2".into(), command: "/usr/local/bin/antigravity".into(),
            args: vec!["acp".into(), "--gemini-dir".into(), "/tmp/ag-profile-2".into()],
            ..CustomAcpHarness::default()
        };
        assert!(is_antigravity_harness(&isolated));
        let mut isolated_cmd = Command::new("/usr/local/bin/antigravity");
        apply_antigravity_profile_isolation(&mut isolated_cmd, &isolated);
        let envs = env_map(&isolated_cmd);
        assert_eq!(envs.get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").and_then(|v| v.as_deref()), Some("1"));
        assert_eq!(envs.get("AGY_ACP_FORCE_FILE_STORAGE").and_then(|v| v.as_deref()), Some("1"));
        assert_eq!(envs.get("GEMINI_HOME").and_then(|v| v.as_deref()), Some("/tmp/ag-profile-2"));

        // Explicit user env values take precedence and --gemini-dir=<path> form is supported.
        let mut custom_env = BTreeMap::new();
        custom_env.insert("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "0".into());
        custom_env.insert("GEMINI_HOME".into(), "/tmp/custom-home".into());
        let overridden = CustomAcpHarness {
            id: "antigravity-custom".into(), label: "Custom".into(), command: "agy".into(),
            args: vec!["acp".into(), "--gemini-dir=/tmp/ag-profile-3".into()],
            env: custom_env, ..CustomAcpHarness::default()
        };
        let mut overridden_cmd = Command::new("agy");
        overridden_cmd.envs(&overridden.env);
        apply_antigravity_profile_isolation(&mut overridden_cmd, &overridden);
        let envs = env_map(&overridden_cmd);
        assert_eq!(envs.get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").and_then(|v| v.as_deref()), Some("0"));
        assert_eq!(envs.get("AGY_ACP_FORCE_FILE_STORAGE").and_then(|v| v.as_deref()), Some("1"));
        assert_eq!(envs.get("GEMINI_HOME").and_then(|v| v.as_deref()), Some("/tmp/custom-home"));

        // Non-Antigravity harnesses are untouched.
        let other = CustomAcpHarness {
            id: "codex-custom".into(), label: "Codex".into(), command: "codex-acp".into(),
            args: vec!["--gemini-dir".into(), "/tmp/ignored".into()], ..CustomAcpHarness::default()
        };
        assert!(!is_antigravity_harness(&other));
    }

    #[test]
    #[ignore = "live local ACP streaming smoke test against codex and custom-codex"]
    fn live_codex_and_custom_prefix_streaming_smoke() {
        let settings = crate::paths::read_settings_config().expect("read settings.json");
        let dir = tempfile::tempdir().unwrap();
        let prompt = "What model are you? Reply in one short sentence.";
        let cases = [
            ("codex", "gpt-5-mini", "default"), ("codex", "gpt-5-mini", "low"),
            ("custom-codex", "openai/gpt-5-mini", "default"), ("custom-codex", "openai/gpt-5-mini", "low"),
            ("custom-codex", "openai/gpt-5.4", "low"), ("codex", "gpt-5.4", "low"),
        ];
        for (idx, (harness, model, effort)) in cases.iter().enumerate() {
            let started = Instant::now();
            let turns = Arc::new(Mutex::new(HashMap::new()));
            let turn_id = format!("live-smoke-{idx}");
            turns.lock().unwrap().insert(turn_id.clone(), TurnRuntime::new(
                "smoke-demo".into(), (*harness).into(), prompt.into(),
                Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(None)),
            ));
            let (done_tx, done_rx) = std::sync::mpsc::channel();
            spawn_acp_turn_thread(
                Arc::clone(&turns),
                AcpTurnConfig {
                    turn_id: turn_id.clone(), slug: "smoke-demo".into(), chat_id: format!("smoke-chat-{idx}"),
                    harness: (*harness).into(), prompt: prompt.into(),
                    selection: AcpSelection { model: Some((*model).into()), effort: Some((*effort).into()) },
                    transcript: None, handoff_summary: None, restart_session: true, auto_approve: true,
                    settings: settings.clone(), settings_generation: 0, project_dir: dir.path().to_path_buf(),
                },
                false,
                move |_| { let _ = done_tx.send(()); },
            );
            done_rx.recv_timeout(Duration::from_secs(60)).unwrap_or_else(|_| panic!("{harness} {model} ({effort}) timed out"));
            let elapsed = started.elapsed().as_secs_f64();
            let guard = turns.lock().unwrap();
            let rt = &guard[&turn_id];
            let errors: Vec<&str> = rt.events.iter().filter(|e| e.kind == AcpEventKind::Error).map(|e| e.message.as_str()).collect();
            let text_chunks: Vec<&str> = rt.events.iter().filter(|e| e.kind == AcpEventKind::Text).map(|e| e.message.as_str()).collect();
            let reply: String = text_chunks.concat();
            let stderr_count = rt.events.iter().filter(|e| e.kind == AcpEventKind::Status && e.tool_name.as_deref() == Some("stderr")).count();
            println!("[LIVE] {harness} | {model} | effort={effort} | status={:?} | {elapsed:.2}s | chunks={} | errors={} | stderr_diag={stderr_count} | reply={reply:?}", rt.status, text_chunks.len(), errors.len());
            assert_eq!(rt.status, AcpTurnStatus::Completed, "{harness} {model} ({effort}) failed; errors={errors:?}");
            assert!(errors.is_empty(), "{harness} {model} ({effort}) emitted chat errors: {errors:?}");
            assert!(!reply.contains("Model metadata for"), "{harness} {model} ({effort}) leaked metadata warning: {reply:?}");
            assert!(!reply.trim().is_empty(), "{harness} {model} ({effort}) returned empty reply");
            assert!(!rt.events.iter().any(|ev| ev.message.contains('\x1b')), "{harness} {model} ({effort}) leaked raw ANSI escapes");
        }
    }

    #[cfg(unix)]
    #[test]
    fn terminate_child_kills_process_group_grandchildren_holding_stdout() {
        let dir = tempfile::tempdir().unwrap();
        let harness = CustomAcpHarness {
            id: "wrapper-fixture".into(), label: "Wrapper Fixture".into(),
            command: "/bin/sh".into(), args: vec!["-c".into(), "sleep 30 & echo ready; wait".into()],
            ..CustomAcpHarness::default()
        };
        let mut child = spawn_harness_process(&harness, dir.path(), Stdio::null(), None).unwrap();
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "ready");
        terminate_child(child);
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || { let mut rest = String::new(); let _ = reader.read_line(&mut rest); let _ = tx.send(rest); });
        let rest = rx.recv_timeout(Duration::from_secs(2)).expect("grandchild process kept stdout open after terminate_child");
        assert!(rest.is_empty(), "expected immediate EOF, got {rest:?}");
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_all_children_kills_tracked_process_group_and_grandchildren() {
        use std::os::unix::process::CommandExt;

        let flag = AtomicBool::new(false);
        let pgids = Mutex::new(HashSet::new());

        let mut cmd = Command::new("/bin/sh");
        cmd.process_group(0)
            .args(["-c", "sleep 30 & echo ready; wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().unwrap();
        register_child_pgid_in(&flag, &pgids, child.id());

        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "ready");

        let cleared_warm = AtomicBool::new(false);
        shutdown_children_in(&flag, &pgids, || {
            cleared_warm.store(true, Ordering::SeqCst);
        });

        assert!(flag.load(Ordering::Acquire));
        assert!(cleared_warm.load(Ordering::Acquire));
        assert!(pgids.lock().unwrap().is_empty());

        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut rest = String::new();
            let _ = reader.read_line(&mut rest);
            let _ = tx.send(rest);
        });
        let rest = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("tracked child process group kept stdout open after shutdown");
        assert!(rest.is_empty(), "expected immediate EOF, got {rest:?}");
        assert!(!child.wait().unwrap().success());

        // Any child registered after shutdown is killed immediately rather than tracked.
        let mut late_cmd = Command::new("/bin/sh");
        late_cmd
            .process_group(0)
            .args(["-c", "sleep 30"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut late_child = late_cmd.spawn().unwrap();
        register_child_pgid_in(&flag, &pgids, late_child.id());
        assert!(pgids.lock().unwrap().is_empty());
        assert!(!late_child.wait().unwrap().success());
    }

    #[test]
    fn auto_approves_read_only_builtin_tools_even_without_auto_approve() {
        for tool in [
            "list_projects", "get_context", "get_design_spec", "get_design_tokens",
            "get_design_screenshot", "compile_asset_prompt", "extract_reference_palette",
            "mcp__lane__get_context", "lane_get_design_spec", "lane:get_design_tokens",
        ] {
            assert_eq!(evaluate_permission(tool, None, false), Some(PermissionDecision::AllowOnce), "tool `{tool}`");
        }
        assert_eq!(evaluate_permission("apply_changes", Some("pages/home.html"), false), None);
        assert_eq!(evaluate_permission("get_context", Some("../secret.png"), false), Some(PermissionDecision::Deny));
    }

    #[test]
    fn auto_approves_prefixed_read_only_plugin_tools_but_escalates_writes() {
        for tool in [
            "list_projects", "compile_asset_prompt", "extract_reference_palette",
            "mcp__design__list_projects", "mcp__design__compile_asset_prompt", "mcp__design__extract_reference_palette",
            "design_plugin_list_projects", "design:compile_asset_prompt",
            "mcp__lane__get_design_screenshot", "mcp_lane_get_design_screenshot", "lane:get_design_screenshot",
        ] {
            assert_eq!(evaluate_permission(tool, None, false), Some(PermissionDecision::AllowOnce), "tool `{tool}`");
        }
        for write_tool in [
            "generate_asset", "mcp__design__generate_asset", "crop_reference_asset",
            "mcp__design__crop_reference_asset", "apply_changes", "mcp__design__apply_changes",
        ] {
            assert_eq!(evaluate_permission(write_tool, None, false), None, "tool `{write_tool}`");
        }
    }

    #[test]
    fn denies_home_and_tcc_folder_scans_even_when_auto_approve_is_on() {
        assert_eq!(evaluate_permission("bash: find ~ -name '*.png'", None, true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("bash: find /Users/example -maxdepth 4", None, true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("bash: ls ~/Documents", None, true), Some(PermissionDecision::Deny));
        assert_eq!(evaluate_permission("bash: find ./pages -name '*.html'", None, true), Some(PermissionDecision::AllowOnce));
    }

    #[test]
    fn allows_read_only_access_to_user_mentioned_paths_and_linked_repo_while_blocking_external_writes() {
        let dir = tempfile::tempdir().unwrap();
        let linked = tempfile::tempdir().unwrap();
        let logo_dir = linked.path().join("Marketing").join("logos");
        fs::create_dir_all(&logo_dir).unwrap();
        let logo_file = logo_dir.join("brand.svg");
        fs::write(&logo_file, "<svg/>").unwrap();

        let manifest = serde_json::json!({
            "name": "Stub",
            "pages": [{"id": "page-1", "title": "Page 1"}],
            "frames": [],
            "linked_repo": linked.path().to_string_lossy(),
        });
        fs::write(dir.path().join("manifest.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();

        let prompt = "Use logos from /Users/example/Projects/savery/assets/logos";
        let roots = collect_allowed_read_roots(dir.path(), prompt, None);

        // Read-only tools inside linked repo or explicitly mentioned path are allowed.
        assert_eq!(
            evaluate_permission_with_roots("read_file", Some(&logo_file.to_string_lossy()), true, &roots),
            Some(PermissionDecision::AllowOnce)
        );
        assert_eq!(
            evaluate_permission_with_roots("list_dir", Some("/Users/example/Projects/savery/assets/logos"), true, &roots),
            Some(PermissionDecision::AllowOnce)
        );

        // Writes outside the Lane project remain strictly denied even inside allowed read roots.
        assert_eq!(
            evaluate_permission_with_roots("write_file", Some(&logo_file.to_string_lossy()), true, &roots),
            Some(PermissionDecision::Deny)
        );
        assert_eq!(
            evaluate_permission_with_roots("fileChange", Some("/Users/example/Projects/savery/assets/logos/new.svg"), true, &roots),
            Some(PermissionDecision::Deny)
        );

        // Unrelated external paths and broad $HOME scans remain strictly denied.
        assert_eq!(
            evaluate_permission_with_roots("read_file", Some("/Users/example/OtherSecret/keys.txt"), true, &roots),
            Some(PermissionDecision::Deny)
        );
        assert_eq!(
            evaluate_permission_with_roots("bash: find ~ -name '*.svg'", None, true, &roots),
            Some(PermissionDecision::Deny)
        );

        // Prompt includes the linked repo read-only context.
        let (built, state) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir.path(),
            slug: "stub",
            user_prompt: prompt,
            previous: None,
            has_mcp: true,
            transcript: None,
            handoff_summary: None,
            render_command: None,
        });
        assert!(built.contains("Linked repo (read-only source for logos, assets, tokens):"));
        assert!(built.contains(&*linked.path().to_string_lossy()));
        assert_eq!(state.linked_repo.as_deref(), Some(&*linked.path().to_string_lossy()));
    }

    #[cfg(unix)]
    #[test]
    fn sigterm_kills_tracked_process_group_and_grandchildren() {
        use std::os::unix::process::CommandExt;
        extern "C" { fn kill(pid: i32, sig: i32) -> i32; }

        const CHILD: &str = "LANE_TEST_SIGTERM_CLEANUP";
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let pid_file = dir.path().join("grandchild.pid");
            let mut host = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "acp_process::tests::sigterm_kills_tracked_process_group_and_grandchildren"])
                .env(CHILD, "1")
                .env("LANE_TEST_GRANDCHILD_PID_FILE", &pid_file)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();

            let deadline = Instant::now() + Duration::from_secs(3);
            let mut grandchild_pid: i32 = 0;
            while Instant::now() < deadline {
                if let Ok(raw) = fs::read_to_string(&pid_file) {
                    if let Ok(parsed) = raw.trim().parse::<i32>() {
                        if parsed > 0 { grandchild_pid = parsed; break; }
                    }
                }
                thread::sleep(Duration::from_millis(15));
            }
            assert!(grandchild_pid > 0, "helper did not record grandchild pid");

            // Send SIGTERM to the child host process; its signal handler must tear down the tracked PGID.
            unsafe { let _ = kill(host.id() as i32, 15); }
            let _ = host.wait();

            let exit_deadline = Instant::now() + Duration::from_secs(2);
            let mut exited = false;
            while Instant::now() < exit_deadline {
                if unsafe { kill(grandchild_pid, 0) } != 0 {
                    exited = true;
                    break;
                }
                thread::sleep(Duration::from_millis(15));
            }
            if !exited {
                unsafe { let _ = kill(grandchild_pid, 9); }
            }
            assert!(exited, "SIGTERM handler left grandchild pid {grandchild_pid} alive");
            return;
        }

        let pid_file = std::env::var("LANE_TEST_GRANDCHILD_PID_FILE").unwrap();
        let mut cmd = Command::new("/bin/sh");
        cmd.process_group(0)
            .args(["-c", &format!("sleep 30 >/dev/null 2>&1 & printf '%s\\n' \"$!\" > '{pid_file}'; wait")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().unwrap();
        register_child_pgid(child.id());
        // Park until SIGTERM arrives from the parent test process.
        thread::sleep(Duration::from_secs(10));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn grok_runtime_args_insert_model_and_reasoning_effort_before_stdio() {
        let harness = CustomAcpHarness {
            id: "grok".into(),
            label: "Grok Build".into(),
            command: "grok".into(),
            args: vec!["agent".into(), "stdio".into()],
            ..CustomAcpHarness::default()
        };
        let opts = SpawnHarnessOptions {
            effort: Some("high"),
            settings_default_effort: None,
            selected_model: Some("grok/grok-4"),
            probe_only: false,
            mcp_servers: None,
        };
        assert_eq!(
            grok_runtime_args(&harness, &opts),
            vec!["agent", "-m", "grok-4", "--reasoning-effort", "high", "stdio"]
        );
        let probe_opts = SpawnHarnessOptions { probe_only: true, ..opts };
        assert_eq!(grok_runtime_args(&harness, &probe_opts), vec!["agent", "stdio"]);
    }
}
