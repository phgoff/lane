use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::OsString;
use std::fs;
#[cfg(unix)]
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(unix)]
use std::process::Stdio;
use std::sync::{Mutex, RwLock};
#[cfg(unix)]
use std::thread;
#[cfg(unix)]
use std::time::Duration;
use std::time::SystemTime;

fn default_true() -> bool {
    true
}

#[derive(JsObject, Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomAcpHarness {
    pub id: String,
    pub label: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub inject_mcp: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_prefix: Option<String>,
}

impl Default for CustomAcpHarness {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            command: String::new(),
            args: Vec::new(),
            env: BTreeMap::new(),
            inject_mcp: false,
            enabled: true,
            default_model: None,
            icon: None,
            model_prefix: None,
        }
    }
}

pub const DEFAULT_XAI_MODEL: &str = "grok-imagine-image-2.0";
pub const DEFAULT_FAL_MODEL: &str = "fal-ai/nano-banana-2";
pub const DEFAULT_GEMINI_MODEL: &str = "gemini-3.1-flash-image";

impl CustomAcpHarness {
    pub(crate) fn model_prefix(&self) -> Option<&str> {
        self.model_prefix
            .as_deref()
            .map(str::trim)
            .filter(|prefix| !prefix.is_empty())
    }
}

#[derive(JsObject, Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: McpTransport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

#[derive(PropEnum, Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum McpTransport {
    #[default]
    Stdio,
    Http,
}

impl McpServerConfig {
    pub fn validate(&self) -> Result<(), String> {
        if self.name.trim().is_empty() {
            return Err("Enter a name for the MCP server.".into());
        }
        match self.transport {
            McpTransport::Stdio => {
                if self
                    .command
                    .as_deref()
                    .is_none_or(|value| value.trim().is_empty())
                {
                    return Err(format!("Enter a command for {}.", self.name));
                }
                if let Some(env) = &self.env {
                    validate_env(env)?;
                }
            }
            McpTransport::Http => {
                let uri = self.url.as_deref().unwrap_or_default().trim();
                let uri = uri.parse::<ureq::http::Uri>().ok();
                if !uri.is_some_and(|uri| {
                    matches!(uri.scheme_str(), Some("http" | "https")) && uri.host().is_some()
                }) {
                    return Err(format!("Enter an HTTP or HTTPS URL for {}.", self.name));
                }
                if let Some(headers) = &self.headers {
                    validate_headers(headers)?;
                }
            }
        }
        Ok(())
    }
}

#[derive(PropEnum, Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChatFollowUpMode {
    #[default]
    Steer,
    Queue,
}

#[derive(JsObject, Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct LaneSettings {
    #[serde(rename = "projects_root")]
    pub projects_root: String,
    #[serde(rename = "assets_root")]
    pub assets_root: String,
    #[serde(rename = "cache_root")]
    pub cache_root: String,
    pub default_harness: String,
    pub default_model: String,
    pub default_reasoning_effort: String,
    #[serde(default)]
    pub last_chat_harness: String,
    #[serde(default)]
    pub last_chat_model: String,
    #[serde(default)]
    pub last_chat_reasoning_effort: String,
    #[serde(default)]
    pub last_models_by_harness: BTreeMap<String, String>,
    pub follow_up_mode: ChatFollowUpMode,
    pub auto_approve: bool,
    #[serde(default = "default_true")]
    pub auto_compact: bool,
    pub favorite_models: Vec<String>,
    #[serde(default)]
    pub disabled_harnesses: Vec<String>,
    pub custom_harnesses: Vec<CustomAcpHarness>,
    pub mcp_servers: Vec<McpServerConfig>,
    pub ai_asset_provider: String,
    pub xai_api_key: String,
    pub xai_model: String,
    pub fal_api_key: String,
    pub fal_model: String,
    pub gemini_api_key: String,
    pub gemini_model: String,
    #[serde(default)]
    pub figma_token: String,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub auto_install_updates: bool,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default)]
    pub skipped_update_version: String,
}

