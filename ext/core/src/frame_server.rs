use crate::paths::project_dir_for_slug;
use crate::schema::DesignDevice;
use crate::snapshots;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS, NON_ALPHANUMERIC};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

/// Early `<head>` timer/rAF pause shim injected before any page `<script>` executes,
/// so `setInterval` and `requestAnimationFrame` loops registered during HTML parse
/// pause cleanly to 0% CPU during canvas pan/zoom or when covered by `VectorStage`.
const EARLY_PAUSE_SHIM_SCRIPT: &str = concat!(
    "<script data-lane-bridge=\"early\">",
    "(()=>{if(window.__lanePauseTimers)return;",
    "let p=false,nid=1,rid=1;",
    "const prePauseInt=window.name===\"__lane_stage_paused__\";",
    "const oRAF=window.requestAnimationFrame&&window.requestAnimationFrame.bind(window);",
    "const oCAF=window.cancelAnimationFrame&&window.cancelAnimationFrame.bind(window);",
    "const oSI=window.setInterval&&window.setInterval.bind(window);",
    "const oCI=window.clearInterval&&window.clearInterval.bind(window);",
    "const aRaf=new Map(),pRaf=new Map(),ints=new Map();",
    "const schedRaf=(id,cb)=>{const nativeId=oRAF((ts)=>{aRaf.delete(id);if(p){pRaf.set(id,cb);return;}cb(ts);});aRaf.set(id,{nativeId,cb});};",
    "if(oRAF&&oCAF){",
    "window.__laneNativeRaf=oRAF;window.__laneNativeCaf=oCAF;",
    "window.requestAnimationFrame=(cb)=>{if(typeof cb!==\"function\")return 0;const id=rid++;if(p){pRaf.set(id,cb);return id;}schedRaf(id,cb);return id;};",
    "window.cancelAnimationFrame=(id)=>{pRaf.delete(id);const r=aRaf.get(id);if(r){aRaf.delete(id);oCAF(r.nativeId);return;}oCAF(id);};",
    "}",
    "if(oSI&&oCI){",
    "window.setInterval=(fn,ms,...args)=>{if(typeof fn!==\"function\")return oSI(fn,ms,...args);const id=nid++;const r={fn,ms,args,nativeId:(p||prePauseInt)?null:oSI(()=>fn(...args),ms)};ints.set(id,r);return id;};",
    "window.clearInterval=(id)=>{const r=ints.get(id);if(r){if(r.nativeId!=null)oCI(r.nativeId);ints.delete(id);return;}oCI(id);};",
    "}",
    "window.__lanePauseTimers=(next)=>{const n=Boolean(next);if(n===p)return;p=n;",
    "if(n){if(oCAF){for(const [id,r] of aRaf){oCAF(r.nativeId);pRaf.set(id,r.cb);}aRaf.clear();}",
    "if(oCI){for(const r of ints.values()){if(r.nativeId!=null){oCI(r.nativeId);r.nativeId=null;}}}}",
    "else{if(oRAF&&pRaf.size>0){const q=Array.from(pRaf.entries());pRaf.clear();for(const [id,cb] of q){schedRaf(id,cb);}}",
    "if(oSI){for(const r of ints.values()){if(r.nativeId==null){r.nativeId=oSI(()=>r.fn(...r.args),r.ms);}}}}};",
    "})();",
    "</script>\n"
);

/// WKWebView element-picker, navigation, and inline text-edit bridge injected into served HTML frames.
const PICKER_BRIDGE_SCRIPT: &str = concat!(
    "\n<script data-lane-bridge>\n",
    include_str!("picker_bridge.js"),
    "</script>\n"
);

#[cfg(target_os = "macos")]
const MACOS_CHROMIUM_CANDIDATES: &[&str] = &[
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];

/// Locates a Chrome, Chromium, Edge, or Brave executable across macOS, Linux, and Windows.
/// Honors `LANE_CHROME_BIN` first when set.
pub(crate) fn find_chromium_binary() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("LANE_CHROME_BIN") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let expanded = crate::paths::expand_home(trimmed, &crate::paths::user_home());
            if expanded.is_file() {
                return Some(expanded);
            }
            if let Some(found) = crate::paths::resolve_binary_in_paths(trimmed, None) {
                return Some(found);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        for candidate in MACOS_CHROMIUM_CANDIDATES {
            let path = PathBuf::from(candidate);
            if path.is_file() {
                return Some(path);
            }
        }
        None
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Prefer direct browser binaries over distro wrapper scripts (such as Arch/Omarchy's
        // `/usr/bin/chromium`, which injects user flags and extensions from chromium-flags.conf
        // even into headless snapshot runs).
        for direct in [
            "/usr/lib/chromium/chromium",
            "/usr/lib64/chromium/chromium",
            "/opt/google/chrome/chrome",
            "/opt/brave.com/brave/brave",
            "/opt/microsoft/msedge/msedge",
        ] {
            let path = PathBuf::from(direct);
            if path.is_file() {
                return Some(path);
            }
        }
        for name in [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
            "brave-browser",
        ] {
            if let Some(found) = crate::paths::resolve_binary_in_paths(name, None) {
                return Some(found);
            }
        }
        None
    }

    #[cfg(windows)]
    {
        let home = crate::paths::user_home();
        let mut bases: Vec<PathBuf> = Vec::new();
        for key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Some(val) = std::env::var_os(key).filter(|v| !v.is_empty()) {
                bases.push(PathBuf::from(val));
            }
        }
        for fallback in [
            PathBuf::from(r"C:\Program Files"),
            PathBuf::from(r"C:\Program Files (x86)"),
            home.join("AppData").join("Local"),
        ] {
            if !bases.contains(&fallback) {
                bases.push(fallback);
            }
        }
        let rels = [
            r"Google\Chrome\Application\chrome.exe",
            r"Microsoft\Edge\Application\msedge.exe",
            r"BraveSoftware\Brave-Browser\Application\brave.exe",
            r"Chromium\Application\chrome.exe",
        ];
        for base in &bases {
            for rel in &rels {
                let candidate = base.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for name in ["chrome", "msedge", "chromium", "brave"] {
            if let Some(found) = crate::paths::resolve_binary_in_paths(name, None) {
                return Some(found);
            }
        }
        None
    }
}

const FILE_URL_PATH_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}')
    .add(b'[')
    .add(b']');

/// Converts a filesystem path into a properly encoded `file://` URL on Unix and Windows.
pub(crate) fn path_to_file_url(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let normalized = stripped.replace('\\', "/");
    let encoded = utf8_percent_encode(&normalized, FILE_URL_PATH_ENCODE_SET);
    if normalized.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

/// Renders a local `http://` or `file://` URL to PNG bytes using headless Chrome/Chromium/Edge.
pub(crate) fn render_url_to_png_with_chromium(
    url: &str,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let chrome = find_chromium_binary().ok_or_else(|| {
        "PNG capture requires Chrome, Chromium, or Edge (or set LANE_CHROME_BIN)".to_string()
    })?;
    let tmp_dir = tempfile::Builder::new()
        .prefix("lane-chrome-")
        .tempdir()
        .map_err(|e| format!("Failed creating temp screenshot dir: {e}"))?;
    let shot_path = tmp_dir.path().join("chrome-frame.png");
    let profile_dir = tmp_dir.path().join("profile");
    let w = width.clamp(320, 4096);
    let h = height.clamp(320, 4096);
    let mut cmd = std::process::Command::new(&chrome);
    crate::paths::apply_no_window(&mut cmd);
    cmd.args([
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-sync",
        "--mute-audio",
    ])
    .arg(format!("--user-data-dir={}", profile_dir.display()))
    .arg(format!("--window-size={w},{h}"))
    .arg(format!("--screenshot={}", shot_path.display()))
    .arg(url)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::piped());
    #[cfg(target_os = "linux")]
    if std::env::var_os("LANE_CHROME_NO_SANDBOX").is_some() {
        cmd.arg("--no-sandbox");
    }
    let out = cmd
        .output()
        .map_err(|err| format!("Failed to run Chromium ({}): {err}", chrome.display()))?;
    if !out.status.success() {
        return Err(format!(
            "Chromium screenshot failed ({}): {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let bytes = fs::read(&shot_path)
        .map_err(|err| format!("Chromium did not produce a readable PNG screenshot: {err}"))?;
    if bytes.is_empty() {
        return Err("Chromium produced an empty PNG screenshot".into());
    }
    Ok(bytes)
}

pub fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("gif") => "image/gif",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        Some("ico") => "image/x-icon",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("pdf") => "application/pdf",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

fn resolve_component_path_with_canon(
    proj_dir: &Path,
    canon_root: &Path,
    raw_rel: &str,
) -> Option<PathBuf> {
    let cleaned = raw_rel.trim().trim_start_matches("../").trim_start_matches("./");
    if cleaned.is_empty() || cleaned.contains("..") || cleaned.contains('\\') {
        return None;
    }
    let rel = if cleaned.starts_with("_components/") {
        cleaned.to_string()
    } else if cleaned.ends_with(".html") {
        format!("_components/{cleaned}")
    } else {
        format!("_components/{cleaned}.html")
    };
    let canon_file = fs::canonicalize(proj_dir.join(rel)).ok()?;
    (canon_file.starts_with(canon_root) && canon_file.is_file()).then_some(canon_file)
}

fn resolve_component_path(proj_dir: &Path, raw_rel: &str) -> Option<PathBuf> {
    let canon_root = fs::canonicalize(proj_dir).ok()?;
    resolve_component_path_with_canon(proj_dir, &canon_root, raw_rel)
}

pub(crate) fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let attr = name.to_ascii_lowercase();
    for quote in ['"', '\''] {
        let pat = format!("{attr}={quote}");
        if let Some(idx) = lower.find(&pat) {
            let start = idx + pat.len();
            if let Some(end) = tag[start..].find(quote) {
                return Some(tag[start..start + end].trim().to_string());
            }
        }
    }
    None
}

enum ComponentTag {
    Include { range: std::ops::Range<usize>, name: String },
    DataDiv { tag_start: usize, open_end: usize, close_start: usize, name: String },
}

fn for_each_component_tag(html: &str, mut visit: impl FnMut(ComponentTag)) {
    let mut inc_from = 0;
    while let Some(rel) = html[inc_from..].find("<include ") {
        let start = inc_from + rel;
        let after = &html[start..];
        let Some(gt) = after.find('>') else { break };
        let tag = &after[..=gt];
        let end_offset = if tag.ends_with("/>") {
            gt + 1
        } else if let Some(close) = after[gt + 1..].find("</include>") {
            gt + 1 + close + "</include>".len()
        } else {
            gt + 1
        };
        if let Some(name) = extract_attr(tag, "src") {
            visit(ComponentTag::Include { range: start..start + end_offset, name });
        }
        inc_from = start + end_offset;
    }

    let mut search_from = 0;
    while let Some(rel) = html[search_from..].find("data-component=") {
        let attr_pos = search_from + rel;
        let Some(tag_start) = html[..attr_pos].rfind('<') else { break };
        let Some(gt_rel) = html[tag_start..].find('>') else { break };
        let open_end = tag_start + gt_rel + 1;
        if open_end <= attr_pos {
            search_from = attr_pos + "data-component=".len();
            continue;
        }
        let open_tag = &html[tag_start..open_end];
        if !open_tag.contains("data-component-expanded") {
            if let Some(close_rel) = html[open_end..]
                .find("</div>")
                .filter(|&c| html[open_end..open_end + c].trim().is_empty())
            {
                if let Some(name) = extract_attr(open_tag, "data-component") {
                    visit(ComponentTag::DataDiv {
                        tag_start,
                        open_end,
                        close_start: open_end + close_rel,
                        name,
                    });
                }
            }
        }
        search_from = open_end;
    }
}

/// Expands `<include src="../_components/name.html" />` and `<div data-component="name"></div>`
/// master component directives up to 4 levels deep with strict path-traversal protection.
pub fn expand_design_components(proj_dir: &Path, html: &str) -> String {
    expand_components(html, |path| {
        fs::read_to_string(resolve_component_path(proj_dir, path)?).ok()
    })
}

fn expand_components(html: &str, mut read_component: impl FnMut(&str) -> Option<String>) -> String {
    let mut current = html.to_string();
    for _ in 0..4 {
        let mut edits: Vec<(std::ops::Range<usize>, String)> = Vec::new();
        for_each_component_tag(&current, |tag| match tag {
            ComponentTag::Include { range, name } => {
                if let Some(fragment) = read_component(&name) {
                    edits.push((range, fragment));
                }
            }
            ComponentTag::DataDiv { tag_start, open_end, close_start, name } => {
                if let Some(fragment) = read_component(&name) {
                    let marked_open = current[tag_start..open_end].replacen(
                        "data-component=",
                        "data-component-expanded=\"1\" data-component=",
                        1,
                    );
                    edits.push((tag_start..close_start, format!("{marked_open}{fragment}")));
                }
            }
        });
        if edits.is_empty() {
            break;
        }
        edits.sort_by_key(|(r, _)| r.start);
        let mut next = String::with_capacity(current.len());
        let mut cursor = 0;
        for (range, replacement) in edits {
            if range.start < cursor {
                continue;
            }
            next.push_str(&current[cursor..range.start]);
            next.push_str(&replacement);
            cursor = range.end;
        }
        next.push_str(&current[cursor..]);
        current = next;
    }
    current
}

/// Parses an HTTP `Range: bytes=start-end` header into an inclusive `(start, end)` byte range.
pub fn parse_byte_range(header_val: &str, total_len: usize) -> Option<(usize, usize)> {
    if total_len == 0 {
        return None;
    }
    let spec = header_val.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;

    if start_s.is_empty() {
        let suffix: usize = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        Some((start, total_len - 1))
    } else {
        let start: usize = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let end = if end_s.is_empty() {
            total_len - 1
        } else {
            end_s.parse::<usize>().ok()?.min(total_len - 1)
        };
        if start > end {
            return None;
        }
        Some((start, end))
    }
}

fn resolve_safe_frame_file(proj_dir: &Path, rel_file: &str) -> Result<std::path::PathBuf, String> {
    let trimmed = rel_file.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains('\\')
    {
        return Err(format!("Invalid frame file path `{rel_file}`"));
    }
    crate::checkpoints::safe_path(proj_dir, Path::new(trimmed))
}

/// Strips ephemeral Lane bridge/theme/scrollbar injections and deduplicates
/// `<meta name="color-scheme">` tags before persisting frame HTML to disk.
pub fn sanitize_saved_frame_html(html: &str) -> String {
    static INJECTED_STYLES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?is)<style\b[^>]*\b(?:data-lane-scrollbars|data-lane-theme|data-lane-safe-area)\b[^>]*>.*?</style>\s*"#,
        )
        .unwrap()
    });
    static INJECTED_SCRIPTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)<script\b[^>]*\bdata-lane-bridge\b[^>]*>.*?</script>\s*"#).unwrap()
    });
    static INJECTED_META: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)<meta\b[^>]*\bdata-lane-theme\b[^>]*>\s*"#).unwrap()
    });
    static COLOR_SCHEME_META: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)<meta\b[^>]*\bname\s*=\s*(?:"color-scheme"|'color-scheme'|color-scheme)[^>]*>"#)
            .unwrap()
    });

    let stripped = INJECTED_STYLES.replace_all(html, "");
    let stripped = INJECTED_SCRIPTS.replace_all(&stripped, "");
    let stripped = INJECTED_META.replace_all(&stripped, "");

    let mut seen_color_scheme = false;
    COLOR_SCHEME_META
        .replace_all(&stripped, |caps: &regex::Captures<'_>| {
            if seen_color_scheme {
                String::new()
            } else {
                seen_color_scheme = true;
                caps[0].to_string()
            }
        })
        .into_owned()
}

/// Atomically writes updated HTML for a frame inside `proj_dir`, blocking path traversal.
pub fn save_frame_html_in_dir(
    proj_dir: &Path,
    rel_file: &str,
    html: &str,
) -> Result<(), String> {
    let target = resolve_safe_frame_file(proj_dir, rel_file)?;
    let cleaned = sanitize_saved_frame_html(html);
    crate::atomic_write_file(&target, &cleaned, "frame HTML")
}

