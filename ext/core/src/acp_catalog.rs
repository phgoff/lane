use crate::acp_wire::{self as wire, Id, Incoming, Initialized, Opened, Request};
use crate::acp::{
    now_ms, AcpConfigChoice, AcpConfigSelect, AcpHarnessCatalog, AcpHarnessInfo,
    CachedAcpCatalog, SETTINGS_GENERATION,
};
use crate::acp_process::{spawn_harness_process_with_options, SpawnHarnessOptions};
use crate::paths::{
    is_registry_id, resolve_binary_in_paths, resolve_cache_root, CustomAcpHarness,
    LaneSettings,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;

const STANDARD_HARNESSES: [(&str, &str, &str, &[&str], bool); 6] = [
    ("antigravity", "Antigravity", "agy", &["acp"], false),
    ("claude", "Claude Code", "claude", &[], true),
    ("codex", "Codex", "codex", &[], true),
    ("grok", "Grok Build", "grok", &["agent", "stdio"], true),
    ("opencode", "OpenCode", "opencode", &["acp"], true),
    ("pi", "Pi", "pi-acp", &[], true),
];

struct WrapperSpec {
    alt_commands: &'static [&'static str],
    base_cli: Option<&'static str>,
    install_hint: Option<&'static str>,
}

fn wrapper_spec(id: &str) -> Option<WrapperSpec> {
    match id {
        "claude" => Some(WrapperSpec {
            alt_commands: &["claude-agent-acp", "claude-code-acp"],
            base_cli: None,
            install_hint: if cfg!(windows) {
                Some("irm https://claude.ai/install.ps1 | iex")
            } else {
                Some("curl -fsSL https://claude.ai/install.sh | bash")
            },
        }),
        "codex" => Some(WrapperSpec {
            alt_commands: &["codex-acp"],
            base_cli: None,
            install_hint: Some("npm i -g @openai/codex"),
        }),
        "pi" => Some(WrapperSpec {
            alt_commands: &[],
            base_cli: Some("pi"),
            install_hint: Some("npm i -g pi-acp"),
        }),
        "grok" => Some(WrapperSpec {
            alt_commands: &[],
            base_cli: None,
            install_hint: if cfg!(windows) {
                Some("Install Grok Build from https://grok.com/product/build")
            } else {
                Some("curl -fsSL https://grok.com/product/build/install.sh | bash")
            },
        }),
        _ => None,
    }
}

fn standard_harnesses_with_resolved() -> impl Iterator<Item = (CustomAcpHarness, Option<PathBuf>)> {
    STANDARD_HARNESSES
        .into_iter()
        .map(|(id, label, command, args, inject_mcp)| {
            let mut resolved_cmd = command.to_string();
            let mut resolved_path = resolve_binary_in_paths(command, None);
            if resolved_path.is_none() {
                if let Some(spec) = wrapper_spec(id) {
                    for cand in spec.alt_commands {
                        if let Some(found) = resolve_binary_in_paths(cand, None) {
                            resolved_cmd = (*cand).to_string();
                            resolved_path = Some(found);
                            break;
                        }
                    }
                }
            }
            (
                CustomAcpHarness {
                    id: id.into(),
                    label: label.into(),
                    command: resolved_cmd,
                    args: args.iter().map(|arg| (*arg).into()).collect(),
                    inject_mcp,
                    ..CustomAcpHarness::default()
                },
                resolved_path,
            )
        })
}

fn standard_harnesses() -> impl Iterator<Item = CustomAcpHarness> {
    standard_harnesses_with_resolved().map(|(harness, _)| harness)
}

pub fn is_standard_harness(id: &str) -> bool {
    STANDARD_HARNESSES.iter().any(|entry| entry.0 == id)
}

pub fn resolve_harness(id: &str, settings: &LaneSettings) -> Option<CustomAcpHarness> {
    if !is_registry_id(id) {
        return None;
    }
    standard_harnesses()
        .find(|harness| harness.id == id)
        .or_else(|| {
            settings
                .custom_harnesses
                .iter()
                .find(|harness| harness.id == id)
                .cloned()
        })
}

pub(crate) fn harness_path(harness: &CustomAcpHarness) -> Option<&str> {
    harness.env.get("PATH").map(String::as_str)
}

