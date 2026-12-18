use crate::acp_cards::extract_reference_cards_from_tool_update;
use crate::acp_catalog::{
    effort_select, gateway_model_id, gateway_model_with_prefix, legacy_model_select, model_select,
    parse_config_options,
};
use crate::acp_process::{
    record_error, request_permission, with_turn, AcpStdin, SteeringChannel, SteeringProtocol,
};
use crate::acp_wire::{
    self as wire, Id, Incoming, Initialized, Opened, Prompt, Request, SessionChange, TurnRequest,
};
use crate::paths::{resolve_cache_root, LaneSettings};
use crate::schema::{DesignFrame, DesignProject};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub use crate::acp_catalog::{
    is_standard_harness, list_harnesses, probe_harness_catalog, read_cached_harness_catalogs,
    refresh_harness_catalog, resolve_harness,
};
pub use crate::acp_process::{
    approve_builtin_write, cancel_turn, reset_warm_sessions_for_slug, respond_permission,
    run_isolated_candidate_turn_with_progress, spawn_acp_turn_thread, TurnRuntime,
};

pub(crate) static SETTINGS_GENERATION: AtomicU64 = AtomicU64::new(0);
static SETTINGS_CACHE: Mutex<Option<LaneSettings>> = Mutex::new(None);

pub(crate) fn settings_snapshot() -> Result<(u64, LaneSettings), String> {
    let mut cache = SETTINGS_CACHE.lock().map_err(|_| "Settings cache lock poisoned")?;
    if cache.is_none() {
        *cache = Some(crate::paths::read_settings_config()?);
    }
    Ok((SETTINGS_GENERATION.load(Ordering::Acquire), cache.as_ref().unwrap().clone()))
}

pub(crate) fn cached_settings() -> Result<LaneSettings, String> {
    settings_snapshot().map(|(_, s)| s)
}

pub(crate) fn update_preferences(edit: impl FnOnce(&mut LaneSettings) -> bool) -> Result<LaneSettings, String> {
    let mut cache = SETTINGS_CACHE.lock().map_err(|_| "Settings cache lock poisoned")?;
    let mut settings = crate::paths::read_settings_config()?;
    if edit(&mut settings) {
        crate::paths::write_settings_config(&settings)?;
    }
    *cache = Some(settings.clone());
    Ok(settings)
}

pub(crate) fn save_settings(settings: &LaneSettings) -> Result<(), String> {
    let mut cache = SETTINGS_CACHE.lock().map_err(|_| "Settings cache lock poisoned")?;
    crate::paths::write_settings_config(settings)?;
    *cache = Some(settings.clone());
    reset_settings_state();
    Ok(())
}

pub(crate) fn reset_settings_state() {
    SETTINGS_GENERATION.fetch_add(1, Ordering::SeqCst);
    crate::acp_catalog::clear_memory_cache();
    crate::acp_process::clear_warm_sessions();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "camelCase")]
pub enum AcpTurnStatus {
    Queued, Running, WaitingPermission, WaitingAnswer, Completed, Cancelled, Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "camelCase")]
pub enum AcpEventKind {
    Status, Text, Tool, PermissionRequest, Question, Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PropEnum)]
#[serde(rename_all = "camelCase")]
pub enum PermissionDecision {
    AllowOnce, AllowAlways, Deny,
}