fn default_update_channel() -> String {
    "stable".into()
}

impl Default for LaneSettings {
    fn default() -> Self {
        Self {
            projects_root: String::new(),
            assets_root: String::new(),
            cache_root: String::new(),
            default_harness: "opencode".into(),
            default_model: String::new(),
            default_reasoning_effort: "default".into(),
            last_chat_harness: String::new(),
            last_chat_model: String::new(),
            last_chat_reasoning_effort: String::new(),
            last_models_by_harness: BTreeMap::new(),
            follow_up_mode: ChatFollowUpMode::default(),
            auto_approve: true,
            auto_compact: true,
            favorite_models: Vec::new(),
            disabled_harnesses: Vec::new(),
            custom_harnesses: Vec::new(),
            mcp_servers: Vec::new(),
            ai_asset_provider: "none".into(),
            xai_api_key: String::new(),
            xai_model: String::new(),
            fal_api_key: String::new(),
            fal_model: String::new(),
            gemini_api_key: String::new(),
            gemini_model: String::new(),
            figma_token: String::new(),
            auto_check_updates: true,
            auto_install_updates: false,
            update_channel: default_update_channel(),
            skipped_update_version: String::new(),
        }
    }
}

fn validate_env(env: &BTreeMap<String, String>) -> Result<(), String> {
    if env
        .iter()
        .any(|(key, val)| key.is_empty() || key.contains(['=', '\0']) || val.contains('\0'))
    {
        return Err("Enter valid environment variables in KEY=VALUE form.".into());
    }
    Ok(())
}

fn validate_headers(headers: &BTreeMap<String, String>) -> Result<(), String> {
    for (name, val) in headers {
        let valid_name = !name.is_empty()
            && name.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(
                        b,
                        b'!' | b'#'
                            | b'$'
                            | b'%'
                            | b'&'
                            | b'\''
                            | b'*'
                            | b'+'
                            | b'-'
                            | b'.'
                            | b'^'
                            | b'_'
                            | b'`'
                            | b'|'
                            | b'~'
                    )
            });
        if !valid_name || val.contains(['\r', '\n', '\0']) {
            return Err("Enter valid HTTP headers in Header-Name: value form.".into());
        }
    }
    Ok(())
}

pub fn is_registry_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn insert_id<'a>(ids: &mut HashSet<&'a str>, id: &'a str) -> Result<(), String> {
    if !is_registry_id(id) {
        return Err("IDs must contain only letters, numbers, hyphens, and underscores.".into());
    }
    if !ids.insert(id) {
        return Err(format!("Duplicate ID: {id}"));
    }
    Ok(())
}

fn validate_settings(settings: &LaneSettings) -> Result<(), String> {
    let mut harness_ids = HashSet::new();
    for harness in &settings.custom_harnesses {
        insert_id(&mut harness_ids, &harness.id)?;
        if crate::acp::is_standard_harness(&harness.id) {
            return Err(format!(
                "{} is reserved for a standard ACP adapter.",
                harness.id
            ));
        }
        if harness.label.trim().is_empty() || harness.command.trim().is_empty() {
            return Err("Every custom ACP agent needs a label and command.".into());
        }
        validate_env(&harness.env)?;
    }
    if !crate::acp::is_standard_harness(&settings.default_harness)
        && !harness_ids.contains(settings.default_harness.as_str())
    {
        return Err("Choose a registered default agent.".into());
    }
    let mut server_ids = HashSet::new();
    for server in &settings.mcp_servers {
        insert_id(&mut server_ids, &server.id)?;
        server.validate()?;
    }
    if !matches!(
        settings.ai_asset_provider.as_str(),
        "none" | "xai" | "fal" | "gemini"
    ) {
        return Err("Choose a valid AI asset provider (none, xai, fal, or gemini).".into());
    }
    if !matches!(settings.update_channel.as_str(), "stable" | "nightly") {
        return Err("Choose a valid update channel (stable or nightly).".into());
    }
    Ok(())
}