fn harness_info(
    harness: CustomAcpHarness,
    custom: bool,
    enabled: bool,
    pre_resolved: Option<Option<PathBuf>>,
) -> AcpHarnessInfo {
    let path_override = harness_path(&harness);
    let resolved_path = match pre_resolved {
        Some(found) => found,
        None => resolve_binary_in_paths(&harness.command, path_override),
    }
    .map(|p| p.to_string_lossy().into_owned());
    let (base_cli_available, install_hint) = if !custom && resolved_path.is_none() {
        if let Some(spec) = wrapper_spec(&harness.id) {
            if let Some(base_cli) = spec.base_cli {
                let base_found = resolve_binary_in_paths(base_cli, path_override).is_some();
                (
                    Some(base_found),
                    base_found.then(|| spec.install_hint.unwrap_or_default().to_string()),
                )
            } else {
                (None, spec.install_hint.map(str::to_string))
            }
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    let command = std::iter::once(&harness.command)
        .chain(&harness.args)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(" ");
    let model_prefix = harness.model_prefix().map(str::to_owned);
    let default_model = configured_model_for(&harness).map(str::to_owned);
    AcpHarnessInfo {
        id: harness.id,
        label: harness.label,
        command,
        available: resolved_path.is_some(),
        resolved_path,
        custom,
        enabled,
        default_model,
        icon: harness.icon,
        model_prefix,
        base_cli_available,
        install_hint,
    }
}

pub fn list_harnesses() -> Vec<AcpHarnessInfo> {
    let settings = crate::acp::cached_settings().unwrap_or_default();
    let disabled = &settings.disabled_harnesses;
    standard_harnesses_with_resolved()
        .map(|(harness, resolved)| {
            let enabled = !disabled.iter().any(|id| id == &harness.id);
            harness_info(harness, false, enabled, Some(resolved))
        })
        .chain(
            settings
                .custom_harnesses
                .into_iter()
                .map(|harness| {
                    let enabled = harness.enabled && !disabled.iter().any(|id| id == &harness.id);
                    harness_info(harness, true, enabled, None)
                }),
        )
        .collect()
}

pub(crate) fn model_select(selects: &[AcpConfigSelect]) -> Option<&AcpConfigSelect> {
    selects
        .iter()
        .find(|s| s.category == "model" || s.id == "model")
}

pub(crate) fn effort_select(selects: &[AcpConfigSelect]) -> Option<&AcpConfigSelect> {
    selects.iter().find(|s| {
        matches!(
            s.category.as_str(),
            "thought_level" | "reasoning_effort" | "effort"
        ) || matches!(
            s.id.as_str(),
            "effort" | "reasoning_effort" | "thought_level"
        )
    })
}

pub(crate) fn legacy_model_select(models: Option<&Value>) -> Option<AcpConfigSelect> {
    let models = models?;
    let options: Vec<_> = models
        .get("availableModels")?
        .as_array()?
        .iter()
        .filter_map(|entry| {
            Some(AcpConfigChoice {
                value: entry.get("modelId")?.as_str()?.to_string(),
                name: entry.get("name")?.as_str()?.to_string(),
            })
        })
        .collect();
    Some(AcpConfigSelect {
        id: "model".into(),
        name: "Model".into(),
        category: "model".into(),
        current: models.get("currentModelId")?.as_str()?.to_string(),
        options,
    })
}

const HARNESS_CATALOG_TTL_MS: f64 = 6.0 * 60.0 * 60.0 * 1000.0;
const PROBE_FAILURE_COOLDOWN_MS: f64 = 60.0 * 1000.0;
const CATALOG_DISK_CACHE_VERSION: u32 = 2;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DiskCatalogEntry {
    updated_at: f64,
    command: String,
    catalog: AcpHarnessCatalog,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DiskCatalogCache {
    version: u32,
    entries: HashMap<String, DiskCatalogEntry>,
}

fn disk_cache_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn catalog_cache_path() -> std::path::PathBuf {
    resolve_cache_root().join("acp-catalog-cache.json")
}

fn harness_command_key(harness: &CustomAcpHarness) -> String {
    use sha2::{Digest, Sha256};
    let config = json!([
        harness.command,
        harness.args,
        harness.env,
        harness.model_prefix(),
        harness.default_model,
        harness.inject_mcp,
        harness.label
    ]);
    format!("{:x}", Sha256::digest(config.to_string().as_bytes()))
}

struct MemDiskCatalogCache {
    path: PathBuf,
    modified: Option<std::time::SystemTime>,
    len: u64,
    cache: DiskCatalogCache,
}

static DISK_CATALOG_MEM_CACHE: std::sync::RwLock<Option<MemDiskCatalogCache>> =
    std::sync::RwLock::new(None);

fn read_disk_catalog_cache_from(path: &Path) -> DiskCatalogCache {
    let meta = fs::metadata(path).ok();
    let stamp = meta.as_ref().map(|m| (m.modified().ok(), m.len()));
    if let Some((modified, len)) = stamp {
        if let Ok(guard) = DISK_CATALOG_MEM_CACHE.read() {
            if let Some(entry) = guard.as_ref() {
                if entry.path == path && entry.modified == modified && entry.len == len {
                    return entry.cache.clone();
                }
            }
        }
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return DiskCatalogCache {
            version: CATALOG_DISK_CACHE_VERSION,
            entries: HashMap::new(),
        };
    };
    let Ok(parsed) = serde_json::from_str::<DiskCatalogCache>(&raw) else {
        return DiskCatalogCache {
            version: CATALOG_DISK_CACHE_VERSION,
            entries: HashMap::new(),
        };
    };
    if parsed.version != CATALOG_DISK_CACHE_VERSION {
        return DiskCatalogCache {
            version: CATALOG_DISK_CACHE_VERSION,
            entries: HashMap::new(),
        };
    }
    if let Some((modified, len)) = stamp {
        if let Ok(mut guard) = DISK_CATALOG_MEM_CACHE.write() {
            *guard = Some(MemDiskCatalogCache {
                path: path.to_path_buf(),
                modified,
                len,
                cache: parsed.clone(),
            });
        }
    }
    parsed
}

fn write_disk_catalog_entry_to(
    path: &Path,
    harness_id: &str,
    command_key: &str,
    updated_at: f64,
    catalog: &AcpHarnessCatalog,
    generation: u64,
) {
    let Ok(_guard) = disk_cache_lock().lock() else {
        return;
    };
    if SETTINGS_GENERATION.load(Ordering::SeqCst) != generation {
        return;
    }
    let mut cache = read_disk_catalog_cache_from(path);
    cache.version = CATALOG_DISK_CACHE_VERSION;
    cache.entries.insert(
        harness_id.to_string(),
        DiskCatalogEntry {
            updated_at,
            command: command_key.to_string(),
            catalog: catalog.clone(),
        },
    );
    if let Ok(body) = serde_json::to_string_pretty(&cache) {
        let _ = crate::atomic_write_file(path, &format!("{body}\n"), "acp catalog cache");
    }
}

fn remove_disk_catalog_entry_from(path: &Path, harness_id: &str, generation: u64) {
    let Ok(_guard) = disk_cache_lock().lock() else {
        return;
    };
    if SETTINGS_GENERATION.load(Ordering::SeqCst) != generation {
        return;
    }
    let mut cache = read_disk_catalog_cache_from(path);
    if cache.entries.remove(harness_id).is_some() {
        cache.version = CATALOG_DISK_CACHE_VERSION;
        if let Ok(body) = serde_json::to_string_pretty(&cache) {
            let _ = crate::atomic_write_file(path, &format!("{body}\n"), "acp catalog cache");
        }
    }
}

/// Returns all disk-cached live ACP catalogs from `<cache_root>/acp-catalog-cache.json`
/// without spawning any subprocesses.
pub fn read_cached_harness_catalogs() -> Vec<CachedAcpCatalog> {
    let settings = crate::acp::cached_settings().unwrap_or_default();
    let cache = read_disk_catalog_cache_from(&catalog_cache_path());
    let mut out = Vec::new();
    for (id, entry) in cache.entries {
        if !entry.catalog.live || entry.catalog.models.is_empty() {
            continue;
        }
        let Some(harness) = resolve_harness(&id, &settings) else {
            continue;
        };
        if entry.command != harness_command_key(&harness) {
            continue;
        }
        out.push(CachedAcpCatalog {
            harness: id,
            updated_at: entry.updated_at,
            catalog: entry.catalog,
        });
    }
    out
}

fn flatten_choices(options: Option<&Value>) -> Vec<AcpConfigChoice> {
    let Some(Value::Array(rows)) = options else {
        return Vec::new();
    };
    let mut out = Vec::new();
    fn walk(rows: &[Value], out: &mut Vec<AcpConfigChoice>) {
        for entry in rows {
            if let Some(Value::Array(children)) = entry.get("options") {
                walk(children, out);
            } else if let (Some(Value::String(value)), Some(Value::String(name))) =
                (entry.get("value"), entry.get("name"))
            {
                out.push(AcpConfigChoice {
                    value: value.clone(),
                    name: name.clone(),
                });
            }
        }
    }
    walk(rows, &mut out);
    out
}

pub fn parse_config_options(raw: Option<&Value>) -> Vec<AcpConfigSelect> {
    let Some(Value::Array(items)) = raw else {
        return Vec::new();
    };
    let mut selects = Vec::new();
    for item in items {
        if item.get("type").and_then(Value::as_str) != Some("select") {
            continue;
        }
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let options = flatten_choices(item.get("options"));
        if options.is_empty() {
            continue;
        }
        selects.push(AcpConfigSelect {
            id: id.to_string(),
            name: item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_string(),
            category: item
                .get("category")
                .and_then(Value::as_str)
                .unwrap_or("other")
                .to_string(),
            current: item
                .get("currentValue")
                .and_then(Value::as_str)
                .unwrap_or(&options[0].value)
                .to_string(),
            options,
        });
    }
    selects
}

fn default_efforts() -> Vec<AcpConfigChoice> {
    vec![
        AcpConfigChoice {
            value: "default".to_string(),
            name: "Default".to_string(),
        },
        AcpConfigChoice {
            value: "low".to_string(),
            name: "Low".to_string(),
        },
        AcpConfigChoice {
            value: "medium".to_string(),
            name: "Medium".to_string(),
        },
        AcpConfigChoice {
            value: "high".to_string(),
            name: "High".to_string(),
        },
        AcpConfigChoice {
            value: "max".to_string(),
            name: "Max".to_string(),
        },
    ]
}

pub(crate) fn strip_prefix_ignoring_case<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())?
        .eq_ignore_ascii_case(prefix)
        .then(|| &value[prefix.len()..])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HarnessProtocol {
    Acp,
    CodexAppServer,
    ClaudeStreamJson,
}

fn command_stem(cmd: &str) -> &str {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return "";
    }
    let file = Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(trimmed);
    for suffix in [".exe", ".EXE", ".cmd", ".CMD", ".bat", ".BAT", ".ps1", ".PS1"] {
        if let Some(stem) = file.strip_suffix(suffix) {
            return stem;
        }
    }
    file
}

pub(crate) fn protocol_for_harness(harness: &CustomAcpHarness) -> HarnessProtocol {
    let stem = command_stem(&harness.command);
    if stem.eq_ignore_ascii_case("codex") {
        if harness.args.first().is_some_and(|arg| arg == "acp") {
            return HarnessProtocol::Acp;
        }
        return HarnessProtocol::CodexAppServer;
    }
    if stem.eq_ignore_ascii_case("claude") {
        return HarnessProtocol::ClaudeStreamJson;
    }
    HarnessProtocol::Acp
}

pub(crate) fn is_codex_harness(harness: &CustomAcpHarness) -> bool {
    if harness.id == "codex" {
        return true;
    }
    let stem = command_stem(&harness.command);
    stem.eq_ignore_ascii_case("codex") || stem.eq_ignore_ascii_case("codex-acp")
}

pub(crate) fn gateway_model_id(value: &str) -> &str {
    strip_prefix_ignoring_case(value, "models/").unwrap_or(value)
}

pub(crate) fn gateway_model_with_prefix<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    strip_prefix_ignoring_case(value, prefix)
        .or_else(|| strip_prefix_ignoring_case(gateway_model_id(value), prefix))
}