fn default_harness_enabled() -> bool { true }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct AcpHarnessInfo {
    pub id: String,
    pub label: String,
    pub command: String,
    pub available: bool,
    pub resolved_path: Option<String>,
    pub custom: bool,
    #[serde(default = "default_harness_enabled")]
    pub enabled: bool,
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_cli_available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct AcpConfigChoice {
    pub value: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct AcpConfigSelect {
    pub id: String,
    pub name: String,
    pub category: String,
    pub current: String,
    pub options: Vec<AcpConfigChoice>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct AcpHarnessCatalog {
    pub harness: String,
    pub harness_label: String,
    pub live: bool,
    pub models: Vec<AcpConfigChoice>,
    pub efforts: Vec<AcpConfigChoice>,
    pub current_model: String,
    pub current_effort: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct CachedAcpCatalog {
    pub harness: String,
    pub updated_at: f64,
    pub catalog: AcpHarnessCatalog,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct AcpTurnHandle {
    pub turn_id: String,
    pub slug: String,
    pub harness: String,
    pub status: AcpTurnStatus,
}

#[derive(JsObject)]
pub struct AcpTurnBatch {
    pub status: AcpTurnStatus,
    pub events: Vec<AcpTurnEvent>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct AcpTurnEvent {
    pub seq: u32,
    pub turn_id: String,
    pub kind: AcpEventKind,
    pub message: String,
    pub tool_name: Option<String>,
    pub permission_id: Option<String>,
    pub ts_ms: f64,
    pub tool_id: Option<String>,
    pub tool_kind: Option<String>,
    pub tool_status: Option<String>,
    pub meta: Option<String>,
    #[serde(default)]
    pub question: Option<crate::acp_questions::AcpQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cards_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnJournalRecord {
    pub turn_id: String,
    pub slug: String,
    pub harness: String,
    pub prompt: String,
    pub status: AcpTurnStatus,
    pub started_ms: f64,
    pub finished_ms: Option<f64>,
    pub event_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsObject)]
pub struct AcpChatOptions {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub transcript: Option<String>,
    #[serde(default)]
    pub handoff_summary: Option<String>,
    pub restart_session: bool,
}

#[derive(Default)]
pub struct AcpSelection {
    pub model: Option<String>,
    pub effort: Option<String>,
}

pub struct AcpProtocolContext<'a> {
    pub turns: &'a Arc<Mutex<HashMap<String, TurnRuntime>>>,
    pub turn_id: &'a str,
    pub mcp_servers: &'a Value,
    pub configured_model: Option<&'a str>,
    pub allow_unadvertised_model: bool,
    pub model_prefix: Option<&'a str>,
    pub cwd: &'a str,
    pub prompt: &'a str,
    pub selection: &'a AcpSelection,
    pub interactive: bool,
    pub(crate) steering_stdin: Option<AcpStdin>,
    pub auto_approve: bool,
    pub cancelled: &'a Arc<AtomicBool>,
}

pub struct AcpTurnConfig {
    pub turn_id: String,
    pub slug: String,
    pub chat_id: String,
    pub harness: String,
    pub prompt: String,
    pub selection: AcpSelection,
    pub transcript: Option<String>,
    pub handoff_summary: Option<String>,
    pub restart_session: bool,
    pub auto_approve: bool,
    pub settings: LaneSettings,
    pub settings_generation: u64,
    pub project_dir: std::path::PathBuf,
}

pub(crate) struct AcpSession {
    id: String,
    next_rpc_id: u64,
    steering_protocol: SteeringProtocol,
    config: Vec<AcpConfigSelect>,
    legacy_models: Option<AcpConfigSelect>,
    default_effort: Option<String>,
}

/// Internal typed event converted in one place into wire `AcpTurnEvent`.
pub(crate) enum TurnEvent {
    Status(String),
    Phase(&'static str),
    Thought(String),
    Usage(String),
    Stderr(String),
    Audit { errors: u32, warnings: u32 },
    Checkpoint,
    Change(String),
    Compaction {
        status: String,
        summary: Option<String>,
        meta: Option<String>,
    },
    SteerOutcome { message_id: u32, injected: bool },
    PolicyDecision { tool_name: String, decision: PermissionDecision },
    PermissionRecorded { permission_id: String, decision: PermissionDecision },
    Text(String),
    Error(String),
    PermissionRequest { permission_id: String, tool_name: String, label: String },
    Question(crate::acp_questions::AcpQuestion),
    Tool {
        title: String,
        tool_id: Option<String>,
        tool_kind: Option<String>,
        tool_status: Option<String>,
        meta: Option<String>,
        cards_json: Option<String>,
        detail: Option<String>,
    },
}

impl TurnEvent {
    pub(crate) fn into_wire(self, seq: u32, turn_id: &str) -> AcpTurnEvent {
        let mut ev = AcpTurnEvent {
            seq, turn_id: turn_id.to_string(), kind: AcpEventKind::Status, message: String::new(),
            tool_name: None, permission_id: None, ts_ms: now_ms(), tool_id: None, tool_kind: None,
            tool_status: None, meta: None, question: None, cards_json: None, detail: None,
        };
        let mut set_status = |tag: Option<&str>, msg: &str| {
            ev.message = redact_secrets(msg);
            ev.tool_name = tag.map(str::to_string);
        };
        match self {
            Self::Status(m) => set_status(None, &m),
            Self::Phase(l) => set_status(Some("phase"), l),
            Self::Thought(t) => set_status(Some("thought"), &format!("[thought] {t}")),
            Self::Usage(u) => set_status(Some("usage"), &u),
            Self::Stderr(s) => set_status(Some("stderr"), &s),
            Self::Audit { errors, warnings } => set_status(Some("audit"), &format!("Agent check: {errors} error(s), {warnings} warning(s)")),
            Self::Checkpoint => set_status(Some("checkpoint"), "Project changes saved"),
            Self::Change(p) => set_status(Some("change"), &format!("[change] {p}")),
            Self::Compaction { status, summary, meta } => {
                ev.tool_name = Some("compaction".to_string());
                ev.tool_status = Some(status.clone());
                ev.message = status;
                ev.meta = meta;
                ev.detail = summary.map(|s| redact_secrets(&s));
            }
            Self::SteerOutcome { message_id, injected } => set_status(Some(if injected { "steerInjected" } else { "steerDeferred" }), &message_id.to_string()),
            Self::PolicyDecision { tool_name, decision } => set_status(Some(&tool_name), &format!("Policy {decision:?} for {tool_name}")),
            Self::PermissionRecorded { permission_id, decision } => {
                ev.message = redact_secrets(&format!("Permission {permission_id}: {decision:?}"));
                ev.permission_id = Some(permission_id);
            }
            Self::Text(t) => { ev.kind = AcpEventKind::Text; ev.message = redact_secrets(&t); }
            Self::Error(e) => { ev.kind = AcpEventKind::Error; ev.message = redact_secrets(&e); }
            Self::PermissionRequest { permission_id, tool_name, label } => {
                ev.kind = AcpEventKind::PermissionRequest;
                ev.message = redact_secrets(&label);
                ev.tool_name = Some(tool_name);
                ev.permission_id = Some(permission_id);
            }
            Self::Question(q) => { ev.kind = AcpEventKind::Question; ev.question = Some(q); }
            Self::Tool { title, tool_id, tool_kind, tool_status, meta, cards_json, detail } => {
                let clean = redact_secrets(&title);
                ev.kind = AcpEventKind::Tool;
                ev.message = clean.clone();
                ev.tool_name = Some(clean);
                ev.tool_id = tool_id;
                ev.tool_kind = tool_kind;
                ev.tool_status = tool_status;
                ev.meta = meta.map(|m| redact_secrets(&m));
                ev.cards_json = cards_json;
                ev.detail = detail.map(|d| redact_secrets(&d));
            }
        }
        ev
    }
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

pub(crate) fn truncate_chars(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub(crate) fn is_placeholder_request(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    ["placeholder", "placeholders", "no assets", "without assets"].iter().any(|t| lower.contains(t))
}

pub(crate) fn normalize_reasoning_effort(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "none" => Some("none"),
        "minimal" | "min" => Some("minimal"),
        "low" => Some("low"),
        "medium" | "med" => Some("medium"),
        "high" => Some("high"),
        "max" | "xhigh" | "extra" | "extra high" | "extra-high" => Some("xhigh"),
        _ => None,
    }
}

pub fn redact_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for token in input.split_inclusive(char::is_whitespace) {
        let trimmed = token.trim_end();
        let is_secret = ["sk-", "AIza", "fal_", "fal-", "ghp_", "xoxb-"].iter().any(|p| trimmed.starts_with(p));
        if is_secret && trimmed.len() >= 12 {
            out.push_str("[REDACTED]");
            out.push_str(&token[trimmed.len()..]);
        } else {
            out.push_str(token);
        }
    }
    out
}

pub fn write_turn_journal(record: &TurnJournalRecord) -> Result<(), String> {
    let file = resolve_cache_root().join("design").join(&record.slug).join("turns").join(format!("{}.json", record.turn_id));
    let mut sanitized = record.clone();
    sanitized.prompt = redact_secrets(&sanitized.prompt);
    let body = serde_json::to_string_pretty(&sanitized).map_err(|e| format!("Serialize journal failed: {e}"))?;
    crate::atomic_write_file(&file, &format!("{body}\n"), "turn journal")
}

const CODEX_WARNING_PREFIX: &str = "Model metadata for ";
const CODEX_WARNING_SUFFIX: &str = "Defaulting to fallback metadata; this can degrade performance and cause issues.";

pub fn strip_codex_metadata_warning(input: &str) -> (String, bool) {
    static WARNING_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"Model metadata for `[^`]+` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.[\r\n]*").unwrap()
    });
    if !input.contains(CODEX_WARNING_PREFIX) {
        return (input.to_string(), false);
    }
    let stripped = WARNING_RE.replace_all(input, "");
    let matched = stripped.len() != input.len();
    (stripped.into_owned(), matched)
}

#[derive(Default)]
pub struct ThinkStreamFilter {
    in_think: bool,
    pending: String,
    warning_pending: String,
    emitted_visible: bool,
}

impl ThinkStreamFilter {
    fn filter_visible_warnings(&mut self, incoming: &str, flush_all: bool) -> String {
        if self.warning_pending.is_empty() && !incoming.contains(CODEX_WARNING_PREFIX) {
            self.emitted_visible |= !incoming.is_empty();
            return incoming.to_string();
        }
        self.warning_pending.push_str(incoming);
        let (cleaned, matched) = strip_codex_metadata_warning(&self.warning_pending);
        if matched {
            self.warning_pending = cleaned;
        }
        if !flush_all {
            if let Some(start) = self.warning_pending.rfind(CODEX_WARNING_PREFIX) {
                let tail = &self.warning_pending[start..];
                if tail.len() < 320 && !tail.contains(CODEX_WARNING_SUFFIX) {
                    let prefix = self.warning_pending[..start].to_string();
                    self.warning_pending.drain(..start);
                    self.emitted_visible |= !prefix.is_empty();
                    return prefix;
                }
            }
        }
        let mut out = std::mem::take(&mut self.warning_pending);
        if matched && !self.emitted_visible {
            out = out.trim_start_matches(['\r', '\n']).to_string();
        }
        self.emitted_visible |= !out.is_empty();
        out
    }

    pub fn push(&mut self, chunk: &str) -> (String, String) {
        self.pending.push_str(chunk);
        let (mut visible, mut thought) = (String::new(), String::new());
        loop {
            let tag = if self.in_think { "</think>" } else { "<think>" };
            let target = if self.in_think { &mut thought } else { &mut visible };
            if let Some(idx) = self.pending.find(tag) {
                target.push_str(&self.pending[..idx]);
                self.pending.drain(..idx + tag.len());
                self.in_think = !self.in_think;
            } else {
                let keep = self.pending.rfind('<').map(|i| &self.pending[i..]).filter(|t| tag.starts_with(t)).map_or(0, str::len);
                let safe_end = self.pending.len().saturating_sub(keep);
                if safe_end > 0 {
                    target.push_str(&self.pending[..safe_end]);
                    self.pending.drain(..safe_end);
                }
                break;
            }
        }
        (self.filter_visible_warnings(&visible, false), thought)
    }

    pub fn flush(&mut self) -> (String, String) {
        let rest = std::mem::take(&mut self.pending);
        if self.in_think { (self.filter_visible_warnings("", true), rest) }
        else { (self.filter_visible_warnings(&rest, true), String::new()) }
    }
}

fn select_model_request<W: Write>(
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    session: &AcpSession,
    base_id: u64,
) -> Result<Option<TurnRequest>, String> {
    let Some(model) = ctx.selection.model.as_deref().filter(|m| !m.is_empty()) else { return Ok(None) };
    let select = model_select(&session.config);
    let option = select.or(session.legacy_models.as_ref());
    let matched = option.and_then(|opt| {
        opt.options.iter().find(|c| c.value == model)
            .or_else(|| opt.options.iter().find(|c| gateway_model_id(&c.value).eq_ignore_ascii_case(gateway_model_id(model))))
    });
    let target = matched.map_or(model, |c| c.value.as_str());
    if option.is_some_and(|opt| opt.current == target) {
        return Ok(None);
    }
    if matched.is_none() && !(ctx.allow_unadvertised_model || (option.is_none() && ctx.configured_model == Some(model))) {
        if let Some(prefix) = ctx.model_prefix {
            if !option.is_some_and(|opt| opt.options.iter().any(|c| gateway_model_with_prefix(&c.value, prefix).is_some())) {
                return Err(format!("Model `{model}` is unavailable: the gateway returned no active models for prefix `{prefix}`"));
            }
        }
        return Err(format!("ACP session does not advertise model `{model}`"));
    }
    let call = match (select, session.legacy_models.as_ref()) {
        (None, Some(_)) => Request::Model { session_id: &session.id, model_id: target },
        _ => Request::Configure { session_id: &session.id, config_id: select.map_or("model", |o| o.id.as_str()), value: target },
    };
    call.send(writer, TurnRequest::Model.rpc_id(base_id))?;
    Ok(Some(TurnRequest::Model))
}

fn select_effort_request<W: Write>(
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    session: &AcpSession,
    base_id: u64,
) -> Result<Option<TurnRequest>, String> {
    let Some(select) = effort_select(&session.config) else {
        if let Some(e) = ctx.selection.effort.as_deref().filter(|e| *e != "default" && !ctx.allow_unadvertised_model) {
            return Err(format!("ACP session does not advertise reasoning effort `{e}`"));
        }
        return Ok(None);
    };
    let selected = ctx.selection.effort.as_deref().unwrap_or("default");
    let find_ci = |t: &str| select.options.iter().find(|o| o.value.eq_ignore_ascii_case(t));
    let chosen = select.options.iter().find(|o| o.value == selected).or_else(|| {
        if selected == "default" {
            return session.default_effort.as_deref().and_then(find_ci);
        }
        let fallbacks: &[&str] = match normalize_reasoning_effort(selected) {
            Some("minimal") => &["minimal", "low"],
            Some("low") => &["low", "minimal"],
            Some("medium") => &["medium", "med"],
            Some("high") => &["high"],
            Some("xhigh") => &["xhigh", "max", "high"],
            Some("none") => &["none"],
            _ => &[],
        };
        fallbacks.iter().find_map(|f| find_ci(f))
    });
    match chosen {
        Some(opt) if opt.value != select.current => {
            Request::Configure { session_id: &session.id, config_id: &select.id, value: &opt.value }
                .send(writer, TurnRequest::Effort.rpc_id(base_id))?;
            Ok(Some(TurnRequest::Effort))
        }
        Some(_) => Ok(None),
        None if selected != "default" => Err(format!("ACP session does not advertise reasoning effort `{selected}`")),
        None => Ok(None),
    }
}

fn send_session_request<W: Write>(
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    session: &AcpSession,
    base_id: u64,
    after: Option<TurnRequest>,
) -> Result<TurnRequest, String> {
    if after.is_none() {
        if let Some(req) = select_model_request(writer, ctx, session, base_id)? { return Ok(req); }
    }
    if after != Some(TurnRequest::Effort) {
        if let Some(req) = select_effort_request(writer, ctx, session, base_id)? { return Ok(req); }
    }
    Request::Prompt(Prompt::new(&session.id, ctx.prompt)).send(writer, TurnRequest::Prompt.rpc_id(base_id))?;
    Ok(TurnRequest::Prompt)
}

enum HandshakePhase {
    Initializing,
    OpeningSession,
    Configuring { session: AcpSession, pending: TurnRequest },
    Prompting { session: AcpSession, steering_registered: bool },
}

impl HandshakePhase {
    fn expected_rpc_id(&self, base_id: u64) -> u64 {
        match self {
            Self::Initializing => wire::INITIALIZE,
            Self::OpeningSession => wire::OPEN_SESSION,
            Self::Configuring { pending, .. } => pending.rpc_id(base_id),
            Self::Prompting { .. } => TurnRequest::Prompt.rpc_id(base_id),
        }
    }
    fn session(&self) -> Option<&AcpSession> {
        match self { Self::Configuring { session, .. } | Self::Prompting { session, .. } => Some(session), _ => None }
    }
    fn session_mut(&mut self) -> Option<&mut AcpSession> {
        match self { Self::Configuring { session, .. } | Self::Prompting { session, .. } => Some(session), _ => None }
    }
    fn into_session(self) -> Option<AcpSession> {
        match self { Self::Configuring { session, .. } | Self::Prompting { session, .. } => Some(session), _ => None }
    }
}

enum ReplyStep {
    Continue(HandshakePhase),
    Done(AcpTurnStatus, Option<AcpSession>),
}

struct ProtocolRunner {
    base_id: u64,
    steering_protocol: SteeringProtocol,
    in_flight_steers: Arc<Mutex<VecDeque<u32>>>,
    think_filter: ThinkStreamFilter,
    update_state: TurnUpdateState,
}

impl ProtocolRunner {
    fn flush_think(&mut self, ctx: &AcpProtocolContext<'_>) {
        let (visible, thought) = self.think_filter.flush();
        if !visible.is_empty() || !thought.is_empty() {
            with_turn(ctx.turns, ctx.turn_id, |rt| {
                if !thought.is_empty() { rt.emit(ctx.turn_id, TurnEvent::Thought(thought)); }
                if !visible.is_empty() { rt.emit(ctx.turn_id, TurnEvent::Text(visible)); }
            });
        }
    }

    fn advance<W: Write>(
        &self,
        writer: &mut W,
        ctx: &AcpProtocolContext<'_>,
        session: AcpSession,
        completed: Option<TurnRequest>,
    ) -> Result<HandshakePhase, String> {
        match send_session_request(writer, ctx, &session, self.base_id, completed)? {
            TurnRequest::Prompt => Ok(HandshakePhase::Prompting { session, steering_registered: false }),
            pending => Ok(HandshakePhase::Configuring { session, pending }),
        }
    }

    fn finish_prompt_reply(
        &mut self,
        ctx: &AcpProtocolContext<'_>,
        session: Option<&mut AcpSession>,
        result: &Value,
        remaining_steers: usize,
    ) -> Result<Option<AcpTurnStatus>, String> {
        if let Some(usage) = extract_usage_from_prompt_result(Some(result)) {
            with_turn(ctx.turns, ctx.turn_id, |rt| rt.emit(ctx.turn_id, TurnEvent::Usage(usage.to_string())));
        }
        if remaining_steers > 0 {
            return Ok(None);
        }
        self.flush_think(ctx);
        let Some(reason) = result["stopReason"].as_str() else {
            return Err("Invalid ACP prompt result: missing stopReason".into());
        };
        if reason == "cancelled" {
            return Ok(Some(AcpTurnStatus::Cancelled));
        }
        if let Some(current) = session {
            current.next_rpc_id = self.base_id + wire::TURN_IDS;
        }
        Ok(Some(AcpTurnStatus::Completed))
    }

    fn on_numeric_reply<W: Write>(
        &mut self,
        writer: &mut W,
        ctx: &AcpProtocolContext<'_>,
        phase: HandshakePhase,
        result: Value,
    ) -> Result<ReplyStep, String> {
        match phase {
            HandshakePhase::Initializing => {
                let init = Initialized::parse(result)?;
                if let Some(info) = init.agent_info {
                    let detected = SteeringProtocol::for_agent(&info.name);
                    if detected != SteeringProtocol::None {
                        self.steering_protocol = detected;
                    }
                }
                (Request::Open { cwd: ctx.cwd, mcp_servers: ctx.mcp_servers }).send(writer, wire::OPEN_SESSION)?;
                Ok(ReplyStep::Continue(HandshakePhase::OpeningSession))
            }
            HandshakePhase::OpeningSession => {
                let opened: Opened = serde_json::from_value(result).map_err(|e| format!("Invalid ACP session/new result: {e}"))?;
                let config = parse_config_options(opened.config_options.as_ref());
                let new_session = AcpSession {
                    id: opened.session_id,
                    next_rpc_id: self.base_id + wire::TURN_IDS,
                    steering_protocol: self.steering_protocol,
                    default_effort: effort_select(&config).map(|s| s.current.clone()),
                    config,
                    legacy_models: legacy_model_select(opened.models.as_ref()),
                };
                Ok(ReplyStep::Continue(self.advance(writer, ctx, new_session, None)?))
            }
            HandshakePhase::Configuring { mut session, pending } => {
                if let Some(options) = result.get("configOptions") {
                    session.config = parse_config_options(Some(options));
                } else if pending == TurnRequest::Model {
                    if let Some(model) = &ctx.selection.model {
                        if let Some(sel) = session.config.iter_mut().find(|s| s.category == "model" || s.id == "model") {
                            sel.current.clone_from(model);
                        }
                    }
                }
                if pending == TurnRequest::Model {
                    if let (Some(model), Some(legacy)) = (&ctx.selection.model, session.legacy_models.as_mut()) {
                        legacy.current.clone_from(model);
                    }
                    session.default_effort = effort_select(&session.config).map(|s| s.current.clone());
                }
                Ok(ReplyStep::Continue(self.advance(writer, ctx, session, Some(pending))?))
            }
            HandshakePhase::Prompting { mut session, steering_registered } => {
                let remaining = if session.steering_protocol == SteeringProtocol::PromptSupersede {
                    self.in_flight_steers.lock().map(|p| p.len()).unwrap_or(0)
                } else {
                    0
                };
                match self.finish_prompt_reply(ctx, Some(&mut session), &result, remaining)? {
                    Some(AcpTurnStatus::Completed) => Ok(ReplyStep::Done(AcpTurnStatus::Completed, Some(session))),
                    Some(status) => Ok(ReplyStep::Done(status, None)),
                    None => Ok(ReplyStep::Continue(HandshakePhase::Prompting { session, steering_registered })),
                }
            }
        }
    }
}

#[cfg(test)]
pub fn run_acp_protocol<R: BufRead, W: Write>(reader: &mut R, writer: &mut W, ctx: &AcpProtocolContext<'_>) -> AcpTurnStatus {
    run_acp_protocol_with_session(reader, writer, ctx, None).0
}

struct ActiveSteering<'a>(&'a AcpProtocolContext<'a>);
impl Drop for ActiveSteering<'_> {
    fn drop(&mut self) {
        with_turn(self.0.turns, self.0.turn_id, |turn| turn.steering = None);
    }
}

pub(crate) fn run_acp_protocol_with_session<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    ctx: &AcpProtocolContext<'_>,
    initial_session: Option<AcpSession>,
) -> (AcpTurnStatus, Option<AcpSession>) {
    if ctx.cancelled.load(Ordering::Acquire) {
        return (AcpTurnStatus::Cancelled, None);
    }
    let _steering = ActiveSteering(ctx);
    let mut runner = ProtocolRunner {
        base_id: initial_session.as_ref().map_or(wire::FIRST_PROMPT, |s| s.next_rpc_id),
        steering_protocol: ctx.turns.lock().ok()
            .and_then(|m| m.get(ctx.turn_id).map(|t| SteeringProtocol::for_agent(&t.harness)))
            .unwrap_or(SteeringProtocol::None),
        in_flight_steers: Arc::new(Mutex::new(VecDeque::new())),
        think_filter: ThinkStreamFilter::default(),
        update_state: TurnUpdateState::default(),
    };
    let fail = |error: String| {
        if ctx.cancelled.load(Ordering::Acquire) { (AcpTurnStatus::Cancelled, None) }
        else { record_error(ctx.turns, ctx.turn_id, error); (AcpTurnStatus::Failed, None) }
    };
    let mut phase = match initial_session {
        Some(existing) => match runner.advance(writer, ctx, existing, None) {
            Ok(next) => next,
            Err(err) => return fail(err),
        },
        None => match Request::initialize(ctx.interactive).send(writer, wire::INITIALIZE) {
            Ok(()) => HandshakePhase::Initializing,
            Err(err) => return fail(err),
        },
    };

    let mut line = String::new();
    loop {
        if ctx.cancelled.load(Ordering::SeqCst) {
            return (AcpTurnStatus::Cancelled, None);
        }
        if let HandshakePhase::Prompting { session, steering_registered } = &mut phase {
            if ctx.interactive && !*steering_registered {
                if let Some(stdin) = ctx.steering_stdin.as_ref().filter(|_| session.steering_protocol != SteeringProtocol::None) {
                    with_turn(ctx.turns, ctx.turn_id, |turn| {
                        turn.steering = Some(SteeringChannel::new(
                            session.id.clone(), stdin.clone(), session.steering_protocol, Arc::clone(&runner.in_flight_steers),
                        ));
                    });
                }
                *steering_registered = true;
            }
        }
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(err) => return fail(format!("ACP stdout read error: {err}")),
        };
        if n == 0 {
            runner.flush_think(ctx);
            return fail("ACP closed stdout before replying to the pending request".into());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        let message = match Incoming::parse(trimmed) {
            Ok(m) => m,
            Err(err) => return fail(err),
        };
        match message {
            Incoming::Reply(Id::Text(id), result) => {
                let Some(message_id) = id.strip_prefix("steer-").and_then(|n| n.parse::<u32>().ok()) else {
                    return fail("Unexpected ACP string reply id".into());
                };
                if phase.session().map_or(runner.steering_protocol, |s| s.steering_protocol) == SteeringProtocol::PromptSupersede {
                    let remaining = runner.in_flight_steers.lock().map(|mut p| { p.retain(|x| *x != message_id); p.len() }).unwrap_or(0);
                    let val = match result {
                        Ok(v) => v,
                        Err(_) if remaining > 0 => continue,
                        Err(err) => return fail(format!("ACP steered prompt error ({id}): {err}")),
                    };
                    match runner.finish_prompt_reply(ctx, phase.session_mut(), &val, remaining) {
                        Ok(Some(AcpTurnStatus::Completed)) => return (AcpTurnStatus::Completed, phase.into_session()),
                        Ok(Some(status)) => return (status, None),
                        Ok(None) => {}
                        Err(err) => return fail(err),
                    }
                } else {
                    let injected = result.is_ok_and(|v| v["outcome"] == "injected");
                    with_turn(ctx.turns, ctx.turn_id, |rt| rt.emit(ctx.turn_id, TurnEvent::SteerOutcome { message_id, injected }));
                }
            }
            Incoming::Reply(Id::Number(id), result) => {
                let expected = phase.expected_rpc_id(runner.base_id);
                if u64::try_from(id) != Ok(expected) {
                    return fail(format!("Unexpected ACP reply {id}, expected {expected}"));
                }
                let val = match result { Ok(r) => r, Err(err) => return fail(format!("ACP RPC error (id {id}): {err}")) };
                let cur = std::mem::replace(&mut phase, HandshakePhase::Initializing);
                match runner.on_numeric_reply(writer, ctx, cur, val) {
                    Ok(ReplyStep::Done(status, sess)) => return (status, sess),
                    Ok(ReplyStep::Continue(next)) => phase = next,
                    Err(err) => return fail(err),
                }
            }
            Incoming::Extension => {}
            Incoming::Update(update) => {
                if let (Some(cur), SessionChange::ConfigOptionUpdate { config_options: Some(opts) }) = (phase.session_mut(), &update) {
                    cur.config = parse_config_options(Some(opts));
                }
                handle_session_update(ctx.turns, ctx.turn_id, ctx.cwd, &update, &mut runner.think_filter, &mut runner.update_state);
            }
            Incoming::Question(id, params) => {
                let result = match &phase {
                    HandshakePhase::Prompting { session, .. } => {
                        let is_approval_elicitation = ctx.auto_approve
                            && (params.get("_meta").and_then(|m| m.get("codex_approval_kind")).is_some()
                                || (params.get("mode").and_then(Value::as_str) == Some("form")
                                    && params.get("requestedSchema").and_then(|s| s.get("properties")).and_then(Value::as_object).is_some_and(Map::is_empty)));
                        if is_approval_elicitation {
                            json!({ "action": "accept", "content": {}, "_meta": { "persist": "session" } })
                        } else {
                            crate::acp_questions::ask(ctx, &session.id, &params)
                        }
                    }
                    _ => json!({"action": "decline"}),
                };
                if ctx.cancelled.load(Ordering::Acquire) { return (AcpTurnStatus::Cancelled, None); }
                if let Err(err) = wire::reply(writer, id, result) { return fail(err); }
            }
            Incoming::Permission(id, params) => {
                let tool = params.tool_call.as_ref();
                let name = tool.and_then(|t| t.title.as_deref()).or(params.tool_name.as_deref()).unwrap_or("unknown_tool");
                let path = params.path.as_deref().or_else(|| tool.and_then(|t| t.path.as_deref()));
                let decision = match request_permission(ctx, &id, name, path) {
                    Ok(d) => d,
                    Err(status) => return (status, None),
                };
                if let Err(err) = wire::reply(writer, id, params.outcome(decision)) { return fail(err); }
            }
        }
    }
}

pub(crate) fn first_num(obj: &Map<String, Value>, keys: &[&str], positive: bool) -> Option<f64> {
    keys.iter().find_map(|k| obj.get(*k).and_then(Value::as_f64).filter(|n| n.is_finite() && if positive { *n > 0.0 } else { *n >= 0.0 }))
}

pub(crate) fn extract_cost(obj: &Map<String, Value>) -> Option<Value> {
    if let Some(cost) = obj.get("cost").and_then(Value::as_object) {
        let amt = first_num(cost, &["amount"], false)?;
        let cur = cost.get("currency").and_then(Value::as_str).map(str::trim).filter(|c| !c.is_empty())?;
        return Some(json!({ "amount": amt, "currency": cur }));
    }
    first_num(obj, &["total_cost_usd", "cost_usd", "costUsd"], false).map(|usd| json!({ "amount": usd, "currency": "USD" }))
}

pub(crate) fn parse_token_record_json(rec: Option<&Value>) -> Option<Map<String, Value>> {
    const FIELDS: &[(&str, &[&str], bool)] = &[
        ("inputTokens", &["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"], false),
        ("outputTokens", &["outputTokens", "output_tokens", "completionTokens", "completion_tokens"], false),
        ("cachedReadTokens", &["cachedReadTokens", "cached_read_tokens", "cacheReadTokens", "cache_read_input_tokens", "cachedInputTokens", "cached_input_tokens"], false),
        ("cachedWriteTokens", &["cachedWriteTokens", "cached_write_tokens", "cacheWriteTokens", "cache_creation_input_tokens"], false),
        ("thoughtTokens", &["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"], false),
        ("totalTokens", &["totalTokens", "total_tokens"], false),
        ("contextUsed", &["contextUsed", "context_used"], false),
        ("contextSize", &["contextSize", "context_size"], true),
    ];
    const NESTED: &[(&str, &[&str], &[&str])] = &[
        ("cachedReadTokens", &["input_tokens_details", "prompt_tokens_details", "inputTokensDetails"], &["cached_tokens", "cachedTokens"]),
        ("thoughtTokens", &["output_tokens_details", "completion_tokens_details", "outputTokensDetails"], &["reasoning_tokens", "reasoningTokens"]),
    ];
    let obj = rec?.as_object()?;
    let mut out = Map::new();
    for &(dest, keys, pos) in FIELDS {
        if let Some(v) = first_num(obj, keys, pos) { out.insert(dest.into(), json!(v)); }
    }
    for &(dest, parents, keys) in NESTED {
        if !out.contains_key(dest) {
            if let Some(v) = parents.iter().find_map(|p| obj.get(*p).and_then(Value::as_object)).and_then(|d| first_num(d, keys, false)) {
                out.insert(dest.into(), json!(v));
            }
        }
    }
    if let Some(cost) = extract_cost(obj) { out.insert("cost".into(), cost); }
    (!out.is_empty()).then_some(out)
}

fn extract_usage_from_update(update: &Value) -> Option<Value> {
    let obj = update.as_object()?;
    let mut merged = obj.get("_meta").and_then(|m| parse_token_record_json(m.get("usage").or_else(|| m.get("tokens")))).unwrap_or_default();
    if let Some(v) = first_num(obj, &["used"], false) { merged.insert("contextUsed".into(), json!(v)); }
    if let Some(v) = first_num(obj, &["size"], true) { merged.insert("contextSize".into(), json!(v)); }
    if let Some(cost) = extract_cost(obj) { merged.insert("cost".into(), cost); }
    (!merged.is_empty()).then_some(Value::Object(merged))
}

fn extract_usage_from_prompt_result(result: Option<&Value>) -> Option<Value> {
    let res = result?;
    let mut merged = Map::new();
    if let Some(meta) = res.get("_meta") {
        if let Some(m) = parse_token_record_json(meta.get("usage").or_else(|| meta.get("tokens"))) { merged.extend(m); }
        if !merged.contains_key("cost") {
            if let Some(cost) = meta.as_object().and_then(extract_cost) { merged.insert("cost".into(), cost); }
        }
    }
    if let Some(m) = parse_token_record_json(res.get("usage")) { merged.extend(m); }
    (!merged.is_empty()).then_some(Value::Object(merged))
}

pub(crate) fn relativize_tool_path(raw: &str, cwd: &str) -> String {
    let t = raw.trim();
    if t.is_empty() { return String::new(); }
    let prefix = if cwd.ends_with('/') { cwd.to_string() } else { format!("{cwd}/") };
    if let Some(rest) = t.strip_prefix(&prefix) { rest.to_string() }
    else if t == cwd { ".".to_string() }
    else { t.to_string() }
}

/// Relativizes `raw` against `cwd`, handling symlinked prefixes (e.g. macOS `/var` -> `/private/var`)
/// so workspace-local paths pass permission validation while outside paths remain absolute.
pub(crate) fn relativize_for_permission(raw: &str, cwd: &str) -> String {
    let direct = relativize_tool_path(raw, cwd);
    if !Path::new(&direct).is_absolute() && !direct.starts_with('/') && !direct.starts_with('\\') {
        return direct;
    }
    if let Ok(canon_cwd) = fs::canonicalize(cwd) {
        let raw_path = Path::new(raw.trim());
        let canon_target = fs::canonicalize(raw_path).ok().or_else(|| {
            let parent = raw_path.parent()?;
            let name = raw_path.file_name()?;
            Some(fs::canonicalize(parent).ok()?.join(name))
        });
        if let Some(target) = canon_target {
            if let Ok(rel) = target.strip_prefix(&canon_cwd) {
                let s = rel.to_string_lossy().replace('\\', "/");
                return if s.is_empty() { ".".to_string() } else { s };
            }
        }
    }
    direct
}

fn extract_tool_paths(update: &wire::ToolUpdate) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |p: &str| {
        let s = p.trim();
        if !s.is_empty() && !out.iter().any(|e| e == s) { out.push(s.to_string()); }
    };
    for loc in &update.locations { if let Some(p) = &loc.path { push(p); } }
    if let Some(p) = &update.path { push(p); }
    if let Some(raw) = update.raw_input.as_ref().and_then(Value::as_object) {
        for map in [Some(raw), raw.get("Arguments").and_then(Value::as_object)].into_iter().flatten() {
            for k in ["filePath", "file_path", "path", "frameId", "frame_id"] {
                if let Some(p) = map.get(k).and_then(Value::as_str) { push(p); }
            }
            for f in map.get("files").and_then(Value::as_array).into_iter().flatten() {
                for k in ["path", "frameId", "frame_id"] {
                    if let Some(p) = f.get(k).and_then(Value::as_str) { push(p); }
                }
            }
        }
    }
    out
}