/// Expands a leading `~`, `~/`, or `~\` using the current user's home directory.
pub fn expand_home(raw: &str, home: &Path) -> PathBuf {
    if raw == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

fn resolve_user_home_from(
    home: Option<OsString>,
    userprofile: Option<OsString>,
    homedrive: Option<OsString>,
    homepath: Option<OsString>,
) -> PathBuf {
    if let Some(value) = home.filter(|v| !v.is_empty()) {
        return PathBuf::from(value);
    }
    if let Some(value) = userprofile.filter(|v| !v.is_empty()) {
        return PathBuf::from(value);
    }
    if let (Some(drive), Some(path)) = (
        homedrive.filter(|v| !v.is_empty()),
        homepath.filter(|v| !v.is_empty()),
    ) {
        let mut combined = drive;
        combined.push(path);
        return PathBuf::from(combined);
    }
    PathBuf::from(".")
}

pub fn user_home() -> PathBuf {
    resolve_user_home_from(
        env::var_os("HOME"),
        env::var_os("USERPROFILE"),
        env::var_os("HOMEDRIVE"),
        env::var_os("HOMEPATH"),
    )
}

fn env_path(key: &str, home: &Path) -> Option<PathBuf> {
    let value = env::var_os(key)?;
    let Some(value_str) = value.to_str() else {
        return Some(PathBuf::from(value));
    };
    let value_str = value_str.trim();
    (!value_str.is_empty()).then(|| expand_home(value_str, home))
}

pub fn config_dir() -> PathBuf {
    let home = user_home();
    env_path("LANE_CONFIG_DIR", &home).unwrap_or_else(|| {
        #[cfg(windows)]
        {
            env_path("APPDATA", &home)
                .or_else(|| env_path("XDG_CONFIG_HOME", &home))
                .unwrap_or_else(|| home.join("AppData").join("Roaming"))
                .join("lane")
        }
        #[cfg(not(windows))]
        {
            env_path("XDG_CONFIG_HOME", &home)
                .unwrap_or_else(|| home.join(".config"))
                .join("lane")
        }
    })
}

pub fn runtime_dir() -> PathBuf {
    let home = user_home();
    env_path("LANE_RUNTIME_DIR", &home).unwrap_or_else(|| config_dir().join("runtime"))
}

pub fn runtime_file() -> PathBuf {
    runtime_dir().join("lane.json")
}

#[derive(JsObject)]
pub struct ConfigFilePaths {
    pub settings: String,
    pub secrets: String,
}

pub fn config_file_paths() -> ConfigFilePaths {
    ConfigFilePaths {
        settings: settings_config_path().to_string_lossy().into_owned(),
        secrets: config_dir()
            .join("secrets.json")
            .to_string_lossy()
            .into_owned(),
    }
}

fn settings_config_path() -> PathBuf {
    config_dir().join("settings.json")
}

#[derive(Clone, PartialEq, Eq)]
struct SettingsStamp {
    path: PathBuf,
    modified: Option<SystemTime>,
    len: u64,
}

struct CachedSettings {
    stamp: SettingsStamp,
    settings: LaneSettings,
}

static SETTINGS_CACHE: RwLock<Option<CachedSettings>> = RwLock::new(None);

fn read_settings_from_path(path: &Path) -> Result<LaneSettings, String> {
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Ok(mut guard) = SETTINGS_CACHE.write() {
                if guard
                    .as_ref()
                    .is_some_and(|cached| cached.stamp.path.as_path() == path)
                {
                    *guard = None;
                }
            }
            return Ok(LaneSettings::default());
        }
        Err(err) => return Err(format!("Could not read {}: {err}", path.display())),
    };
    let stamp = SettingsStamp {
        path: path.to_path_buf(),
        modified: meta.modified().ok(),
        len: meta.len(),
    };
    if stamp.modified.is_some() {
        if let Ok(guard) = SETTINGS_CACHE.read() {
            if let Some(cached) = guard.as_ref() {
                if cached.stamp == stamp {
                    return Ok(cached.settings.clone());
                }
            }
        }
    }

    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LaneSettings::default());
        }
        Err(err) => return Err(format!("Could not read {}: {err}", path.display())),
    };
    let settings: LaneSettings = serde_json::from_str(&raw)
        .map_err(|err| format!("Invalid settings in {}: {err}", path.display()))?;
    if stamp.modified.is_some() && raw.len() as u64 == stamp.len {
        if let Ok(mut guard) = SETTINGS_CACHE.write() {
            *guard = Some(CachedSettings {
                stamp,
                settings: settings.clone(),
            });
        }
    }
    Ok(settings)
}