pub(crate) fn configured_model_for(harness: &CustomAcpHarness) -> Option<&str> {
    let model = harness.default_model.as_deref()?.trim();
    if model.is_empty() {
        return None;
    }
    harness
        .model_prefix()
        .is_none_or(|prefix| gateway_model_with_prefix(model, prefix).is_some())
        .then_some(model)
}

pub(crate) fn gateway_model_order(model: &str) -> (usize, String) {
    const PREFERRED: &[&str] = &[
        "claude-opus",
        "claude-sonnet",
        "gemini-3-pro",
        "gemini-3-flash",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gpt-5",
        "gpt-4o",
    ];
    let model = model.to_ascii_lowercase();
    let rank = PREFERRED.iter().position(|family| {
        model == *family
            || model
                .strip_prefix(family)
                .is_some_and(|suffix| suffix.starts_with('-'))
    });
    (rank.unwrap_or(PREFERRED.len()), model)
}

pub(crate) fn gateway_model_name(model: &str) -> String {
    let model = model.to_ascii_lowercase();
    let mut parts: Vec<&str> = model.split('-').filter(|part| !part.is_empty()).collect();
    let qualifier = match parts.last().copied() {
        Some("thinking") => {
            parts.pop();
            Some("Thinking")
        }
        Some("minimal" | "low" | "medium" | "high" | "xhigh") => {
            parts.pop();
            None
        }
        _ => None,
    };
    let mut words = Vec::new();
    let mut parts = parts.into_iter().peekable();
    while let Some(part) = parts.next() {
        let word = match part {
            "gpt" => "GPT".into(),
            major if model.starts_with("claude-") && major.bytes().all(|c| c.is_ascii_digit()) => {
                if let Some(minor) =
                    parts.next_if(|part| part.len() < 3 && part.bytes().all(|c| c.is_ascii_digit()))
                {
                    format!("{major}.{minor}")
                } else {
                    major.into()
                }
            }
            size if size
                .strip_suffix('b')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit())) =>
            {
                size.to_ascii_uppercase()
            }
            word => {
                let mut chars = word.chars();
                chars.next().unwrap().to_uppercase().chain(chars).collect()
            }
        };
        words.push(word);
    }
    let name = words.join(" ");
    match qualifier {
        Some(qualifier) => format!("{name} ({qualifier})"),
        None => name,
    }
}

fn fallback_catalog(harness: &CustomAcpHarness) -> AcpHarnessCatalog {
    let (current_model, name) = match configured_model_for(harness) {
        Some(model) => {
            let name = harness
                .model_prefix()
                .and_then(|prefix| gateway_model_with_prefix(model, prefix))
                .map_or_else(|| model.to_owned(), gateway_model_name);
            (model.to_owned(), name)
        }
        None => (
            format!("{}/default", harness.id),
            format!("{} Default", harness.label),
        ),
    };
    AcpHarnessCatalog {
        harness: harness.id.clone(),
        harness_label: harness.label.clone(),
        live: false,
        models: vec![AcpConfigChoice {
            value: current_model.clone(),
            name,
        }],
        efforts: default_efforts(),
        current_model,
        current_effort: "default".into(),
    }
}

type CatalogKey = (String, String, u64);
type CatalogCache = HashMap<CatalogKey, (f64, AcpHarnessCatalog)>;

fn catalog_cache() -> &'static Mutex<CatalogCache> {
    static CACHE: OnceLock<Mutex<CatalogCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parse_probe_stream<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    mcp_servers: &Value,
    cwd: &str,
) -> Result<Vec<AcpConfigSelect>, String> {
    Request::initialize(false).send(writer, wire::INITIALIZE)?;

    let mut line = String::new();
    let mut init_done = false;
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("ACP probe read failed: {e}"))?;
        if n == 0 {
            return Err("ACP probe stream closed before session/new".to_string());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Incoming::Reply(id, result) = Incoming::parse(trimmed)? else { continue };
        let expected = if init_done { wire::OPEN_SESSION } else { wire::INITIALIZE };
        if !matches!(id, Id::Number(n) if u64::try_from(n) == Ok(expected)) {
            return Err(format!("Unexpected ACP probe reply {id}, expected {expected}"));
        }
        let result = result.map_err(|_| "ACP probe returned RPC error".to_string())?;
        if !init_done {
            Initialized::parse(result)?;
            init_done = true;
            Request::Open { cwd, mcp_servers }.send(writer, wire::OPEN_SESSION)?;
            continue;
        }
        let opened: Opened = serde_json::from_value(result)
            .map_err(|e| format!("Invalid ACP session/new result: {e}"))?;
        let mut selects = parse_config_options(opened.config_options.as_ref());
        if model_select(&selects).is_none() {
            selects.extend(legacy_model_select(opened.models.as_ref()));
        }
        return Ok(selects);
    }
}