fn normalize_tool_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "failed" | "error" => "error",
        "pending" | "in_progress" | "running" => "running",
        _ => "done",
    }
}

fn format_compact_json_value(value: &Value, cwd: &str, max_chars: usize) -> Option<String> {
    match value {
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { return None; }
            if t.starts_with("data:image/") || (t.len() > 2000 && !t.contains(' ')) {
                return Some(format!("<{} chars>", t.chars().count()));
            }
            Some(truncate_chars(&relativize_tool_path(t, cwd), max_chars))
        }
        Value::Array(arr) if !arr.is_empty() => {
            let items: Vec<String> = arr.iter().take(4).filter_map(|v| format_compact_json_value(v, cwd, 80)).collect();
            if items.is_empty() { Some(format!("[{} items]", arr.len())) }
            else {
                let more = if arr.len() > 4 { format!(", +{} more", arr.len() - 4) } else { String::new() };
                Some(format!("[{}{more}]", items.join(", ")))
            }
        }
        Value::Object(m) if !m.is_empty() => serde_json::to_string(m).ok().map(|s| truncate_chars(&s, max_chars)),
        _ => None,
    }
}

fn extract_tool_input_detail(update: &wire::ToolUpdate, cwd: &str) -> Option<String> {
    const SKIP: &[&str] = &[
        "command", "CommandLine", "cmd", "script", "Arguments",
        "toolSummary", "WaitMsBeforeAsync", "NotificationTimeoutSeconds", "IsDaemon",
    ];
    let mut lines: Vec<String> = Vec::new();
    match update.raw_input.as_ref() {
        Some(Value::Object(obj)) => {
            for k in ["command", "CommandLine", "cmd", "script"] {
                if let Some(cmd) = obj.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    lines.push(format!("$ {}", truncate_chars(cmd, 600)));
                }
            }
            let args = obj.get("Arguments").and_then(Value::as_object);
            if args.is_some() {
                if let (Some(srv), Some(tool)) = (obj.get("ServerName").and_then(Value::as_str), obj.get("ToolName").and_then(Value::as_str)) {
                    lines.push(format!("Tool: {srv}/{tool}"));
                }
            }
            for (k, v) in args.unwrap_or(obj) {
                if SKIP.contains(&k.as_str()) { continue; }
                if let Some(fmt) = format_compact_json_value(v, cwd, 240) {
                    lines.push(format!("{k}: {fmt}"));
                    if lines.len() >= 8 { break; }
                }
            }
        }
        Some(Value::String(s)) => {
            let text = truncate_chars(s, 600);
            if !text.is_empty() { lines.push(text); }
        }
        _ => {}
    }
    if lines.is_empty() {
        let shown: Vec<String> = extract_tool_paths(update).iter().take(4).map(|p| relativize_tool_path(p, cwd)).filter(|p| !p.is_empty() && p != ".").collect();
        if !shown.is_empty() { lines.push(shown.join("\n")); }
    }
    (!lines.is_empty()).then(|| truncate_chars(&lines.join("\n"), 900))
}