pub fn read_settings_config() -> Result<LaneSettings, String> {
    read_settings_from_path(&settings_config_path())
}

pub fn load_settings() -> Result<LaneSettings, String> {
    read_settings_config()
}

fn write_settings_to_path(path: &Path, settings: &LaneSettings) -> Result<(), String> {
    validate_settings(settings)?;
    let json = serde_json::to_string_pretty(settings)
        .map_err(|err| format!("Could not encode settings: {err}"))?;
    #[allow(unused_mut)]
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    crate::atomic_write_file_with_options(path, &format!("{json}\n"), "settings", options)?;
    if let Ok(mut guard) = SETTINGS_CACHE.write() {
        *guard = fs::metadata(path).ok().and_then(|meta| {
            let modified = meta.modified().ok()?;
            Some(CachedSettings {
                stamp: SettingsStamp {
                    path: path.to_path_buf(),
                    modified: Some(modified),
                    len: meta.len(),
                },
                settings: settings.clone(),
            })
        });
    }
    Ok(())
}

pub fn write_settings_config(settings: &LaneSettings) -> Result<(), String> {
    write_settings_to_path(&settings_config_path(), settings)
}

fn resolve_root(
    key: &str,
    configured: impl FnOnce(LaneSettings) -> String,
    fallback: impl FnOnce(&Path) -> PathBuf,
) -> PathBuf {
    let home = user_home();
    env_path(key, &home)
        .or_else(|| {
            let path = configured(read_settings_config().ok()?);
            let path = path.trim();
            (!path.is_empty()).then(|| expand_home(path, &home))
        })
        .unwrap_or_else(|| fallback(&home))
}

pub fn resolve_design_root() -> PathBuf {
    resolve_root("LANE_PROJECTS_DIR", |s| s.projects_root, |home| {
        home.join("Lane").join("projects")
    })
}

pub fn resolve_asset_root() -> PathBuf {
    resolve_root("LANE_ASSETS_DIR", |s| s.assets_root, |home| {
        home.join("Lane").join("assets")
    })
}

pub fn resolve_cache_root() -> PathBuf {
    resolve_root("LANE_CACHE_DIR", |s| s.cache_root, |home| {
        #[cfg(target_os = "macos")]
        {
            home.join("Library").join("Caches").join("lane")
        }
        #[cfg(windows)]
        {
            env_path("LOCALAPPDATA", home)
                .unwrap_or_else(|| home.join("AppData").join("Local"))
                .join("lane")
                .join("cache")
        }
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        {
            env_path("XDG_CACHE_HOME", home)
                .unwrap_or_else(|| home.join(".cache"))
                .join("lane")
        }
    })
}