fn spawn_probe_acp_process(
    harness: &CustomAcpHarness,
    work_dir: &Path,
) -> Result<Vec<AcpConfigSelect>, String> {
    let effective_dir = if work_dir.is_dir() {
        work_dir.to_path_buf()
    } else {
        work_dir
            .parent()
            .filter(|p| p.is_dir())
            .map(Path::to_path_buf)
            .unwrap_or_else(std::env::temp_dir)
    };
    let protocol = protocol_for_harness(harness);
    let mut spawned = spawn_harness_process_with_options(
        harness,
        &effective_dir,
        Stdio::null(),
        &SpawnHarnessOptions {
            probe_only: true,
            ..SpawnHarnessOptions::default()
        },
    )?;
    let (Some(mut stdin), Some(stdout)) = (spawned.child.stdin.take(), spawned.child.stdout.take())
    else {
        crate::acp_process::terminate_child(spawned.child);
        return Err("Missing probe stdio".to_string());
    };

    let cwd_str = effective_dir.to_string_lossy().into_owned();
    let mcp_servers = json!([]);
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let res = match protocol {
            HarnessProtocol::CodexAppServer => {
                crate::codex_app_server::probe_codex_stream(&mut reader, &mut stdin)
            }
            HarnessProtocol::ClaudeStreamJson => {
                crate::claude_cli::probe_claude_stream(&mut reader, &mut stdin)
            }
            HarnessProtocol::Acp => {
                parse_probe_stream(&mut reader, &mut stdin, &mcp_servers, &cwd_str)
            }
        };
        let _ = tx.send(res);
    });

    let res = rx
        .recv_timeout(Duration::from_secs(10))
        .unwrap_or_else(|_| Err("ACP probe timed out".to_string()));
    crate::acp_process::terminate_child(spawned.child);
    drop(spawned.mcp_config_file);
    res
}

fn build_catalog_from_selects(
    harness: &CustomAcpHarness,
    selects: Vec<AcpConfigSelect>,
) -> Option<AcpHarnessCatalog> {
    let model_sel = model_select(&selects)?;
    let mut models = model_sel.options.clone();
    let mut current_model = model_sel.current.clone();
    if let Some(prefix) = harness.model_prefix() {
        if is_codex_harness(harness) {
            let mut seen = std::collections::HashSet::new();
            let mut prefixed = Vec::with_capacity(models.len());
            for mut choice in models {
                let normalized = crate::acp_process::normalize_prefixed_model(&choice.value, prefix);
                if !seen.insert(normalized.to_ascii_lowercase()) {
                    continue;
                }
                if let Some(bare) = gateway_model_with_prefix(&normalized, prefix) {
                    if choice.name.eq_ignore_ascii_case(&choice.value)
                        || gateway_model_with_prefix(&choice.name, prefix).is_some()
                    {
                        choice.name = gateway_model_name(bare);
                    }
                }
                choice.value = normalized;
                prefixed.push(choice);
            }
            models = prefixed;
            current_model = crate::acp_process::normalize_prefixed_model(&current_model, prefix);
        } else {
            models.retain_mut(|choice| {
                let Some(model) = gateway_model_with_prefix(&choice.value, prefix) else {
                    return false;
                };
                choice.name = gateway_model_name(model);
                true
            });
            models.sort_by_cached_key(|choice| {
                gateway_model_order(gateway_model_with_prefix(&choice.value, prefix).unwrap())
            });
        }
        let find_model = |value: &str| {
            models.iter().find(|choice| {
                gateway_model_id(&choice.value).eq_ignore_ascii_case(gateway_model_id(value.trim()))
            })
        };
        current_model = configured_model_for(harness)
            .and_then(find_model)
            .or_else(|| {
                (!is_codex_harness(harness)).then(|| {
                    models.first().filter(|model| {
                        gateway_model_with_prefix(&model.value, prefix)
                            .is_some_and(|model| gateway_model_order(model).0 == 0)
                    })
                })?
            })
            .or_else(|| find_model(&current_model))
            .or_else(|| models.first())?
            .value
            .clone();
    }
    if models.is_empty() {
        return None;
    }
    let (efforts, current_effort) = effort_select(&selects)
        .map(|select| (select.options.clone(), select.current.clone()))
        .unwrap_or_default();

    Some(AcpHarnessCatalog {
        harness: harness.id.clone(),
        harness_label: harness.label.clone(),
        live: true,
        models,
        efforts,
        current_model,
        current_effort,
    })
}

fn probe_in_flight() -> &'static Mutex<std::collections::HashSet<CatalogKey>> {
    static IN_FLIGHT: OnceLock<Mutex<std::collections::HashSet<CatalogKey>>> = OnceLock::new();
    IN_FLIGHT.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn spawn_background_probe(
    cache_key: CatalogKey,
    harness: CustomAcpHarness,
    work_dir: std::path::PathBuf,
    generation: u64,
) {
    let should_spawn = probe_in_flight()
        .lock()
        .is_ok_and(|mut inflight| inflight.insert(cache_key.clone()));
    if !should_spawn {
        return;
    }
    thread::spawn(move || {
        let probe_result = spawn_probe_acp_process(&harness, &work_dir)
            .map(|selects| build_catalog_from_selects(&harness, selects));
        match probe_result {
            Ok(Some(catalog)) => {
                let updated_at = now_ms();
                if let Ok(mut cache) = catalog_cache().lock() {
                    if SETTINGS_GENERATION.load(Ordering::SeqCst) == generation {
                        cache.insert(
                            cache_key.clone(),
                            (updated_at + HARNESS_CATALOG_TTL_MS, catalog.clone()),
                        );
                    }
                }
                let cmd_key = harness_command_key(&harness);
                write_disk_catalog_entry_to(
                    &catalog_cache_path(),
                    &harness.id,
                    &cmd_key,
                    updated_at,
                    &catalog,
                    generation,
                );
            }
            Ok(None) => {
                let cooldown_until = now_ms() + PROBE_FAILURE_COOLDOWN_MS;
                let fallback = fallback_catalog(&harness);
                if let Ok(mut cache) = catalog_cache().lock() {
                    if SETTINGS_GENERATION.load(Ordering::SeqCst) == generation {
                        cache.insert(cache_key.clone(), (cooldown_until, fallback));
                    }
                }
                remove_disk_catalog_entry_from(&catalog_cache_path(), &harness.id, generation);
            }
            Err(_) => {
                let cooldown_until = now_ms() + PROBE_FAILURE_COOLDOWN_MS;
                let fallback = fallback_catalog(&harness);
                if let Ok(mut cache) = catalog_cache().lock() {
                    if SETTINGS_GENERATION.load(Ordering::SeqCst) == generation {
                        let keep_existing_live = cache
                            .get(&cache_key)
                            .is_some_and(|(_, existing)| existing.live);
                        if !keep_existing_live {
                            cache.insert(cache_key.clone(), (cooldown_until, fallback));
                        }
                    }
                }
            }
        }
        if let Ok(mut inflight) = probe_in_flight().lock() {
            inflight.remove(&cache_key);
        }
    });
}