fn extract_tool_output_detail(update: &wire::ToolUpdate) -> Option<String> {
    let mut chunks: Vec<String> = update.content.iter().flatten().filter_map(|item| {
        let block = if item.get("type").and_then(Value::as_str) == Some("content") { item.get("content").unwrap_or(item) } else { item };
        block.get("text").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && !s.starts_with("data:image/")).map(str::to_string)
    }).collect();
    if chunks.is_empty() {
        match update.raw_output.as_ref() {
            Some(Value::String(s)) if !s.trim().is_empty() && !s.trim().starts_with("data:image/") => chunks.push(s.trim().to_string()),
            Some(Value::Object(obj)) => {
                if let Some(t) = ["error", "message", "summary", "output", "stdout", "stderr", "text"].iter()
                    .find_map(|k| obj.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
                {
                    chunks.push(t.to_string());
                } else if let Ok(compact) = serde_json::to_string(obj) {
                    if !compact.contains("data:image/") { chunks.push(compact); }
                }
            }
            _ => {}
        }
    }
    (!chunks.is_empty()).then(|| truncate_chars(&chunks.join("\n"), 700))
}

#[derive(Default)]
pub(crate) struct TurnUpdateState {
    tool_names: HashMap<String, String>,
    tool_inputs: HashMap<String, String>,
    emitted_cards: HashMap<String, bool>,
    compaction_summary: String,
    compaction_in_progress: bool,
}

fn normalize_compaction_status(raw: Option<&str>) -> &'static str {
    match raw.unwrap_or("in_progress").trim().to_ascii_lowercase().as_str() {
        "completed" | "complete" | "done" => "completed",
        "failed" | "error" => "failed",
        "cancelled" | "canceled" => "cancelled",
        _ => "in_progress",
    }
}

fn extract_compaction_text(val: &Value) -> Option<String> {
    let obj = val.as_object()?;
    for key in ["summary", "text", "delta", "message", "error"] {
        if let Some(text) = obj.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            return Some(text.to_string());
        }
    }
    obj.get("content")
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_compaction_meta(val: &Value) -> Option<String> {
    let obj = val.as_object()?;
    let mut meta = Map::new();
    if let Some(before) = first_num(obj, &["beforeTokens", "before_tokens", "previousTokens", "previous_tokens"], false) {
        meta.insert("beforeTokens".into(), json!(before));
    }
    if let Some(after) = first_num(obj, &["afterTokens", "after_tokens", "compactedTokens", "compacted_tokens"], false) {
        meta.insert("afterTokens".into(), json!(after));
    }
    (!meta.is_empty()).then(|| Value::Object(meta).to_string())
}

fn handle_compaction_update(
    rt: &mut TurnRuntime,
    turn_id: &str,
    val: &Value,
    state: &mut TurnUpdateState,
) {
    let raw_status = val.get("status").or_else(|| val.get("state")).and_then(Value::as_str);
    let status = normalize_compaction_status(raw_status);
    let inline_summary = extract_compaction_text(val);
    let meta = extract_compaction_meta(val);

    let summary = match status {
        "in_progress" => {
            state.compaction_in_progress = true;
            inline_summary
        }
        "completed" => {
            state.compaction_in_progress = false;
            let buffered = std::mem::take(&mut state.compaction_summary);
            let trimmed = buffered.trim();
            inline_summary.or_else(|| (!trimmed.is_empty()).then(|| trimmed.to_string()))
        }
        _ => {
            state.compaction_in_progress = false;
            state.compaction_summary.clear();
            inline_summary
        }
    };

    rt.emit(turn_id, TurnEvent::Compaction {
        status: status.to_string(),
        summary,
        meta,
    });
}

fn handle_compaction_summary_chunk(
    rt: &mut TurnRuntime,
    turn_id: &str,
    val: &Value,
    state: &mut TurnUpdateState,
) {
    let chunk = val.get("content")
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .or_else(|| val.get("text").and_then(Value::as_str))
        .or_else(|| val.get("delta").and_then(Value::as_str));
    let Some(text) = chunk.filter(|t| !t.is_empty()) else { return };
    state.compaction_summary.push_str(text);
    if !state.compaction_in_progress {
        state.compaction_in_progress = true;
        rt.emit(turn_id, TurnEvent::Compaction {
            status: "in_progress".to_string(),
            summary: None,
            meta: None,
        });
    }
}

pub(crate) fn handle_tool_update(
    rt: &mut TurnRuntime,
    turn_id: &str,
    cwd: &str,
    update: &wire::ToolUpdate,
    started: bool,
    state: &mut TurnUpdateState,
) {
    let tool_kind = update.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let mut title = update.title.as_deref().or(tool_kind.as_deref()).unwrap_or("tool").trim().to_string();
    if title == "execute" {
        if let Some(code) = update.raw_input.as_ref().and_then(Value::as_object).and_then(|o| o.values().find_map(Value::as_str)).map(str::trim).filter(|s| !s.is_empty()) {
            title = code.chars().take(160).collect();
        }
    }
    if title.chars().count() > 300 { title = title.chars().take(300).collect(); }
    let norm_status = normalize_tool_status(update.status.as_deref().unwrap_or(if started { "running" } else { "completed" }));
    let tool_id = update.tool_call_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let explicit_name = update.raw_input.as_ref().and_then(Value::as_object)
        .and_then(|o| o.get("ToolName").or_else(|| o.get("toolName"))).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
        .or_else(|| update.title.as_deref().map(str::trim).filter(|s| !s.is_empty() && *s != "execute"))
        .or_else(|| update.name.as_deref().map(str::trim).filter(|s| !s.is_empty()));
    if let (Some(tid), Some(name)) = (tool_id.as_deref(), explicit_name) {
        state.tool_names.insert(tid.to_string(), name.to_string());
    }
    let tool_hint = explicit_name.map(str::to_string)
        .or_else(|| tool_id.as_deref().and_then(|tid| state.tool_names.get(tid).cloned()))
        .unwrap_or_else(|| title.clone());

    let has_payload = update.content.as_ref().is_some_and(|c| !c.is_empty()) || update.raw_output.is_some();
    let cards_json = has_payload.then(|| {
        let origin = crate::DesignCore::frame_server_origin();
        let roots = crate::frame_server::resolve_plugin_asset_roots();
        let deduped: Vec<_> = extract_reference_cards_from_tool_update(update, &tool_hint, origin.as_deref(), &roots)
            .into_iter()
            .filter(|card| {
                let has_thumb = card.thumbnail_url.is_some();
                let emit = state.emitted_cards.get(&card.id).is_none_or(|prev| !prev && has_thumb);
                if emit { state.emitted_cards.insert(card.id.clone(), has_thumb); }
                emit
            })
            .collect();
        (!deduped.is_empty()).then_some(&deduped).and_then(|d| serde_json::to_string(d).ok())
    }).flatten();

    let shown_paths: Vec<String> = extract_tool_paths(update).iter().map(|p| relativize_tool_path(p, cwd)).filter(|p| !p.is_empty()).collect();
    let meta = shown_paths.first().and_then(|first| {
        if first == "." || first == "/" || title.contains(first) { None }
        else if shown_paths.len() > 1 { Some(format!("{first} +{}", shown_paths.len() - 1)) }
        else { Some(first.clone()) }
    });
    let input_detail = extract_tool_input_detail(update, cwd);
    if let (Some(tid), Some(d)) = (tool_id.as_deref(), input_detail.as_deref()) {
        state.tool_inputs.insert(tid.to_string(), d.to_string());
    }
    let eff_in = input_detail.or_else(|| tool_id.as_deref().and_then(|tid| state.tool_inputs.get(tid).cloned()));
    let eff_out = has_payload.then(|| extract_tool_output_detail(update)).flatten();
    let detail = match (eff_in, eff_out) {
        (Some(i), Some(o)) if i != o => Some(format!("{i}\n\nOutput:\n{o}")),
        (Some(i), _) => Some(i),
        (None, Some(o)) => Some(o),
        (None, None) => None,
    };

    rt.emit(turn_id, TurnEvent::Tool {
        title: title.clone(), tool_id, tool_kind: tool_kind.clone(),
        tool_status: Some(norm_status.to_string()), meta, cards_json, detail,
    });
    if norm_status == "done" {
        let is_edit = matches!(tool_kind.as_deref(), Some("edit" | "write" | "delete" | "move" | "create"))
            || title.contains("write_design_files") || (tool_kind.is_none() && update.path.is_some());
        if is_edit {
            if let Some(path) = shown_paths.first().filter(|p| p.as_str() != ".") {
                rt.emit(turn_id, TurnEvent::Change(path.clone()));
            }
        }
    }
}

fn handle_session_update(
    turns: &Mutex<HashMap<String, TurnRuntime>>,
    turn_id: &str,
    cwd: &str,
    update: &SessionChange,
    think_filter: &mut ThinkStreamFilter,
    update_state: &mut TurnUpdateState,
) {
    with_turn(turns, turn_id, |rt| match update {
        SessionChange::AgentMessageChunk { content } => {
            if let Some(text) = content.text.as_deref().filter(|t| !t.is_empty()) {
                let (visible, thought) = think_filter.push(text);
                if !thought.is_empty() { rt.emit(turn_id, TurnEvent::Thought(thought)); }
                if !visible.is_empty() { rt.emit(turn_id, TurnEvent::Text(visible)); }
            }
        }
        SessionChange::AgentThoughtChunk { content } => {
            if let Some(text) = content.text.as_deref().filter(|t| !t.is_empty()) {
                rt.emit(turn_id, TurnEvent::Thought(text.to_string()));
            }
        }
        SessionChange::UsageUpdate(val) => {
            if let Some(usage) = extract_usage_from_update(val) {
                rt.emit(turn_id, TurnEvent::Usage(usage.to_string()));
            }
        }
        SessionChange::ToolCall(f) => handle_tool_update(rt, turn_id, cwd, f, true, update_state),
        SessionChange::ToolCallUpdate(f) => handle_tool_update(rt, turn_id, cwd, f, false, update_state),
        SessionChange::CompactionUpdate(val) => handle_compaction_update(rt, turn_id, val, update_state),
        SessionChange::CompactionSummaryChunk(val) => handle_compaction_summary_chunk(rt, turn_id, val, update_state),
        SessionChange::AvailableCommandsUpdate => {}
        SessionChange::Other(msg) if !msg.is_empty() => rt.emit(turn_id, TurnEvent::Status(msg.clone())),
        SessionChange::Other(_) => {}
        SessionChange::ConfigOptionUpdate { .. } => rt.emit(turn_id, TurnEvent::Status("config_option_update".into())),
    });
}

macro_rules! shared_design_rules {
    ($io_rule:expr, $assets_verify_rule:expr) => {
        concat!(
            "Lane rules:\n",
            $io_rule,
            "- Link `../_system/tokens.css` (and `../_system/system.css`) and consume `var(--color-*)` tokens for Light/Dark parity. Never use `opacity: 0` entrance delays that blank frame-0 screenshots (use GPU `transform` entrances).\n",
            "- iOS frames: `padding-top: var(--safe-top, 54px)`, `padding-bottom: var(--safe-bottom, 20px)` on docked bars or `bottom: var(--safe-bottom, 16px)` on floating pills; omit status bar, Dynamic Island, and home indicator.\n",
            "- Viewport & device matching: if the user asks for a web/desktop page or attaches a landscape desktop reference while the target frame is a portrait mobile starter (e.g. 393x852), update the frame's `device` (`\"web\"` or `\"desktop\"`), `profile`, `width` (e.g. `1440`), and `height` (e.g. `900`) in `manifest.json` instead of squeezing a desktop web layout into a phone frame.\n",
            "- Ground via connected MCP tools and local references: on a NEW project (or whenever the creative direction pivots), inspect attached references or enabled reference MCP tools (preferring curated collections, taste packs, and kept-vs-passed contrast briefs when available) and lock ONE cohesive art-direction contract in `design.md` (max 2 reference anchors, exact typography/palette/motion voice, and real asset inventory — never mash 5+ conflicting refs together). On routine follow-up/edit or Squad turns where `design.md` ALREADY matches the current direction, SKIP redundant reference searches unless asked, and do NOT re-read untouched screens.\n",
            "- Interactive motion and shaders: build custom 60 to 120fps interactive elements when the design calls for them or when recreating a motion reference: (1) WebGPU-first (WGSL + optional compute pass when `navigator.gpu` and adapter succeed) with automatic WebGL 2 (GLSL) fallback for refraction, Voronoi caustics, liquid mercury, iridescent foil, chromatic glass (run fluid/wave sims on a ~1/8-res grid, taper edges via `smoothstep`, observe `data-theme` changes via `MutationObserver`, avoid `ctx.filter` on Canvas 2D in WebKit), (2) `rAF` spring + pointer physics (drag-to-enter, card decks, magnetic dials, floating 2K cutouts with detached ground shadows), (3) 2D particle/field canvases, (4) SVG gooey/displacement filters, or (5) 3D perspective tilt + specular sheen.\n",
            "- Visual discipline and icons: pure `#000`/`#FFF` or grounded neutral canvas + 4-tier ink luminance ramp + concentric nested radii (`inner = outer - padding`) + intentional web font pairing; use ONLY built-in Phosphor Icons via `<lane-icon name=\"...\" size=\"18\" weight=\"regular|bold|light|fill|duotone\"></lane-icon>` (NEVER Lucide, NEVER hand-coded raw `<svg>` UI icons, NEVER large unstructured `<svg>` fake maps/illustrations; use real map tiles/images, 2K BiRefNet cutouts, animated SVGs, or WebGPU/Canvas); NO fake GPS telemetry (`35.6654° N`), `01 / 03` edition counters, AI buzzwords (`Calibrate`, `Distilled`, `Elevate`, `Private Index`), redundant captions below CTAs, status dots (`•`) on headers, bordered boxes around crests, or neon-purple AI cliches.\n",
            $assets_verify_rule,
            "- Workspace boundary: keep ALL file writes inside this Lane project directory (`pages/`, `_system/`, `assets/`, `manifest.json`, `design.md`). NEVER crawl `~`, `/Users`, or macOS protected folders (`Desktop`, `Documents`, `Downloads`, `Pictures`, `Music`, `Movies`, `CloudStorage`) unprompted. When the user explicitly gives an external file/folder path in chat (or a `Linked repo` is listed below), you MAY read from that path and copy needed logos, SVGs, or media directly into `./assets/` so the user never has to copy files manually."
        )
    };
}