/// Reads raw HTML for a frame inside `proj_dir`, blocking path traversal.
pub fn load_frame_html_in_dir(proj_dir: &Path, rel_file: &str) -> Result<String, String> {
    let target = resolve_safe_frame_file(proj_dir, rel_file)?;
    fs::read_to_string(&target).map_err(|e| format!("Failed reading frame HTML `{rel_file}`: {e}"))
}

pub(crate) fn bundled_resource_dirs(exe_path: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let Some(exe_dir) = exe_path.and_then(Path::parent) else {
        return dirs;
    };
    dirs.push(exe_dir.to_path_buf());
    if let Some(parent) = exe_dir.parent() {
        dirs.push(parent.join("Resources"));
        dirs.push(parent.join("Resources/nsh"));
    }
    dirs
}

fn resolve_phosphor_assets_root(
    env_phosphor_dir: Option<&str>,
    env_lane_root: Option<&str>,
    home: &Path,
    exe_path: Option<&Path>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(raw) = env_phosphor_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let p = crate::paths::expand_home(raw, home);
        if p.join("regular").is_dir() {
            return Some(p);
        }
    }
    let mut candidates = vec![
        home.join(".local/share/lane/phosphor/node_modules/@phosphor-icons/core/assets"),
        home.join(".local/share/lane/phosphor/assets"),
    ];
    if let Some(raw) = env_lane_root.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(crate::paths::expand_home(raw, home).join("assets/phosphor"));
    }
    for dir in bundled_resource_dirs(exe_path) {
        candidates.push(dir.join("assets/phosphor"));
    }
    if let Some(dir) = cwd {
        candidates.push(dir.join("assets/phosphor"));
    }
    candidates.into_iter().find(|p| p.join("regular").is_dir())
}

type EnvMemoKey = (Option<String>, Option<String>, PathBuf);

struct EnvMemoCache<T>(RwLock<Option<(EnvMemoKey, T)>>);

impl<T: Clone> EnvMemoCache<T> {
    const fn new() -> Self {
        Self(RwLock::new(None))
    }

    fn get_or_resolve(
        &self,
        var_a: &str,
        var_b: &str,
        resolve: impl FnOnce(Option<&str>, Option<&str>, &Path) -> T,
    ) -> T {
        let key = (
            std::env::var(var_a).ok(),
            std::env::var(var_b).ok(),
            crate::paths::user_home(),
        );
        if let Ok(guard) = self.0.read() {
            if let Some((cached_key, val)) = guard.as_ref() {
                if *cached_key == key {
                    return val.clone();
                }
            }
        }
        let val = resolve(key.0.as_deref(), key.1.as_deref(), &key.2);
        if let Ok(mut guard) = self.0.write() {
            *guard = Some((key, val.clone()));
        }
        val
    }
}

static PHOSPHOR_ROOT_CACHE: EnvMemoCache<Option<PathBuf>> = EnvMemoCache::new();
type PhosphorSvgCacheMap = HashMap<(PathBuf, &'static str, String), Option<Arc<str>>>;
static PHOSPHOR_SVG_CACHE: LazyLock<RwLock<PhosphorSvgCacheMap>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

pub fn phosphor_assets_root() -> Option<PathBuf> {
    PHOSPHOR_ROOT_CACHE.get_or_resolve("LANE_PHOSPHOR_DIR", "LANE_ROOT", |a, b, home| {
        resolve_phosphor_assets_root(
            a,
            b,
            home,
            std::env::current_exe().ok().as_deref(),
            std::env::current_dir().ok().as_deref(),
        )
    })
}

fn valid_phosphor_weight(weight: &str) -> Option<&'static str> {
    match weight.trim().to_ascii_lowercase().as_str() {
        "" | "regular" => Some("regular"),
        "thin" => Some("thin"),
        "light" => Some("light"),
        "bold" => Some("bold"),
        "fill" => Some("fill"),
        "duotone" => Some("duotone"),
        _ => None,
    }
}

fn sanitize_phosphor_name(raw: &str) -> Option<String> {
    let cleaned = raw.trim().to_ascii_lowercase();
    let cleaned = cleaned.strip_suffix(".svg").unwrap_or(&cleaned);
    if cleaned.is_empty()
        || cleaned.len() > 64
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    Some(cleaned.to_string())
}

fn load_phosphor_svg_cached(weight: &str, name: &str) -> Option<Arc<str>> {
    let root = phosphor_assets_root()?;
    let w = valid_phosphor_weight(weight)?;
    let icon = sanitize_phosphor_name(name)?;
    let cache_key = (root.clone(), w, icon.clone());
    if let Ok(guard) = PHOSPHOR_SVG_CACHE.read() {
        if let Some(cached) = guard.get(&cache_key) {
            return cached.clone();
        }
    }
    let filename = if w == "regular" {
        format!("{icon}.svg")
    } else {
        format!("{icon}-{w}.svg")
    };
    let path = root.join(w).join(filename);
    let loaded: Option<Arc<str>> = fs::read_to_string(path).ok().map(Arc::<str>::from);
    if let Ok(mut guard) = PHOSPHOR_SVG_CACHE.write() {
        if loaded.is_some() || guard.len() < 4096 {
            guard.insert(cache_key, loaded.clone());
        }
    }
    loaded
}

pub fn load_phosphor_svg(weight: &str, name: &str) -> Option<String> {
    load_phosphor_svg_cached(weight, name).map(|svg| svg.to_string())
}

pub fn suggest_phosphor_icons(name: &str, limit: usize) -> Vec<String> {
    let Some(root) = phosphor_assets_root() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(root.join("regular")) else {
        return Vec::new();
    };
    let query = name.trim().to_ascii_lowercase();
    let tokens: Vec<&str> = query.split('-').filter(|t| t.len() >= 2).collect();
    let mut scored: Vec<(usize, String)> = Vec::new();
    for entry in entries.flatten() {
        let fname = entry.file_name();
        let Some(stem) = fname.to_str().and_then(|s| s.strip_suffix(".svg")) else {
            continue;
        };
        let mut score = 0usize;
        if stem.starts_with(&query) || query.starts_with(stem) {
            score += 4;
        }
        for tok in &tokens {
            if stem == *tok {
                score += 5;
            } else if stem.contains(tok) {
                score += 2;
            }
        }
        if score > 0 {
            scored.push((score, stem.to_string()));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.len().cmp(&b.1.len())));
    scored.into_iter().take(limit).map(|(_, s)| s).collect()
}

/// Replaces `<lane-icon name="..." weight="..." size="..."></lane-icon>` with inline Phosphor SVGs
/// for standalone HTML exports and QuickLook PNG thumbnails.
pub fn inline_lane_icons(html: &str) -> String {
    if !html.contains("<lane-icon") {
        return html.to_string();
    }
    let mut out = String::with_capacity(html.len() + 512);
    let mut rest = html;
    while let Some(start) = rest.find("<lane-icon") {
        out.push_str(&rest[..start]);
        let after_start = &rest[start..];
        let Some(gt) = after_start.find('>') else {
            out.push_str(after_start);
            return out;
        };
        let open_tag = &after_start[..=gt];
        let consumed = if open_tag.ends_with("/>") {
            gt + 1
        } else if let Some(close_rel) = after_start[gt + 1..].find("</lane-icon>") {
            gt + 1 + close_rel + "</lane-icon>".len()
        } else {
            gt + 1
        };
        let name = extract_attr(open_tag, "name").unwrap_or_default();
        let weight = extract_attr(open_tag, "weight").unwrap_or_else(|| "regular".into());
        let size = extract_attr(open_tag, "size").unwrap_or_else(|| "18".into());
        let extra_class = extract_attr(open_tag, "class").unwrap_or_default();
        let extra_style = extract_attr(open_tag, "style").unwrap_or_default();
        if let Some(svg) = load_phosphor_svg_cached(&weight, &name) {
            let class_attr = if extra_class.is_empty() {
                String::new()
            } else {
                format!(" class=\"{extra_class}\"")
            };
            let style_attr = format!(
                " style=\"display:inline-block;vertical-align:middle;flex-shrink:0;{extra_style}\""
            );
            let sized = svg.replacen(
                "<svg ",
                &format!(
                    "<svg width=\"{size}\" height=\"{size}\"{class_attr}{style_attr} aria-hidden=\"true\" "
                ),
                1,
            );
            out.push_str(&sized);
        } else {
            out.push_str(&after_start[..consumed]);
        }
        rest = &after_start[consumed..];
    }
    out.push_str(rest);
    out
}

fn handle_phosphor_icon_request(relative: &str, request: Request) {
    let (weight, name) = relative.split_once('/').unwrap_or((relative, ""));
    if let Some(svg) = load_phosphor_svg_cached(weight, name) {
        let mut response = Response::from_string(svg.as_ref()).with_status_code(200);
        add_headers(
            &mut response,
            &[
                ("Content-Type", "image/svg+xml; charset=utf-8"),
                ("Cache-Control", "public, max-age=86400, immutable"),
                ("Access-Control-Allow-Origin", "*"),
            ],
        );
        let _ = request.respond(response);
    } else {
        respond_text(request, 404, format!("Unknown Phosphor icon: {weight}/{name}"));
    }
}

fn build_standalone_html(proj_dir: &Path, rel_file: &str) -> Result<String, String> {
    crate::html_export::build_single(proj_dir, rel_file).map(|document| inline_lane_icons(&document.html))
}

fn resolve_export_path(slug: &str, rel_file: &str, ext: &str, dest_path: Option<&str>) -> PathBuf {
    let home = crate::paths::user_home();
    match dest_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => crate::paths::expand_home(raw, &home),
        None => {
            let stem = Path::new(rel_file).file_stem().and_then(|s| s.to_str()).unwrap_or("frame");
            home.join("Downloads").join(format!("{slug}-{stem}.{ext}"))
        }
    }
}

/// Exports the selected frame or a clickable prototype with its assets embedded.
pub fn export_html_in_dir(
    proj_dir: &Path,
    slug: &str,
    project: &crate::schema::DesignProject,
    frames: &[crate::schema::DesignFrame],
    start: &str,
    dest_path: Option<&str>,
) -> Result<crate::html_export::HtmlExportResult, String> {
    let initial = frames.iter().find(|frame| frame.id == start).ok_or("No frame to export")?;
    let (document, filename) = if frames.len() == 1 {
        (crate::html_export::build_single(proj_dir, &initial.file)?, initial.file.as_str())
    } else {
        (crate::html_export::build_prototype(proj_dir, project, frames, start)?, "prototype.html")
    };
    let target = resolve_export_path(slug, filename, "html", dest_path);
    let exported_html = inline_lane_icons(&document.html);
    crate::atomic_write_file(&target, &exported_html, "exported HTML")?;
    Ok(crate::html_export::HtmlExportResult {
        path: target.to_string_lossy().into_owned(),
        warnings: document.warnings,
    })
}

/// Exports a frame to PNG using headless Chrome or macOS QuickLook on the standalone HTML.
pub fn export_frame_png_in_dir(
    proj_dir: &Path,
    slug: &str,
    rel_file: &str,
    dest_path: Option<&str>,
    width: u32,
    height: u32,
) -> Result<String, String> {
    let png = render_frame_png(proj_dir, rel_file, None, width, height)?;
    let target = resolve_export_path(slug, rel_file, "png", dest_path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating export dir: {e}"))?;
    }
    fs::write(&target, png).map_err(|e| format!("Failed writing PNG to {}: {e}", target.display()))?;
    Ok(target.to_string_lossy().into_owned())
}

#[cfg(target_os = "macos")]
const QUICK_LOOK: &str = "/usr/bin/qlmanage";