fn standard_acp_probe_disabled() -> bool {
    matches!(
        std::env::var("LANE_DISABLE_STANDARD_ACP_PROBE").as_deref(),
        Ok("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

fn probe_harness_catalog_inner(
    slug: &str,
    id: &str,
    force_refresh: bool,
) -> Result<AcpHarnessCatalog, String> {
    let (generation, settings) = crate::acp::settings_snapshot()?;
    let harness =
        resolve_harness(id, &settings).ok_or_else(|| format!("Unknown ACP agent: {id}"))?;
    let root = crate::paths::resolve_design_root();
    let work_dir = crate::paths::project_dir_for_slug(&root, slug)?;
    let fallback = fallback_catalog(&harness);
    if is_standard_harness(id) && standard_acp_probe_disabled() {
        return Ok(fallback);
    }
    let cache_key = (id.to_string(), harness_command_key(&harness), generation);
    let now = now_ms();

    if !force_refresh {
        if let Ok(mut cache) = catalog_cache().lock() {
            cache.retain(|_, (expires_at, _)| *expires_at > now);
            if let Some((_, cached)) = cache.get(&cache_key) {
                return Ok(cached.clone());
            }
        }
    }

    let disk_entry = read_disk_catalog_cache_from(&catalog_cache_path())
        .entries
        .remove(id)
        .filter(|entry| {
            entry.catalog.live
                && !entry.catalog.models.is_empty()
                && entry.command == harness_command_key(&harness)
        });

    if let Some(entry) = disk_entry {
        let expires_at = entry.updated_at + HARNESS_CATALOG_TTL_MS;
        if let Ok(mut cache) = catalog_cache().lock() {
            if !force_refresh && expires_at > now {
                cache.insert(cache_key.clone(), (expires_at, entry.catalog.clone()));
            }
        }
        if force_refresh || expires_at <= now {
            spawn_background_probe(cache_key, harness, work_dir, generation);
        }
        return Ok(entry.catalog);
    }

    spawn_background_probe(cache_key, harness, work_dir, generation);
    Ok(fallback)
}

/// Returns the cached live catalog (from memory or `<cache_root>/acp-catalog-cache.json`)
/// or starts a deduplicated probe in the background.
pub fn probe_harness_catalog(slug: &str, id: &str) -> Result<AcpHarnessCatalog, String> {
    probe_harness_catalog_inner(slug, id, false)
}

/// Forces a background ACP probe regardless of TTL, returning any cached catalog immediately.
pub fn refresh_harness_catalog(slug: &str, id: &str) -> Result<AcpHarnessCatalog, String> {
    probe_harness_catalog_inner(slug, id, true)
}

pub(crate) fn clear_memory_cache() {
    if let Ok(mut cache) = catalog_cache().lock() {
        cache.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp_process::mcp_servers_for;
    use std::io::Cursor;

    #[test]
    fn prefixed_catalog_filters_and_names_advertised_models() {
        let mut harness: CustomAcpHarness = serde_json::from_value(json!({
            "id": "custom-acp",
            "modelPrefix": " anthropic/ ",
            "defaultModel": "openai/gpt-5"
        }))
        .unwrap();
        let selects = vec![AcpConfigSelect {
            id: "model".into(),
            category: "model".into(),
            current: "openai/gpt-5".into(),
            name: "Model".into(),
            options: [
                "openai/gpt-5",
                "anthropic/claude-sonnet-4-6",
                "Anthropic/claude-opus-4-6-thinking",
                "models/anthropic/claude-opus-4-6",
                "google/gemini-2.5-pro",
            ]
            .map(|id| AcpConfigChoice {
                value: id.into(),
                name: id.into(),
            })
            .into(),
        }];
        let catalog = build_catalog_from_selects(&harness, selects.clone()).unwrap();
        assert_eq!(
            catalog
                .models
                .iter()
                .map(|model| model.name.as_str())
                .collect::<Vec<_>>(),
            [
                "Claude Opus 4.6",
                "Claude Opus 4.6 (Thinking)",
                "Claude Sonnet 4.6",
            ]
        );
        assert_eq!(catalog.current_model, "models/anthropic/claude-opus-4-6");
        assert!(catalog.efforts.is_empty());
        assert!(catalog.current_effort.is_empty());

        harness.default_model = Some("anthropic/claude-sonnet-4-6".into());
        let catalog = build_catalog_from_selects(&harness, selects).unwrap();
        assert_eq!(catalog.current_model, "anthropic/claude-sonnet-4-6");
    }

    #[test]
    fn codex_prefixed_catalog_keeps_and_prefixes_all_advertised_models() {
        let harness: CustomAcpHarness = serde_json::from_value(json!({
            "id": "custom-codex",
            "label": "Custom Codex",
            "command": "codex-acp",
            "modelPrefix": "pool/",
            "defaultModel": "pool/gpt-5.4"
        }))
        .unwrap();
        let selects = vec![AcpConfigSelect {
            id: "model".into(),
            category: "model".into(),
            current: "pool/gpt-5.4".into(),
            name: "Model".into(),
            options: vec![
                AcpConfigChoice { value: "pool/gpt-5.4".into(), name: "pool/gpt-5.4".into() },
                AcpConfigChoice { value: "gpt-5.4-mini".into(), name: "GPT-5.4-Mini".into() },
                AcpConfigChoice { value: "gpt-5.3-codex".into(), name: "gpt-5.3-codex".into() },
            ],
        }];
        let catalog = build_catalog_from_selects(&harness, selects).unwrap();
        assert_eq!(
            catalog.models.iter().map(|m| m.value.as_str()).collect::<Vec<_>>(),
            ["pool/gpt-5.4", "pool/gpt-5.4-mini", "pool/gpt-5.3-codex"]
        );
        assert_eq!(catalog.current_model, "pool/gpt-5.4");
    }

    #[test]
    fn custom_harness_settings_keep_optional_metadata_compatible() {
        let existing = json!({"id":"custom","label":"Custom","command":"adapter"});
        let settings: LaneSettings =
            serde_json::from_value(json!({"customHarnesses":[existing.clone()]})).unwrap();
        let encoded = serde_json::to_value(&settings.custom_harnesses[0]).unwrap();
        assert!(encoded.get("icon").is_none());
        assert!(encoded.get("modelPrefix").is_none());

        let mut configured = existing;
        configured["icon"] = json!("terminal");
        configured["modelPrefix"] = json!("openai/");
        let harness: CustomAcpHarness = serde_json::from_value(configured).unwrap();
        let encoded = serde_json::to_value(&harness).unwrap();
        assert_eq!(encoded["icon"], "terminal");
        assert_eq!(encoded["modelPrefix"], "openai/");
        assert_ne!(
            harness_command_key(&settings.custom_harnesses[0]),
            harness_command_key(&harness)
        );
    }

    #[test]
    fn resolves_standard_and_custom_adapters_and_respects_mcp_flag() {
        let settings: LaneSettings = serde_json::from_value(json!({
            "customHarnesses": [{"id":"custom","label":"Custom","command":"adapter","injectMcp":true,"defaultModel":"custom-model"}],
            "mcpServers": [{"id":"design","name":"Design","enabled":true,"transport":"http","url":"http://localhost/mcp"}]
        })).unwrap();
        assert_eq!(
            standard_harnesses().map(|h| h.id).collect::<Vec<_>>(),
            ["antigravity", "claude", "codex", "grok", "opencode", "pi"]
        );
        let antigravity = resolve_harness("antigravity", &settings).unwrap();
        assert_eq!(antigravity.command, "agy");
        assert_eq!(mcp_servers_for(&antigravity, &settings), json!([]));
        let custom = resolve_harness("custom", &settings).unwrap();
        assert_eq!(mcp_servers_for(&custom, &settings)[0]["name"], "design");
        assert_eq!(fallback_catalog(&custom).current_model, "custom-model");
    }

    #[test]
    fn resolves_builtin_grok_harness_and_reports_install_hint_when_missing() {
        assert!(is_standard_harness("grok"));
        let mut grok = resolve_harness("grok", &LaneSettings::default()).unwrap();
        assert_eq!(grok.id, "grok");
        assert_eq!(grok.label, "Grok Build");
        assert_eq!(grok.command, "grok");
        assert_eq!(grok.args, vec!["agent", "stdio"]);
        assert!(grok.inject_mcp);

        let fallback = fallback_catalog(&grok);
        assert_eq!(fallback.harness, "grok");
        assert_eq!(fallback.harness_label, "Grok Build");
        assert_eq!(fallback.current_model, "grok/default");
        assert!(!fallback.live);

        // Point command at a guaranteed-missing path so install_hint is verified deterministically
        // even on machines where `grok` is installed in `~/.local/bin`.
        grok.command = "/nonexistent/grok-missing-bin".into();
        let info = harness_info(grok, false, true, None);
        assert_eq!(info.command, "/nonexistent/grok-missing-bin agent stdio");
        assert!(!info.available);
        assert_eq!(info.base_cli_available, None);
        let expected_hint = if cfg!(windows) {
            Some("Install Grok Build from https://grok.com/product/build")
        } else {
            Some("curl -fsSL https://grok.com/product/build/install.sh | bash")
        };
        assert_eq!(info.install_hint.as_deref(), expected_hint);
    }

    #[test]
    fn parses_grouped_acp_config_options_and_builds_live_catalog() {
        let raw = json!([
            {
                "type": "select",
                "id": "model",
                "name": "Model",
                "category": "model",
                "currentValue": "opencode/big-pickle",
                "options": [
                    {
                        "label": "Recommended",
                        "options": [
                            { "value": "opencode/big-pickle", "name": "Big Pickle" },
                            { "value": "opencode/gemini-2.5-pro", "name": "Gemini 2.5 Pro" }
                        ]
                    }
                ]
            },
            {
                "type": "select",
                "id": "effort",
                "name": "Reasoning Effort",
                "category": "thought_level",
                "currentValue": "high",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "high", "name": "High" }
                ]
            }
        ]);
        let selects = parse_config_options(Some(&raw));
        assert_eq!(selects.len(), 2);
        let catalog = build_catalog_from_selects(
            &resolve_harness("opencode", &LaneSettings::default()).unwrap(),
            selects,
        )
        .unwrap();
        assert!(catalog.live);
        assert_eq!(catalog.models.len(), 2);
        assert_eq!(catalog.models[0].name, "Big Pickle");
        assert_eq!(catalog.current_effort, "high");
    }

    #[test]
    fn probe_fails_on_a_premature_session_or_invalid_protocol_line() {
        for line in [r#"{"id":2,"result":{"sessionId":"premature"}}"#, "broken json"] {
            let input = format!("{line}\n{{\"id\":1,\"result\":{{\"protocolVersion\":1}}}}\n{{\"id\":2,\"result\":{{\"sessionId\":\"s\"}}}}\n");
            let mut written = Vec::new();
            assert!(parse_probe_stream(&mut Cursor::new(input), &mut written, &json!([]), "/tmp").is_err());
            assert_eq!(written.iter().filter(|byte| **byte == b'\n').count(), 1);
        }
    }

    #[test]
    fn probe_stream_reads_session_new_config_options_and_fallback_works() {
        let mock_stdout = concat!(
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","configOptions":[{"type":"select","id":"model","category":"model","currentValue":"claude-sonnet-4.5","options":[{"value":"claude-sonnet-4.5","name":"Claude Sonnet 4.5"}]}]}}"#,
            "\n"
        );
        let mut reader = Cursor::new(mock_stdout.as_bytes());
        let mut written = Vec::<u8>::new();
        let selects = parse_probe_stream(&mut reader, &mut written, &json!([]), "/tmp").unwrap();
        assert_eq!(selects.len(), 1);
        assert_eq!(selects[0].options[0].value, "claude-sonnet-4.5");

        let profile = resolve_harness("claude", &LaneSettings::default()).unwrap();
        let fallback = fallback_catalog(&profile);
        assert!(!fallback.live);
        assert_eq!(fallback.current_model, "claude/default");
    }

    #[cfg(unix)]
    #[test]
    fn a_probe_finishing_after_settings_change_cannot_replace_the_new_catalog() {
        const CHILD: &str = "LANE_TEST_CATALOG_RACE";
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "acp_catalog::tests::a_probe_finishing_after_settings_change_cannot_replace_the_new_catalog"])
                .env(CHILD, "1").env("LANE_CACHE_DIR", dir.path())
                .output().unwrap();
            assert!(child.status.success(), "{}", String::from_utf8_lossy(&child.stdout));
            return;
        }
        let dir = resolve_cache_root();
        let wait = |ready: &dyn Fn() -> bool| {
            let deadline = std::time::Instant::now() + Duration::from_secs(4);
            while !ready() {
                assert!(std::time::Instant::now() < deadline, "probe fixture timed out");
                thread::sleep(Duration::from_millis(5));
            }
        };
        let script = r#"read -r init
echo '{"id":1,"result":{"protocolVersion":1}}'
read -r session
touch "started-$MODEL"
while [ ! -f "release-$MODEL" ]; do sleep 0.02; done
echo "{\"id\":2,\"result\":{\"sessionId\":\"s\",\"models\":{\"currentModelId\":\"$MODEL\",\"availableModels\":[{\"modelId\":\"$MODEL\",\"name\":\"$MODEL\"}]}}}""#;
        let start = |model: &str| {
            let generation = SETTINGS_GENERATION.load(Ordering::SeqCst);
            let adapter = CustomAcpHarness {
                id: "fixture".into(), command: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                env: [("MODEL".into(), model.to_owned())].into_iter().collect(),
                ..Default::default()
            };
            let key = (adapter.id.clone(), harness_command_key(&adapter), generation);
            spawn_background_probe(key, adapter, dir.clone(), generation);
            wait(&|| dir.join(format!("started-{model}")).exists());
        };
        let current = || read_disk_catalog_cache_from(&catalog_cache_path()).entries
            .remove("fixture").map(|entry| entry.catalog.current_model);
        start("old");
        crate::acp::reset_settings_state();
        start("new");
        fs::write(dir.join("release-new"), "").unwrap();
        wait(&|| current().as_deref() == Some("new"));
        fs::write(dir.join("release-old"), "").unwrap();
        wait(&|| probe_in_flight().lock().unwrap().is_empty());
        assert_eq!(current().as_deref(), Some("new"));
    }

    #[test]
    fn catalog_identity_tracks_adapter_arguments_and_environment() {
        let mut adapter = resolve_harness("opencode", &LaneSettings::default()).unwrap();
        adapter.args = vec!["model family".into()];
        let first = harness_command_key(&adapter);
        adapter.args = vec!["model".into(), "family".into()];
        let second = harness_command_key(&adapter);
        assert_ne!(first, second);
        adapter.env.insert("MODEL_SOURCE".into(), "private-fixture".into());
        let third = harness_command_key(&adapter);
        assert_ne!(second, third);
        assert!(!third.contains("private-fixture"));
    }

    #[cfg(unix)]
    #[test]
    fn probe_teardown_kills_grandchildren_in_process_group() {
        extern "C" { fn kill(pid: i32, sig: i32) -> i32; }

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("grandchild.pid");
        let script = concat!(
            "sleep 30 &\n",
            "echo $! > \"$PIDFILE\"\n",
            "read -r init\n",
            "echo '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}'\n",
            "read -r session\n",
            "echo '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"s1\",\"configOptions\":[{\"type\":\"select\",\"id\":\"model\",\"category\":\"model\",\"currentValue\":\"m1\",\"options\":[{\"value\":\"m1\",\"name\":\"M1\"}]}]}}'\n",
            "wait\n",
        );
        let harness = CustomAcpHarness {
            id: "probe-wrapper-fixture".into(),
            label: "Probe Wrapper Fixture".into(),
            command: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            env: [("PIDFILE".into(), pid_file.to_string_lossy().into_owned())]
                .into_iter()
                .collect(),
            ..CustomAcpHarness::default()
        };

        let selects = spawn_probe_acp_process(&harness, dir.path()).unwrap();
        assert_eq!(selects.len(), 1);
        assert_eq!(selects[0].options[0].value, "m1");

        let grandchild_pid: i32 = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(grandchild_pid > 0);

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut exited = false;
        while std::time::Instant::now() < deadline {
            // SAFETY: signal 0 only checks process existence without delivering a signal.
            if unsafe { kill(grandchild_pid, 0) } != 0 {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        if !exited {
            // SAFETY: clean up orphaned test process before failing assertion.
            unsafe { let _ = kill(grandchild_pid, 9); }
        }
        assert!(
            exited,
            "probe teardown left grandchild pid {grandchild_pid} alive"
        );
    }

    #[test]
    fn disk_catalog_cache_round_trips_per_harness() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("acp-catalog-cache.json");
        let catalog = AcpHarnessCatalog {
            harness: "opencode".into(),
            harness_label: "OpenCode".into(),
            live: true,
            models: vec![AcpConfigChoice {
                value: "opencode/big-pickle".into(),
                name: "Big Pickle".into(),
            }],
            efforts: default_efforts(),
            current_model: "opencode/big-pickle".into(),
            current_effort: "default".into(),
        };
        write_disk_catalog_entry_to(&path, "opencode", "opencode acp", 12345.0, &catalog,
            SETTINGS_GENERATION.load(Ordering::SeqCst));
        let loaded = read_disk_catalog_cache_from(&path);
        let entry = loaded.entries.get("opencode").unwrap();
        assert_eq!(entry.updated_at, 12345.0);
        assert_eq!(entry.command, "opencode acp");
        assert_eq!(entry.catalog.models.len(), 1);
    }

    #[test]
    fn standard_acp_probe_disabled_skips_background_spawn() {
        const CHILD: &str = "LANE_TEST_DISABLE_STANDARD_PROBE";
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let proj = dir.path().join("projects").join("demo");
            fs::create_dir_all(&proj).unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "acp_catalog::tests::standard_acp_probe_disabled_skips_background_spawn",
                ])
                .env(CHILD, "1")
                .env("LANE_DISABLE_STANDARD_ACP_PROBE", "1")
                .env("LANE_PROJECTS_DIR", dir.path().join("projects"))
                .env("LANE_CONFIG_DIR", dir.path().join("config"))
                .env("LANE_CACHE_DIR", dir.path().join("cache"))
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        assert!(standard_acp_probe_disabled());
        let catalog = probe_harness_catalog("demo", "codex").unwrap();
        assert!(!catalog.live);
        assert!(
            probe_in_flight().lock().unwrap().is_empty(),
            "standard harness probe should not spawn when LANE_DISABLE_STANDARD_ACP_PROBE=1"
        );
    }

    #[cfg(unix)]
    #[test]
    fn all_standard_harnesses_contract_probe_and_teardown() {
        use std::os::unix::fs::PermissionsExt;
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }

        const CHILD: &str = "LANE_TEST_STANDARD_HARNESS_CONTRACT";
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let bin_dir = dir.path().join("bin");
            let proj_dir = dir.path().join("projects").join("contract");
            let log_dir = dir.path().join("logs");
            fs::create_dir_all(&bin_dir).unwrap();
            fs::create_dir_all(&proj_dir).unwrap();
            fs::create_dir_all(&log_dir).unwrap();

            // Shared POSIX sh shim speaking each harness's native protocol:
            // - claude: Claude Code stream-json control_request initialize
            // - codex: Codex CLI app-server initialize + model/list
            // - agy/grok/opencode/pi-acp: ACP JSON-RPC initialize + session/new
            let shim = r#"#!/bin/sh