const STATIC_RULES_MCP: &str = shared_design_rules!(
    concat!(
        "- Call `get_context` once (`includeTokens: true` for color edits, `knownRevision` on follow-ups). Ship frames progressively via `apply_changes` (tokens + hero frame first so canvas updates live, then remaining frames) with `expectedRevision`; fix any `warnings`.\n",
        "- `apply_changes` `tokensPatch` format: pass a JSON object with `light` and `dark` maps using ONLY valid semantic role keys (`bg`, `surface-1`, `surface-2`, `surface-inset`, `surface-overlay`, `text-primary`, `text-secondary`, `text-muted`, `border-subtle`, `border-strong`, `control-bg`, `control-border`, `action-primary-bg`, `action-primary-text`, `accent`, `accent-text`. NEVER invent keys like `accent-ink`, NEVER use `--color-*` prefixes, and NEVER stringify the object), e.g. `{\"light\":{\"bg\":{\"$type\":\"color\",\"$value\":\"#FFFFFF\"},\"accent\":{\"$type\":\"color\",\"$value\":\"#9FE870\"},\"accent-text\":{\"$type\":\"color\",\"$value\":\"#163300\"}},\"dark\":{\"bg\":{\"$type\":\"color\",\"$value\":\"#000000\"},\"accent\":{\"$type\":\"color\",\"$value\":\"#9FE870\"},\"accent-text\":{\"$type\":\"color\",\"$value\":\"#163300\"}}}`.\n",
    ),
    concat!(
        "- Assets, speed and token discipline: invest in real art-directed hero/section media when it elevates the screen (fire independent `generate_asset` calls IN PARALLEL in one step instead of sequentially 1-by-1; for multiple small thumbnails, generate ONE 2×2 grid and crop tiles with `crop_reference_asset`); pass generated asset paths straight to `crop_reference_asset` without reading raw PNGs unless checking cutout alpha; NEVER fake miniature UI mockups out of divs, paste identical screenshots across comparison slots, or leave hero app canvases empty (`0 frames`); batch independent file reads/greps in parallel; for follow-up edits on existing screens, use targeted `edit_file` on `pages/<id>.html` using the provided section outline/line hints (and prune dead CSS on full rebuilds) instead of accumulating stale rules; connect flows via `data-goto` + `data-transition` + `data-states`.\n",
        "- Visual critique loop: use `get_design_screenshot` to visually inspect rendered frames (1 crisp pass for scoped Edit/Reskin turns; 2-3 targeted Art Director critique passes across edited sections and Light/Dark parity for Explore/Polish/Clone turns, comparing rendered pixels against your locked reference anchor and fixing weak heroes, contrast inversions, fake widgets, or overflow before finishing). Never write ad-hoc Playwright scripts, Chrome `--dump-dom` loops, `sips` slicing loops, or background `schedule`/`manage_task` timers when `get_design_screenshot` or the built-in render helper is available.\n",
    )
);

const STATIC_RULES_FILES: &str = shared_design_rules!(
    "- Edit `_system/tokens.json`, `_system/system.css`, and `pages/*.html` directly with `status: \"draft\"` (Lane's built-in MCP is not injected for this agent; do NOT call any legacy/external `lane` MCP server; keep any custom `--font-*` / `@import` declarations outside `/* Lane palette: start */ ... /* Lane palette: end */` in `_system/tokens.css`).\n",
    "- Assets, speed and visual critique loop: invest in real art-directed media when it elevates the screen (fire independent asset generation calls IN PARALLEL in one step instead of sequentially 1-by-1) and NEVER fake miniature UI widgets out of divs, duplicate identical screenshots across comparison slots, or leave hero app canvases empty; batch independent reads/greps in parallel; use the provided `Frames:` paths, `<selected_element>`, and HTML section outline/line hints to jump directly to exact line ranges with targeted edits (pruning dead CSS on full rebuilds); visually inspect rendered frames using the built-in 1-call render helper (`--theme light|dark`, `auto --tiles 1400`, `--selector CSS`, `--measure-only`) — 1 crisp pass for scoped Edit/Reskin turns, or 2-3 Art Director critique passes across sections and Light/Dark parity for Explore/Polish/Clone turns comparing pixels against your locked reference anchor; NEVER write ad-hoc Playwright scripts, Chrome `--dump-dom` one-liners, `sips` crop loops, or background `schedule`/`manage_task` polling timers; connect flows via `data-goto` + `data-transition` + `data-states`.\n"
);

const DEFAULT_BRIEF_PLACEHOLDER: &str = "Describe the audience and the task this project should help them complete.";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct TurnPromptState {
    pub(crate) initialized: bool,
    pub(crate) design_revision: Option<[u8; 32]>,
    pub(crate) frames_revision: Option<[u8; 32]>,
    pub(crate) outline_revision: Option<[u8; 32]>,
    pub(crate) linked_repo: Option<String>,
}

fn read_manifest(work_dir: &Path) -> Option<DesignProject> {
    fs::read(work_dir.join("manifest.json")).ok().and_then(|raw| serde_json::from_slice(&raw).ok())
}

fn project_frames_summary(project: Option<&DesignProject>) -> Option<(String, [u8; 32])> {
    let mut frames = String::new();
    for f in &project?.frames {
        let line = format!("{} ({}, {}x{}) -> {}\n", f.id, f.title, f.width, f.height, f.file);
        if frames.len() + line.len() > 2_000 { break; }
        frames.push_str(&line);
    }
    if frames.is_empty() { return None; }
    let hash: [u8; 32] = Sha256::digest(frames.as_bytes()).into();
    Some((frames, hash))
}

fn extract_selector_tokens(user_prompt: &str) -> Vec<String> {
    let (mut tokens, mut rest) = (Vec::new(), user_prompt);
    while let Some(pos) = rest.find("@element:") {
        let after = &rest[pos + "@element:".len()..];
        let seg: String = after.split('\n').next().unwrap_or("").chars().take(180).collect();
        for part in seg.split(|c: char| c.is_whitespace() || matches!(c, '>' | '+' | '~' | ',' | ':' | '[' | ']' | '(' | ')')) {
            let valid = |s: &str| s.len() >= 2 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
            if (part.strip_prefix('#').is_some_and(valid) || part.strip_prefix('.').is_some_and(valid))
                && !tokens.iter().any(|t| t == part)
            {
                tokens.push(part.to_string());
            }
        }
        rest = after;
        if tokens.len() >= 6 { break; }
    }
    tokens
}

fn find_target_frame<'a>(work_dir: &Path, project: &'a DesignProject, user_prompt: &str, tokens: &[String]) -> Option<&'a DesignFrame> {
    project.frames.iter().find(|f| {
        user_prompt.contains(&format!("@frame:{}", f.id))
            || user_prompt.contains(&format!("frame=\"{}\"", f.id))
            || user_prompt.contains(&f.file)
    }).or_else(|| {
        if tokens.is_empty() { return None; }
        project.frames.iter().find(|f| {
            fs::read_to_string(work_dir.join(&f.file)).ok().is_some_and(|raw| {
                tokens.iter().filter_map(|t| t.strip_prefix('#')).any(|id| {
                    raw.contains(&format!("id=\"{id}\"")) || raw.contains(&format!("id='{id}'"))
                })
            })
        })
    })
}

fn build_outline_lines(frame: &DesignFrame, content: &str, lines: &[&str]) -> Vec<String> {
    let mut out = vec![format!(
        "Target file outline: {} ({} lines, {} KB, manifest {}x{}):",
        frame.file, lines.len(), (content.len() + 512) / 1024, frame.width, frame.height
    )];
    let (mut style_start, mut script_start, mut landmarks) = (None, None, 0usize);
    for (idx, raw) in lines.iter().enumerate() {
        let (ln, trimmed) = (idx + 1, raw.trim_start());
        let lower = trimmed.to_ascii_lowercase();
        if style_start.is_none() && (lower.contains("<style>") || lower.contains("<style ")) { style_start = Some(ln); }
        if let Some(s0) = style_start.filter(|_| lower.contains("</style>")) {
            out.push(format!("  L{s0}–L{ln} <style>"));
            style_start = None;
        }
        if script_start.is_none() && (lower.contains("<script>") || lower.contains("<script ")) && !lower.contains("src=") { script_start = Some(ln); }
        if let Some(s0) = script_start.filter(|_| lower.contains("</script>")) {
            if ln - s0 >= 15 { out.push(format!("  L{s0}–L{ln} <script>")); }
            script_start = None;
        }
        if style_start.is_none() && script_start.is_none() && landmarks < 18 {
            if let Some(tag) = ["<header", "<nav", "<main", "<section", "<footer"].iter().find(|t| lower.starts_with(**t)) {
                let attr = |name| crate::frame_server::extract_attr(trimmed, name)
                    .map(|v| v.trim().chars().take(48).collect::<String>()).filter(|v| !v.is_empty());
                let label = match (attr("id"), attr("class")) {
                    (Some(i), Some(c)) => format!("{tag}> #{i} .{c}"),
                    (Some(i), None) => format!("{tag}> #{i}"),
                    (None, Some(c)) => format!("{tag}> .{c}"),
                    (None, None) => format!("{tag}>"),
                };
                out.push(format!("  L{ln} {label}"));
                landmarks += 1;
            }
        }
    }
    out
}

fn build_selector_hits(file: &str, lines: &[&str], tokens: &[String]) -> Vec<String> {
    tokens.iter().filter_map(|tok| {
        let matched: Vec<String> = lines.iter().enumerate()
            .filter(|(_, line)| {
                tok.strip_prefix('#').map(|id| line.contains(&format!("id=\"{id}\"")) || line.contains(&format!("id='{id}'")))
                    .or_else(|| tok.strip_prefix('.').map(|cls| line.contains(cls)))
                    .unwrap_or(false)
            })
            .take(5).map(|(i, _)| format!("L{}", i + 1)).collect();
        (!matched.is_empty()).then(|| format!("  {tok} in {file}: {}", matched.join(", ")))
    }).collect()
}

fn build_html_outline_and_hits(
    work_dir: &Path,
    project: Option<&DesignProject>,
    user_prompt: &str,
    prev_outline: Option<[u8; 32]>,
) -> (Option<String>, Option<[u8; 32]>) {
    let tokens = extract_selector_tokens(user_prompt);
    let Some(frame) = project.and_then(|p| find_target_frame(work_dir, p, user_prompt, &tokens)) else {
        return (None, prev_outline);
    };
    let Ok(content) = fs::read_to_string(work_dir.join(&frame.file)) else { return (None, prev_outline) };
    let lines: Vec<&str> = content.lines().collect();
    let (mut out, mut next_hash) = (Vec::new(), prev_outline);
    if lines.len() > 250 {
        let hash: [u8; 32] = Sha256::digest(content.as_bytes()).into();
        next_hash = Some(hash);
        if Some(hash) != prev_outline { out.extend(build_outline_lines(frame, &content, &lines)); }
    }
    let hits = build_selector_hits(&frame.file, &lines, &tokens);
    if !hits.is_empty() {
        out.push("Selected element line hits:".to_string());
        out.extend(hits);
    }
    ((!out.is_empty()).then(|| out.join("\n")), next_hash)
}

fn project_custom_design_brief(work_dir: &Path) -> Option<(String, [u8; 32])> {
    let design = crate::schema::read_design_md(work_dir).ok().flatten()?;
    let trimmed = design.trim();
    (!trimmed.is_empty() && !trimmed.contains(DEFAULT_BRIEF_PLACEHOLDER))
        .then(|| (trimmed.to_string(), Sha256::digest(trimmed.as_bytes()).into()))
}

pub(crate) fn snapshot_prompt_state(work_dir: &Path, outline_revision: Option<[u8; 32]>) -> TurnPromptState {
    let manifest = read_manifest(work_dir);
    let linked_repo = manifest
        .as_ref()
        .and_then(|m| m.linked_repo.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    TurnPromptState {
        initialized: true,
        design_revision: project_custom_design_brief(work_dir).map(|(_, h)| h),
        frames_revision: project_frames_summary(manifest.as_ref()).map(|(_, h)| h),
        outline_revision,
        linked_repo,
    }
}

pub(crate) struct TurnPromptInput<'a> {
    pub(crate) work_dir: &'a Path,
    pub(crate) slug: &'a str,
    pub(crate) user_prompt: &'a str,
    pub(crate) previous: Option<&'a TurnPromptState>,
    pub(crate) has_mcp: bool,
    pub(crate) transcript: Option<&'a str>,
    pub(crate) handoff_summary: Option<&'a str>,
    pub(crate) render_command: Option<&'a str>,
}