/// Resolves the user's login-shell `PATH` once per process with a 1.5s timeout so
/// GUI launches inherit Homebrew, fnm/nvm, pnpm, bun, cargo, and ~/.local/bin.
#[cfg(unix)]
fn resolve_login_shell_path_uncached() -> Option<String> {
    let mut shells: Vec<String> = Vec::with_capacity(3);
    if let Ok(shell) = env::var("SHELL") {
        let trimmed = shell.trim();
        if !trimmed.is_empty() {
            shells.push(trimmed.to_string());
        }
    }
    for fallback in ["zsh", "bash"] {
        if !shells.iter().any(|s| s == fallback) {
            shells.push(fallback.to_string());
        }
    }

    for shell in shells {
        let Ok(mut child) = Command::new(&shell)
            .args(["-lc", r#"printf %s "$PATH""#])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        else {
            continue;
        };

        let stdout = child.stdout.take();
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut out = String::new();
            if let Some(mut pipe) = stdout {
                let _ = pipe.read_to_string(&mut out);
            }
            let _ = tx.send(out);
        });

        match rx.recv_timeout(Duration::from_millis(1500)) {
            Ok(path) => {
                let _ = child.wait();
                let trimmed = path.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    None
}

#[cfg(windows)]
fn resolve_login_shell_path_uncached() -> Option<String> {
    None
}

static SHELL_PATH: Mutex<Option<String>> = Mutex::new(None);

pub fn login_shell_path() -> String {
    let Ok(mut guard) = SHELL_PATH.lock() else {
        return resolve_login_shell_path_uncached().unwrap_or_default();
    };
    if let Some(cached) = guard.as_ref() {
        return cached.clone();
    }
    let resolved = resolve_login_shell_path_uncached().unwrap_or_default();
    *guard = Some(resolved.clone());
    resolved
}

/// GUI launches can have a reduced PATH, especially on macOS and Linux desktop sessions.
fn candidate_bin_dirs(path: Option<&str>) -> Vec<PathBuf> {
    let home = user_home();
    let mut dirs: Vec<_> = env::split_paths(path.unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .collect();
    for dir in env::split_paths(&login_shell_path()) {
        if dir.is_absolute() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }

    #[cfg(unix)]
    let extra_dirs = [
        home.join(".local/bin"),
        home.join(".npm-global/bin"),
        home.join(".volta/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join("Library/pnpm/bin"),
        home.join(".local/share/pnpm"),
        home.join(".bun/bin"),
        home.join(".cargo/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
    ];

    #[cfg(windows)]
    let extra_dirs = {
        let appdata = env_path("APPDATA", &home)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        let localappdata = env_path("LOCALAPPDATA", &home)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        [
            appdata.join("npm"),
            localappdata.join("pnpm"),
            home.join(".cargo").join("bin"),
            home.join(".bun").join("bin"),
            home.join("scoop").join("shims"),
            localappdata.join("Programs"),
            home.join(".volta").join("bin"),
            home.join(".local").join("bin"),
        ]
    };

    for dir in extra_dirs {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

pub fn augmented_path_env(path: Option<&str>) -> String {
    let inherited = env::var("PATH").unwrap_or_default();
    env::join_paths(candidate_bin_dirs(path.or(Some(&inherited))))
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or(inherited)
}

fn is_executable(path: &Path) -> bool {
    path.metadata().is_ok_and(|meta| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            meta.is_file() && meta.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        meta.is_file()
    })
}

#[cfg(any(windows, test))]
fn pathext_candidates(program: &str, pathext: Option<&str>) -> Vec<String> {
    if Path::new(program).extension().is_some() {
        return vec![program.to_string()];
    }
    let raw = pathext.unwrap_or(".EXE;.CMD;.BAT;.COM");
    let mut exts: Vec<String> = raw
        .split(';')
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .map(|ext| {
            if ext.starts_with('.') {
                ext.to_ascii_lowercase()
            } else {
                format!(".{}", ext.to_ascii_lowercase())
            }
        })
        .collect();
    for default_ext in [".exe", ".cmd", ".bat", ".com"] {
        if !exts.iter().any(|e| e.eq_ignore_ascii_case(default_ext)) {
            exts.push(default_ext.to_string());
        }
    }
    // Check PATHEXT-suffixed binaries (.exe, .cmd, .bat, .com) before bare extensionless files so
    // Windows picks `foo.cmd` instead of npm's extensionless POSIX `#!/bin/sh` shim `foo`.
    let mut out = Vec::with_capacity(exts.len() + 1);
    for ext in exts {
        out.push(format!("{program}{ext}"));
    }
    out.push(program.to_string());
    out
}

#[cfg(any(windows, test))]
fn resolve_binary_in_dirs_with_pathext(
    program: &str,
    dirs: &[PathBuf],
    pathext: Option<&str>,
    check_exec: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let names = pathext_candidates(program, pathext);
    for dir in dirs {
        for name in &names {
            let candidate = dir.join(name);
            if check_exec(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn resolve_binary_in_paths(program: &str, path: Option<&str>) -> Option<PathBuf> {
    let program = program.trim();
    if program.is_empty() {
        return None;
    }
    if program.contains('/') || program.contains('\\') {
        let direct = expand_home(program, &user_home());
        #[cfg(windows)]
        {
            let pathext = env::var("PATHEXT").ok();
            let raw_direct = direct.to_string_lossy();
            for candidate_str in pathext_candidates(&raw_direct, pathext.as_deref()) {
                let candidate = PathBuf::from(candidate_str);
                if is_executable(&candidate) {
                    return std::path::absolute(candidate).ok();
                }
            }
            return None;
        }
        #[cfg(not(windows))]
        {
            return is_executable(&direct)
                .then(|| std::path::absolute(direct).ok())
                .flatten();
        }
    }
    let inherited = env::var("PATH").unwrap_or_default();
    let dirs = candidate_bin_dirs(path.or(Some(&inherited)));
    #[cfg(windows)]
    {
        let pathext = env::var("PATHEXT").ok();
        resolve_binary_in_dirs_with_pathext(program, &dirs, pathext.as_deref(), is_executable)
    }
    #[cfg(not(windows))]
    {
        dirs.into_iter()
            .map(|dir| dir.join(program))
            .find(|candidate| is_executable(candidate))
    }
}

/// Applies `CREATE_NO_WINDOW` on Windows so GUI child spawns do not flash a console window.
pub fn apply_no_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    cmd
}

/// Configures a `Command` to launch `program` with `args` across platforms.
/// On Windows, `.cmd` / `.bat` shims are invoked via `cmd.exe /C` and all child spawns
/// receive `CREATE_NO_WINDOW`.
pub fn configure_command_for_program<S: AsRef<std::ffi::OsStr>>(
    program: &Path,
    args: &[S],
) -> Command {
    #[cfg(windows)]
    let mut cmd = {
        let is_batch = program
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
        if is_batch {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(program).args(args);
            c
        } else {
            let mut c = Command::new(program);
            c.args(args);
            c
        }
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new(program);
        c.args(args);
        c
    };
    apply_no_window(&mut cmd);
    cmd
}

/// Safely resolves a project slug under the projects root.
pub fn project_dir_for_slug(root: &Path, slug: &str) -> Result<PathBuf, String> {
    if slug.is_empty()
        || slug.contains("..")
        || slug.contains('/')
        || slug.contains('\\')
        || slug.starts_with('.')
    {
        return Err(format!("Invalid project slug: {slug}"));
    }
    Ok(root.join(slug))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_deserialize_with_defaults_and_independent_paths() {
        let settings: LaneSettings = serde_json::from_str(r#"{
            "projects_root": "~/CustomProjects",
            "customHarnesses": [{"id":"custom","label":"Custom","command":"adapter","args":["--some flag"],"env":{"KEY":"value"}}],
            "mcpServers": [{"id":"reference","name":"Reference","transport":"http","url":"https://example.com/mcp","enabled":true}]
        }"#).unwrap();
        validate_settings(&settings).unwrap();
        assert!(settings.auto_approve);
        assert!(settings.auto_compact);
        assert_eq!(settings.custom_harnesses[0].args, ["--some flag"]);
        assert_eq!(settings.custom_harnesses[0].env["KEY"], "value");
        assert_eq!(
            expand_home(&settings.projects_root, Path::new("/home/tester")),
            Path::new("/home/tester/CustomProjects")
        );
        let saved = serde_json::to_value(&settings).unwrap();
        assert_eq!(saved["projects_root"], "~/CustomProjects");
        assert_eq!(saved["mcpServers"][0]["transport"], "http");
        assert_eq!(settings.ai_asset_provider, "none");
        assert!(settings.xai_api_key.is_empty());
        assert!(settings.xai_model.is_empty());
        assert!(settings.fal_api_key.is_empty());
        assert!(settings.fal_model.is_empty());
        assert!(settings.gemini_api_key.is_empty());
        assert!(settings.gemini_model.is_empty());
        assert!(settings.figma_token.is_empty());
        assert!(settings.disabled_harnesses.is_empty());
        assert!(settings.custom_harnesses[0].enabled);
    }

    #[test]
    fn disabled_harnesses_and_custom_enabled_round_trip() {
        let raw = r#"{
            "disabledHarnesses": ["claude", "pi"],
            "customHarnesses": [
                {"id": "gateway", "label": "Custom Gateway", "command": "agy", "args": ["acp"], "enabled": false},
                {"id": "custom-codex", "label": "Team Codex", "command": "codex-acp"}
            ]
        }"#;
        let parsed: LaneSettings = serde_json::from_str(raw).unwrap();
        validate_settings(&parsed).unwrap();
        assert_eq!(parsed.disabled_harnesses, ["claude", "pi"]);
        assert!(!parsed.custom_harnesses[0].enabled);
        assert!(parsed.custom_harnesses[1].enabled);
        let round_trip: LaneSettings =
            serde_json::from_str(&serde_json::to_string(&parsed).unwrap()).unwrap();
        assert_eq!(round_trip, parsed);
    }

    #[test]
    fn ai_asset_settings_round_trip_and_validate_provider() {
        let legacy: LaneSettings = serde_json::from_str("{}").unwrap();
        validate_settings(&legacy).unwrap();
        assert_eq!(legacy.ai_asset_provider, "none");
        assert_eq!(legacy.xai_api_key, "");
        assert_eq!(legacy.fal_api_key, "");
        assert_eq!(legacy.gemini_api_key, "");

        let configured = LaneSettings {
            ai_asset_provider: "xai".into(),
            xai_api_key: "xai-test-secret-123456".into(),
            xai_model: "grok-imagine-image-2.0".into(),
            fal_api_key: "fal_test_secret_123456".into(),
            fal_model: "fal-ai/flux/dev".into(),
            gemini_api_key: "AIzaSyTestKey123456789".into(),
            gemini_model: "gemini-3.1-flash-image".into(),
            ..LaneSettings::default()
        };
        validate_settings(&configured).unwrap();
        let encoded = serde_json::to_string(&configured).unwrap();
        let decoded: LaneSettings = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, configured);

        for valid_provider in ["none", "xai", "fal", "gemini"] {
            let candidate = LaneSettings {
                ai_asset_provider: valid_provider.into(),
                ..LaneSettings::default()
            };
            validate_settings(&candidate).unwrap();
        }
        for invalid_provider in ["", "openai", "FAL", "midjourney"] {
            let candidate = LaneSettings {
                ai_asset_provider: invalid_provider.into(),
                ..LaneSettings::default()
            };
            assert!(
                validate_settings(&candidate).is_err(),
                "expected {invalid_provider:?} to be rejected"
            );
        }
    }

    #[test]
    fn settings_cache_tracks_mtime_len_and_updates_on_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");

        assert_eq!(
            read_settings_from_path(&path).unwrap(),
            LaneSettings::default()
        );

        let initial = LaneSettings {
            projects_root: "~/ProjectsOne".into(),
            default_model: "model-a".into(),
            ..LaneSettings::default()
        };
        write_settings_to_path(&path, &initial).unwrap();
        assert_eq!(read_settings_from_path(&path).unwrap(), initial);

        // Updating via write_settings_to_path immediately refreshes the cache even within the same mtime tick.
        let updated = LaneSettings {
            projects_root: "~/ProjectsTwo".into(),
            default_model: "model-b".into(),
            ..LaneSettings::default()
        };
        write_settings_to_path(&path, &updated).unwrap();
        assert_eq!(read_settings_from_path(&path).unwrap(), updated);

        // External write with different length invalidates the cached stamp.
        let external = LaneSettings {
            projects_root: "~/ProjectsExternalLongerPath".into(),
            default_model: "model-c".into(),
            ..LaneSettings::default()
        };
        fs::write(&path, serde_json::to_string_pretty(&external).unwrap()).unwrap();
        assert_eq!(read_settings_from_path(&path).unwrap(), external);

        // Removing the file returns defaults cleanly.
        fs::remove_file(&path).unwrap();
        assert_eq!(
            read_settings_from_path(&path).unwrap(),
            LaneSettings::default()
        );
    }

    #[test]
    fn expand_home_supports_unix_and_windows_separators() {
        let home = Path::new("/users/demo");
        assert_eq!(expand_home("~", home), home);
        assert_eq!(expand_home("~/Lane/projects", home), home.join("Lane/projects"));
        assert_eq!(expand_home(r"~\Lane\projects", home), home.join(r"Lane\projects"));
        assert_eq!(expand_home("/abs/path", home), PathBuf::from("/abs/path"));
    }

    #[test]
    fn user_home_fallback_prefers_home_then_userprofile_then_homedrive_homepath() {
        assert_eq!(
            resolve_user_home_from(
                Some(OsString::from("/home/alice")),
                Some(OsString::from(r"C:\Users\alice")),
                Some(OsString::from("C:")),
                Some(OsString::from(r"\Users\fallback")),
            ),
            PathBuf::from("/home/alice")
        );
        assert_eq!(
            resolve_user_home_from(
                Some(OsString::new()),
                Some(OsString::from(r"C:\Users\alice")),
                Some(OsString::from("C:")),
                Some(OsString::from(r"\Users\fallback")),
            ),
            PathBuf::from(r"C:\Users\alice")
        );
        assert_eq!(
            resolve_user_home_from(
                None,
                None,
                Some(OsString::from("D:")),
                Some(OsString::from(r"\Users\bob")),
            ),
            PathBuf::from(r"D:\Users\bob")
        );
        assert_eq!(
            resolve_user_home_from(None, None, None, None),
            PathBuf::from(".")
        );
    }

    #[test]
    fn pathext_binary_resolution_prefers_windows_shims_over_extensionless_scripts() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("npm");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(bin_dir.join("codex-acp"), "#!/bin/sh\n").unwrap();
        fs::write(bin_dir.join("codex-acp.cmd"), "@echo off\r\n").unwrap();
        fs::write(bin_dir.join("grok.exe"), b"MZ").unwrap();

        let resolved_cmd = resolve_binary_in_dirs_with_pathext(
            "codex-acp",
            std::slice::from_ref(&bin_dir),
            Some(".COM;.EXE;.BAT;.CMD"),
            |p| p.is_file(),
        );
        assert_eq!(resolved_cmd, Some(bin_dir.join("codex-acp.cmd")));

        let resolved_exe = resolve_binary_in_dirs_with_pathext(
            "grok",
            std::slice::from_ref(&bin_dir),
            None,
            |p| p.is_file(),
        );
        assert_eq!(resolved_exe, Some(bin_dir.join("grok.exe")));

        // Explicit extension is respected without appending another suffix.
        let resolved_explicit = resolve_binary_in_dirs_with_pathext(
            "grok.exe",
            std::slice::from_ref(&bin_dir),
            None,
            |p| p.is_file(),
        );
        assert_eq!(resolved_explicit, Some(bin_dir.join("grok.exe")));
    }
}