name="$(basename "$0")"
printf '%s\n' "$@" > "$CONTRACT_LOG_DIR/$name.args"
sleep 30 >/dev/null 2>&1 &
printf '%s\n' "$!" > "$CONTRACT_LOG_DIR/$name.grandchild"
while IFS= read -r line; do
  case "$name:$line" in
    claude:*"\"subtype\":\"initialize\""*)
      printf '{"type":"control_response","response":{"subtype":"success","request_id":"lane-init-1","response":{"models":[{"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","supportedEffortLevels":["low","medium","high"]},{"value":"fable","resolvedModel":"claude-fable-5-2","displayName":"Fable","supportedEffortLevels":["low","medium","high"]}]}}}\n'
      ;;
    codex:*"\"method\":\"initialize\""*)
      printf '{"id":1,"result":{"userAgent":"codex-stub/1.0"}}\n'
      ;;
    codex:*"\"method\":\"model/list\""*)
      printf '{"id":2,"result":{"data":[{"id":"gpt-6.2-sol","model":"gpt-6.2-sol","displayName":"GPT-6.2-Sol","hidden":false,"isDefault":true,"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"medium"},{"reasoningEffort":"high"}]},{"id":"gpt-6.2-astra","model":"gpt-6.2-astra","displayName":"GPT-6.2-Astra","hidden":false,"isDefault":false}],"nextCursor":null}}\n'
      ;;
    *:*"\"method\":\"initialize\""*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"%s","version":"1.0"}}}\n' "$name"
      ;;
    *:*"\"method\":\"session/new\""*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-%s","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"%s-primary","options":[{"value":"%s-primary","name":"Primary"},{"value":"%s-fast","name":"Fast"}]},{"id":"reasoning_effort","name":"Reasoning Effort","category":"thought_level","type":"select","currentValue":"medium","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"}]}]}}\n' "$name" "$name" "$name" "$name"
      ;;
  esac