fn push_cold_session_history(sections: &mut Vec<String>, handoff_summary: Option<&str>, transcript: Option<&str>) {
    let summary = handoff_summary.map(str::trim).filter(|s| !s.is_empty());
    let recent = transcript.map(str::trim).filter(|t| !t.is_empty());
    match (summary, recent) {
        (Some(summary), Some(text)) => {
            sections.push(format!("Compacted session context:\n{summary}\n\nRecent turns since compaction:\n{text}"));
        }
        (Some(summary), None) => sections.push(format!("Compacted session context:\n{summary}")),
        (None, Some(text)) => sections.push(format!("Recent chat transcript:\n{text}")),
        (None, None) => {}
    }
}

pub(crate) fn build_turn_prompt(input: &TurnPromptInput<'_>) -> (String, TurnPromptState) {
    let warm = input.previous.is_some_and(|s| s.initialized);
    let (prev_design, prev_frames, prev_outline, prev_linked_repo) = (
        input.previous.and_then(|s| s.design_revision),
        input.previous.and_then(|s| s.frames_revision),
        input.previous.and_then(|s| s.outline_revision),
        input.previous.and_then(|s| s.linked_repo.as_deref()),
    );
    let manifest = read_manifest(input.work_dir);
    let current_linked_repo = manifest
        .as_ref()
        .and_then(|m| m.linked_repo.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut sections: Vec<String> = Vec::new();

    if !warm {
        sections.push(if input.has_mcp { STATIC_RULES_MCP } else { STATIC_RULES_FILES }.to_string());
        let mut session_line = format!("Project: {}", input.slug);
        if let Some(repo) = current_linked_repo.as_deref() {
            session_line.push_str(&format!("\nLinked repo (read-only source for logos, assets, tokens): {repo}"));
        }
        if !input.has_mcp {
            if let Some(cmd) = input.render_command {
                session_line.push_str(&format!(
                    "\nRender & measure (1 call; supports >4096px, dark mode, mobile width, auto-tiling & section crop): `{cmd} FRAME.html WIDTH HEIGHT` or `{cmd} FRAME.html WIDTH auto --theme light|dark --tiles 1400 [--selector CSS] [--measure-only]`."
                ));
            }
        }
        sections.push(session_line);
    } else if current_linked_repo.as_deref() != prev_linked_repo {
        if let Some(repo) = current_linked_repo.as_deref() {
            sections.push(format!("Linked repo (read-only source for logos, assets, tokens): {repo}"));
        }
    }

    let mut frames_revision = prev_frames;
    if let Some((frames, hash)) = project_frames_summary(manifest.as_ref()) {
        if Some(hash) != prev_frames { sections.push(format!("Frames:\n{}", frames.trim_end())); }
        frames_revision = Some(hash);
    }
    let custom_design = project_custom_design_brief(input.work_dir);
    let design_revision = custom_design.as_ref().map(|(_, h)| *h);
    if design_revision != prev_design {
        if let Some((md, _)) = custom_design {
            sections.push(format!("Design brief:\n{}", md.chars().take(4_500).collect::<String>()));
        } else if prev_design.is_some() {
            sections.push("Design brief removed.".to_string());
        }
    }
    if !warm {
        push_cold_session_history(&mut sections, input.handoff_summary, input.transcript);
    }
    if is_placeholder_request(input.user_prompt) {
        sections.push("Fast placeholder path: use neutral CSS blocks for imagery, skip asset tools, batch edits in one pass, and verify once.".into());
    } else {
        let has_selected = input.user_prompt.contains("<selected_elements") || input.user_prompt.contains("Selected element");
        let has_ref = input.user_prompt.contains("@ref:") || input.user_prompt.contains("reference image") || input.user_prompt.contains("references/");
        let mode = crate::playbooks::detect_mode(input.user_prompt, has_selected, has_ref);
        if !warm || (has_ref && mode == crate::playbooks::DesignPlaybookMode::Clone) {
            sections.push(crate::playbooks::playbook_for_mode(mode).to_string());
        }
    }
    let (html_hints, outline_revision) = build_html_outline_and_hits(input.work_dir, manifest.as_ref(), input.user_prompt, prev_outline);
    if let Some(hints) = html_hints { sections.push(hints); }
    sections.push(format!("User request:\n{}", input.user_prompt));
    (sections.join("\n\n"), TurnPromptState { initialized: true, design_revision, frames_revision, outline_revision, linked_repo: current_linked_repo })
}

fn display_title_for_slug(slug: &str) -> String {
    if slug == "starter-ios-app" { return "Starter iOS App".to_string(); }
    let words: Vec<String> = slug.split(['-', '_']).filter(|p| !p.is_empty()).map(|part| {
        let mut chars = part.chars();
        chars.next().map_or_else(String::new, |f| format!("{}{}", f.to_ascii_uppercase(), chars.as_str()))
    }).collect();
    if words.is_empty() { "Untitled Project".to_string() } else { words.join(" ") }
}

pub fn default_design_md(title: &str) -> String {
    format!("# {title}\n\n## Brief\n{DEFAULT_BRIEF_PLACEHOLDER}\n\n## Guidelines\nUse `_system/tokens.css` variables (`_system/tokens.json` source) and `_system/system.css` so Light and Dark modes stay legible.\n")
}

pub fn ensure_project_workspace(dir: &Path, slug: &str) -> Result<(), String> {
    fs::create_dir_all(dir.join("pages")).map_err(|e| format!("Create project workspace {}: {e}", dir.display()))?;
    let title = display_title_for_slug(slug);
    let manifest_path = dir.join("manifest.json");
    if !manifest_path.is_file() {
        let project = DesignProject {
            name: title.clone(),
            summary: Some("Workspace bootstrapped for Lane agent.".to_string()),
            rounds: None, updated: Some(format!("{}", now_ms() as u64)), archived: None, linked_repo: None,
            pages: vec![
                crate::schema::DesignCanvasPage { id: "page-1".into(), title: "Page 1".into() },
                crate::schema::DesignCanvasPage { id: "system".into(), title: "System".into() },
            ],
            frames: Vec::new(),
        };
        let serialized = serde_json::to_string_pretty(&project).map_err(|e| format!("Serialize bootstrapped manifest failed: {e}"))?;
        crate::atomic_write_file(&manifest_path, &format!("{serialized}\n"), "manifest")?;
    }
    let design_md_path = dir.join(crate::checkpoints::DESIGN_MD);
    if !design_md_path.is_file() && !dir.join("guidelines.md").is_file() {
        crate::atomic_write_file(&design_md_path, &default_design_md(&title), crate::checkpoints::DESIGN_MD)?;
    }
    if !dir.join(crate::checkpoints::TOKENS_JSON).is_file() || !dir.join(crate::checkpoints::TOKENS_CSS).is_file() {
        crate::studio::ensure_tokens_in_dir(dir, slug)?;
    }
    let system_css_path = dir.join("_system/system.css");
    if !system_css_path.is_file() {
        crate::atomic_write_file(&system_css_path, &crate::kits::starter_system_css(), "system.css")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp_cards::ExtractedMcpCard;
    use std::io::Cursor;
    use std::thread;
    use std::time::Duration;

    fn test_runtime(harness: &str, prompt: &str, cancelled: Arc<AtomicBool>) -> TurnRuntime {
        TurnRuntime::new("demo".into(), harness.into(), prompt.into(), cancelled, Arc::new(Mutex::new(None)))
    }

    #[test]
    fn redacts_common_secret_tokens() {
        let raw = "Using key sk-proj-1234567890abcdef, fal_live_1234567890ab, and AIzaSyDummyKey123456 on port 4321";
        let redacted = redact_secrets(raw);
        assert!(!redacted.contains("sk-proj-"));
        assert!(!redacted.contains("fal_live_"));
        assert!(!redacted.contains("AIzaSy"));
        assert!(redacted.contains("[REDACTED]"));
        assert!(redacted.contains("port 4321"));
    }

    #[test]
    fn think_stream_filter_extracts_multichunk_think_blocks() {
        let mut f = ThinkStreamFilter::default();
        let (v1, t1) = f.push("Hello <thi");
        let (v2, t2) = f.push("nk>internal reasoning");
        let (v3, t3) = f.push(" step 2</think> world!");
        let (v4, t4) = f.flush();
        assert_eq!(format!("{v1}{v2}{v3}{v4}"), "Hello  world!");
        assert_eq!(format!("{t1}{t2}{t3}{t4}"), "internal reasoning step 2");
    }

    #[test]
    fn think_stream_filter_strips_codex_metadata_fallback_warning() {
        let mut f = ThinkStreamFilter::default();
        let (v1, _) = f.push("Model metadata for `openai/gpt-5-mini` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.");
        let (v2, _) = f.push("I'm GPT-5 Mini.");
        let (v3, _) = f.flush();
        assert_eq!(format!("{v1}{v2}{v3}"), "I'm GPT-5 Mini.");

        let mut f2 = ThinkStreamFilter::default();
        let (c1, _) = f2.push("Model metadata for `gpt-5-mini` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.I'm checking the layout.");
        let (c2, _) = f2.flush();
        assert_eq!(format!("{c1}{c2}"), "I'm checking the layout.");

        let mut f3 = ThinkStreamFilter::default();
        let (s1, _) = f3.push("Model metadata for `gpt-5-mini` not found. Defaulting ");
        let (s2, _) = f3.push("to fallback metadata; this can degrade performance and cause issues.\nReady!");
        let (s3, _) = f3.flush();
        assert_eq!(format!("{s1}{s2}{s3}"), "Ready!");
    }

    fn assert_targeted_frame_outline_dedup(dir: &Path) {
        fs::create_dir_all(dir.join("pages")).unwrap();
        let mut big_html = String::from("<!doctype html><html><head><style>\n");
        for i in 0..240 { big_html.push_str(&format!(".r{i}{{color:#2463eb;}}\n")); }
        big_html.push_str("</style></head><body>\n<header id=\"site-top\" class=\"nav-bar\"></header>\n<section id=\"hero-stage\" class=\"stage-band\"><div id=\"webMount\">Live</div></section>\n<script>\n");
        for i in 0..20 { big_html.push_str(&format!("const x{i}={i};\n")); }
        big_html.push_str("</script></body></html>\n");
        fs::write(dir.join("pages/home.html"), &big_html).unwrap();

        let (targeted, targeted_state) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "@frame:home @element:#webMount > div:nth-of-type(1) tighten spacing",
            previous: None, has_mcp: false, transcript: None, handoff_summary: None,
            render_command: Some("sh '/path/render-frame.sh'"),
        });
        assert!(targeted.contains("home (Home, 393x852) -> pages/home.html"));
        assert!(targeted.contains("Target file outline: pages/home.html"));
        assert!(targeted.contains("<style>"));
        assert!(targeted.contains("<section> #hero-stage .stage-band"));
        assert!(targeted.contains("#webMount in pages/home.html:"));

        let (warm_same_file, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "@frame:home what do you think?",
            previous: Some(&targeted_state), has_mcp: false, transcript: None, handoff_summary: None, render_command: None,
        });
        assert!(!warm_same_file.contains("Target file outline:"));
        assert!(!warm_same_file.contains("Frames:"));
    }

    #[test]
    fn warm_turn_repeats_design_brief_only_after_its_content_changes() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Sample","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"home","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        ).unwrap();
        fs::write(dir.join("guidelines.md"), "Legacy requirements").unwrap();
        let (fresh, state) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "Create a landing page",
            previous: None, has_mcp: true, transcript: Some("[\"Keep the sidebar narrow\"]"),
            handoff_summary: None, render_command: None,
        });
        assert!(fresh.starts_with(STATIC_RULES_MCP));
        assert!(fresh.contains("Recent chat transcript"));
        assert!(fresh.contains("Keep the sidebar narrow"));
        assert!(fresh.contains("Legacy requirements"));
        assert!(fresh.contains("get_design_screenshot"));
        assert!(fresh.contains("home (Home, 393x852)"));

        let (warm, warm_state) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "Polish the hero",
            previous: Some(&state), has_mcp: true, transcript: None, handoff_summary: None, render_command: None,
        });
        assert!(!warm.contains("Lane rules:"));
        assert!(!warm.contains("Recent chat transcript"));
        assert!(!warm.contains("Legacy requirements"));
        assert!(!warm.contains("Frames:"));
        assert!(warm.len() < 120, "warm turn should be minimal delta, got {} bytes: {warm}", warm.len());

        fs::write(dir.join("design.md"), "Revised design direction").unwrap();
        let (changed, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "Change the title",
            previous: Some(&warm_state), has_mcp: true, transcript: None, handoff_summary: None, render_command: None,
        });
        assert!(!changed.contains("Lane rules:"));
        assert!(changed.contains("Revised design direction"));

        let (non_mcp, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "Create a screen with neutral placeholders and no assets",
            previous: None, has_mcp: false, transcript: None, handoff_summary: None,
            render_command: Some("sh '/path/render-frame.sh'"),
        });
        assert!(non_mcp.starts_with(STATIC_RULES_FILES));
        assert!(non_mcp.contains("sh '/path/render-frame.sh' FRAME.html WIDTH HEIGHT"));
        assert!(non_mcp.contains("Fast placeholder path"));

        let (other_proj, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "other-slug", user_prompt: "Fix spacing",
            previous: None, has_mcp: true, transcript: None, handoff_summary: None, render_command: None,
        });
        assert_eq!(&fresh[..STATIC_RULES_MCP.len()], &other_proj[..STATIC_RULES_MCP.len()]);

        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Sample","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"home","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"},{"id":"checkout","page":"p1","title":"Checkout","file":"pages/checkout.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":457,"y":0,"round":1,"status":"draft"}]}"#,
        ).unwrap();
        fs::write(dir.join("design.md"), "Agent-authored design brief").unwrap();
        let post_turn1 = snapshot_prompt_state(dir, None);
        let (warm_after_create, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir, slug: "sample", user_prompt: "Add a sticky total bar",
            previous: Some(&post_turn1), has_mcp: true, transcript: None, handoff_summary: None, render_command: None,
        });
        assert!(!warm_after_create.contains("Frames:"), "{warm_after_create}");
        assert!(!warm_after_create.contains("Design brief:"), "{warm_after_create}");
        assert_eq!(warm_after_create, "User request:\nAdd a sticky total bar");

        assert_targeted_frame_outline_dedup(dir);
    }

    #[test]
    fn build_turn_prompt_prefers_compacted_handoff_summary_when_cold() {
        let dir = tempfile::tempdir().unwrap();
        let (cold_summary_only, state) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir.path(), slug: "demo", user_prompt: "Tighten footer spacing",
            previous: None, has_mcp: true, transcript: None,
            handoff_summary: Some("Locked typography to Inter and finalized home header."),
            render_command: None,
        });
        assert!(cold_summary_only.contains("Compacted session context:\nLocked typography to Inter and finalized home header."));
        assert!(!cold_summary_only.contains("Recent chat transcript:"));

        let (cold_with_recent, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir.path(), slug: "demo", user_prompt: "Now polish dark mode",
            previous: None, has_mcp: true,
            transcript: Some("[{\"role\":\"user\",\"content\":\"Adjust button radius\"}]"),
            handoff_summary: Some("Locked typography to Inter."),
            render_command: None,
        });
        assert!(cold_with_recent.contains("Compacted session context:\nLocked typography to Inter."));
        assert!(cold_with_recent.contains("Recent turns since compaction:\n[{\"role\":\"user\",\"content\":\"Adjust button radius\"}]"));
        assert!(!cold_with_recent.contains("Recent chat transcript:"));

        let (warm_prompt, _) = build_turn_prompt(&TurnPromptInput {
            work_dir: dir.path(), slug: "demo", user_prompt: "Add subtle divider",
            previous: Some(&state), has_mcp: true, transcript: Some("ignored"),
            handoff_summary: Some("ignored"), render_command: None,
        });
        assert!(!warm_prompt.contains("Compacted session context:"));
        assert!(!warm_prompt.contains("Recent chat transcript:"));
    }

    #[test]
    fn acp_protocol_handles_compaction_updates_and_summary_chunks() {
        let turns: Arc<Mutex<HashMap<String, TurnRuntime>>> = Arc::new(Mutex::new(HashMap::new()));
        let cancelled = Arc::new(AtomicBool::new(false));
        let turn_id = "turn-compact-1".to_string();
        turns.lock().unwrap().insert(turn_id.clone(), test_runtime("claude", "Continue", Arc::clone(&cancelled)));

        let mock_stdout = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s-cmp\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"compaction_update\",\"status\":\"in_progress\",\"beforeTokens\":248000}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"compaction_summary_chunk\",\"content\":{\"type\":\"text\",\"text\":\"Kept header layout. \"}}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"compaction_summary_chunk\",\"content\":{\"type\":\"text\",\"text\":\"Token sk-live-secret123456 removed.\"}}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"compaction_update\",\"status\":\"completed\",\"beforeTokens\":248000,\"afterTokens\":16000}}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"stopReason\":\"end_turn\"}}\n"
        );
        let (mut reader, mut written) = (Cursor::new(mock_stdout.as_bytes()), Vec::<u8>::new());
        let proto_ctx = AcpProtocolContext {
            turns: &turns, turn_id: &turn_id, mcp_servers: &json!([]), configured_model: None,
            allow_unadvertised_model: false, model_prefix: None, cwd: "/tmp/demo",
            prompt: "Continue", selection: &AcpSelection::default(), interactive: true,
            steering_stdin: None, auto_approve: true, cancelled: &cancelled,
        };
        assert_eq!(run_acp_protocol(&mut reader, &mut written, &proto_ctx), AcpTurnStatus::Completed);

        let guard = turns.lock().unwrap();
        let cmp_events: Vec<&AcpTurnEvent> = guard[&turn_id]
            .events
            .iter()
            .filter(|e| e.kind == AcpEventKind::Status && e.tool_name.as_deref() == Some("compaction"))
            .collect();
        assert_eq!(cmp_events.len(), 2);
        assert_eq!(cmp_events[0].tool_status.as_deref(), Some("in_progress"));
        assert_eq!(cmp_events[1].tool_status.as_deref(), Some("completed"));
        assert!(cmp_events[1].meta.as_deref().unwrap_or("").contains("248000"));
        assert!(cmp_events[1].meta.as_deref().unwrap_or("").contains("16000"));
        let summary = cmp_events[1].detail.as_deref().unwrap_or("");
        assert!(summary.contains("Kept header layout."), "{summary}");
        assert!(summary.contains("[REDACTED]"), "{summary}");
        assert!(!summary.contains("sk-live-secret123456"), "{summary}");
    }

    fn protocol_requests(replies: &[Value], selection: &AcpSelection, configured_model: Option<&str>) -> (AcpTurnStatus, Vec<Value>) {
        let input = replies.iter().map(|r| format!("{r}\n")).collect::<String>();
        let turns = Arc::new(Mutex::new(HashMap::new()));
        let (mut reader, mut writer) = (Cursor::new(input), Vec::new());
        let status = run_acp_protocol(
            &mut reader, &mut writer,
            &AcpProtocolContext {
                turns: &turns, turn_id: "test", mcp_servers: &json!([]), configured_model,
                allow_unadvertised_model: false, model_prefix: None, cwd: "/tmp",
                prompt: "[Lane Project Context]\n[User Request]\nPolish the frame",
                selection, interactive: true, steering_stdin: None, auto_approve: true,
                cancelled: &Arc::new(AtomicBool::new(false)),
            },
        );
        let requests = String::from_utf8(writer).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        (status, requests)
    }

    #[test]
    fn turn_requires_an_ordered_handshake_and_prompt_acknowledgement() {
        let init = json!({"id": 1, "result": {"protocolVersion": 1}});
        let session = json!({"id": 2, "result": {"sessionId": "s"}});
        let done = json!({"id": 3, "result": {"stopReason": "end_turn"}});
        for (replies, expected, methods) in [
            (vec![init.clone(), session.clone()], AcpTurnStatus::Failed, 3),
            (vec![session.clone(), done.clone()], AcpTurnStatus::Failed, 1),
            (vec![init, session, done], AcpTurnStatus::Completed, 3),
        ] {
            let (status, requests) = protocol_requests(&replies, &AcpSelection::default(), None);
            assert_eq!((status, requests.len()), (expected, methods), "{replies:?}");
        }
    }

    #[test]
    fn exchanges_requests_and_replies_with_the_official_acp_schema() {
        use agent_client_protocol::{schema::{v1, ProtocolVersion}, JsonRpcMessage};
        let notification = v1::SessionNotification::new("s", v1::SessionUpdate::AgentMessageChunk(
            v1::ContentChunk::new(v1::ContentBlock::Text(v1::TextContent::new("hello"))),
        ));
        let replies = [
            json!({"id": wire::INITIALIZE, "result": v1::InitializeResponse::new(ProtocolVersion::V1)}),
            json!({"id": wire::OPEN_SESSION, "result": v1::NewSessionResponse::new("s")}),
            json!({"method": notification.method(), "params": notification}),
            json!({"id": wire::FIRST_PROMPT, "result": v1::PromptResponse::new(v1::StopReason::EndTurn)}),
        ];
        let (status, requests) = protocol_requests(&replies, &AcpSelection::default(), None);
        assert_eq!(status, AcpTurnStatus::Completed);
        let call = |i: usize| (requests[i]["method"].as_str().unwrap(), &requests[i]["params"]);
        let (m, p) = call(0);
        assert_eq!(v1::InitializeRequest::parse_message(m, p).unwrap().protocol_version, ProtocolVersion::V1);
        let (m, p) = call(1);
        assert_eq!(v1::NewSessionRequest::parse_message(m, p).unwrap().cwd, std::path::Path::new("/tmp"));
        let (m, p) = call(2);
        let prompt = v1::PromptRequest::parse_message(m, p).unwrap();
        assert_eq!(prompt.session_id, "s".into());
        assert!(matches!(&prompt.prompt[..], [v1::ContentBlock::Text(t)] if t.text.contains("Polish the frame")));
    }

    #[test]
    fn invalid_reply_cannot_be_followed_by_a_successful_turn() {
        let init = json!({"id":1, "result":{"protocolVersion":1}});
        let opened = json!({"id":2, "result":{"sessionId":"s"}});
        let done = json!({"id":3, "result":{"stopReason":"end_turn"}});
        for invalid in [opened.clone(), json!({"id":1}), json!("invalid envelope")] {
            let (status, requests) = protocol_requests(&[invalid, init.clone(), opened.clone(), done.clone()], &AcpSelection::default(), None);
            assert_eq!((status, requests.len()), (AcpTurnStatus::Failed, 1));
        }
    }

    #[test]
    fn replies_with_the_permission_option_id_supplied_by_the_agent() {
        let replies = [
            json!({"id": 1, "result": {"protocolVersion": 1}}),
            json!({"id": 2, "result": {"sessionId": "custom-session"}}),
            json!({
                "id": "approve-question", "method": "session/request_permission",
                "params": {
                    "sessionId": "custom-session", "toolCall": {"title": "question"},
                    "options": [{"kind": "allow_once", "optionId": "once"}, {"kind": "allow_always", "optionId": "always"}]
                }
            }),
            json!({"id": 3, "result": {"stopReason": "end_turn"}}),
        ];
        let (status, requests) = protocol_requests(&replies, &AcpSelection::default(), None);
        assert_eq!(status, AcpTurnStatus::Completed);
        serde_json::from_value::<agent_client_protocol::schema::v1::RequestPermissionResponse>(requests[3]["result"].clone()).unwrap();
        assert_eq!(requests[3]["result"], json!({"outcome": {"outcome": "selected", "optionId": "once"}}));
    }

    #[test]
    fn sets_a_custom_default_when_the_adapter_omits_its_model_catalog() {
        let replies = [
            json!({"id": 1, "result": {"protocolVersion": 1}}),
            json!({"id": 2, "result": {"sessionId": "custom-session"}}),
            json!({"id": 4, "result": {}}),
            json!({"id": 3, "result": {"stopReason": "end_turn"}}),
        ];
        let selection = AcpSelection { model: Some("gateway-model".into()), effort: None };
        let (status, requests) = protocol_requests(&replies, &selection, Some("gateway-model"));
        assert_eq!(status, AcpTurnStatus::Completed);
        assert_eq!(requests[2]["method"], "session/set_config_option");
        assert_eq!(requests[2]["params"]["value"], "gateway-model");
    }

    #[test]
    fn rejects_dead_gateway_prefix_default_instead_of_sending_unknown_model_rpc() {
        let replies = [
            json!({"id": 1, "result": {"protocolVersion": 1}}),
            json!({"id": 2, "result": {
                "sessionId": "s",
                "configOptions": [{
                    "type": "select", "category": "model", "id": "model",
                    "currentValue": "gemini-3.1-pro-preview",
                    "options": [{"value": "gemini-3.1-pro-preview", "name": "Gemini 3.1 Pro"}]
                }]
            }}),
        ];
        let input = replies.iter().map(|r| format!("{r}\n")).collect::<String>();
        let turns = Arc::new(Mutex::new(HashMap::new()));
        let cancelled = Arc::new(AtomicBool::new(false));
        turns.lock().unwrap().insert("t".into(), test_runtime("gateway", "hi", Arc::clone(&cancelled)));
        let (mut reader, mut writer) = (Cursor::new(input), Vec::new());
        let status = run_acp_protocol(
            &mut reader, &mut writer,
            &AcpProtocolContext {
                turns: &turns, turn_id: "t", mcp_servers: &json!([]),
                configured_model: Some("openai/gpt-5"), allow_unadvertised_model: false,
                model_prefix: Some("openai/"), cwd: "/tmp", prompt: "hi",
                selection: &AcpSelection { model: Some("openai/gpt-5".into()), effort: Some("low".into()) },
                interactive: true, steering_stdin: None, auto_approve: true, cancelled: &cancelled,
            },
        );
        assert_eq!(status, AcpTurnStatus::Failed);
        assert_eq!(String::from_utf8(writer).unwrap().lines().count(), 2);
        let err_msg = turns.lock().unwrap()["t"].events.iter().find(|e| e.kind == AcpEventKind::Error).map(|e| e.message.clone()).unwrap_or_default();
        assert!(err_msg.contains("no active models for prefix `openai/`"), "{err_msg}");
    }

    #[test]
    fn allows_unadvertised_codex_model_and_maps_xhigh_effort_to_max() {
        let model_opt = json!({"type": "select", "category": "model", "id": "model", "currentValue": "gpt-5.4", "options": [{"value": "gpt-5.4", "name": "gpt-5.4"}]});
        let effort_opt = json!({"type": "select", "category": "thought_level", "id": "reasoning_effort", "currentValue": "medium", "options": [{"value": "low", "name": "Low"}, {"value": "medium", "name": "Medium"}, {"value": "max", "name": "Max"}]});
        let replies = [
            json!({"id": 1, "result": {"protocolVersion": 1}}),
            json!({"id": 2, "result": {"sessionId": "s", "configOptions": [model_opt]}}),
            json!({"id": 4, "result": {"configOptions": [model_opt, effort_opt]}}),
            json!({"id": 5, "result": {}}),
            json!({"id": 3, "result": {"stopReason": "end_turn"}}),
        ];
        let input = replies.iter().map(|r| format!("{r}\n")).collect::<String>();
        let turns = Arc::new(Mutex::new(HashMap::new()));
        let (mut reader, mut writer) = (Cursor::new(input), Vec::new());
        let status = run_acp_protocol(
            &mut reader, &mut writer,
            &AcpProtocolContext {
                turns: &turns, turn_id: "t", mcp_servers: &json!([]), configured_model: None,
                allow_unadvertised_model: true, model_prefix: Some("openai/"), cwd: "/tmp", prompt: "hi",
                selection: &AcpSelection { model: Some("openai/gpt-5.3-codex".into()), effort: Some("xhigh".into()) },
                interactive: true, steering_stdin: None, auto_approve: true, cancelled: &Arc::new(AtomicBool::new(false)),
            },
        );
        assert_eq!(status, AcpTurnStatus::Completed);
        let reqs: Vec<Value> = String::from_utf8(writer).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(reqs[2]["params"]["value"], "openai/gpt-5.3-codex");
        assert_eq!(reqs[3]["params"]["value"], "max");
    }

    #[test]
    fn waits_for_advertised_model_and_effort_before_sending_plain_prompt() {
        let model_option = json!({"type": "select", "category": "model", "id": "language_model", "currentValue": "big-pickle", "options": [{"value": "big-pickle", "name": "Big Pickle"}, {"value": "google/gemini", "name": "Gemini"}]});
        let effort_option = json!({"type": "select", "category": "thought_level", "id": "thinking-budget", "currentValue": "minimal", "options": [{"value": "minimal", "name": "Minimal"}, {"value": "xhigh", "name": "Max"}]});
        let replies = [
            json!({"id": 1, "result": {"protocolVersion": 1}}),
            json!({"id": 2, "result": {"sessionId": "session-a", "configOptions": [model_option]}}),
            json!({"id": 4, "result": {"configOptions": [model_option, effort_option]}}),
            json!({"id": 5, "result": {}}),
            json!({"id": 3, "result": {"stopReason": "end_turn"}}),
        ];
        let selection = AcpSelection { model: Some("google/gemini".into()), effort: Some("xhigh".into()) };

        let (status, requests) = protocol_requests(&replies[..2], &selection, None);
        assert_eq!((status, requests.len()), (AcpTurnStatus::Failed, 3));
        assert_eq!(requests[2]["method"], "session/set_config_option");
        assert_eq!(requests[2]["params"], json!({"sessionId": "session-a", "configId": "language_model", "value": "google/gemini"}));

        let (status, requests) = protocol_requests(&replies[..3], &selection, None);
        assert_eq!((status, requests.len()), (AcpTurnStatus::Failed, 4));
        assert_eq!(requests[3]["method"], "session/set_config_option");
        assert_eq!(requests[3]["params"], json!({"sessionId": "session-a", "configId": "thinking-budget", "value": "xhigh"}));

        let (status, requests) = protocol_requests(&replies, &selection, None);
        assert_eq!(status, AcpTurnStatus::Completed);
        assert_eq!(requests[4]["method"], "session/prompt");
        assert_eq!(requests[4]["params"]["prompt"][0]["text"], "[Lane Project Context]\n[User Request]\nPolish the frame");
    }

    #[test]
    fn waits_for_legacy_model_acknowledgement() {
        let replies = [
            json!({"id": 1, "result": {"protocolVersion": 1}}),
            json!({"id": 2, "result": {"sessionId": "legacy", "models": {"currentModelId": "old", "availableModels": [{"modelId": "new", "name": "New"}]}}}),
            json!({"id": 4, "result": {}}),
            json!({"id": 3, "result": {"stopReason": "end_turn"}}),
        ];
        let selection = AcpSelection { model: Some("new".into()), effort: None };
        let (status, requests) = protocol_requests(&replies[..2], &selection, None);
        assert_eq!((status, requests.len()), (AcpTurnStatus::Failed, 3));
        assert_eq!(requests[2]["method"], "session/set_model");
        assert_eq!(requests[2]["params"], json!({"sessionId": "legacy", "modelId": "new"}));
        let (status, requests) = protocol_requests(&replies, &selection, None);
        assert_eq!(status, AcpTurnStatus::Completed);
        assert_eq!(requests[3]["method"], "session/prompt");
    }

    #[test]
    fn mock_acp_handshake_and_permission_escalation_round_trip() {
        let turns: Arc<Mutex<HashMap<String, TurnRuntime>>> = Arc::new(Mutex::new(HashMap::new()));
        let cancelled = Arc::new(AtomicBool::new(false));
        let turn_id = "turn-mock-1".to_string();
        turns.lock().unwrap().insert(turn_id.clone(), test_runtime("opencode", "Update tokens", Arc::clone(&cancelled)));

        let mock_stdout = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"sess-42\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"text\":\"Updating tokens\"}}}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"session/request_permission\",\"params\":{\"toolName\":\"write_design_files\",\"path\":\"_system/tokens.css\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"stopReason\":\"end_turn\"}}\n"
        );
        let turns_responder = Arc::clone(&turns);
        let tid_responder = turn_id.clone();
        let responder = thread::spawn(move || {
            for _ in 0..50 {
                thread::sleep(Duration::from_millis(10));
                let waiter = turns_responder.lock().unwrap().get(&tid_responder).and_then(|rt| rt.permission_waiters.get("perm-99").cloned());
                if let Some(w) = waiter {
                    w.set(PermissionDecision::AllowOnce, "duplicate").unwrap();
                    return;
                }
            }
            panic!("Timed out waiting for permission escalation");
        });

        let (mut reader, mut written) = (Cursor::new(mock_stdout.as_bytes()), Vec::<u8>::new());
        let proto_ctx = AcpProtocolContext {
            turns: &turns, turn_id: &turn_id, mcp_servers: &json!([]), configured_model: None,
            allow_unadvertised_model: false, model_prefix: None, cwd: "/tmp/demo",
            prompt: "Update tokens", selection: &AcpSelection::default(), interactive: true,
            steering_stdin: None, auto_approve: false, cancelled: &cancelled,
        };
        let status = run_acp_protocol(&mut reader, &mut written, &proto_ctx);
        responder.join().unwrap();

        assert_eq!(status, AcpTurnStatus::Completed);
        let lines: Vec<Value> = String::from_utf8(written).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0]["method"], "initialize");
        assert_eq!(lines[1]["method"], "session/new");
        assert_eq!(lines[2]["method"], "session/prompt");
        assert_eq!(lines[2]["params"]["sessionId"], "sess-42");
        assert_eq!(lines[3]["id"], 99);
        assert_eq!(lines[3]["result"]["optionId"], "allow_once");

        let guard = turns.lock().unwrap();
        let rt = guard.get(&turn_id).unwrap();
        assert!(rt.events.iter().any(|e| e.kind == AcpEventKind::Text && e.message == "Updating tokens"));
        assert!(rt.events.iter().any(|e| e.kind == AcpEventKind::PermissionRequest && e.permission_id.as_deref() == Some("perm-99")));
    }

    #[test]
    fn extracts_structured_tool_steps_and_usage_telemetry() {
        let turns: Arc<Mutex<HashMap<String, TurnRuntime>>> = Arc::new(Mutex::new(HashMap::new()));
        let cancelled = Arc::new(AtomicBool::new(false));
        let turn_id = "turn-steps-1".to_string();
        turns.lock().unwrap().insert(turn_id.clone(), test_runtime("opencode", "Polish", Arc::clone(&cancelled)));

        let mock_stdout = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s-steps\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"tc-1\",\"kind\":\"edit\",\"title\":\"File pages/chat.html\",\"status\":\"in_progress\",\"locations\":[{\"path\":\"/tmp/demo/pages/chat.html\"}]}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tc-1\",\"kind\":\"edit\",\"title\":\"File pages/chat.html\",\"status\":\"completed\",\"locations\":[{\"path\":\"/tmp/demo/pages/chat.html\"}]}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"tc-2\",\"kind\":\"read\",\"title\":\"Read styling\",\"status\":\"completed\",\"locations\":[{\"path\":\"/tmp/demo/_system/system.css\"}]}}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"usage_update\",\"used\":159000,\"size\":1000000}}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":12500,\"outputTokens\":4900,\"cachedReadTokens\":452000,\"thoughtTokens\":2500,\"totalTokens\":470000}}}\n"
        );
        let (mut reader, mut written) = (Cursor::new(mock_stdout.as_bytes()), Vec::<u8>::new());
        let proto_ctx = AcpProtocolContext {
            turns: &turns, turn_id: &turn_id, mcp_servers: &json!([]), configured_model: None,
            allow_unadvertised_model: false, model_prefix: None, cwd: "/tmp/demo",
            prompt: "Polish", selection: &AcpSelection::default(), interactive: true,
            steering_stdin: None, auto_approve: true, cancelled: &cancelled,
        };
        assert_eq!(run_acp_protocol(&mut reader, &mut written, &proto_ctx), AcpTurnStatus::Completed);

        let guard = turns.lock().unwrap();
        let rt = guard.get(&turn_id).unwrap();
        let tool_events: Vec<&AcpTurnEvent> = rt.events.iter().filter(|e| e.kind == AcpEventKind::Tool).collect();
        assert_eq!(tool_events.len(), 3);
        assert_eq!(tool_events[0].tool_id.as_deref(), Some("tc-1"));
        assert_eq!(tool_events[0].tool_kind.as_deref(), Some("edit"));
        assert_eq!(tool_events[0].tool_status.as_deref(), Some("running"));
        assert_eq!(tool_events[0].meta.as_deref(), None);
        assert_eq!(tool_events[1].tool_id.as_deref(), Some("tc-1"));
        assert_eq!(tool_events[1].tool_status.as_deref(), Some("done"));
        assert_eq!(tool_events[1].meta.as_deref(), None);
        assert_eq!(tool_events[2].tool_id.as_deref(), Some("tc-2"));
        assert_eq!(tool_events[2].tool_kind.as_deref(), Some("read"));
        assert_eq!(tool_events[2].meta.as_deref(), Some("_system/system.css"));
        assert!(rt.events.iter().any(|e| e.tool_name.as_deref() == Some("change") && e.message == "[change] pages/chat.html"));
        let usage_events: Vec<&AcpTurnEvent> = rt.events.iter().filter(|e| e.tool_name.as_deref() == Some("usage")).collect();
        assert_eq!(usage_events.len(), 2);
        assert!(usage_events[0].message.contains("159000"));
        assert!(usage_events[1].message.contains("470000"));
    }

    #[test]
    fn ensure_project_workspace_bootstraps_missing_dir_and_manifest() {
        let root = tempfile::tempdir().unwrap();
        let proj = root.path().join("starter-ios-app");
        assert!(!proj.exists());
        ensure_project_workspace(&proj, "starter-ios-app").unwrap();
        assert!(proj.join("manifest.json").is_file());
        assert!(proj.join("design.md").is_file());
        assert!(proj.join("_system/tokens.json").is_file());
        assert!(proj.join("_system/tokens.css").is_file());
        let snap = crate::checkpoints::snapshot_project(&proj).unwrap().unwrap();
        assert_eq!(snap.manifest().unwrap().name, "Starter iOS App");
    }

    #[test]
    fn acp_protocol_emits_and_deduplicates_reference_cards_per_turn() {
        let turns: Arc<Mutex<HashMap<String, TurnRuntime>>> = Arc::new(Mutex::new(HashMap::new()));
        let cancelled = Arc::new(AtomicBool::new(false));
        let turn_id = "turn-ref-cards-1".to_string();
        turns.lock().unwrap().insert(turn_id.clone(), test_runtime("opencode", "Find Linear screens", Arc::clone(&cancelled)));

        let search_payload = json!({
            "count": 1,
            "references": [{ "id": "ios:linear:inbox-1", "kind": "screen", "platform": "ios", "app": "Linear", "title": "Inbox" }]
        }).to_string();
        let update_1 = json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "tool_call", "toolCallId": "tc-ref-1", "kind": "search", "title": "search_references", "status": "in_progress"}}});
        let update_2 = json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc-ref-1", "status": "completed", "content": [
            {"type": "content", "content": {"type": "text", "text": search_payload}},
            {"type": "content", "content": {"type": "text", "text": "{\"reference_id\":\"ios:linear:inbox-1\"}"}},
            {"type": "content", "content": {"type": "image", "mimeType": "image/jpeg", "data": "QUJD"}}
        ]}}});
        let update_3 = json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc-ref-2", "title": "get_reference", "status": "completed", "content": [
            {"type": "content", "content": {"type": "text", "text": json!({"id": "ios:linear:inbox-1", "kind": "screen", "platform": "ios", "app": "Linear", "title": "Inbox"}).to_string()}},
            {"type": "content", "content": {"type": "image", "mimeType": "image/jpeg", "data": "QUJD"}}
        ]}}});

        let mock_stdout = format!(
            "{}\n{}\n{}\n{}\n{}\n{}\n",
            json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}),
            json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-ref"}}),
            update_1, update_2, update_3,
            json!({"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}),
        );
        let (mut reader, mut written) = (Cursor::new(mock_stdout.as_bytes()), Vec::new());
        let status = run_acp_protocol(
            &mut reader, &mut written,
            &AcpProtocolContext {
                turns: &turns, turn_id: &turn_id, mcp_servers: &json!([]), configured_model: None,
                allow_unadvertised_model: false, model_prefix: None, cwd: "/tmp/demo",
                prompt: "Find Linear screens", selection: &AcpSelection::default(), interactive: true,
                steering_stdin: None, auto_approve: true, cancelled: &cancelled,
            },
        );
        assert_eq!(status, AcpTurnStatus::Completed);
        let guard = turns.lock().unwrap();
        let card_events: Vec<&AcpTurnEvent> = guard[&turn_id].events.iter().filter(|ev| ev.cards_json.is_some()).collect();
        assert_eq!(card_events.len(), 1, "duplicate card ID should be deduplicated per turn");
        let parsed: Vec<ExtractedMcpCard> = serde_json::from_str(card_events[0].cards_json.as_deref().unwrap()).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "ios:linear:inbox-1");
        assert_eq!(parsed[0].thumbnail_url.as_deref(), Some("data:image/jpeg;base64,QUJD"));
    }
}