pub fn render_frame_png(
    proj_dir: &Path,
    rel_file: &str,
    theme: Option<&str>,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let mut html = build_standalone_html(proj_dir, rel_file)?;
    if let Some(theme) = theme {
        inject_theme(&mut html, theme);
    }
    let tmp_dir = std::env::temp_dir().join(format!(
        "lane-export-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::create_dir(&tmp_dir).map_err(|e| format!("Failed creating temp export dir: {e}"))?;
    let result = (|| {
        let tmp_html = tmp_dir.join("frame.html");
        fs::write(&tmp_html, &html).map_err(|e| format!("Failed writing temp export HTML: {e}"))?;

        // Prefer headless Chromium when available so complex/tall HTML frames render at exact
        // viewport dimensions with web fonts and JS across macOS, Linux, and Windows.
        let url = path_to_file_url(&tmp_html);
        let chrome_result = render_url_to_png_with_chromium(&url, width, height);
        if let Ok(bytes) = chrome_result {
            return Ok(bytes);
        }

        #[cfg(target_os = "macos")]
        {
            let size_px = width.max(height).clamp(256, 4096);
            let output = std::process::Command::new(QUICK_LOOK)
                .args(["-t", "-s", &size_px.to_string(), "-o"])
                .arg(&tmp_dir)
                .arg(&tmp_html)
                .output()
                .map_err(|err| format!("PNG export requires Chrome/Chromium or macOS qlmanage: {err}"))?;
            if !output.status.success() {
                return Err(format!(
                    "qlmanage failed ({}): {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                ));
            }
            fs::read(tmp_dir.join("frame.html.png"))
                .map_err(|err| format!("Quick Look did not produce a readable PNG thumbnail: {err}"))
        }
        #[cfg(not(target_os = "macos"))]
        {
            chrome_result
        }
    })();

    let _ = fs::remove_dir_all(&tmp_dir);
    result
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct FileRevision {
    modified: Option<SystemTime>,
    len: u64,
}

impl From<&fs::Metadata> for FileRevision {
    fn from(meta: &fs::Metadata) -> Self {
        Self {
            modified: meta.modified().ok(),
            len: meta.len(),
        }
    }
}

fn stylesheet_revisions(proj_dir: &Path) -> [Option<FileRevision>; 2] {
    ["_system/tokens.css", "_system/system.css"].map(|path| {
        fs::metadata(proj_dir.join(path))
            .ok()
            .as_ref()
            .map(FileRevision::from)
    })
}

fn extract_direct_component_refs(html: &str) -> Vec<String> {
    if !html.contains("<include ") && !html.contains("data-component=") {
        return Vec::new();
    }
    let mut refs = Vec::new();
    for_each_component_tag(html, |tag| {
        let name = match tag {
            ComponentTag::Include { name, .. } | ComponentTag::DataDiv { name, .. } => name,
        };
        if !refs.contains(&name) {
            refs.push(name);
        }
    });
    refs
}

struct RevLruEntry<V> {
    revision: FileRevision,
    value: V,
    last_access: u64,
    #[cfg(test)]
    reads: u64,
}

struct RevLruCache<V> {
    entries: Mutex<HashMap<PathBuf, RevLruEntry<V>>>,
    clock: AtomicU64,
    max_entries: usize,
    evict_batch: usize,
}

impl<V> Default for RevLruCache<V> {
    fn default() -> Self {
        Self::new(1024, 128)
    }
}

impl<V> RevLruCache<V> {
    fn new(max_entries: usize, evict_batch: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            clock: AtomicU64::new(0),
            max_entries,
            evict_batch,
        }
    }

    #[cfg(test)]
    fn read_count_for(&self, path: &Path) -> u64 {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(path)
            .map_or(0, |entry| entry.reads)
    }
}

impl<V: Clone> RevLruCache<V> {
    fn get(&self, path: &Path, revision: FileRevision) -> Option<V> {
        revision.modified?;
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let cached = entries.get_mut(path)?;
        if cached.revision == revision {
            cached.last_access = self.clock.fetch_add(1, Ordering::Relaxed);
            return Some(cached.value.clone());
        }
        None
    }

    fn insert(&self, path: &Path, revision: FileRevision, value: V) {
        let tick = self.clock.fetch_add(1, Ordering::Relaxed);
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(test)]
        let prev_reads = entries.get(path).map_or(0, |entry| entry.reads);
        if entries.len() >= self.max_entries && !entries.contains_key(path) {
            let evict_count = (entries.len() - self.max_entries + self.evict_batch).min(entries.len());
            let mut by_age: Vec<(u64, PathBuf)> = entries
                .iter()
                .map(|(k, v)| (v.last_access, k.clone()))
                .collect();
            by_age.select_nth_unstable_by_key(evict_count - 1, |(age, _)| *age);
            for (_, old_path) in by_age.into_iter().take(evict_count) {
                entries.remove(&old_path);
            }
        }
        entries.insert(
            path.to_path_buf(),
            RevLruEntry {
                revision,
                value,
                last_access: tick,
                #[cfg(test)]
                reads: prev_reads + 1,
            },
        );
    }
}

static COMPONENT_REFS_CACHE: LazyLock<RevLruCache<Vec<String>>> =
    LazyLock::new(|| RevLruCache::new(2048, 256));

impl RevLruCache<Vec<String>> {
    fn direct_refs_for(&self, path: &Path, revision: FileRevision) -> Vec<String> {
        if let Some(cached) = self.get(path, revision) {
            return cached;
        }
        let Ok(html) = fs::read_to_string(path) else {
            return Vec::new();
        };
        let refs = extract_direct_component_refs(&html);
        if revision.modified.is_some() && html.len() as u64 == revision.len {
            self.insert(path, revision, refs.clone());
        }
        refs
    }
}

type FileCache = RevLruCache<Arc<[u8]>>;

impl RevLruCache<Arc<[u8]>> {
    fn read(&self, path: &Path, revision: FileRevision) -> std::io::Result<Arc<[u8]>> {
        const MAX_FILE_BYTES: u64 = 512 * 1024;
        if revision.modified.is_none() || revision.len > MAX_FILE_BYTES {
            return Ok(fs::read(path)?.into());
        }
        if let Some(cached) = self.get(path, revision) {
            return Ok(cached);
        }
        let mut file = File::open(path)?;
        let opened = FileRevision::from(&file.metadata()?);
        let mut bytes = Vec::with_capacity(opened.len as usize);
        file.read_to_end(&mut bytes)?;
        let bytes: Arc<[u8]> = bytes.into();
        if opened.modified.is_some()
            && opened.len <= MAX_FILE_BYTES
            && opened.len == bytes.len() as u64
        {
            self.insert(path, opened, Arc::clone(&bytes));
        }
        Ok(bytes)
    }
}

fn collect_component_revisions(
    proj_dir: &Path,
    canon_root: Option<&Path>,
    path: &Path,
    file_rev: FileRevision,
) -> BTreeMap<String, FileRevision> {
    let mut components = BTreeMap::new();
    let mut frontier = COMPONENT_REFS_CACHE.direct_refs_for(path, file_rev);
    if frontier.is_empty() {
        return components;
    }
    let owned_canon;
    let canon_root = match canon_root {
        Some(root) => root,
        None => match fs::canonicalize(proj_dir) {
            Ok(root) => {
                owned_canon = root;
                &owned_canon
            }
            Err(_) => return components,
        },
    };
    for _ in 0..4 {
        if frontier.is_empty() {
            break;
        }
        let mut next_frontier = Vec::new();
        for name in frontier {
            if components.contains_key(&name) {
                continue;
            }
            let Some(comp_path) = resolve_component_path_with_canon(proj_dir, canon_root, &name) else {
                continue;
            };
            let Ok(comp_meta) = fs::metadata(&comp_path) else {
                continue;
            };
            let comp_rev = FileRevision::from(&comp_meta);
            components.insert(name, comp_rev);
            for nested in COMPONENT_REFS_CACHE.direct_refs_for(&comp_path, comp_rev) {
                if !components.contains_key(&nested) && !next_frontier.contains(&nested) {
                    next_frontier.push(nested);
                }
            }
        }
        frontier = next_frontier;
    }
    components
}

#[derive(Clone)]
struct FrameDeviceProfile {
    device: DesignDevice,
    profile: String,
}

#[derive(Clone)]
struct CachedFrameMeta {
    revision: FileRevision,
    frames_by_file: Arc<HashMap<String, FrameDeviceProfile>>,
    ordered_files: Arc<Vec<String>>,
    #[cfg(test)]
    parses: u64,
}

static FRAME_META_CACHE: LazyLock<RwLock<HashMap<PathBuf, CachedFrameMeta>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn default_ios_profile() -> String {
    "iphone-15".to_string()
}

#[derive(Deserialize)]
struct MinimalManifestMeta {
    #[serde(default)]
    frames: Vec<MinimalFrameMeta>,
}

#[derive(Deserialize)]
struct MinimalFrameMeta {
    file: String,
    #[serde(default)]
    device: DesignDevice,
    #[serde(default = "default_ios_profile")]
    profile: String,
}

fn preview_revision(
    proj_dir: &Path,
    canon_root: Option<&Path>,
    path: &Path,
    metadata: &fs::Metadata,
    stylesheets: [Option<FileRevision>; 2],
    frame: Option<&FrameDeviceProfile>,
) -> String {
    let file_rev = FileRevision::from(metadata);
    let components = collect_component_revisions(proj_dir, canon_root, path, file_rev);
    let device_profile = frame.map(|f| (std::mem::discriminant(&f.device), &f.profile));
    let mut doc_fingerprint = DefaultHasher::new();
    (file_rev, components, device_profile).hash(&mut doc_fingerprint);
    let mut style_fingerprint = DefaultHasher::new();
    stylesheets.hash(&mut style_fingerprint);
    format!("{:016x}_{:016x}", doc_fingerprint.finish(), style_fingerprint.finish())
}

fn normalize_frame_file(file: &str) -> String {
    file.trim_start_matches("./").replace('\\', "/")
}

fn cached_frame_meta(cache: Option<&FileCache>, proj_dir: &Path) -> Option<CachedFrameMeta> {
    let manifest = proj_dir.join("manifest.json");
    let meta = fs::metadata(&manifest).ok()?;
    let rev = FileRevision::from(&meta);
    if rev.modified.is_some() {
        if let Ok(guard) = FRAME_META_CACHE.read() {
            if let Some(cached) = guard.get(&manifest) {
                if cached.revision == rev {
                    return Some(cached.clone());
                }
            }
        }
    }
    let raw: Arc<[u8]> = match cache {
        Some(file_cache) => file_cache.read(&manifest, rev).ok()?,
        None => fs::read(&manifest).ok()?.into(),
    };
    let parsed: MinimalManifestMeta = serde_json::from_slice(&raw).ok()?;
    let mut frames_by_file = HashMap::with_capacity(parsed.frames.len());
    let mut ordered_files = Vec::with_capacity(parsed.frames.len());
    for frame in parsed.frames {
        ordered_files.push(frame.file.clone());
        frames_by_file
            .entry(normalize_frame_file(&frame.file))
            .or_insert(FrameDeviceProfile {
                device: frame.device,
                profile: frame.profile,
            });
    }
    let entry = CachedFrameMeta {
        revision: rev,
        frames_by_file: Arc::new(frames_by_file),
        ordered_files: Arc::new(ordered_files),
        #[cfg(test)]
        parses: 1,
    };
    if rev.modified.is_some() && raw.len() as u64 == rev.len {
        if let Ok(mut guard) = FRAME_META_CACHE.write() {
            if guard.len() >= 128 && !guard.contains_key(&manifest) {
                guard.clear();
            }
            #[cfg(test)]
            let stored = {
                let mut s = entry.clone();
                let prev = guard.get(&manifest).map_or(0, |old| old.parses);
                s.parses = prev + 1;
                s
            };
            #[cfg(not(test))]
            let stored = entry.clone();
            guard.insert(manifest, stored.clone());
            return Some(stored);
        }
    }
    Some(entry)
}

pub fn frame_revision_in_dir(proj_dir: &Path, rel_file: &str) -> Result<String, String> {
    let path = resolve_safe_frame_file(proj_dir, rel_file)?;
    let metadata = fs::metadata(&path).map_err(|err| format!("Read frame revision: {err}"))?;
    let rel_file = path.strip_prefix(proj_dir).map_err(|err| err.to_string())?;
    let normalized = normalize_frame_file(&rel_file.to_string_lossy());
    let cached = cached_frame_meta(None, proj_dir);
    let frame = cached
        .as_ref()
        .and_then(|meta| meta.frames_by_file.get(&normalized));
    Ok(preview_revision(proj_dir, None, &path, &metadata, stylesheet_revisions(proj_dir), frame))
}

pub fn project_file_revisions(proj_dir: &Path) -> Result<BTreeMap<String, String>, String> {
    let stylesheets = stylesheet_revisions(proj_dir);
    let cached = cached_frame_meta(None, proj_dir);
    let canon_root = fs::canonicalize(proj_dir).ok();
    let frames_by_file = cached.as_ref().map(|meta| Arc::clone(&meta.frames_by_file));

    let mut revisions = BTreeMap::new();
    let pages = proj_dir.join("pages");
    let entries = match fs::read_dir(&pages) {
        Ok(entries) => Some(entries),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(format!("Read {}: {err}", pages.display())),
    };
    for entry in entries.into_iter().flatten() {
        let entry = entry.map_err(|err| format!("Read {}: {err}", pages.display()))?;
        if !entry.path().extension().is_some_and(|ext| ext.eq_ignore_ascii_case("html")) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                let rel_file = format!("pages/{}", entry.file_name().to_string_lossy());
                let frame = frames_by_file.as_ref().and_then(|map| map.get(&rel_file));
                revisions.insert(
                    rel_file,
                    preview_revision(proj_dir, canon_root.as_deref(), &entry.path(), &meta, stylesheets, frame),
                );
            }
        }
    }
    if let Some(meta) = &cached {
        for frame_file in meta.ordered_files.iter() {
            if revisions.contains_key(frame_file) || Path::new(frame_file).starts_with("_races") {
                continue;
            }
            let Ok(path) = resolve_safe_frame_file(proj_dir, frame_file) else { continue };
            if let Ok(file_meta) = fs::metadata(&path) {
                if file_meta.is_file() {
                    let frame_for_path = path.strip_prefix(proj_dir).ok().and_then(|rel| {
                        let key = normalize_frame_file(&rel.to_string_lossy());
                        meta.frames_by_file.get(&key)
                    });
                    revisions.insert(
                        frame_file.clone(),
                        preview_revision(proj_dir, canon_root.as_deref(), &path, &file_meta, stylesheets, frame_for_path),
                    );
                }
            }
        }
    }
    Ok(revisions)
}

fn is_safe_segment(seg: &str) -> bool {
    !seg.is_empty()
        && !seg.contains('/')
        && !seg.contains('\\')
        && !seg.contains("..")
        && seg != "."
}

/// Resolves a candidate preview file under `<design_root>/<slug>/_races/<race_id>/<candidate_id>/<rel_file>`
/// with strict canonical containment (zero path traversal).
pub fn resolve_race_preview_path(
    design_root: &Path,
    slug: &str,
    race_id: &str,
    candidate_id: &str,
    rel_file: &str,
) -> Result<(PathBuf, PathBuf), String> {
    if !is_safe_segment(race_id) || !is_safe_segment(candidate_id) {
        return Err("Invalid race or candidate identifier".to_string());
    }
    let cleaned = rel_file.trim();
    if cleaned.is_empty()
        || cleaned.starts_with('/')
        || cleaned.contains("..")
        || cleaned.contains('\\')
    {
        return Err("Invalid race preview file path".to_string());
    }
    let proj_dir = project_dir_for_slug(design_root, slug)?;
    let canon_proj = fs::canonicalize(&proj_dir)
        .map_err(|_| "Unknown design project".to_string())?;
    let races_root = canon_proj.join("_races");
    let cand_dir = races_root.join(race_id).join(candidate_id);
    let canon_cand = fs::canonicalize(&cand_dir)
        .map_err(|_| "Unknown race candidate workspace".to_string())?;
    if !canon_cand.starts_with(&races_root) || !canon_cand.is_dir() {
        return Err("Candidate workspace outside _races".to_string());
    }
    let target = canon_cand.join(cleaned);
    let canon_file = match fs::canonicalize(&target) {
        Ok(path) => path,
        Err(_) if cleaned.to_ascii_lowercase().ends_with(".html") => {
            let fallback_rel = fs::read_to_string(canon_cand.join("manifest.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<crate::schema::DesignProject>(&raw).ok())
                .and_then(|proj| proj.frames.into_iter().next().map(|f| f.file))
                .filter(|rel| {
                    let rel = rel.trim();
                    !rel.is_empty()
                        && !rel.starts_with('/')
                        && !rel.contains("..")
                        && !rel.contains('\\')
                })
                .ok_or_else(|| "Unknown race preview file".to_string())?;
            fs::canonicalize(canon_cand.join(fallback_rel))
                .map_err(|_| "Unknown race preview file".to_string())?
        }
        Err(_) => return Err("Unknown race preview file".to_string()),
    };
    if !canon_file.starts_with(&canon_cand) || !canon_file.is_file() {
        return Err("Race preview file escapes candidate workspace".to_string());
    }
    Ok((canon_cand, canon_file))
}

fn safe_area_style_for_frame(
    cache: &FileCache,
    canonical_root: &Path,
    canonical_file: &Path,
) -> Option<&'static str> {
    let rel = normalize_frame_file(
        &canonical_file
            .strip_prefix(canonical_root)
            .ok()?
            .to_string_lossy(),
    );
    let meta = cached_frame_meta(Some(cache), canonical_root)?;
    let frame = meta.frames_by_file.get(&rel)?;
    if frame.device != DesignDevice::Ios {
        return None;
    }
    Some(match frame.profile.as_str() {
        "ipad-pro-11" | "ipad-pro-13" => {
            "<style data-lane-safe-area>:root { --safe-top: 24px; --safe-bottom: 20px; }</style>"
        }
        "watch-46" | "watch-42" => {
            "<style data-lane-safe-area>:root { --safe-top: 14px; --safe-bottom: 14px; }</style>"
        }
        _ => {
            "<style data-lane-safe-area>:root { --safe-top: 54px; --safe-bottom: 20px; }</style>"
        }
    })
}

fn inject_theme(html: &mut String, theme: &str) {
    static PRELUDE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)\A\u{feff}?(?:\s+|<!--.*?-->|<!doctype\s+[^>]*>)*").unwrap()
    });
    static HTML_TAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)\A<html(?P<attrs>(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?)>"#).unwrap()
    });
    static ATTR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?P<name>[^\s=/><"']+)(?:\s*=\s*(?:"(?P<double>[^"]*)"|'(?P<single>[^']*)'|(?P<bare>[^\s>]+)))?"#).unwrap()
    });
    static HEAD_TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)\A<head(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>"#).unwrap());

    let start = PRELUDE.find(html).map_or(0, |prefix| prefix.end());
    let mut tag = format!(r#"<html data-theme="{theme}""#);
    let mut classes = Vec::new();
    let mut end = start;
    if let Some(root) = HTML_TAG.captures(&html[start..]) {
        end += root[0].len();
        let attrs = root.name("attrs").map_or("", |attrs| attrs.as_str());
        for attr in ATTR.captures_iter(attrs) {
            let name = &attr["name"];
            if name.eq_ignore_ascii_case("class") {
                if let Some(value) = attr
                    .name("double")
                    .or_else(|| attr.name("single"))
                    .or_else(|| attr.name("bare"))
                {
                    classes.extend(
                        value
                            .as_str()
                            .split_ascii_whitespace()
                            .filter(|class| !matches!(*class, "dark" | "light")),
                    );
                }
            } else if !name.eq_ignore_ascii_case("data-theme") {
                tag.push(' ');
                tag.push_str(&attr[0]);
            }
        }
    }
    classes.push(theme);
    tag.push_str(&format!(
        r#" class="{}""#,
        classes.join(" ").replace('"', "&quot;")
    ));
    tag.push('>');
    let root_end = start + tag.len();
    html.replace_range(start..end, &tag);

    let background = if theme == "dark" { "#0e0e0f" } else { "#fff" };
    let style = format!(
        r#"<meta name="color-scheme" content="{theme}" data-lane-theme><style data-lane-theme>:root {{ color-scheme: {theme}; background-color: var(--color-bg, {background}); background-color: var(--color-bg, light-dark(#fff, #0e0e0f)); }}</style>"#
    );
    let pre_head = PRELUDE
        .find(&html[root_end..])
        .map_or(root_end, |prefix| root_end + prefix.end());
    if let Some(head) = HEAD_TAG.find(&html[pre_head..]) {
        html.insert_str(pre_head + head.end(), &style);
    } else {
        html.insert_str(root_end, &format!("<head>{style}</head>"));
    }
}

fn inline_system_stylesheets(
    html: &str,
    cache: &FileCache,
    canonical_root: &Path,
) -> String {
    static SYSTEM_LINK_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*\bhref\s*=\s*["']([^"']*_system/(?:tokens|system)\.css(?:\?[^"']*)?)["'][^>]*/?>|<link\b[^>]*\bhref\s*=\s*["']([^"']*_system/(?:tokens|system)\.css(?:\?[^"']*)?)["'][^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*/?>"#,
        )
        .unwrap()
    });

    SYSTEM_LINK_RE
        .replace_all(html, |caps: &regex::Captures| {
            let href = caps
                .get(1)
                .or_else(|| caps.get(2))
                .map(|m| m.as_str())
                .unwrap_or("");
            let clean_href = href.split('?').next().unwrap_or(href);
            let file_name = if clean_href.ends_with("tokens.css") {
                "tokens.css"
            } else if clean_href.ends_with("system.css") {
                "system.css"
            } else {
                return caps[0].to_string();
            };
            let css_path = canonical_root.join("_system").join(file_name);
            let Ok(meta) = fs::metadata(&css_path) else {
                return caps[0].to_string();
            };
            let Ok(bytes) = cache.read(&css_path, FileRevision::from(&meta)) else {
                return caps[0].to_string();
            };
            let Ok(css) = std::str::from_utf8(&bytes) else {
                return caps[0].to_string();
            };
            let safe_css = css.replace("</style", "<\\/style");
            let escaped_href = href.replace('"', "&quot;");
            format!(
                r#"<style data-lane-inlined-href="{escaped_href}">{safe_css}</style>"#
            )
        })
        .into_owned()
}