done
"#;
            for bin in ["agy", "claude", "codex", "grok", "opencode", "pi-acp"] {
                let p = bin_dir.join(bin);
                fs::write(&p, shim).unwrap();
                fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            }

            let base_path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into());
            let test_path = format!("{}:{base_path}", bin_dir.display());
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "acp_catalog::tests::all_standard_harnesses_contract_probe_and_teardown",
                ])
                .env(CHILD, "1")
                .env("PATH", test_path)
                .env("CONTRACT_LOG_DIR", &log_dir)
                .env("LANE_PROJECTS_DIR", dir.path().join("projects"))
                .env("LANE_CONFIG_DIR", dir.path().join("config"))
                .env("LANE_CACHE_DIR", dir.path().join("cache"))
                .env_remove("LANE_DISABLE_STANDARD_ACP_PROBE")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        let log_dir = std::path::PathBuf::from(std::env::var("CONTRACT_LOG_DIR").unwrap());
        let proj_dir = crate::paths::resolve_design_root().join("contract");
        let listed = list_harnesses();
        let expected_specs: [(&str, &str, &[&str]); 6] = [
            ("antigravity", "agy", &["acp"]),
            (
                "claude",
                "claude",
                &[
                    "--print",
                    "--verbose",
                    "--output-format",
                    "stream-json",
                    "--input-format",
                    "stream-json",
                    "--permission-prompt-tool",
                    "stdio",
                    "--no-session-persistence",
                    "--strict-mcp-config",
                    "--mcp-config",
                    r#"{"mcpServers":{}}"#,
                ],
            ),
            (
                "codex",
                "codex",
                &[
                    "app-server",
                    "--stdio",
                    "-c",
                    "features.plugins=false",
                    "-c",
                    "mcp_servers={}",
                ],
            ),
            ("grok", "grok", &["agent", "stdio"]),
            ("opencode", "opencode", &["acp"]),
            ("pi", "pi-acp", &[]),
        ];

        let settings = LaneSettings::default();
        for (id, bin, expected_args) in expected_specs {
            let info = listed.iter().find(|h| h.id == id).expect("standard harness listed");
            assert!(info.available, "expected {id} ({bin}) to be available on stub PATH");

            let harness = resolve_harness(id, &settings).expect("resolve standard harness");
            let selects = spawn_probe_acp_process(&harness, &proj_dir)
                .unwrap_or_else(|e| panic!("contract probe failed for {id}: {e}"));
            let catalog = build_catalog_from_selects(&harness, selects)
                .unwrap_or_else(|| panic!("empty catalog for {id}"));
            assert!(catalog.live, "expected live catalog for {id}");
            assert_eq!(catalog.models.len(), 2, "expected 2 models for {id}");
            assert_eq!(catalog.efforts.len(), 3, "expected 3 efforts for {id}");

            let recorded_args: Vec<String> = fs::read_to_string(log_dir.join(format!("{bin}.args")))
                .unwrap()
                .lines()
                .filter(|l| !l.is_empty())
                .map(String::from)
                .collect();
            let expected: Vec<String> = expected_args.iter().map(|s| (*s).to_string()).collect();
            assert_eq!(recorded_args, expected, "unexpected CLI args for {id} ({bin})");

            let grandchild_pid: i32 = fs::read_to_string(log_dir.join(format!("{bin}.grandchild")))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            let mut exited = false;
            while std::time::Instant::now() < deadline {
                // SAFETY: signal 0 checks process existence without delivering a signal.
                if unsafe { kill(grandchild_pid, 0) } != 0 {
                    exited = true;
                    break;
                }
                thread::sleep(Duration::from_millis(15));
            }
            if !exited {
                unsafe { let _ = kill(grandchild_pid, 9); }
            }
            assert!(exited, "probe for {id} leaked grandchild pid {grandchild_pid}");
        }
    }

    #[test]
    fn protocol_detection_routes_native_codex_and_claude_clis_while_keeping_acp_wrappers() {
        let mk = |cmd: &str, args: &[&str]| CustomAcpHarness {
            id: "custom".into(),
            label: "Custom".into(),
            command: cmd.into(),
            args: args.iter().map(|s| (*s).into()).collect(),
            ..CustomAcpHarness::default()
        };
        assert_eq!(protocol_for_harness(&mk("codex", &[])), HarnessProtocol::CodexAppServer);
        assert_eq!(protocol_for_harness(&mk("/usr/local/bin/codex", &[])), HarnessProtocol::CodexAppServer);
        assert_eq!(protocol_for_harness(&mk("codex.cmd", &[])), HarnessProtocol::CodexAppServer);
        assert_eq!(protocol_for_harness(&mk("codex-acp", &[])), HarnessProtocol::Acp);
        assert_eq!(protocol_for_harness(&mk("claude", &[])), HarnessProtocol::ClaudeStreamJson);
        assert_eq!(protocol_for_harness(&mk("/usr/local/bin/claude.exe", &[])), HarnessProtocol::ClaudeStreamJson);
        assert_eq!(protocol_for_harness(&mk("claude-agent-acp", &[])), HarnessProtocol::Acp);
        assert_eq!(protocol_for_harness(&mk("claude-code-acp", &[])), HarnessProtocol::Acp);
        assert_eq!(protocol_for_harness(&mk("opencode", &["acp"])), HarnessProtocol::Acp);
        assert!(is_codex_harness(&mk("/usr/local/bin/codex", &[])));
        assert!(is_codex_harness(&mk("codex-acp", &[])));
    }

    #[test]
    #[ignore = "live local CLI catalog probe smoke test against codex and claude"]
    fn live_native_codex_and_claude_cli_catalog_probe() {
        let dir = tempfile::tempdir().unwrap();
        let settings = LaneSettings::default();
        for id in ["codex", "claude"] {
            let harness = resolve_harness(id, &settings).expect("resolve standard harness");
            let selects = spawn_probe_acp_process(&harness, dir.path())
                .unwrap_or_else(|e| panic!("live probe failed for {id} ({}): {e}", harness.command));
            let catalog = build_catalog_from_selects(&harness, selects)
                .unwrap_or_else(|| panic!("empty live catalog for {id}"));
            println!(
                "[LIVE PROBE] {id} ({}) -> {} models, {} efforts, current={}",
                harness.command,
                catalog.models.len(),
                catalog.efforts.len(),
                catalog.current_model
            );
            for m in &catalog.models {
                println!("  model: {} => {}", m.value, m.name);
            }
            for e in &catalog.efforts {
                println!("  effort: {} => {}", e.value, e.name);
            }
            assert!(catalog.live);
            assert!(!catalog.models.is_empty());
            assert!(!catalog.efforts.is_empty());
        }
    }
}