fn inject_html_wrappers(
    html: &str,
    safe_area_style: Option<&str>,
    theme: Option<&str>,
) -> String {
    let mut wrapped = html.to_string();
    if let Some(theme) = theme {
        inject_theme(&mut wrapped, theme);
    }
    const SCROLLBAR_STYLE: &str = "<style data-lane-scrollbars>
html, body, * { scrollbar-width: none !important; -ms-overflow-style: none !important; }
*::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
</style>";
    static HEAD_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</head\s*>").unwrap());
    static FIRST_SCRIPT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<script(?:\s|>)").unwrap());
    let head_end = HEAD_END.find(&wrapped).map(|m| m.start());
    let early_start = match (FIRST_SCRIPT.find(&wrapped).map(|m| m.start()), head_end) {
        (Some(s), Some(h)) => s.min(h),
        (Some(s), None) => s,
        (None, Some(h)) => h,
        (None, None) => 0,
    };
    wrapped.insert_str(early_start, EARLY_PAUSE_SHIM_SCRIPT);
    let style_start = HEAD_END
        .find(&wrapped)
        .map_or(wrapped.len(), |end| end.start());
    wrapped.insert_str(style_start, SCROLLBAR_STYLE);
    if let Some(style_tag) = safe_area_style {
        wrapped.insert_str(style_start, style_tag);
    }
    if let Some(body_end) = wrapped.find("</body>") {
        wrapped.insert_str(body_end, PICKER_BRIDGE_SCRIPT);
    } else {
        wrapped.push_str(PICKER_BRIDGE_SCRIPT);
    }
    wrapped
}

fn add_headers<R: Read>(response: &mut Response<R>, headers: &[(&str, &str)]) {
    for &(name, value) in headers {
        if let Ok(header) = Header::from_bytes(name, value) {
            response.add_header(header);
        }
    }
}

fn respond_text(request: Request, status: u16, body: impl Into<String>) {
    let _ = request.respond(Response::from_string(body.into()).with_status_code(status));
}

fn request_header<'a>(request: &'a Request, name: &str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|entry| entry.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|entry| entry.value.as_str())
}

fn resolve_thumbnail_request(
    cache_root: &Path,
    relative: &str,
) -> Result<Option<PathBuf>, String> {
    let (raw_slug, file) = relative.split_once('/').ok_or("Invalid thumbnail path")?;
    let slug = percent_decode_str(raw_slug)
        .decode_utf8()
        .map_err(|_| "Invalid thumbnail project slug")?;
    let key = file
        .strip_suffix(".jpg")
        .or_else(|| file.strip_suffix(".png"))
        .ok_or("Invalid thumbnail path")?;
    if let Some(found) = snapshots::resolve_snapshot_path_existing(cache_root, &slug, key)? {
        return Ok(Some(found));
    }
    if let Some(base_key) = key.strip_suffix("-lo").filter(|b| !b.is_empty()) {
        if let Some(mip) = snapshots::resolve_snapshot_path_existing(
            cache_root,
            &slug,
            &format!("{base_key}-m4"),
        )? {
            return Ok(Some(mip));
        }
        return snapshots::resolve_snapshot_path_existing(cache_root, &slug, base_key);
    }
    Ok(None)
}

fn handle_thumbnail_request(resolved: Result<Option<PathBuf>, String>, request: Request) {
    let path = match resolved {
        Ok(Some(path)) => path,
        Ok(None) => return respond_text(request, 404, "Thumbnail not found"),
        Err(message) => return respond_text(request, 400, message),
    };
    let file = match snapshots::open_snapshot(&path) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::InvalidInput => {
            return respond_text(request, 400, "Invalid thumbnail path");
        }
        Err(_) => return respond_text(request, 404, "Thumbnail not found"),
    };
    let mut response = Response::from_file(file);
    add_headers(
        &mut response,
        &[
            ("Content-Type", content_type_for(&path)),
            ("Cache-Control", "private, max-age=31536000, immutable"),
        ],
    );
    let _ = request.respond(response);
}

fn is_loopback_host(host: &str, port: u16) -> bool {
    let host = host.trim();
    host.eq_ignore_ascii_case(&format!("127.0.0.1:{port}"))
        || host.eq_ignore_ascii_case(&format!("localhost:{port}"))
}

fn handle_healthz_request(port: u16, request: Request) {
    if request_header(&request, "Origin").is_some()
        || !request_header(&request, "Host").is_some_and(|host| is_loopback_host(host, port))
    {
        let _ = request.respond(Response::empty(403));
        return;
    }
    if request.method() != &Method::Get {
        let mut response = Response::empty(405);
        add_headers(&mut response, &[("Allow", "GET")]);
        let _ = request.respond(response);
        return;
    }
    let body = json!({
        "ok": true,
        "app": "lane",
        "pid": std::process::id(),
        "port": port,
    })
    .to_string();
    let mut response = Response::from_string(body);
    add_headers(
        &mut response,
        &[("Content-Type", "application/json"), ("Cache-Control", "no-store")],
    );
    let _ = request.respond(response);
}

const PLUGIN_ASSET_QUERY_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

pub(crate) fn is_allowed_plugin_image_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "webp" | "gif")
    )
}

fn push_unique_path(roots: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !roots.iter().any(|existing| existing == &candidate) {
        roots.push(candidate);
    }
}

pub(crate) fn parse_colon_separated_roots(raw: &str, home: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for entry in std::env::split_paths(raw) {
        let entry_str = entry.to_string_lossy();
        let trimmed = entry_str.trim();
        if !trimmed.is_empty() {
            push_unique_path(&mut roots, crate::paths::expand_home(trimmed, home));
        }
    }
    roots
}

pub(crate) fn resolve_plugin_asset_roots_with(
    env_plugin_roots: Option<&str>,
    env_allowed_roots: Option<&str>,
    home: &Path,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for raw in [env_plugin_roots, env_allowed_roots].into_iter().flatten() {
        for dir in parse_colon_separated_roots(raw, home) {
            push_unique_path(&mut roots, dir);
        }
    }
    roots
}

static PLUGIN_ASSET_ROOTS_CACHE: EnvMemoCache<Vec<PathBuf>> = EnvMemoCache::new();

pub(crate) fn resolve_plugin_asset_roots() -> Vec<PathBuf> {
    PLUGIN_ASSET_ROOTS_CACHE.get_or_resolve(
        "LANE_PLUGIN_ASSET_ROOTS",
        "LANE_ALLOWED_ASSET_ROOTS",
        resolve_plugin_asset_roots_with,
    )
}

fn strip_safe_rel(path: &Path, root: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
    (!rel.is_empty() && !rel.split('/').any(|seg| seg == "..")).then_some(rel)
}

pub(crate) fn relativize_plugin_asset_path_with_roots(
    raw_path: &str,
    roots: &[PathBuf],
) -> Option<String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let path = Path::new(trimmed);
    if !is_allowed_plugin_image_ext(path) {
        return None;
    }
    if !path.is_absolute() {
        if trimmed.contains('\\') {
            return None;
        }
        let cleaned = trimmed.trim_start_matches("./");
        return (!cleaned.is_empty() && !cleaned.split('/').any(|seg| seg == ".."))
            .then(|| cleaned.to_string());
    }
    if let Ok(canon_file) = fs::canonicalize(path) {
        for root in roots {
            if let Ok(canon_root) = fs::canonicalize(root) {
                if let Some(rel) = strip_safe_rel(&canon_file, &canon_root) {
                    return Some(rel);
                }
            }
        }
    }
    if path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return None;
    }
    roots.iter().find_map(|root| strip_safe_rel(path, root))
}

pub(crate) fn build_plugin_asset_url(origin: &str, rel_path: &str) -> String {
    let encoded = utf8_percent_encode(rel_path, PLUGIN_ASSET_QUERY_ENCODE_SET);
    format!("{}/_plugin/asset?path={encoded}", origin.trim_end_matches('/'))
}

pub(crate) fn resolve_plugin_asset_path_with_roots(
    roots: &[PathBuf],
    raw_rel: &str,
) -> Result<PathBuf, (u16, &'static str)> {
    let rel = raw_rel.trim();
    if rel.is_empty() || rel.contains('\0') {
        return Err((400, "Missing or invalid plugin asset path"));
    }
    if rel.starts_with('/') || rel.contains('\\') || rel.split('/').any(|seg| seg == "..") {
        return Err((403, "Plugin asset path traversal rejected"));
    }
    let rel = rel.trim_start_matches("./");
    if rel.is_empty() || !is_allowed_plugin_image_ext(Path::new(rel)) {
        return Err((400, "Unsupported plugin image extension"));
    }

    let mut saw_escape = false;
    for root in roots {
        let Ok(canon_root) = fs::canonicalize(root) else { continue };
        let mut candidates = vec![canon_root.join(rel)];
        for prefix in ["assets", "cache"] {
            if canon_root.file_name().is_some_and(|n| n == prefix) {
                if let Some(stripped) = rel.strip_prefix(&format!("{prefix}/")).filter(|s| !s.is_empty()) {
                    candidates.push(canon_root.join(stripped));
                }
            }
        }
        for candidate in candidates {
            if fs::symlink_metadata(&candidate).is_err() {
                continue;
            }
            let Ok(canon_file) = fs::canonicalize(&candidate) else { continue };
            if !canon_file.starts_with(&canon_root) {
                saw_escape = true;
                continue;
            }
            if !canon_file.is_file() {
                continue;
            }
            if !is_allowed_plugin_image_ext(&canon_file) {
                return Err((400, "Unsupported plugin image extension"));
            }
            return Ok(canon_file);
        }
    }
    Err(if saw_escape {
        (403, "Plugin asset escapes allowed root")
    } else {
        (404, "Plugin asset not found")
    })
}

fn handle_plugin_asset_request(
    plugin_asset_roots_override: Option<&[PathBuf]>,
    query: &str,
    request: Request,
) {
    if request.method() != &Method::Get {
        let mut response = Response::empty(405);
        add_headers(&mut response, &[("Allow", "GET")]);
        let _ = request.respond(response);
        return;
    }
    let Some(raw_param) = query
        .split('&')
        .filter_map(|part| part.split_once('='))
        .find(|(key, _)| *key == "path")
        .map(|(_, value)| value)
    else {
        return respond_text(request, 400, "Missing path query parameter");
    };
    let Ok(decoded_path) = percent_decode_str(raw_param).decode_utf8() else {
        return respond_text(request, 400, "Invalid UTF-8 path parameter");
    };
    let resolved_roots;
    let roots = match plugin_asset_roots_override {
        Some(override_roots) => override_roots,
        None => {
            resolved_roots = resolve_plugin_asset_roots();
            resolved_roots.as_slice()
        }
    };
    let canon_file = match resolve_plugin_asset_path_with_roots(roots, &decoded_path) {
        Ok(path) => path,
        Err((status, message)) => return respond_text(request, status, message),
    };
    let Ok(file) = File::open(&canon_file) else {
        return respond_text(request, 500, "Failed to open plugin asset");
    };
    let mut response = Response::from_file(file);
    add_headers(
        &mut response,
        &[("Content-Type", content_type_for(&canon_file)), ("Cache-Control", "private, max-age=86400")],
    );
    let _ = request.respond(response);
}

struct ServerCtx {
    design_root: PathBuf,
    cache_root: PathBuf,
    plugin_asset_roots_override: Option<Vec<PathBuf>>,
    origin: String,
    port: u16,
    cache: FileCache,
}

fn resolve_design_file_path(
    design_root: &Path,
    rest: &str,
) -> Result<(PathBuf, PathBuf), (u16, &'static str)> {
    let (slug, rel_path) = rest.split_once('/').unwrap_or((rest, ""));
    if rel_path.is_empty() || rel_path.contains("..") || rel_path.contains('\\') {
        return Err((400, "Invalid design file path"));
    }
    let proj_dir = project_dir_for_slug(design_root, slug).map_err(|_| (404, "Unknown design project"))?;
    let target = if let Some(ref_sub) = rel_path.strip_prefix("canvas-ref/") {
        let direct = proj_dir.join(rel_path);
        if direct.is_file() { direct } else { proj_dir.join("references").join(ref_sub) }
    } else {
        proj_dir.join(rel_path)
    };
    let canonical_root = fs::canonicalize(&proj_dir).map_err(|_| (404, "Unknown design project"))?;
    let canonical_file = fs::canonicalize(&target).map_err(|_| (404, "Unknown design file"))?;
    if !canonical_file.starts_with(&canonical_root) || !canonical_file.is_file() {
        return Err((404, "Unknown design file"));
    }
    Ok((canonical_root, canonical_file))
}

fn resolve_frame_target(design_root: &Path, url: &str) -> Result<(PathBuf, PathBuf), (u16, String)> {
    if let Some(rest) = url.strip_prefix("/design-race/") {
        let mut parts = rest.splitn(4, '/');
        let (slug, race_id, cand_id, rel) = (
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
        );
        resolve_race_preview_path(design_root, slug, race_id, cand_id, rel)
            .map_err(|msg| (if msg.starts_with("Invalid") { 400 } else { 404 }, msg))
    } else if let Some(rest) = url.strip_prefix("/design-files/") {
        resolve_design_file_path(design_root, rest).map_err(|(code, msg)| (code, msg.to_string()))
    } else {
        Err((404, "Not found".to_string()))
    }
}

fn serve_html_frame(
    canonical_root: &Path,
    canonical_file: &Path,
    mime: &'static str,
    theme: Option<&str>,
    cache_control: &str,
    cache: &FileCache,
    request: Request,
) {
    let Ok(bytes) = fs::metadata(canonical_file)
        .and_then(|meta| cache.read(canonical_file, FileRevision::from(&meta)))
    else {
        return respond_text(request, 500, "Failed to read file");
    };
    let bytes = if let Ok(html) = std::str::from_utf8(&bytes) {
        let expanded = expand_components(html, |path| {
            let path = resolve_component_path(canonical_root, path)?;
            let meta = fs::metadata(&path).ok()?;
            let raw = cache.read(&path, FileRevision::from(&meta)).ok()?;
            std::str::from_utf8(&raw).ok().map(str::to_owned)
        });
        let inlined = inline_system_stylesheets(&expanded, cache, canonical_root);
        let safe_area = safe_area_style_for_frame(cache, canonical_root, canonical_file);
        Arc::from(inject_html_wrappers(&inlined, safe_area, theme).into_bytes())
    } else {
        bytes
    };
    let len = bytes.len();
    let mut response = Response::new(StatusCode(200), vec![], Cursor::new(bytes), Some(len), None);
    add_headers(&mut response, &[("Content-Type", mime), ("Cache-Control", cache_control)]);
    let _ = request.respond(response);
}

struct StaticAsset<'a> {
    path: &'a Path,
    mime: &'static str,
    etag: String,
    cache_control: &'a str,
    cache_css: bool,
    revision: FileRevision,
    total: usize,
}

fn try_serve_byte_range(
    asset: &StaticAsset<'_>,
    range_val: &str,
    cache: &FileCache,
    request: Request,
) -> Option<Request> {
    let Some((start, end)) = parse_byte_range(range_val, asset.total) else {
        return Some(request);
    };
    let range_len = end - start + 1;
    let reader: std::io::Result<Box<dyn Read + Send>> = if asset.cache_css {
        cache.read(asset.path, asset.revision).map(|bytes| {
            let mut r = Cursor::new(bytes);
            r.set_position(start as u64);
            Box::new(r.take(range_len as u64)) as Box<dyn Read + Send>
        })
    } else {
        File::open(asset.path).and_then(|mut file| {
            file.seek(SeekFrom::Start(start as u64))?;
            Ok(Box::new(file.take(range_len as u64)) as Box<dyn Read + Send>)
        })
    };
    let Ok(reader) = reader else {
        return Some(request);
    };
    let content_range = format!("bytes {start}-{end}/{}", asset.total);
    let mut resp = Response::new(StatusCode(206), vec![], reader, Some(range_len), None);
    add_headers(
        &mut resp,
        &[
            ("Cache-Control", asset.cache_control),
            ("Content-Type", asset.mime),
            ("Accept-Ranges", "bytes"),
            ("Content-Range", &content_range),
            ("ETag", &asset.etag),
        ],
    );
    let _ = request.respond(resp);
    None
}

fn serve_static_asset(
    canonical_root: &Path,
    canonical_file: &Path,
    mime: &'static str,
    cache_control: &str,
    cache: &FileCache,
    request: Request,
) {
    let Ok(meta) = fs::metadata(canonical_file) else {
        return respond_text(request, 500, "Failed to stat file");
    };
    let revision = FileRevision::from(&meta);
    let mut hash = DefaultHasher::new();
    revision.hash(&mut hash);
    let etag = format!("W/\"{:016x}\"", hash.finish());
    if request_header(&request, "if-none-match").map(str::trim) == Some(etag.as_str()) {
        let mut resp = Response::empty(StatusCode(304));
        add_headers(&mut resp, &[("ETag", &etag), ("Cache-Control", cache_control)]);
        let _ = request.respond(resp);
        return;
    }
    let asset = StaticAsset {
        path: canonical_file,
        mime,
        etag,
        cache_control,
        cache_css: mime.starts_with("text/css") && canonical_file.starts_with(canonical_root.join("_system")),
        revision,
        total: meta.len() as usize,
    };
    let request = match request_header(&request, "range").map(str::to_owned) {
        Some(range_val) => match try_serve_byte_range(&asset, &range_val, cache, request) {
            None => return,
            Some(req) => req,
        },
        None => request,
    };
    let mut response = if asset.cache_css {
        let Ok(bytes) = cache.read(asset.path, asset.revision) else {
            return respond_text(request, 500, "Failed to read file");
        };
        let len = bytes.len();
        Response::new(StatusCode(200), vec![], Box::new(Cursor::new(bytes)) as Box<dyn Read + Send>, Some(len), None)
    } else {
        let Ok(file) = File::open(asset.path) else {
            return respond_text(request, 500, "Failed to open file");
        };
        Response::from_file(file).boxed()
    };
    add_headers(
        &mut response,
        &[
            ("Content-Type", asset.mime),
            ("Accept-Ranges", "bytes"),
            ("ETag", &asset.etag),
            ("Cache-Control", asset.cache_control),
        ],
    );
    let _ = request.respond(response);
}

fn handle_frame_request(ctx: &ServerCtx, request: Request) {
    let (url, query) = request.url().split_once('?').unwrap_or((request.url(), ""));
    let (url, query) = (url.to_owned(), query.to_owned());
    if url == "/healthz" {
        return handle_healthz_request(ctx.port, request);
    }
    if let Some(relative) = url.strip_prefix("/__lane/phosphor/") {
        return handle_phosphor_icon_request(relative, request);
    }
    if url == "/_plugin/asset" {
        return handle_plugin_asset_request(ctx.plugin_asset_roots_override.as_deref(), &query, request);
    }
    if let Some(relative) = url.strip_prefix("/design-thumbs/") {
        return handle_thumbnail_request(resolve_thumbnail_request(&ctx.cache_root, relative), request);
    }
    if url == "/mcp" || url.starts_with("/mcp/") {
        return crate::builtin_mcp::handle(&ctx.design_root, &ctx.origin, request);
    }
    let (canonical_root, canonical_file) = match resolve_frame_target(&ctx.design_root, &url) {
        Ok(pair) => pair,
        Err((code, msg)) => return respond_text(request, code, msg),
    };
    let mut theme = None;
    let mut cache_control = "no-cache";
    for (k, v) in query.split('&').filter_map(|part| part.split_once('=')) {
        match (k, v) {
            ("v", _) => cache_control = "private, max-age=31536000, immutable",
            ("theme", "dark" | "light") => theme = Some(v),
            _ => {}
        }
    }
    let mime = content_type_for(&canonical_file);
    if mime.starts_with("text/html") {
        serve_html_frame(&canonical_root, &canonical_file, mime, theme, cache_control, &ctx.cache, request);
    } else {
        serve_static_asset(&canonical_root, &canonical_file, mime, cache_control, &ctx.cache, request);
    }
}

const FRAME_WORKERS: usize = 16;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeDiscoveryRecord {
    app: String,
    pid: u32,
    host: String,
    port: u16,
    origin: String,
    mcp_url: String,
    updated_at: String,
}

#[derive(Deserialize)]
struct RuntimeDiscoveryOwner {
    pid: u32,
    port: Option<u16>,
}

fn preferred_port_from_env() -> Option<u16> {
    std::env::var("LANE_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .filter(|&port| port > 0)
}

fn bind_loopback_server(preferred_port: Option<u16>) -> Result<Server, String> {
    if let Some(port) = preferred_port.filter(|&p| p > 0) {
        if let Ok(server) = Server::http(SocketAddr::from(([127, 0, 0, 1], port))) {
            return Ok(server);
        }
    }
    Server::http(SocketAddr::from(([127, 0, 0, 1], 0)))
        .map_err(|e| format!("Failed to bind loopback frame server: {e}"))
}

fn write_runtime_discovery_file(path: &Path, pid: u32, port: u16, origin: &str) -> Result<(), String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let record = RuntimeDiscoveryRecord {
        app: "lane".to_string(),
        pid,
        host: "127.0.0.1".to_string(),
        port,
        origin: origin.to_string(),
        mcp_url: format!("{origin}/mcp"),
        updated_at: crate::oplog::utc_timestamp(now),
    };
    let json = serde_json::to_string_pretty(&record)
        .map_err(|e| format!("Serialize studio runtime file: {e}"))?;
    #[allow(unused_mut)]
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    crate::atomic_write_file_with_options(path, &format!("{json}\n"), "studio runtime", options)
}

fn remove_runtime_discovery_if_owned(path: &Path, pid: u32, port: u16) {
    let Ok(raw) = fs::read_to_string(path) else { return };
    let Ok(owner) = serde_json::from_str::<RuntimeDiscoveryOwner>(&raw) else { return };
    if owner.pid == pid && owner.port.is_none_or(|file_port| file_port == port) {
        let _ = fs::remove_file(path);
    }
}

pub struct FrameServer {
    pub origin: String,
    pub port: u16,
    server: Arc<Server>,
    running: Arc<AtomicBool>,
    runtime_file: Option<PathBuf>,
    pid: u32,
}

impl Drop for FrameServer {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
        for _ in 0..FRAME_WORKERS {
            self.server.unblock();
        }
        if let Some(path) = &self.runtime_file {
            remove_runtime_discovery_if_owned(path, self.pid, self.port);
        }
    }
}

const DEFAULT_FRAME_SERVER_PORT: u16 = 43820;

/// Serves project files from one projects root at a loopback address (honoring optional
/// `LANE_PORT`, otherwise preferring port 43820 with ephemeral fallback) and writes
/// runtime discovery metadata (`lane.json`).
pub fn start_loopback_server(design_root: PathBuf) -> Result<FrameServer, String> {
    start_loopback_server_with_options(
        design_root,
        crate::paths::resolve_cache_root(),
        None,
        Some(crate::paths::runtime_file()),
        preferred_port_from_env().or(Some(DEFAULT_FRAME_SERVER_PORT)),
    )
}

#[cfg(test)]
pub(crate) fn start_loopback_server_for_test(
    design_root: PathBuf,
    cache_root: PathBuf,
) -> Result<FrameServer, String> {
    start_loopback_server_with_options(design_root, cache_root, None, None, None)
}

#[cfg(test)]
pub(crate) fn start_loopback_server_for_plugin_asset_test(
    design_root: PathBuf,
    cache_root: PathBuf,
    plugin_asset_root: PathBuf,
) -> Result<FrameServer, String> {
    start_loopback_server_with_options(design_root, cache_root, Some(vec![plugin_asset_root]), None, None)
}

fn start_loopback_server_with_options(
    design_root: PathBuf,
    cache_root: PathBuf,
    plugin_asset_roots_override: Option<Vec<PathBuf>>,
    runtime_file: Option<PathBuf>,
    preferred_port: Option<u16>,
) -> Result<FrameServer, String> {
    let server = Arc::new(bind_loopback_server(preferred_port)?);
    let port = server
        .server_addr()
        .to_ip()
        .map(|addr| addr.port())
        .ok_or_else(|| "Loopback frame server did not bind an IP port".to_string())?;
    let origin = format!("http://127.0.0.1:{port}");
    let running = Arc::new(AtomicBool::new(true));
    let ctx = Arc::new(ServerCtx {
        design_root,
        cache_root,
        plugin_asset_roots_override,
        origin: origin.clone(),
        port,
        cache: FileCache::default(),
    });
    let pid = std::process::id();

    for _ in 0..FRAME_WORKERS {
        let server = Arc::clone(&server);
        let running = Arc::clone(&running);
        let ctx = Arc::clone(&ctx);
        thread::spawn(move || {
            for request in server.incoming_requests() {
                if !running.load(Ordering::Acquire) {
                    break;
                }
                let path = request.url().split_once('?').map_or(request.url(), |(p, _)| p);
                if path == "/mcp" || path.starts_with("/mcp/") {
                    let mcp_ctx = Arc::clone(&ctx);
                    if let Err(err) = thread::Builder::new().name("lane-mcp-http".into()).spawn(move || {
                        crate::builtin_mcp::handle(&mcp_ctx.design_root, &mcp_ctx.origin, request);
                    }) {
                        eprintln!("lane: failed to spawn MCP handler thread: {err}");
                    }
                    continue;
                }
                handle_frame_request(&ctx, request);
            }
        });
    }

    if let Some(path) = &runtime_file {
        if let Err(err) = write_runtime_discovery_file(path, pid, port, &origin) {
            eprintln!("lane: failed to write studio runtime discovery file {}: {err}", path.display());
        }
    }

    Ok(FrameServer { origin, port, server, running, runtime_file, pid })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::DesignProject;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lane-fs-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn expands_include_and_data_component_and_blocks_traversal() {
        let dir = temp_dir("components");
        fs::create_dir_all(dir.join("_components")).unwrap();
        fs::write(dir.join("_components/nav.html"), "<nav>TopBar</nav>").unwrap();

        let html = r#"<include src="../../etc/passwd" /><include src="../_components/nav.html" /><div data-component="nav"></div>"#;
        let out = expand_design_components(&dir, html);
        assert!(out.contains("<nav>TopBar</nav>"));
        assert!(out.contains("data-component-expanded=\"1\""));
        assert!(out.contains("../../etc/passwd")); // traversal left unexpanded without blocking later includes
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_http_byte_ranges_accurately() {
        assert_eq!(parse_byte_range("bytes=0-99", 500), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=100-", 500), Some((100, 499)));
        assert_eq!(parse_byte_range("bytes=-50", 500), Some((450, 499)));
        assert_eq!(parse_byte_range("bytes=600-700", 500), None);
    }

    #[test]
    fn save_frame_html_writes_atomically_and_rejects_traversal() {
        let dir = temp_dir("save");
        save_frame_html_in_dir(&dir, "pages/home.html", "<h1>Edited</h1>").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("pages/home.html")).unwrap(),
            "<h1>Edited</h1>"
        );
        assert!(save_frame_html_in_dir(&dir, "../escape.html", "bad").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn served_frame_and_race_html_forward_gestures_synchronously_and_gate_picking() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("demo");
        for dir in [&project, &project.join("_races/race-1/cand-1")] {
            fs::create_dir_all(dir.join("pages")).unwrap();
            fs::write(
                dir.join("pages/home.html"),
                "<html><head></head><body><button id=\"cta\">Run</button></body></html>",
            )
            .unwrap();
        }
        let server = start_loopback_server_for_test(
            root.path().to_owned(),
            root.path().join("cache"),
        )
        .unwrap();

        let harness = r#"
const fs = require("node:fs");
const vm = require("node:vm");
const [pathname, scriptBody] = JSON.parse(fs.readFileSync(0, "utf8"));
const listeners = new Map();
const posted = [];
const rafQueue = [];
let hoverElementShown = false;
const targetEl = {
  nodeType: 1,
  tagName: "BUTTON",
  id: "cta",
  className: "",
  textContent: "Run",
  isConnected: true,
  style: {},
  attributes: [],
  parentElement: null,
  children: [],
  getAttribute: () => null,
  hasAttribute: () => false,
  matches: () => false,
  closest: () => null,
  getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 32, right: 110, bottom: 42 }),
};
const makeBox = () => ({
  style: new Proxy({}, {
    set(obj, prop, val) {
      obj[prop] = val;
      if (prop === "display" && val === "block") hoverElementShown = true;
      return true;
    },
  }),
  setAttribute() {},
  appendChild() {},
  remove() {},
});
const doc = {
  readyState: "complete",
  documentElement: {
    style: {},
    dataset: {},
    setAttribute() {},
    removeAttribute() {},
    appendChild() {},
    scrollHeight: 800,
    clientHeight: 800,
    scrollWidth: 1440,
    clientWidth: 1440,
    scrollTop: 0,
    scrollLeft: 0,
  },
  head: { appendChild() {} },
  body: { dataset: {}, style: {}, appendChild() {}, children: [targetEl], querySelectorAll: () => [] },
  scrollingElement: null,
  createElement: () => makeBox(),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  elementsFromPoint: () => [targetEl],
  elementFromPoint: () => targetEl,
  addEventListener(type, fn) {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  },
};
const win = {
  location: { pathname },
  document: doc,
  innerWidth: 1440,
  innerHeight: 800,
  scrollX: 0,
  scrollY: 0,
  nsh: { postMessage: (raw) => posted.push(JSON.parse(raw)) },
  Element: function Element() {},
  HTMLElement: function HTMLElement() {},
  MutationObserver: class { observe() {} disconnect() {} },
  getComputedStyle: () => ({ overflowX: "visible", overflowY: "visible", position: "static", display: "block" }),
  requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
  cancelAnimationFrame: () => {},
  addEventListener(type, fn) {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  },
  setTimeout,
  clearTimeout,
};
win.window = win;
win.self = win;
win.parent = win;
Object.setPrototypeOf(targetEl, win.Element.prototype);
vm.runInNewContext(scriptBody, win);

let wheelPrevented = false;
for (const fn of listeners.get("wheel") || []) {
  fn({
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    deltaX: 0,
    deltaY: -12,
    deltaMode: 0,
    clientX: 40,
    clientY: 50,
    target: targetEl,
    preventDefault() { wheelPrevented = true; },
  });
}
for (const fn of listeners.get("gesturestart") || []) {
  fn({ preventDefault() {} });
}
for (const fn of listeners.get("gesturechange") || []) {
  fn({ scale: 1.25, clientX: 60, clientY: 70, preventDefault() {} });
}
win.__laneHoverAt(20, 20);
process.stdout.write(JSON.stringify({
  wheelPrevented,
  wheelCount: posted.filter((m) => m.type === "design:wheel").length,
  pinchCount: posted.filter((m) => m.type === "design:pinch").length,
  hoverElementShown,
  hasBridgeApi: Boolean(win.__laneBridge && win.__lanePatchStyle && win.__laneSetTheme),
}));
"#;

        for (path, expect_pick_on_hover) in [
            ("/design-files/demo/pages/home.html", true),
            ("/design-race/demo/race-1/cand-1/pages/home.html", false),
        ] {
            let html = ureq::get(&format!("{}{path}", server.origin))
                .call()
                .unwrap()
                .body_mut()
                .read_to_string()
                .unwrap();
            let marker = "<script data-lane-bridge>";
            let start = html
                .find(marker)
                .unwrap_or_else(|| panic!("{path} missing injected bridge script"));
            let after = &html[start + marker.len()..];
            let end = after.find("</script>").unwrap();
            let script_body = &after[..end];

            let arg = serde_json::json!([path, script_body]).to_string();
            let mut child = std::process::Command::new("node")
                .args(["-e", harness])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .expect("node must run bridge behavioral check");
            if let Some(mut stdin) = child.stdin.take() {
                use std::io::Write;
                stdin.write_all(arg.as_bytes()).unwrap();
            }
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "bridge harness failed for {path}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let res: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(res["wheelPrevented"], true, "{path} should intercept zoom wheel");
            assert_eq!(res["wheelCount"], 1, "{path} must post design:wheel synchronously before rAF");
            assert_eq!(res["pinchCount"], 1, "{path} must post design:pinch synchronously before rAF");
            assert_eq!(res["hasBridgeApi"], true, "{path} must expose runtime bridge API");
            assert_eq!(
                res["hoverElementShown"], expect_pick_on_hover,
                "{path} default pick-on-hover mismatch"
            );
        }
    }

    #[test]
    fn early_pause_shim_suspends_pre_body_timers_and_strips_on_export() {
        let root = temp_dir("early-pause-shim");
        let pages = root.join("demo/pages");
        fs::create_dir_all(&pages).unwrap();
        let src_html = "<!doctype html><html><head><title>Anim</title></head><body><h1>Animated</h1><script>window.__ticks = 0; window.__rafs = 0; setInterval(() => { window.__ticks++; }, 10); const loop = () => { window.__rafs++; requestAnimationFrame(loop); }; requestAnimationFrame(loop);</script></body></html>";
        fs::write(pages.join("anim.html"), src_html).unwrap();
        fs::write(
            root.join("demo/manifest.json"),
            r#"{"name":"Demo","pages":[{"id":"main","title":"Main"}],"frames":[{"id":"anim","page":"main","title":"Anim","file":"pages/anim.html","device":"web","width":1440,"height":900,"x":0,"y":0}]}"#,
        )
        .unwrap();

        let server = start_loopback_server_for_test(root.clone(), root.join("cache")).unwrap();
        let html = ureq::get(&format!("{}/design-files/demo/pages/anim.html", server.origin))
            .call()
            .unwrap()
            .body_mut()
            .read_to_string()
            .unwrap();

        let early_marker = "<script data-lane-bridge=\"early\">";
        let early_start = html.find(early_marker).expect("missing early pause shim");
        let page_script_start = html
            .find("<script>window.__ticks")
            .expect("missing user page script");
        assert!(
            early_start < page_script_start,
            "early pause shim must execute BEFORE inline page scripts"
        );
        let early_after = &html[early_start + early_marker.len()..];
        let early_body = &early_after[..early_after.find("</script>").unwrap()];

        let harness = r#"
const earlyCode = process.argv[1];
const rafQueue = new Map();
let nextRaf = 1;
const intQueue = new Map();
let nextInt = 1;
globalThis.window = globalThis;
globalThis.requestAnimationFrame = (cb) => { const id = nextRaf++; rafQueue.set(id, cb); return id; };
globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
globalThis.setInterval = (fn) => { const id = nextInt++; intQueue.set(id, fn); return id; };
globalThis.clearInterval = (id) => { intQueue.delete(id); };
eval(earlyCode);
let ticks = 0, rafs = 0;
const iv = window.setInterval(() => { ticks++; }, 16);
const step = () => { rafs++; window.requestAnimationFrame(step); };
window.requestAnimationFrame(step);
const flush = () => {
  for (const fn of Array.from(intQueue.values())) fn();
  const r = Array.from(rafQueue.entries());
  rafQueue.clear();
  for (const [, cb] of r) cb(16);
};
flush();
const beforePause = { ticks, rafs, activeInts: intQueue.size, activeRafs: rafQueue.size };
window.__lanePauseTimers(true);
const pausedQueues = { activeInts: intQueue.size, activeRafs: rafQueue.size };
flush();
flush();
const duringPause = { ticks, rafs };
window.__lanePauseTimers(false);
flush();
const afterResume = { ticks, rafs };
window.clearInterval(iv);
const clearedInts = intQueue.size;
process.stdout.write(JSON.stringify({ beforePause, pausedQueues, duringPause, afterResume, clearedInts }));
"#;
        let out = std::process::Command::new("node")
            .args(["-e", harness, early_body])
            .output()
            .expect("node must run early pause shim test");
        assert!(
            out.status.success(),
            "early pause shim harness failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let res: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(res["beforePause"]["ticks"], 1);
        assert_eq!(res["beforePause"]["rafs"], 1);
        assert_eq!(res["pausedQueues"]["activeInts"], 0, "all intervals must be cleared while paused");
        assert_eq!(res["pausedQueues"]["activeRafs"], 0, "all pending rAFs must be cancelled while paused");
        assert_eq!(res["duringPause"]["ticks"], 1, "intervals must not tick while paused");
        assert_eq!(res["duringPause"]["rafs"], 1, "rAF loops must not tick while paused");
        assert_eq!(res["afterResume"]["ticks"], 2, "intervals must resume after unpause");
        assert_eq!(res["afterResume"]["rafs"], 2, "rAF loops must resume after unpause");
        assert_eq!(res["clearedInts"], 0, "clearInterval must remove synthetic interval");

        let exported =
            crate::html_export::build_single(&root.join("demo"), "pages/anim.html")
                .expect("standalone export must succeed");
        assert!(
            !exported.html.contains("data-lane-bridge"),
            "export must strip early pause shim"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn race_preview_resolves_inside_candidate_and_blocks_traversal() {
        let root = temp_dir("race-preview");
        let cand_pages = root.join("demo/_races/race-1/cand-1-opencode/pages");
        fs::create_dir_all(&cand_pages).unwrap();
        fs::write(cand_pages.join("home.html"), "<h1>Candidate</h1>").unwrap();
        fs::write(root.join("demo/manifest.json"), "{}").unwrap();

        let (cand_root, resolved) = resolve_race_preview_path(
            &root,
            "demo",
            "race-1",
            "cand-1-opencode",
            "pages/home.html",
        )
        .expect("valid race candidate HTML should resolve");
        assert!(resolved.starts_with(&cand_root));
        assert!(resolved.ends_with("pages/home.html"));

        assert!(resolve_race_preview_path(
            &root,
            "demo",
            "race-1",
            "cand-1-opencode",
            "../../../manifest.json",
        )
        .is_err());
        assert!(resolve_race_preview_path(
            &root,
            "demo",
            "../race-1",
            "cand-1-opencode",
            "pages/home.html",
        )
        .is_err());
        assert!(resolve_race_preview_path(
            &root,
            "demo",
            "race-1",
            "../other",
            "pages/home.html",
        )
        .is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn race_preview_falls_back_to_candidate_primary_html_when_new_frame_missing() {
        let root = temp_dir("race-preview-fallback");
        let cand_root = root.join("demo/_races/race-1/cand-1-custom");
        fs::create_dir_all(cand_root.join("pages")).unwrap();
        fs::write(cand_root.join("pages/ios-home.html"), "<h1>Candidate</h1>").unwrap();
        fs::write(
            cand_root.join("manifest.json"),
            r#"{"name":"Demo","pages":[{"id":"page-1","title":"Page 1"}],"frames":[{"id":"ios-home","page":"page-1","title":"Home","file":"pages/ios-home.html","device":"ios","width":393,"height":852,"x":0,"y":0}]}"#,
        )
        .unwrap();
        fs::write(root.join("demo/manifest.json"), "{}").unwrap();

        let (resolved_root, resolved) = resolve_race_preview_path(
            &root,
            "demo",
            "race-1",
            "cand-1-custom",
            "pages/iphone-18-pro.html",
        )
        .expect("missing newly-added HTML frame should fall back to candidate primary frame");
        assert!(resolved.starts_with(&resolved_root));
        assert!(resolved.ends_with("pages/ios-home.html"));

        assert!(resolve_race_preview_path(
            &root,
            "demo",
            "race-1",
            "cand-1-custom",
            "assets/does-not-exist.png",
        )
        .is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn injects_safe_area_css_vars_for_ios_frames_only() {
        let dir = temp_dir("safe-area-vars");
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Safe","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"ios-1","page":"p1","title":"iOS","file":"pages/ios.html","device":"ios","profile":"iphone-18-pro","width":402,"height":874,"x":0,"y":0,"round":1,"status":"draft"},{"id":"web-1","page":"p1","title":"Web","file":"pages/web.html","device":"web","profile":"web","width":1280,"height":832,"x":500,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(dir.join("pages/ios.html"), "<html><head></head><body>iOS</body></html>").unwrap();
        fs::write(dir.join("pages/web.html"), "<html><head></head><body>Web</body></html>").unwrap();

        let cache = FileCache::default();
        let ios_style = safe_area_style_for_frame(&cache, &dir, &dir.join("pages/ios.html"));
        assert!(ios_style
            .is_some_and(|s| s.contains("--safe-top: 54px") && s.contains("--safe-bottom: 20px")));
        let wrapped = inject_html_wrappers(
            "<html><head></head><body>iOS</body></html>",
            ios_style,
            None,
        );
        assert!(wrapped.contains("data-lane-safe-area"));
        assert!(wrapped.contains("--safe-top: 54px"));

        let web_style = safe_area_style_for_frame(&cache, &dir, &dir.join("pages/web.html"));
        assert!(web_style.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn served_frame_and_race_html_hide_scrollbars() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("demo");
        for dir in [&project, &project.join("_races/race-1/cand-1")] {
            fs::create_dir_all(dir.join("pages")).unwrap();
            fs::write(
                dir.join("pages/home.html"),
                "<html><head></head><body>Home</body></html>",
            )
            .unwrap();
        }
        let server = start_loopback_server_for_test(
            root.path().to_owned(),
            root.path().join("cache"),
        )
        .unwrap();
        for path in [
            "/design-files/demo/pages/home.html",
            "/design-race/demo/race-1/cand-1/pages/home.html",
        ] {
            let html = ureq::get(&format!("{}{path}", server.origin))
                .call()
                .unwrap()
                .body_mut()
                .read_to_string()
                .unwrap();
            let (head, _) = html.split_once("</head>").unwrap();
            assert!(head.contains("html, body, * { scrollbar-width: none !important; -ms-overflow-style: none !important; }"));
            assert!(head.contains("*::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }"));
        }
    }

    #[test]
    fn frame_revisions_only_change_for_html_and_shared_stylesheets() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        fs::create_dir_all(dir.join("_system")).unwrap();
        save_frame_html_in_dir(dir, "pages/home.html", "Home").unwrap();
        save_frame_html_in_dir(dir, "pages/other.html", "Other").unwrap();
        let before = project_file_revisions(dir).unwrap();
        fs::write(dir.join("manifest.json"), "{}").unwrap();
        fs::write(dir.join("_system/comments.json"), "[]").unwrap();
        assert_eq!(before, project_file_revisions(dir).unwrap());
        save_frame_html_in_dir(dir, "pages/home.html", "Home edited").unwrap();
        let edited = project_file_revisions(dir).unwrap();
        assert_ne!(before["pages/home.html"].split('_').next(), edited["pages/home.html"].split('_').next());
        assert_eq!(before["pages/other.html"], edited["pages/other.html"]);
        for css in ["tokens.css", "system.css"] {
            let before = project_file_revisions(dir).unwrap();
            fs::write(dir.join("_system").join(css), ":root {}").unwrap();
            let after = project_file_revisions(dir).unwrap();
            assert!(before.iter().all(|(key, revision)| {
                let (b_doc, b_style) = revision.split_once('_').unwrap();
                let (a_doc, a_style) = after[key].split_once('_').unwrap();
                b_doc == a_doc && b_style != a_style
            }));
        }
    }

    #[test]
    fn frame_revisions_include_manifest_frames_outside_top_level_pages() {
        let dir = tempfile::tempdir().unwrap();
        let paths = ["pages/nested/home.html", "screens/custom.html"];
        let frames = paths.iter().enumerate().map(|(id, file)| serde_json::json!({
            "id": format!("frame-{id}"), "page": "p1", "title": "Frame", "file": file,
            "device": "ios", "profile": "iphone-15", "width": 393, "height": 852, "x": 0, "y": 0
        })).collect::<Vec<_>>();
        fs::write(dir.path().join("manifest.json"), serde_json::json!({"name": "Example", "frames": frames}).to_string()).unwrap();
        for file in paths {
            save_frame_html_in_dir(dir.path(), file, "Original").unwrap();
        }
        let before = project_file_revisions(dir.path()).unwrap();
        for file in paths {
            assert_eq!(before.get(file), Some(&frame_revision_in_dir(dir.path(), file).unwrap()));
        }
        save_frame_html_in_dir(dir.path(), paths[0], "Edited HTML").unwrap();
        let after = project_file_revisions(dir.path()).unwrap();
        assert_ne!(before[paths[0]], after[paths[0]]);
        assert_eq!(before[paths[1]], after[paths[1]]);
    }

    #[test]
    fn standalone_export_leaves_frame_and_previous_export_intact_on_failure() {
        let root = tempfile::tempdir().unwrap();
        let project_dir = root.path().join("project");
        let frame_file = "pages/home.html";
        let source = "<!doctype html><h1>Home</h1>";
        save_frame_html_in_dir(&project_dir, frame_file, source).unwrap();
        let mut project: DesignProject = serde_json::from_value(serde_json::json!({
            "name": "Example", "frames": [{
                "id": "home", "page": "page-1", "title": "Home", "file": frame_file,
                "device": "ios", "profile": "iphone-15", "width": 393, "height": 852, "x": 0, "y": 0
            }]
        })).unwrap();
        let dest = root.path().join("export.html");
        let target = Some(dest.to_str().unwrap());
        export_html_in_dir(&project_dir, "example", &project, &project.frames, "home", target).unwrap();
        let exported = fs::read_to_string(&dest).unwrap();
        assert!(exported.contains("<h1>Home</h1>"));

        project.frames[0].file = "pages/missing.html".into();
        assert!(export_html_in_dir(&project_dir, "example", &project, &project.frames, "home", target).is_err());
        assert_eq!(fs::read_to_string(&dest).unwrap(), exported);
        assert_eq!(load_frame_html_in_dir(&project_dir, frame_file).unwrap(), source);
    }

    #[test]
    fn frame_revisions_track_component_dependencies_and_device_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        fs::create_dir_all(dir.join("_components")).unwrap();
        let nested = dir.join("_components/link.html");
        fs::write(dir.join("_components/nav.html"), "<include src='link' />").unwrap();
        fs::write(&nested, "<a>Home</a>").unwrap();
        let home = "pages/home.html";
        let other = "pages/other.html";
        save_frame_html_in_dir(dir, home, "<div data-component='nav'></div>").unwrap();
        save_frame_html_in_dir(dir, other, "<h1>Other</h1>").unwrap();
        let manifest = dir.join("manifest.json");
        let mut project = serde_json::json!({
            "name": "Example",
            "pages": [{"id": "p1", "title": "Page 1"}],
            "frames": [{
                "id": "home", "page": "p1", "title": "Home", "file": home,
                "device": "ios", "profile": "iphone-15", "width": 393, "height": 852,
                "x": 0, "y": 0
            }]
        });
        fs::write(&manifest, project.to_string()).unwrap();
        let before = project_file_revisions(dir).unwrap();

        project["frames"][0]["title"] = serde_json::json!("Renamed");
        project["frames"][0]["x"] = serde_json::json!(100);
        project["frames"][0]["y"] = serde_json::json!(200);
        fs::write(&manifest, project.to_string()).unwrap();
        assert_eq!(before, project_file_revisions(dir).unwrap());

        fs::write(&nested, "<a>Edited navigation</a>").unwrap();
        let after_include = project_file_revisions(dir).unwrap();
        assert_ne!(before[home], after_include[home]);
        assert_eq!(before[other], after_include[other]);
        assert_eq!(frame_revision_in_dir(dir, home).unwrap(), after_include[home]);

        project["frames"][0]["profile"] = serde_json::json!("ipad-pro-11");
        fs::write(&manifest, project.to_string()).unwrap();
        let after_profile = project_file_revisions(dir).unwrap();
        assert_ne!(after_include[home], after_profile[home]);
        assert_eq!(after_include[other], after_profile[other]);
        assert_eq!(frame_revision_in_dir(dir, home).unwrap(), after_profile[home]);
    }

    #[test]
    fn loopback_serves_immutable_thumbnails_and_rejects_traversal() {
        use base64::{engine::general_purpose::STANDARD, Engine};

        let dir = tempfile::tempdir().unwrap();
        let cache_dir = tempfile::tempdir().unwrap();
        let key = snapshots::save_base64_snapshot(
            cache_dir.path(),
            "Demo project",
            "home-v1-dark-320x180",
            snapshots::TEST_PNG,
        )
        .unwrap();

        let server = start_loopback_server_for_test(dir.path().into(), cache_dir.path().into())
            .unwrap();
        let base = format!("{}/design-thumbs/Demo%20project", server.origin);
        let mut response = ureq::get(&format!("{base}/{key}.png")).call().unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "image/png");
        assert_eq!(
            response.headers()["cache-control"],
            "private, max-age=31536000, immutable"
        );
        let expected = STANDARD.decode(snapshots::TEST_PNG).unwrap();
        assert_eq!(response.body_mut().read_to_vec().unwrap(), expected);
        for (path, status) in [
            ("missing.png", 404),
            ("%2e%2e%2fsecret.png", 400),
            ("extra/file.png", 400),
        ] {
            assert!(matches!(
                ureq::get(&format!("{base}/{path}")).call(),
                Err(ureq::Error::StatusCode(code)) if code == status
            ));
        }
        assert!(matches!(
            ureq::get(&format!("{}/design-thumbs/%2e%2e%2foutside/{key}.png", server.origin)).call(),
            Err(ureq::Error::StatusCode(400))
        ));
    }

    #[test]
    fn loopback_serves_versioned_theme_and_revalidates_stylesheet() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("demo");
        fs::create_dir_all(project.join("_system")).unwrap();
        let css = project.join("_system/tokens.css");
        fs::write(&css, "body { color: red; }").unwrap();
        save_frame_html_in_dir(
            &project,
            "pages/home.html",
            r#"<!DOCTYPE html><!-- fixture --><HTML lang="en" data-theme=light class='existing light'><HEAD><title>Home</title></HEAD><body>Home</body></HTML>"#,
        ).unwrap();
        let server = start_loopback_server_for_test(dir.path().into(), dir.path().join("cache"))
            .unwrap();
        let frame = format!("{}/design-files/demo/pages/home.html", server.origin);
        let mut dark = ureq::get(&format!("{frame}?theme=dark&v=123"))
            .call()
            .unwrap();
        assert_eq!(
            dark.headers()["cache-control"],
            "private, max-age=31536000, immutable"
        );
        let html = dark.body_mut().read_to_string().unwrap();
        assert!(html.starts_with(r#"<!DOCTYPE html><!-- fixture --><html data-theme="dark" lang="en" class="existing dark"><HEAD><meta name="color-scheme" content="dark" data-lane-theme>"#));
        assert!(html.contains("color-scheme: dark"));
        let mut light = ureq::get(&format!("{frame}?theme=light&rev=123&other=v=123"))
            .call()
            .unwrap();
        assert_eq!(light.headers()["cache-control"], "no-cache");
        assert!(light
            .body_mut()
            .read_to_string()
            .unwrap()
            .contains(r#"data-theme="light" lang="en" class="existing light""#));

        let css_url = format!("{}/design-files/demo/_system/tokens.css", server.origin);
        let mut initial = ureq::get(&css_url).call().unwrap();
        assert_eq!(initial.headers()["cache-control"], "no-cache");
        let etag = initial.headers()["etag"].to_str().unwrap().to_owned();
        assert!(initial.body_mut().read_to_string().unwrap().contains("red"));
        let unchanged = ureq::get(&css_url)
            .header("If-None-Match", &etag)
            .call()
            .unwrap();
        assert_eq!(unchanged.status(), 304);
        assert_eq!(unchanged.headers()["cache-control"], "no-cache");
        fs::write(&css, "body { color: blue; }").unwrap();
        let mut changed = ureq::get(&css_url)
            .header("If-None-Match", &etag)
            .call()
            .unwrap();
        assert!(changed
            .body_mut()
            .read_to_string()
            .unwrap()
            .contains("blue"));
    }

    #[test]
    fn inlines_system_stylesheets_for_single_roundtrip_paint() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("demo");
        fs::create_dir_all(project.join("_system")).unwrap();
        fs::write(project.join("_system/tokens.css"), ":root { --bg: #fafafa; }").unwrap();
        fs::write(project.join("_system/system.css"), ".card { border-radius: 12px; }").unwrap();
        let cache = FileCache::default();
        let html = r#"<head><link rel="stylesheet" href="../_system/tokens.css"><link rel="stylesheet" href="../_system/system.css"><link rel="stylesheet" href="https://example.com/ext.css"></head>"#;
        let out = inline_system_stylesheets(html, &cache, &project);
        assert!(out.contains(r#"<style data-lane-inlined-href="../_system/tokens.css">:root { --bg: #fafafa; }</style>"#));
        assert!(out.contains(r#"<style data-lane-inlined-href="../_system/system.css">.card { border-radius: 12px; }</style>"#));
        assert!(out.contains(r#"<link rel="stylesheet" href="https://example.com/ext.css">"#));
    }

    #[test]
    fn runtime_discovery_writes_file_serves_healthz_and_cleans_up_on_drop() {
        const MARKER: &str = "LANE_TEST_RUNTIME_DISCOVERY";
        if std::env::var_os(MARKER).is_some() {
            let root = tempfile::tempdir().unwrap();
            let runtime_file = crate::paths::runtime_file();
            assert!(!runtime_file.exists());

            let server = start_loopback_server(root.path().to_owned()).unwrap();
            assert!(runtime_file.is_file(), "expected runtime file at {}", runtime_file.display());

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&runtime_file).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "expected 0600 permissions on runtime discovery file");
            }

            let raw = fs::read_to_string(&runtime_file).unwrap();
            let data: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(data["app"], "lane");
            assert_eq!(data["pid"], std::process::id());
            assert_eq!(data["host"], "127.0.0.1");
            assert_eq!(data["port"], server.port);
            assert_eq!(data["origin"], server.origin);
            assert_eq!(data["mcpUrl"], format!("{}/mcp", server.origin));
            assert!(
                data["updatedAt"].as_str().is_some_and(|s| !s.is_empty()),
                "expected non-empty updatedAt string: {data}"
            );

            let health: serde_json::Value = ureq::get(&format!("{}/healthz", server.origin))
                .call()
                .unwrap()
                .body_mut()
                .read_json()
                .unwrap();
            assert_eq!(health["ok"], true);
            assert_eq!(health["app"], "lane");
            assert_eq!(health["pid"], std::process::id());
            assert_eq!(health["port"], server.port);

            drop(server);
            assert!(
                !runtime_file.exists(),
                "expected Drop to remove runtime discovery file when PID matches"
            );
            return;
        }

        let runtime_dir = tempfile::tempdir().unwrap();
        let nested_runtime_dir = runtime_dir.path().join("nested/runtime");
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "frame_server::tests::runtime_discovery_writes_file_serves_healthz_and_cleans_up_on_drop",
            ])
            .env(MARKER, "1")
            .env("LANE_RUNTIME_DIR", &nested_runtime_dir)
            .env_remove("LANE_PORT")
            .output()
            .unwrap();
        assert!(
            child.status.success(),
            "stdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
    }

    #[test]
    fn lane_port_env_binds_preferred_port_and_falls_back_when_occupied() {
        const MARKER: &str = "LANE_TEST_PORT_ENV";
        if let Ok(mode) = std::env::var(MARKER) {
            let root = tempfile::tempdir().unwrap();
            let runtime_file = crate::paths::runtime_file();
            let expected_port: u16 = std::env::var("LANE_PORT")
                .unwrap()
                .parse()
                .unwrap();

            if mode == "preferred" {
                let server = start_loopback_server(root.path().to_owned()).unwrap();
                assert_eq!(server.port, expected_port);
                assert_eq!(server.origin, format!("http://127.0.0.1:{expected_port}"));
                let data: serde_json::Value =
                    serde_json::from_str(&fs::read_to_string(&runtime_file).unwrap()).unwrap();
                assert_eq!(data["port"], expected_port);
                assert_eq!(data["mcpUrl"], format!("http://127.0.0.1:{expected_port}/mcp"));
                let health: serde_json::Value = ureq::get(&format!("{}/healthz", server.origin))
                    .call()
                    .unwrap()
                    .body_mut()
                    .read_json()
                    .unwrap();
                assert_eq!(health["port"], expected_port);
            } else if mode == "occupied" {
                let server = start_loopback_server(root.path().to_owned()).unwrap();
                assert_ne!(server.port, expected_port);
                assert!(server.port > 0);
                let data: serde_json::Value =
                    serde_json::from_str(&fs::read_to_string(&runtime_file).unwrap()).unwrap();
                assert_eq!(data["port"], server.port);
            } else {
                panic!("unexpected mode: {mode}");
            }
            return;
        }

        // First find an ephemeral free port, release it, and bind it via LANE_PORT.
        let free_port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let runtime_dir = tempfile::tempdir().unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "frame_server::tests::lane_port_env_binds_preferred_port_and_falls_back_when_occupied",
            ])
            .env(MARKER, "preferred")
            .env("LANE_RUNTIME_DIR", runtime_dir.path())
            .env("LANE_PORT", free_port.to_string())
            .output()
            .unwrap();
        assert!(
            child.status.success(),
            "preferred port failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );

        // Next keep a listener bound on a port and confirm graceful fallback to 127.0.0.1:0.
        let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let occupied_port = blocker.local_addr().unwrap().port();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "frame_server::tests::lane_port_env_binds_preferred_port_and_falls_back_when_occupied",
            ])
            .env(MARKER, "occupied")
            .env("LANE_RUNTIME_DIR", runtime_dir.path())
            .env("LANE_PORT", occupied_port.to_string())
            .output()
            .unwrap();
        drop(blocker);
        assert!(
            child.status.success(),
            "occupied fallback failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
    }

    #[test]
    fn drop_cleans_up_runtime_file_only_when_pid_matches() {
        let dir = tempfile::tempdir().unwrap();
        let runtime_file = dir.path().join("runtime/lane.json");

        // Case 1: Another process overwrites the runtime file with a different PID.
        let server = start_loopback_server_with_options(
            dir.path().to_owned(),
            dir.path().join("cache"),
            None,
            Some(runtime_file.clone()),
            None,
        )
        .unwrap();
        let foreign_pid = std::process::id().wrapping_add(10_000).max(1);
        let foreign_record = json!({
            "app": "lane",
            "pid": foreign_pid,
            "host": "127.0.0.1",
            "port": 49999,
            "origin": "http://127.0.0.1:49999",
            "mcpUrl": "http://127.0.0.1:49999/mcp",
            "updatedAt": "2026-12-04T00:00:00.000Z"
        })
        .to_string();
        fs::write(&runtime_file, &foreign_record).unwrap();
        drop(server);
        assert_eq!(
            fs::read_to_string(&runtime_file).unwrap(),
            foreign_record,
            "Drop must not remove runtime file owned by another PID"
        );

        // Case 2: In-process restart starts a second server before dropping the first.
        let first = start_loopback_server_with_options(
            dir.path().to_owned(),
            dir.path().join("cache"),
            None,
            Some(runtime_file.clone()),
            None,
        )
        .unwrap();
        let second = start_loopback_server_with_options(
            dir.path().to_owned(),
            dir.path().join("cache"),
            None,
            Some(runtime_file.clone()),
            None,
        )
        .unwrap();
        assert_ne!(first.port, second.port);
        drop(first);
        let after_first: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&runtime_file).unwrap()).unwrap();
        assert_eq!(
            after_first["port"], second.port,
            "Dropping replaced server must not clobber newer server's runtime file"
        );
        drop(second);
        assert!(
            !runtime_file.exists(),
            "Dropping active owning server should clean up runtime file"
        );
    }

    #[test]
    fn healthz_enforces_loopback_host_origin_and_method() {
        use std::io::Write;
        use std::net::TcpStream;

        let dir = tempfile::tempdir().unwrap();
        let server =
            start_loopback_server_for_test(dir.path().to_owned(), dir.path().join("cache"))
                .unwrap();

        let mut ok_resp = ureq::get(&format!("{}/healthz", server.origin))
            .call()
            .unwrap();
        assert_eq!(ok_resp.status().as_u16(), 200);
        assert_eq!(ok_resp.headers()["content-type"], "application/json");
        assert_eq!(ok_resp.headers()["cache-control"], "no-store");
        let payload: serde_json::Value = ok_resp.body_mut().read_json().unwrap();
        assert_eq!(
            payload,
            json!({
                "ok": true,
                "app": "lane",
                "pid": std::process::id(),
                "port": server.port,
            })
        );

        let localhost_ok = ureq::get(&format!("http://localhost:{}/healthz", server.port))
            .call()
            .unwrap();
        assert_eq!(localhost_ok.status().as_u16(), 200);

        assert!(matches!(
            ureq::get(&format!("{}/healthz", server.origin))
                .header("Origin", "https://evil.example")
                .call(),
            Err(ureq::Error::StatusCode(403))
        ));

        let mut stream = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        write!(
            stream,
            "GET /healthz HTTP/1.1\r\nHost: evil.example:{}\r\nConnection: close\r\n\r\n",
            server.port
        )
        .unwrap();
        let mut raw_response = String::new();
        stream.read_to_string(&mut raw_response).unwrap();
        assert!(
            raw_response.starts_with("HTTP/1.1 403"),
            "expected 403 for non-loopback Host, got: {raw_response}"
        );

        assert!(matches!(
            ureq::post(&format!("{}/healthz", server.origin)).send_empty(),
            Err(ureq::Error::StatusCode(405))
        ));
    }

    #[test]
    fn plugin_asset_route_serves_valid_images_and_rejects_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let plugin_root = dir.path().join("plugin-assets");
        let img_dir = plugin_root.join("assets/ios/linear");
        fs::create_dir_all(&img_dir).unwrap();
        let png_bytes = b"\x89PNG\r\n\x1a\nfake-plugin-png";
        fs::write(img_dir.join("inbox.png"), png_bytes).unwrap();
        fs::write(img_dir.join("notes.txt"), b"secret text").unwrap();

        let outside = dir.path().join("outside.png");
        fs::write(&outside, b"outside-image").unwrap();
        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(&outside, img_dir.join("escape.png"));
        }

        let server = start_loopback_server_for_plugin_asset_test(
            dir.path().join("projects"),
            dir.path().join("cache"),
            plugin_root.clone(),
        )
        .unwrap();

        let valid_url = build_plugin_asset_url(&server.origin, "assets/ios/linear/inbox.png");
        let mut ok_resp = ureq::get(&valid_url).call().unwrap();
        assert_eq!(ok_resp.status().as_u16(), 200);
        assert_eq!(ok_resp.headers()["content-type"], "image/png");
        assert!(ok_resp.headers()["cache-control"]
            .to_str()
            .unwrap()
            .contains("max-age="));
        let body = ok_resp.body_mut().read_to_vec().unwrap();
        assert_eq!(body, png_bytes);

        // Reject ../ traversal with 403
        assert!(matches!(
            ureq::get(&format!(
                "{}/_plugin/asset?path=..%2Foutside.png",
                server.origin
            ))
            .call(),
            Err(ureq::Error::StatusCode(403))
        ));

        // Reject leading / absolute path with 403
        assert!(matches!(
            ureq::get(&format!(
                "{}/_plugin/asset?path=%2Fetc%2Fpasswd.png",
                server.origin
            ))
            .call(),
            Err(ureq::Error::StatusCode(403))
        ));

        // Reject symlink escaping plugin asset root with 403
        #[cfg(unix)]
        assert!(matches!(
            ureq::get(&build_plugin_asset_url(
                &server.origin,
                "assets/ios/linear/escape.png"
            ))
            .call(),
            Err(ureq::Error::StatusCode(403))
        ));

        // Reject unsupported file extensions with 400
        assert!(matches!(
            ureq::get(&build_plugin_asset_url(
                &server.origin,
                "assets/ios/linear/notes.txt"
            ))
            .call(),
            Err(ureq::Error::StatusCode(400))
        ));

        // Missing file returns 404
        assert!(matches!(
            ureq::get(&build_plugin_asset_url(
                &server.origin,
                "assets/ios/linear/missing.png"
            ))
            .call(),
            Err(ureq::Error::StatusCode(404))
        ));
    }

    #[test]
    fn plugin_asset_roots_combine_env_vars_without_default_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();

        let plugin_env = std::env::join_paths(["~/EnvPluginA", "~/EnvPluginB"])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let allowed_env = std::env::join_paths(["~/AllowedA", "~/EnvPluginA"])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let roots = resolve_plugin_asset_roots_with(
            Some(&plugin_env),
            Some(&allowed_env),
            &home,
        );
        assert_eq!(
            roots,
            vec![
                home.join("EnvPluginA"),
                home.join("EnvPluginB"),
                home.join("AllowedA"),
            ]
        );

        assert!(resolve_plugin_asset_roots_with(None, None, &home).is_empty());
    }

    #[test]
    fn path_to_file_url_encodes_unix_and_windows_paths() {
        assert_eq!(
            path_to_file_url(Path::new("/tmp/my frame/screen 1.html")),
            "file:///tmp/my%20frame/screen%201.html"
        );
        assert_eq!(
            path_to_file_url(Path::new(r"C:\Lane Test\Project One\frame.html")),
            "file:///C:/Lane%20Test/Project%20One/frame.html"
        );
        assert_eq!(
            path_to_file_url(Path::new(r"\\?\C:\LaneTest\Project\frame.html")),
            "file:///C:/LaneTest/Project/frame.html"
        );
    }

    #[test]
    fn phosphor_root_resolves_from_lane_root_bundle_and_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();

        let cwd_root = dir.path().join("cwd");
        fs::create_dir_all(cwd_root.join("assets/phosphor/regular")).unwrap();
        assert_eq!(
            resolve_phosphor_assets_root(None, None, &home, None, Some(&cwd_root)),
            Some(cwd_root.join("assets/phosphor"))
        );

        let bundle_exe = dir.path().join("App.app/Contents/MacOS/Lane");
        let bundle_phosphor = dir.path().join("App.app/Contents/Resources/assets/phosphor");
        fs::create_dir_all(bundle_phosphor.join("regular")).unwrap();
        assert_eq!(
            resolve_phosphor_assets_root(None, None, &home, Some(&bundle_exe), Some(&cwd_root)),
            Some(bundle_phosphor)
        );

        let env_root = dir.path().join("custom-root");
        fs::create_dir_all(env_root.join("assets/phosphor/regular")).unwrap();
        assert_eq!(
            resolve_phosphor_assets_root(
                None,
                env_root.to_str(),
                &home,
                Some(&bundle_exe),
                Some(&cwd_root),
            ),
            Some(env_root.join("assets/phosphor"))
        );
    }

    #[test]
    fn phosphor_icon_route_and_inline_export_work_offline() {
        let Some(_) = phosphor_assets_root() else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let server = start_loopback_server_for_plugin_asset_test(
            dir.path().join("projects"),
            dir.path().join("cache"),
            dir.path().join("plugin-assets"),
        )
        .unwrap();

        let mut resp = ureq::get(&format!("{}/__lane/phosphor/regular/coffee.svg", server.origin))
            .call()
            .expect("expected 200 for official Phosphor coffee icon");
        assert_eq!(resp.status().as_u16(), 200);
        assert!(resp.headers()["content-type"]
            .to_str()
            .unwrap()
            .contains("image/svg+xml"));
        let body = resp.body_mut().read_to_string().unwrap();
        assert!(body.contains("<svg") && body.contains("viewBox=\"0 0 256 256\""));

        let fill_resp = ureq::get(&format!("{}/__lane/phosphor/fill/bookmark-simple.svg", server.origin))
            .call()
            .expect("expected 200 for Phosphor fill weight");
        assert_eq!(fill_resp.status().as_u16(), 200);

        assert!(matches!(
            ureq::get(&format!("{}/__lane/phosphor/regular/nonexistent-icon-xyz.svg", server.origin)).call(),
            Err(ureq::Error::StatusCode(404))
        ));

        let html = r#"<button><lane-icon name="coffee" weight="bold" size="20"></lane-icon></button>"#;
        let inlined = inline_lane_icons(html);
        assert!(!inlined.contains("<lane-icon"), "{inlined}");
        assert!(inlined.contains("width=\"20\" height=\"20\""), "{inlined}");
        assert!(inlined.contains("<svg "), "{inlined}");
    }

    #[test]
    fn loopback_serves_jpeg_png_and_tiled_thumbnails() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use image::codecs::jpeg::JpegEncoder;
        use image::ImageEncoder;

        let dir = tempfile::tempdir().unwrap();
        let cache_dir = tempfile::tempdir().unwrap();

        let img = image::RgbImage::from_fn(720, 360, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, 64])
        });
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 82)
            .write_image(
                img.as_raw(),
                img.width(),
                img.height(),
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        let png = STANDARD.decode(snapshots::TEST_PNG).unwrap();

        let tiled_key = "wk-hero-v1-light-720x2000";
        snapshots::save_canvas_capture_tiled(
            cache_dir.path(),
            "Demo",
            tiled_key,
            &jpeg,
            &[(0, png.clone())],
        )
        .unwrap();
        let png_only_key = "png-only-v1-dark-320x180";
        snapshots::save_base64_snapshot(cache_dir.path(), "Demo", png_only_key, snapshots::TEST_PNG)
            .unwrap();

        let server =
            start_loopback_server_for_test(dir.path().into(), cache_dir.path().into()).unwrap();
        let base = format!("{}/design-thumbs/Demo", server.origin);

        // Requesting .png when .jpg exists serves JPEG transparently with immutable caching.
        let mut png_req = ureq::get(&format!("{base}/{tiled_key}.png")).call().unwrap();
        assert_eq!(png_req.status(), 200);
        assert_eq!(png_req.headers()["content-type"], "image/jpeg");
        assert_eq!(
            png_req.headers()["cache-control"],
            "private, max-age=31536000, immutable"
        );
        assert_eq!(png_req.body_mut().read_to_vec().unwrap(), jpeg);

        // Requesting .jpg directly serves overview JPEG.
        let mut jpg_req = ureq::get(&format!("{base}/{tiled_key}.jpg")).call().unwrap();
        assert_eq!(jpg_req.status(), 200);
        assert_eq!(jpg_req.headers()["content-type"], "image/jpeg");
        assert_eq!(jpg_req.body_mut().read_to_vec().unwrap(), jpeg);

        // Requesting Retina vertical tile serves PNG with immutable caching.
        let mut tile_req = ureq::get(&format!("{base}/{tiled_key}-r0.png")).call().unwrap();
        assert_eq!(tile_req.status(), 200);
        assert_eq!(tile_req.headers()["content-type"], "image/png");
        assert_eq!(tile_req.body_mut().read_to_vec().unwrap(), png);

        // Requesting PNG-only thumbnail serves PNG.
        let mut png_only = ureq::get(&format!("{base}/{png_only_key}.png")).call().unwrap();
        assert_eq!(png_only.status(), 200);
        assert_eq!(png_only.headers()["content-type"], "image/png");
        assert_eq!(png_only.body_mut().read_to_vec().unwrap(), png);

        // Unsupported extensions and empty keys are rejected with 400.
        assert!(matches!(
            ureq::get(&format!("{base}/{png_only_key}.webp")).call(),
            Err(ureq::Error::StatusCode(400))
        ));
        assert!(matches!(
            ureq::get(&format!("{base}/.png")).call(),
            Err(ureq::Error::StatusCode(400))
        ));
    }

    #[test]
    fn project_file_revisions_caches_component_deps_without_rereading_unchanged_html() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        fs::create_dir_all(dir.join("_components")).unwrap();
        fs::write(dir.join("_components/header.html"), "<header>v1</header>").unwrap();
        save_frame_html_in_dir(dir, "pages/home.html", "<div data-component=\"header\"></div>")
            .unwrap();
        save_frame_html_in_dir(dir, "pages/about.html", "<h1>About</h1>").unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"CacheTest","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"home","page":"p1","title":"Home","file":"pages/home.html","device":"web","width":1280,"height":800,"x":0,"y":0},{"id":"about","page":"p1","title":"About","file":"pages/about.html","device":"web","width":1280,"height":800,"x":1400,"y":0}]}"#,
        )
        .unwrap();

        let home_path = dir.join("pages/home.html");
        let about_path = dir.join("pages/about.html");
        let header_canon = fs::canonicalize(dir.join("_components/header.html")).unwrap();

        let first = project_file_revisions(dir).unwrap();
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&home_path), 1);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&about_path), 1);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&header_canon), 1);

        // Repeat poll with unchanged files must produce identical revisions with zero extra reads.
        let second = project_file_revisions(dir).unwrap();
        assert_eq!(first, second);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&home_path), 1);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&about_path), 1);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&header_canon), 1);

        // Editing one page re-reads and changes only that page's revision.
        save_frame_html_in_dir(dir, "pages/about.html", "<h1>About updated</h1>").unwrap();
        let after_about = project_file_revisions(dir).unwrap();
        assert_eq!(after_about["pages/home.html"], first["pages/home.html"]);
        assert_ne!(after_about["pages/about.html"], first["pages/about.html"]);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&home_path), 1);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&about_path), 2);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&header_canon), 1);

        // Editing the shared component invalidates only pages referencing it without re-reading home.html.
        fs::write(
            dir.join("_components/header.html"),
            "<header>v2 longer content</header>",
        )
        .unwrap();
        let after_header = project_file_revisions(dir).unwrap();
        assert_ne!(after_header["pages/home.html"], after_about["pages/home.html"]);
        assert_eq!(after_header["pages/about.html"], after_about["pages/about.html"]);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&home_path), 1);
        assert_eq!(COMPONENT_REFS_CACHE.read_count_for(&header_canon), 2);
    }

    #[test]
    fn safe_area_meta_cache_reuses_parsed_manifest_and_lo_thumb_falls_back_gracefully() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use image::codecs::jpeg::JpegEncoder;
        use image::ImageEncoder;

        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("demo");
        fs::create_dir_all(proj.join("pages")).unwrap();
        let manifest_path = proj.join("manifest.json");
        fs::write(
            &manifest_path,
            r#"{"name":"Demo","frames":[{"id":"a","file":"pages/a.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0}]}"#,
        )
        .unwrap();
        fs::write(proj.join("pages/a.html"), "<html><head></head><body>A</body></html>").unwrap();

        let cache = FileCache::default();
        for _ in 0..10 {
            let style = safe_area_style_for_frame(&cache, &proj, &proj.join("pages/a.html"));
            assert!(style.is_some_and(|s| s.contains("--safe-top: 54px")));
        }
        let parses_after_ten = FRAME_META_CACHE.read().unwrap()[&manifest_path].parses;
        assert_eq!(parses_after_ten, 1);

        // Editing manifest invalidates and refreshes cached safe-area profile.
        fs::write(
            &manifest_path,
            r#"{"name":"Demo","frames":[{"id":"a","file":"pages/a.html","device":"ios","profile":"ipad-pro-13","width":1024,"height":1366,"x":0,"y":0}]}"#,
        )
        .unwrap();
        let updated = safe_area_style_for_frame(&cache, &proj, &proj.join("pages/a.html"));
        assert!(updated.is_some_and(|s| s.contains("--safe-top: 24px")));
        assert_eq!(FRAME_META_CACHE.read().unwrap()[&manifest_path].parses, 2);

        // Verify -lo.jpg fallback: -m4.jpg -> .jpg -> .png -> 404.
        let cache_root = dir.path().join("cache");
        let img = image::RgbImage::from_fn(64, 64, |x, y| image::Rgb([x as u8, y as u8, 128]));
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 82)
            .write_image(img.as_raw(), 64, 64, image::ExtendedColorType::Rgb8)
            .unwrap();
        let png = STANDARD.decode(snapshots::TEST_PNG).unwrap();

        let mip_key = "wk-race-r1-c1-dark-64x64";
        snapshots::save_canvas_capture_tiled(&cache_root, "demo", mip_key, &jpeg, &[]).unwrap();
        let png_only_key = "wk-race-r1-c2-dark-1x1";
        snapshots::save_snapshot(&cache_root, "demo", png_only_key, &png).unwrap();

        let server = start_loopback_server_for_test(dir.path().to_owned(), cache_root).unwrap();
        let base = format!("{}/design-thumbs/demo", server.origin);

        let mut lo_mip = ureq::get(&format!("{base}/{mip_key}-lo.jpg")).call().unwrap();
        assert_eq!(lo_mip.status(), 200);
        assert_eq!(lo_mip.headers()["content-type"], "image/jpeg");
        let mip_bytes = lo_mip.body_mut().read_to_vec().unwrap();
        let decoded_mip = image::load_from_memory(&mip_bytes).unwrap();
        assert_eq!((decoded_mip.width(), decoded_mip.height()), (16, 16));

        let mut lo_png = ureq::get(&format!("{base}/{png_only_key}-lo.jpg")).call().unwrap();
        assert_eq!(lo_png.status(), 200);
        assert_eq!(lo_png.headers()["content-type"], "image/png");
        assert_eq!(lo_png.body_mut().read_to_vec().unwrap(), png);

        assert!(matches!(
            ureq::get(&format!("{base}/missing-race-lo.jpg")).call(),
            Err(ureq::Error::StatusCode(404))
        ));
    }

    #[test]
    fn sanitize_saved_frame_html_strips_ephemeral_injections_and_deduplicates_color_scheme() {
        let author = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"color-scheme\" content=\"light\"><title>Demo</title></head><body><h1>Hi</h1></body></html>\n";
        let mut dirty = inject_html_wrappers(author, Some("<style data-lane-safe-area>:root{--safe-top:54px;}</style>"), Some("light"));
        // Simulate legacy duplicate tags leaked from older serialized DOM saves.
        dirty = dirty.replace(
            "<head>",
            "<head><meta name=\"color-scheme\" content=\"light\"><meta name=\"color-scheme\" content=\"light\">",
        );
        dirty = dirty.replace(
            "</head>",
            "<style data-lane-theme>body{}</style><style data-lane-scrollbars>body{}</style></head>",
        );

        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("pages")).unwrap();
        save_frame_html_in_dir(dir.path(), "pages/demo.html", &dirty).unwrap();
        let saved = fs::read_to_string(dir.path().join("pages/demo.html")).unwrap();
        assert!(!saved.contains("data-lane-scrollbars"), "{saved}");
        assert!(!saved.contains("data-lane-theme"), "{saved}");
        assert!(!saved.contains("data-lane-theme"), "{saved}");
        assert!(!saved.contains("data-lane-safe-area"), "{saved}");
        assert!(!saved.contains("data-lane-bridge"), "{saved}");
        assert_eq!(saved.matches(r#"name="color-scheme""#).count(), 1, "{saved}");
        assert!(saved.contains("<h1>Hi</h1>"), "{saved}");
    }
}
