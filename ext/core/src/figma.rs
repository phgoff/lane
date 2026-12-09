use crate::checkpoints::{read_manifest_only, replace_files, text_change, FileChanges};
use crate::dtcg;
use crate::schema::{DesignDevice, DesignFrame, DesignProject, FrameStatus};
use crate::studio;
use nsh_core::prelude::*;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;
use std::time::Duration;

const FIGMA_API_BASE: &str = "https://api.figma.com/v1";
const FIGMA_HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FIGMA_JSON_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FIGMA_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_FIGMA_IMAGES: usize = 32;
pub(crate) const FRAME_GAP_PX: i32 = 64;

const MISSING_TOKEN_MSG: &str = "Add a Figma Personal Access Token in Import or Settings, or paste Figma SVG/JSON for offline import.";

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct FigmaFrameOption {
    pub node_id: String,
    pub name: String,
    pub page_name: String,
    pub width: i32,
    pub height: i32,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct FigmaPreviewResult {
    pub file_key: String,
    pub file_name: String,
    pub requested_node_id: Option<String>,
    pub frames: Vec<FigmaFrameOption>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct ImportedFrameSummary {
    pub id: String,
    pub title: String,
    pub file: String,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct DesignImportResult {
    pub frames: Vec<ImportedFrameSummary>,
    pub tokens_updated: bool,
    pub token_count: u32,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedFigmaUrl {
    pub file_key: String,
    pub node_id: Option<String>,
}

/// Network-fetched Figma payload ready to compile and apply to a project directory.
pub struct FigmaFetchedPayload {
    pub document_json: Value,
    pub images: BTreeMap<String, (String, Vec<u8>)>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default)]
struct BBox {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LayoutMode {
    None,
    Horizontal,
    Vertical,
}

#[derive(Debug, Clone, Copy)]
struct ParentCtx {
    layout: LayoutMode,
    bbox: BBox,
}

struct ExtractedFrame<'a> {
    node_id: String,
    name: String,
    page_name: String,
    kind: String,
    width: i32,
    height: i32,
    node: &'a Value,
}

#[derive(Default)]
struct ColorEvidence {
    bg_counts: HashMap<String, usize>,
    surface_counts: HashMap<String, usize>,
    text_counts: HashMap<String, usize>,
    accent_counts: HashMap<String, usize>,
    border_counts: HashMap<String, usize>,
}

struct HtmlCompiler<'a> {
    css_rules: Vec<String>,
    counter: usize,
    image_map: &'a BTreeMap<String, String>,
    warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Shared canvas placement & sanitization helpers (reused by import_ops.rs)
// ---------------------------------------------------------------------------

pub(crate) fn classify_device(width: i32, height: i32) -> (DesignDevice, &'static str) {
    if (320..=450).contains(&width) && height >= 600 {
        (DesignDevice::Ios, "iphone-15")
    } else if width >= 1100 && height <= 900 {
        (DesignDevice::Desktop, "mac-window")
    } else {
        (DesignDevice::Web, "web")
    }
}

pub(crate) fn sanitize_slug(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn resolve_target_page(project: &DesignProject, page_id: &str) -> String {
    let trimmed = page_id.trim();
    if !trimmed.is_empty() && project.pages.iter().any(|p| p.id == trimmed) {
        return trimmed.to_string();
    }
    project
        .pages
        .first()
        .map(|p| p.id.clone())
        .unwrap_or_else(|| "page-1".to_string())
}

pub(crate) fn next_canvas_origin(project: &DesignProject, page_id: &str) -> (i32, i32) {
    let page_frames: Vec<&DesignFrame> = project
        .frames
        .iter()
        .filter(|frame| frame.page == page_id)
        .collect();
    if page_frames.is_empty() {
        return (0, 0);
    }
    let mut max_right = i32::MIN;
    let mut row_y = 0;
    for frame in page_frames {
        let right = frame.x.saturating_add(frame.width.max(0));
        if right > max_right {
            max_right = right;
            row_y = frame.y;
        }
    }
    (max_right.saturating_add(FRAME_GAP_PX), row_y)
}

pub(crate) fn unique_frame_id_and_file(
    base_id: &str,
    used_ids: &mut HashSet<String>,
    used_files: &mut HashSet<String>,
) -> (String, String) {
    let base = sanitize_slug(base_id, "imported-frame");
    let mut candidate = base.clone();
    let mut suffix = 2u32;
    loop {
        let file = format!("pages/{candidate}.html");
        if !used_ids.contains(&candidate) && !used_files.contains(&file) {
            used_ids.insert(candidate.clone());
            used_files.insert(file.clone());
            return (candidate, file);
        }
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
}

pub(crate) struct ImportedFrameSpec {
    pub id: String,
    pub page: String,
    pub title: String,
    pub file: String,
    pub width: i32,
    pub height: i32,
    pub x: i32,
    pub y: i32,
    pub note: Option<String>,
}

pub(crate) fn make_imported_frame(spec: ImportedFrameSpec) -> DesignFrame {
    let w = spec.width.clamp(64, 4096);
    let h = spec.height.clamp(64, 4096);
    let (device, profile) = classify_device(w, h);
    DesignFrame {
        id: spec.id,
        page: spec.page,
        title: spec.title,
        file: spec.file,
        device,
        profile: profile.to_string(),
        width: w,
        height: h,
        x: spec.x,
        y: spec.y,
        round: 1,
        variant: None,
        flow: None,
        order: None,
        references: Vec::new(),
        adopted: Vec::new(),
        notes: spec.note,
        status: FrameStatus::Draft,
        hidden: None,
        locked: None,
        background: None,
        border_radius: None,
    }
}

pub(crate) fn sha256_hex12(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(12);
    for &b in &digest[..6] {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn escape_html_text(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// ---------------------------------------------------------------------------
// URL parsing & token resolution
// ---------------------------------------------------------------------------

fn is_valid_file_key(key: &str) -> bool {
    key.len() >= 4
        && key.len() <= 128
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn normalize_node_id(raw: &str) -> Option<String> {
    let decoded = percent_decode_str(raw.trim()).decode_utf8().ok()?;
    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replace('-', ":");
    let valid = normalized
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b';' | b'_'));
    valid.then_some(normalized)
}

fn extract_node_id_from_query(query: &str) -> Option<String> {
    for pair in query.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        if k.eq_ignore_ascii_case("node-id") || k.eq_ignore_ascii_case("node_id") {
            if let Some(id) = normalize_node_id(v) {
                return Some(id);
            }
        }
    }
    None
}

fn parse_figma_http_url(input: &str) -> Result<ParsedFigmaUrl, String> {
    let normalized = if input.starts_with("http://") || input.starts_with("https://") {
        input.to_string()
    } else {
        format!("https://{input}")
    };
    let after_scheme = normalized
        .split_once("://")
        .map(|(_, rest)| rest)
        .ok_or_else(|| "Invalid Figma URL.".to_string())?;
    let (without_hash, _) = after_scheme.split_once('#').unwrap_or((after_scheme, ""));
    let (host_and_path, query) = without_hash.split_once('?').unwrap_or((without_hash, ""));
    let (host_raw, path_raw) = host_and_path
        .split_once('/')
        .ok_or_else(|| "Figma URL is missing a file path (expected /design/<key>/...).".to_string())?;
    let host = host_raw.split(':').next().unwrap_or_default().to_ascii_lowercase();
    if host != "figma.com" && !host.ends_with(".figma.com") {
        return Err(format!(
            "Unsupported host `{host}`. Paste a figma.com URL or a Figma file key."
        ));
    }

    let segments: Vec<&str> = path_raw.split('/').filter(|s| !s.is_empty()).collect();
    let kind_idx = segments
        .iter()
        .position(|seg| matches!(*seg, "design" | "file" | "proto" | "board"))
        .ok_or_else(|| {
            "Invalid Figma URL path. Expected /design/, /file/, /proto/, or /board/.".to_string()
        })?;
    let mut key = segments
        .get(kind_idx + 1)
        .copied()
        .ok_or_else(|| "Figma URL is missing its file key.".to_string())?;
    if segments.get(kind_idx + 2).copied() == Some("branch") {
        if let Some(branch_key) = segments.get(kind_idx + 3).copied() {
            key = branch_key;
        }
    }
    if !is_valid_file_key(key) {
        return Err(format!("Invalid Figma file key `{key}`."));
    }
    let node_id = if query.is_empty() {
        None
    } else {
        extract_node_id_from_query(query)
    };
    Ok(ParsedFigmaUrl {
        file_key: key.to_string(),
        node_id,
    })
}

pub fn parse_figma_url(raw: &str) -> Result<ParsedFigmaUrl, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a Figma file URL or file key.".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.contains("figma.com/") {
        return parse_figma_http_url(trimmed);
    }
    if let Some((key, node_raw)) = trimmed.split_once(':') {
        if !is_valid_file_key(key) {
            return Err(format!(
                "Invalid Figma file key `{key}`. Paste a figma.com URL or file key."
            ));
        }
        let node_id = normalize_node_id(node_raw)
            .ok_or_else(|| format!("Invalid Figma node ID `{node_raw}`."))?;
        return Ok(ParsedFigmaUrl {
            file_key: key.to_string(),
            node_id: Some(node_id),
        });
    }
    if is_valid_file_key(trimmed) {
        return Ok(ParsedFigmaUrl {
            file_key: trimmed.to_string(),
            node_id: None,
        });
    }
    Err("Invalid Figma URL or file key. Expected a figma.com/design/... link or <fileKey>.".into())
}

fn resolve_figma_token_with(
    explicit: Option<&str>,
    settings_token: Option<&str>,
    lane_env: Option<&str>,
    figma_env: Option<&str>,
) -> Result<String, String> {
    for candidate in [explicit, settings_token, lane_env, figma_env] {
        if let Some(tok) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(tok.to_string());
        }
    }
    Err(MISSING_TOKEN_MSG.to_string())
}

pub fn resolve_figma_token(explicit: Option<&str>) -> Result<String, String> {
    let settings_tok = crate::paths::read_settings_config()
        .ok()
        .map(|s| s.figma_token);
    let lane_env = std::env::var("LANE_FIGMA_TOKEN").ok();
    let figma_env = std::env::var("FIGMA_ACCESS_TOKEN").ok();
    resolve_figma_token_with(
        explicit,
        settings_tok.as_deref(),
        lane_env.as_deref(),
        figma_env.as_deref(),
    )
}

// ---------------------------------------------------------------------------
// Figma REST API client
// ---------------------------------------------------------------------------

fn figma_http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(FIGMA_HTTP_TIMEOUT))
        .max_redirects(3)
        .build()
        .new_agent()
}

fn redact_token(raw: &str, token: &str) -> String {
    let stripped = if !token.is_empty() {
        raw.replace(token, "[REDACTED]")
    } else {
        raw.to_string()
    };
    crate::acp::redact_secrets(&stripped)
}

fn figma_api_get_json(agent: &ureq::Agent, url: &str, token: &str) -> Result<Value, String> {
    let mut resp = agent
        .get(url)
        .header("X-Figma-Token", token)
        .header("Accept", "application/json")
        .call()
        .map_err(|err| format!("Figma API request failed: {}", redact_token(&err.to_string(), token)))?;
    let status = resp.status().as_u16();
    let body = resp
        .body_mut()
        .with_config()
        .limit(MAX_FIGMA_JSON_BYTES)
        .read_to_string()
        .map_err(|err| format!("Read Figma API response: {}", redact_token(&err.to_string(), token)))?;
    if status == 401 || status == 403 {
        return Err(format!(
            "Figma token rejected (HTTP {status}). Check your Personal Access Token permissions."
        ));
    }
    if status == 404 {
        return Err("Figma file or node not found (HTTP 404). Check the URL and access rights.".into());
    }
    if status == 429 {
        return Err("Figma API rate limit reached (HTTP 429). Wait a moment and try again.".into());
    }
    if !(200..300).contains(&status) {
        let snippet: String = body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(240).collect();
        return Err(format!(
            "Figma API failed (HTTP {status}): {}",
            redact_token(&snippet, token)
        ));
    }
    serde_json::from_str(&body).map_err(|err| format!("Invalid Figma API JSON: {err}"))
}

fn validate_image_url(url: &str) -> bool {
    let Ok(uri) = url.parse::<ureq::http::Uri>() else {
        return false;
    };
    let host = uri.host().unwrap_or_default();
    match uri.scheme_str() {
        Some("https") => !host.is_empty(),
        Some("http") => matches!(host, "127.0.0.1" | "localhost" | "[::1]"),
        _ => false,
    }
}

fn detect_image_ext(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "jpg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "gif"
    } else if bytes
        .iter()
        .take(256)
        .copied()
        .collect::<Vec<_>>()
        .windows(4)
        .any(|w| w.eq_ignore_ascii_case(b"<svg"))
    {
        "svg"
    } else {
        "png"
    }
}

fn collect_image_refs(node: &Value, refs: &mut BTreeSet<String>) {
    if node.get("visible").and_then(Value::as_bool) == Some(false) {
        return;
    }
    if let Some(fills) = node.get("fills").and_then(Value::as_array) {
        for fill in fills {
            if fill.get("visible").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            if fill.get("type").and_then(Value::as_str) == Some("IMAGE") {
                if let Some(image_ref) = fill.get("imageRef").and_then(Value::as_str) {
                    if !image_ref.is_empty() {
                        refs.insert(image_ref.to_string());
                    }
                }
            }
        }
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            collect_image_refs(child, refs);
        }
    }
}

fn download_figma_images(
    agent: &ureq::Agent,
    api_base: &str,
    file_key: &str,
    token: &str,
    image_refs: &BTreeSet<String>,
    warnings: &mut Vec<String>,
) -> BTreeMap<String, (String, Vec<u8>)> {
    let mut out = BTreeMap::new();
    if image_refs.is_empty() {
        return out;
    }
    let images_url = format!("{api_base}/files/{file_key}/images");
    let images_json = match figma_api_get_json(agent, &images_url, token) {
        Ok(val) => val,
        Err(err) => {
            warnings.push(format!("Skipped Figma image fills: {err}"));
            return out;
        }
    };
    let Some(url_map) = images_json
        .pointer("/meta/images")
        .and_then(Value::as_object)
    else {
        return out;
    };

    for image_ref in image_refs.iter().take(MAX_FIGMA_IMAGES) {
        let Some(url) = url_map.get(image_ref).and_then(Value::as_str) else {
            continue;
        };
        if !validate_image_url(url) {
            warnings.push(format!("Skipped unsafe image URL for ref `{image_ref}`."));
            continue;
        }
        let mut resp = match agent.get(url).call() {
            Ok(resp) if (200..300).contains(&resp.status().as_u16()) => resp,
            Ok(resp) => {
                warnings.push(format!(
                    "Could not download Figma image `{image_ref}` (HTTP {}).",
                    resp.status().as_u16()
                ));
                continue;
            }
            Err(err) => {
                warnings.push(format!("Could not download Figma image `{image_ref}`: {err}"));
                continue;
            }
        };
        match resp
            .body_mut()
            .with_config()
            .limit(MAX_FIGMA_IMAGE_BYTES)
            .read_to_vec()
        {
            Ok(bytes) if !bytes.is_empty() => {
                let ext = detect_image_ext(&bytes);
                let hash = sha256_hex12(&bytes);
                let rel_path = format!("assets/figma-{hash}.{ext}");
                out.insert(image_ref.clone(), (rel_path, bytes));
            }
            Ok(_) => {}
            Err(err) => warnings.push(format!(
                "Skipped oversized/unreadable Figma image `{image_ref}`: {err}"
            )),
        }
    }
    if image_refs.len() > MAX_FIGMA_IMAGES {
        warnings.push(format!(
            "Capped Figma image downloads to {MAX_FIGMA_IMAGES} unique assets."
        ));
    }
    out
}

fn fetch_figma_file_preview_with_base(
    api_base: &str,
    url_or_key: &str,
    token: Option<&str>,
) -> Result<FigmaPreviewResult, String> {
    let parsed = parse_figma_url(url_or_key)?;
    let resolved_token = resolve_figma_token(token)?;
    let agent = figma_http_agent();
    let url = match &parsed.node_id {
        Some(node_id) => {
            let encoded = utf8_percent_encode(node_id, NON_ALPHANUMERIC);
            format!("{api_base}/files/{}/nodes?ids={encoded}&depth=3", parsed.file_key)
        }
        None => format!("{api_base}/files/{}?depth=2", parsed.file_key),
    };
    let json = figma_api_get_json(&agent, &url, &resolved_token)?;
    extract_figma_preview(&json, &parsed.file_key, parsed.node_id)
}

pub fn fetch_figma_file_preview(
    url_or_key: &str,
    token: Option<&str>,
) -> Result<FigmaPreviewResult, String> {
    fetch_figma_file_preview_with_base(FIGMA_API_BASE, url_or_key, token)
}

fn fetch_figma_import_payload_with_base(
    api_base: &str,
    url_or_key: &str,
    token: Option<&str>,
    node_ids: &[String],
) -> Result<FigmaFetchedPayload, String> {
    let parsed = parse_figma_url(url_or_key)?;
    let resolved_token = resolve_figma_token(token)?;
    let agent = figma_http_agent();

    let requested_ids: Vec<String> = if !node_ids.is_empty() {
        node_ids
            .iter()
            .filter_map(|id| normalize_node_id(id))
            .collect()
    } else if let Some(url_nid) = parsed.node_id {
        vec![url_nid]
    } else {
        Vec::new()
    };

    let url = if !requested_ids.is_empty() {
        let csv = requested_ids.join(",");
        let encoded = utf8_percent_encode(&csv, NON_ALPHANUMERIC);
        format!(
            "{api_base}/files/{}/nodes?ids={encoded}&geometry=paths",
            parsed.file_key
        )
    } else {
        format!("{api_base}/files/{}?geometry=paths", parsed.file_key)
    };
    let document_json = figma_api_get_json(&agent, &url, &resolved_token)?;

    let mut warnings = Vec::new();
    let frames = extract_candidate_frames(&document_json, &requested_ids, &mut warnings);
    let mut image_refs = BTreeSet::new();
    for frame in &frames {
        collect_image_refs(frame.node, &mut image_refs);
    }
    let images = download_figma_images(
        &agent,
        api_base,
        &parsed.file_key,
        &resolved_token,
        &image_refs,
        &mut warnings,
    );

    Ok(FigmaFetchedPayload {
        document_json,
        images,
        warnings,
    })
}

pub fn fetch_figma_import_payload(
    url_or_key: &str,
    token: Option<&str>,
    node_ids: &[String],
) -> Result<FigmaFetchedPayload, String> {
    fetch_figma_import_payload_with_base(FIGMA_API_BASE, url_or_key, token, node_ids)
}

#[allow(dead_code)]
pub fn import_figma_from_api(
    project_dir: &Path,
    page_id: &str,
    url_or_key: &str,
    token: Option<&str>,
    node_ids: &[String],
    sync_tokens: bool,
) -> Result<DesignImportResult, String> {
    let payload = fetch_figma_import_payload(url_or_key, token, node_ids)?;
    let (changes, result) =
        build_figma_payload_changes(project_dir, page_id, &payload, node_ids, sync_tokens)?;
    replace_files(project_dir, changes)?;
    Ok(result)
}

// ---------------------------------------------------------------------------
// Figma JSON inspection & frame extraction (live API + offline JSON)
// ---------------------------------------------------------------------------

pub fn is_figma_json(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj
        .get("document")
        .and_then(|doc| doc.get("type"))
        .and_then(Value::as_str)
        == Some("DOCUMENT")
    {
        return true;
    }
    if obj
        .get("nodes")
        .and_then(Value::as_object)
        .is_some_and(|nodes| {
            nodes
                .values()
                .any(|entry| entry.get("document").and_then(|d| d.get("type")).is_some())
        })
    {
        return true;
    }
    obj.get("type")
        .and_then(Value::as_str)
        .is_some_and(|kind| {
            matches!(
                kind,
                "DOCUMENT"
                    | "CANVAS"
                    | "FRAME"
                    | "COMPONENT"
                    | "COMPONENT_SET"
                    | "SECTION"
                    | "INSTANCE"
                    | "GROUP"
            )
        })
        && (obj.contains_key("children")
            || obj.contains_key("absoluteBoundingBox")
            || obj.contains_key("fills"))
}

fn is_frame_kind(kind: &str) -> bool {
    matches!(kind, "FRAME" | "COMPONENT" | "COMPONENT_SET" | "SECTION")
}

fn node_bbox(node: &Value) -> Option<BBox> {
    let bb = node
        .get("absoluteBoundingBox")
        .or_else(|| node.get("absoluteRenderBounds"))?;
    let x = bb.get("x").and_then(Value::as_f64).unwrap_or(0.0);
    let y = bb.get("y").and_then(Value::as_f64).unwrap_or(0.0);
    let w = bb.get("width").and_then(Value::as_f64)?;
    let h = bb.get("height").and_then(Value::as_f64)?;
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
        return None;
    }
    Some(BBox { x, y, w, h })
}

fn node_dimensions(node: &Value) -> (i32, i32) {
    if let Some(bb) = node_bbox(node) {
        return (
            (bb.w.round() as i32).clamp(64, 4096),
            (bb.h.round() as i32).clamp(64, 4096),
        );
    }
    if let Some(size) = node.get("size") {
        let w = size.get("x").and_then(Value::as_f64).unwrap_or(393.0);
        let h = size.get("y").and_then(Value::as_f64).unwrap_or(852.0);
        return (
            (w.round() as i32).clamp(64, 4096),
            (h.round() as i32).clamp(64, 4096),
        );
    }
    (393, 852)
}

fn push_frame_if_valid<'a>(
    node: &'a Value,
    page_name: &str,
    out: &mut Vec<ExtractedFrame<'a>>,
    seen: &mut HashSet<String>,
) {
    if node.get("visible").and_then(Value::as_bool) == Some(false) {
        return;
    }
    let kind = node
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("FRAME")
        .to_string();
    let node_id = node
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("0:1")
        .to_string();
    if !seen.insert(node_id.clone()) {
        return;
    }
    let name = node
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Figma Frame")
        .to_string();
    let (width, height) = node_dimensions(node);
    out.push(ExtractedFrame {
        node_id,
        name,
        page_name: page_name.to_string(),
        kind,
        width,
        height,
        node,
    });
}

fn collect_canvas_frames<'a>(
    canvas: &'a Value,
    out: &mut Vec<ExtractedFrame<'a>>,
    seen: &mut HashSet<String>,
) {
    let page_name = canvas
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Page 1");
    let Some(children) = canvas.get("children").and_then(Value::as_array) else {
        return;
    };
    for child in children {
        if child.get("visible").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let kind = child.get("type").and_then(Value::as_str).unwrap_or("");
        if is_frame_kind(kind) {
            push_frame_if_valid(child, page_name, out, seen);
        }
    }
}

fn collect_all_frames<'a>(root: &'a Value) -> Vec<ExtractedFrame<'a>> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    if let Some(doc) = root.get("document") {
        if let Some(pages) = doc.get("children").and_then(Value::as_array) {
            for page in pages {
                if page.get("type").and_then(Value::as_str) == Some("CANVAS") {
                    collect_canvas_frames(page, &mut out, &mut seen);
                } else if page
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(is_frame_kind)
                {
                    push_frame_if_valid(page, "Page 1", &mut out, &mut seen);
                }
            }
        }
        return out;
    }

    if let Some(nodes) = root.get("nodes").and_then(Value::as_object) {
        for entry in nodes.values() {
            let Some(doc) = entry.get("document") else {
                continue;
            };
            let kind = doc.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "CANVAS" {
                collect_canvas_frames(doc, &mut out, &mut seen);
            } else if kind == "DOCUMENT" {
                if let Some(pages) = doc.get("children").and_then(Value::as_array) {
                    for page in pages {
                        collect_canvas_frames(page, &mut out, &mut seen);
                    }
                }
            } else if !kind.is_empty() {
                push_frame_if_valid(doc, "Selected Node", &mut out, &mut seen);
            }
        }
        return out;
    }

    let kind = root.get("type").and_then(Value::as_str).unwrap_or("");
    if kind == "DOCUMENT" {
        if let Some(pages) = root.get("children").and_then(Value::as_array) {
            for page in pages {
                collect_canvas_frames(page, &mut out, &mut seen);
            }
        }
    } else if kind == "CANVAS" {
        collect_canvas_frames(root, &mut out, &mut seen);
    } else if !kind.is_empty() {
        push_frame_if_valid(root, "Figma Node", &mut out, &mut seen);
    }
    out
}

fn find_node_by_id<'a>(node: &'a Value, target_id: &str) -> Option<&'a Value> {
    if node.get("id").and_then(Value::as_str) == Some(target_id) {
        return Some(node);
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            if let Some(found) = find_node_by_id(child, target_id) {
                return Some(found);
            }
        }
    }
    None
}

fn extract_candidate_frames<'a>(
    root: &'a Value,
    selected_ids: &[String],
    warnings: &mut Vec<String>,
) -> Vec<ExtractedFrame<'a>> {
    let all = collect_all_frames(root);
    if selected_ids.is_empty() {
        return all;
    }
    let normalized_targets: Vec<String> = selected_ids
        .iter()
        .filter_map(|id| normalize_node_id(id))
        .collect();
    let target_set: HashSet<&str> = normalized_targets.iter().map(String::as_str).collect();

    let mut matched: Vec<ExtractedFrame<'a>> = all
        .into_iter()
        .filter(|frame| target_set.contains(frame.node_id.as_str()))
        .collect();
    let mut found_ids: HashSet<String> = matched.iter().map(|f| f.node_id.clone()).collect();

    // Fall back to deep tree search when a user picks a nested node ID.
    for target in &normalized_targets {
        if found_ids.contains(target) {
            continue;
        }
        let found = root
            .get("document")
            .and_then(|d| find_node_by_id(d, target))
            .or_else(|| {
                root.get("nodes").and_then(Value::as_object).and_then(|map| {
                    map.values()
                        .filter_map(|e| e.get("document"))
                        .find_map(|d| find_node_by_id(d, target))
                })
            })
            .or_else(|| find_node_by_id(root, target));
        if let Some(node) = found {
            push_frame_if_valid(node, "Selection", &mut matched, &mut found_ids);
        } else {
            warnings.push(format!("Requested Figma node `{target}` was not found."));
        }
    }
    matched
}

fn extract_figma_preview(
    root: &Value,
    file_key: &str,
    requested_node_id: Option<String>,
) -> Result<FigmaPreviewResult, String> {
    if !is_figma_json(root) {
        return Err(
            "JSON does not look like a Figma file, /nodes response, or Figma node tree.".into(),
        );
    }
    let file_name = root
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Figma File")
        .to_string();
    let extracted = collect_all_frames(root);
    let mut warnings = Vec::new();
    if extracted.is_empty() {
        warnings.push("No top-level frames, components, or sections found in this Figma payload.".into());
    }
    let frames = extracted
        .into_iter()
        .map(|f| FigmaFrameOption {
            node_id: f.node_id,
            name: f.name,
            page_name: f.page_name,
            width: f.width,
            height: f.height,
            kind: f.kind,
        })
        .collect();
    Ok(FigmaPreviewResult {
        file_key: file_key.to_string(),
        file_name,
        requested_node_id,
        frames,
        warnings,
    })
}

pub fn preview_figma_json(json_str: &str) -> Result<FigmaPreviewResult, String> {
    let trimmed = json_str.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() {
        return Err("Paste or load a Figma JSON payload to preview.".into());
    }
    let value: Value =
        serde_json::from_str(trimmed).map_err(|err| format!("Invalid Figma JSON: {err}"))?;
    extract_figma_preview(&value, "offline", None)
}

// ---------------------------------------------------------------------------
// Color, fill, stroke, gradient, shadow, typography compilation
// ---------------------------------------------------------------------------

fn figma_rgba(color: &Value, extra_opacity: f64) -> Option<(u8, u8, u8, f64)> {
    let r = (color.get("r").and_then(Value::as_f64)?.clamp(0.0, 1.0) * 255.0).round() as u8;
    let g = (color.get("g").and_then(Value::as_f64)?.clamp(0.0, 1.0) * 255.0).round() as u8;
    let b = (color.get("b").and_then(Value::as_f64)?.clamp(0.0, 1.0) * 255.0).round() as u8;
    let a = color.get("a").and_then(Value::as_f64).unwrap_or(1.0);
    let alpha = (a * extra_opacity).clamp(0.0, 1.0);
    Some((r, g, b, alpha))
}

fn format_css_rgba(r: u8, g: u8, b: u8, alpha: f64) -> String {
    if alpha >= 0.999 {
        format!("#{r:02X}{g:02X}{b:02X}")
    } else {
        format!("rgba({r}, {g}, {b}, {alpha:.3})")
    }
}

fn format_px(val: f64) -> String {
    let rounded = (val * 100.0).round() / 100.0;
    if (rounded - rounded.round()).abs() < 1e-4 {
        format!("{}px", rounded.round() as i64)
    } else {
        format!("{rounded:.2}px")
    }
}

fn compile_gradient_stops(paint: &Value, paint_opacity: f64) -> Option<String> {
    let stops = paint.get("gradientStops").and_then(Value::as_array)?;
    let mut parts = Vec::with_capacity(stops.len());
    for stop in stops {
        let pos = stop.get("position").and_then(Value::as_f64).unwrap_or(0.0);
        let color = stop.get("color")?;
        let (r, g, b, a) = figma_rgba(color, paint_opacity)?;
        parts.push(format!("{} {:.1}%", format_css_rgba(r, g, b, a), pos * 100.0));
    }
    (!parts.is_empty()).then(|| parts.join(", "))
}

fn compile_linear_gradient(paint: &Value, paint_opacity: f64) -> Option<String> {
    let stops = compile_gradient_stops(paint, paint_opacity)?;
    let angle = paint
        .get("gradientHandlePositions")
        .and_then(Value::as_array)
        .and_then(|handles| {
            let p0 = handles.first()?;
            let p1 = handles.get(1)?;
            let dx = p1.get("x")?.as_f64()? - p0.get("x")?.as_f64()?;
            let dy = p1.get("y")?.as_f64()? - p0.get("y")?.as_f64()?;
            let deg = (dy.atan2(dx).to_degrees() + 90.0).rem_euclid(360.0);
            Some(deg)
        })
        .unwrap_or(180.0);
    Some(format!("linear-gradient({angle:.1}deg, {stops})"))
}

fn compile_radial_gradient(paint: &Value, paint_opacity: f64) -> Option<String> {
    let stops = compile_gradient_stops(paint, paint_opacity)?;
    let (cx, cy) = paint
        .get("gradientHandlePositions")
        .and_then(Value::as_array)
        .and_then(|handles| {
            let p0 = handles.first()?;
            Some((
                p0.get("x")?.as_f64()? * 100.0,
                p0.get("y")?.as_f64()? * 100.0,
            ))
        })
        .unwrap_or((50.0, 50.0));
    Some(format!("radial-gradient(circle at {cx:.1}% {cy:.1}%, {stops})"))
}

fn first_visible_solid_fill(node: &Value) -> Option<String> {
    let fills = node.get("fills").and_then(Value::as_array)?;
    for fill in fills.iter().rev() {
        if fill.get("visible").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        if fill.get("type").and_then(Value::as_str) == Some("SOLID") {
            let opacity = fill.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
            if let Some((r, g, b, a)) = fill.get("color").and_then(|c| figma_rgba(c, opacity)) {
                return Some(format_css_rgba(r, g, b, a));
            }
        }
    }
    None
}

fn compile_background_fills(
    node: &Value,
    image_map: &BTreeMap<String, String>,
    decls: &mut Vec<String>,
) {
    let Some(fills) = node.get("fills").and_then(Value::as_array) else {
        return;
    };
    let visible: Vec<&Value> = fills
        .iter()
        .filter(|f| f.get("visible").and_then(Value::as_bool) != Some(false))
        .collect();
    if visible.is_empty() {
        return;
    }

    // Fast path for a single solid fill or single image fill.
    if visible.len() == 1 {
        let fill = visible[0];
        let opacity = fill.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
        match fill.get("type").and_then(Value::as_str) {
            Some("SOLID") => {
                if let Some((r, g, b, a)) = fill.get("color").and_then(|c| figma_rgba(c, opacity)) {
                    decls.push(format!("background-color: {}", format_css_rgba(r, g, b, a)));
                }
                return;
            }
            Some("GRADIENT_LINEAR") => {
                if let Some(grad) = compile_linear_gradient(fill, opacity) {
                    decls.push(format!("background: {grad}"));
                }
                return;
            }
            Some("GRADIENT_RADIAL") => {
                if let Some(grad) = compile_radial_gradient(fill, opacity) {
                    decls.push(format!("background: {grad}"));
                }
                return;
            }
            Some("IMAGE") => {
                if let Some(img_ref) = fill.get("imageRef").and_then(Value::as_str) {
                    if let Some(rel) = image_map.get(img_ref) {
                        decls.push(format!("background-image: url('../{rel}')"));
                        decls.push("background-position: center".into());
                        let (size, repeat) = match fill.get("scaleMode").and_then(Value::as_str) {
                            Some("FIT") => ("contain", "no-repeat"),
                            Some("TILE") => ("auto", "repeat"),
                            _ => ("cover", "no-repeat"),
                        };
                        decls.push(format!("background-size: {size}"));
                        decls.push(format!("background-repeat: {repeat}"));
                    }
                }
                return;
            }
            _ => {}
        }
    }

    // Layered multi-fill composition (Figma paints last on top; CSS paints first on top).
    let mut layers = Vec::new();
    for fill in visible.into_iter().rev() {
        let opacity = fill.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
        match fill.get("type").and_then(Value::as_str) {
            Some("SOLID") => {
                if let Some((r, g, b, a)) = fill.get("color").and_then(|c| figma_rgba(c, opacity)) {
                    let c = format_css_rgba(r, g, b, a);
                    layers.push(format!("linear-gradient({c}, {c})"));
                }
            }
            Some("GRADIENT_LINEAR") => {
                if let Some(grad) = compile_linear_gradient(fill, opacity) {
                    layers.push(grad);
                }
            }
            Some("GRADIENT_RADIAL") => {
                if let Some(grad) = compile_radial_gradient(fill, opacity) {
                    layers.push(grad);
                }
            }
            Some("IMAGE") => {
                if let Some(img_ref) = fill.get("imageRef").and_then(Value::as_str) {
                    if let Some(rel) = image_map.get(img_ref) {
                        let size = match fill.get("scaleMode").and_then(Value::as_str) {
                            Some("FIT") => "contain",
                            _ => "cover",
                        };
                        layers.push(format!("url('../{rel}') center / {size} no-repeat"));
                    }
                }
            }
            _ => {}
        }
    }
    if !layers.is_empty() {
        decls.push(format!("background: {}", layers.join(", ")));
    }
}

fn compile_strokes(node: &Value, decls: &mut Vec<String>) {
    let Some(strokes) = node.get("strokes").and_then(Value::as_array) else {
        return;
    };
    let color = strokes.iter().rev().find_map(|s| {
        if s.get("visible").and_then(Value::as_bool) == Some(false) {
            return None;
        }
        if s.get("type").and_then(Value::as_str) != Some("SOLID") {
            return None;
        }
        let op = s.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
        let (r, g, b, a) = figma_rgba(s.get("color")?, op)?;
        Some(format_css_rgba(r, g, b, a))
    });
    let Some(color) = color else {
        return;
    };
    let line_style = if node
        .get("strokeDashes")
        .and_then(Value::as_array)
        .is_some_and(|d| !d.is_empty())
    {
        "dashed"
    } else {
        "solid"
    };
    let align = node
        .get("strokeAlign")
        .and_then(Value::as_str)
        .unwrap_or("INSIDE");

    if let Some(ind) = node.get("individualStrokeWeights").and_then(Value::as_object) {
        for (side, prop) in [
            ("top", "border-top"),
            ("right", "border-right"),
            ("bottom", "border-bottom"),
            ("left", "border-left"),
        ] {
            if let Some(w) = ind.get(side).and_then(Value::as_f64).filter(|&w| w > 0.0) {
                decls.push(format!("{prop}: {} {line_style} {color}", format_px(w)));
            }
        }
        return;
    }

    let weight = node.get("strokeWeight").and_then(Value::as_f64).unwrap_or(1.0);
    if weight <= 0.0 {
        return;
    }
    if align == "OUTSIDE" {
        decls.push(format!("outline: {} {line_style} {color}", format_px(weight)));
    } else {
        decls.push(format!("border: {} {line_style} {color}", format_px(weight)));
    }
}

fn compile_radii(node: &Value, decls: &mut Vec<String>) {
    if let Some(arr) = node.get("rectangleCornerRadii").and_then(Value::as_array) {
        if arr.len() == 4 {
            let vals: Vec<f64> = arr.iter().map(|v| v.as_f64().unwrap_or(0.0)).collect();
            if vals.iter().any(|&v| v > 0.0) {
                decls.push(format!(
                    "border-radius: {} {} {} {}",
                    format_px(vals[0]),
                    format_px(vals[1]),
                    format_px(vals[2]),
                    format_px(vals[3]),
                ));
                return;
            }
        }
    }
    if let Some(r) = node.get("cornerRadius").and_then(Value::as_f64) {
        if r > 0.0 {
            decls.push(format!("border-radius: {}", format_px(r)));
        }
    }
}

fn compile_effects(node: &Value, is_text: bool, decls: &mut Vec<String>) {
    let Some(effects) = node.get("effects").and_then(Value::as_array) else {
        return;
    };
    let mut shadows = Vec::new();
    for eff in effects {
        if eff.get("visible").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let kind = eff.get("type").and_then(Value::as_str).unwrap_or("");
        let radius = eff.get("radius").and_then(Value::as_f64).unwrap_or(0.0);
        match kind {
            "DROP_SHADOW" | "INNER_SHADOW" => {
                let ox = eff.pointer("/offset/x").and_then(Value::as_f64).unwrap_or(0.0);
                let oy = eff.pointer("/offset/y").and_then(Value::as_f64).unwrap_or(0.0);
                let spread = eff.get("spread").and_then(Value::as_f64).unwrap_or(0.0);
                let Some((r, g, b, a)) = eff.get("color").and_then(|c| figma_rgba(c, 1.0)) else {
                    continue;
                };
                let rgba = format_css_rgba(r, g, b, a);
                if is_text {
                    if kind == "DROP_SHADOW" {
                        shadows.push(format!("{} {} {} {rgba}", format_px(ox), format_px(oy), format_px(radius)));
                    }
                } else {
                    let inset = if kind == "INNER_SHADOW" { "inset " } else { "" };
                    shadows.push(format!(
                        "{inset}{} {} {} {} {rgba}",
                        format_px(ox),
                        format_px(oy),
                        format_px(radius),
                        format_px(spread),
                    ));
                }
            }
            "LAYER_BLUR" if radius > 0.0 => {
                decls.push(format!("filter: blur({})", format_px(radius)));
            }
            "BACKGROUND_BLUR" if radius > 0.0 => {
                decls.push(format!("backdrop-filter: blur({})", format_px(radius)));
                decls.push(format!("-webkit-backdrop-filter: blur({})", format_px(radius)));
            }
            _ => {}
        }
    }
    if !shadows.is_empty() {
        let prop = if is_text { "text-shadow" } else { "box-shadow" };
        decls.push(format!("{prop}: {}", shadows.join(", ")));
    }
}

fn node_layout_mode(node: &Value) -> LayoutMode {
    match node.get("layoutMode").and_then(Value::as_str) {
        Some("HORIZONTAL") => LayoutMode::Horizontal,
        Some("VERTICAL") => LayoutMode::Vertical,
        _ => LayoutMode::None,
    }
}

fn compile_autolayout_container(node: &Value, layout: LayoutMode, decls: &mut Vec<String>) {
    if layout == LayoutMode::None {
        return;
    }
    decls.push("display: flex".into());
    decls.push(if layout == LayoutMode::Horizontal {
        "flex-direction: row".into()
    } else {
        "flex-direction: column".into()
    });
    if node.get("layoutWrap").and_then(Value::as_str) == Some("WRAP") {
        decls.push("flex-wrap: wrap".into());
    }
    let primary_gap = node.get("itemSpacing").and_then(Value::as_f64).unwrap_or(0.0);
    let counter_gap = node.get("counterAxisSpacing").and_then(Value::as_f64);
    if let Some(cg) = counter_gap.filter(|&v| v > 0.0 && (v - primary_gap).abs() > 0.01) {
        if layout == LayoutMode::Horizontal {
            decls.push(format!("row-gap: {}", format_px(cg)));
            decls.push(format!("column-gap: {}", format_px(primary_gap.max(0.0))));
        } else {
            decls.push(format!("row-gap: {}", format_px(primary_gap.max(0.0))));
            decls.push(format!("column-gap: {}", format_px(cg)));
        }
    } else if primary_gap > 0.0 {
        decls.push(format!("gap: {}", format_px(primary_gap)));
    }

    let pt = node.get("paddingTop").and_then(Value::as_f64).unwrap_or(0.0);
    let pr = node.get("paddingRight").and_then(Value::as_f64).unwrap_or(0.0);
    let pb = node.get("paddingBottom").and_then(Value::as_f64).unwrap_or(0.0);
    let pl = node.get("paddingLeft").and_then(Value::as_f64).unwrap_or(0.0);
    if pt > 0.0 || pr > 0.0 || pb > 0.0 || pl > 0.0 {
        decls.push(format!(
            "padding: {} {} {} {}",
            format_px(pt),
            format_px(pr),
            format_px(pb),
            format_px(pl),
        ));
    }

    let justify = match node.get("primaryAxisAlignItems").and_then(Value::as_str) {
        Some("CENTER") => Some("center"),
        Some("MAX") => Some("flex-end"),
        Some("SPACE_BETWEEN") => Some("space-between"),
        Some("MIN") => Some("flex-start"),
        _ => None,
    };
    if let Some(j) = justify {
        decls.push(format!("justify-content: {j}"));
    }

    let align = match node.get("counterAxisAlignItems").and_then(Value::as_str) {
        Some("CENTER") => Some("center"),
        Some("MAX") => Some("flex-end"),
        Some("BASELINE") => Some("baseline"),
        Some("MIN") => Some("flex-start"),
        _ => None,
    };
    if let Some(a) = align {
        decls.push(format!("align-items: {a}"));
    }
}

fn compile_child_placement(node: &Value, parent: Option<ParentCtx>, is_text: bool, decls: &mut Vec<String>) {
    let bbox = node_bbox(node);
    let Some(p) = parent else {
        if let Some(bb) = bbox {
            decls.push(format!("width: {}", format_px(bb.w)));
            decls.push(format!("min-height: {}", format_px(bb.h)));
        }
        decls.push("position: relative".into());
        return;
    };

    let absolute = p.layout == LayoutMode::None
        || node.get("layoutPositioning").and_then(Value::as_str) == Some("ABSOLUTE");
    if absolute {
        decls.push("position: absolute".into());
        if let Some(bb) = bbox {
            decls.push(format!("left: {}", format_px(bb.x - p.bbox.x)));
            decls.push(format!("top: {}", format_px(bb.y - p.bbox.y)));
            decls.push(format!("width: {}", format_px(bb.w)));
            if !is_text {
                decls.push(format!("height: {}", format_px(bb.h)));
            }
        }
        return;
    }

    let h_sizing = node.get("layoutSizingHorizontal").and_then(Value::as_str);
    let v_sizing = node.get("layoutSizingVertical").and_then(Value::as_str);
    let grow = node.get("layoutGrow").and_then(Value::as_f64).unwrap_or(0.0);
    let stretch = node.get("layoutAlign").and_then(Value::as_str) == Some("STRETCH");

    match h_sizing {
        Some("FILL") => {
            if p.layout == LayoutMode::Horizontal {
                decls.push("flex: 1 1 0%".into());
                decls.push("min-width: 0".into());
            } else {
                decls.push("align-self: stretch".into());
                decls.push("width: 100%".into());
            }
        }
        Some("HUG") => decls.push("width: fit-content".into()),
        _ if grow >= 1.0 && p.layout == LayoutMode::Horizontal => {
            decls.push("flex: 1 1 0%".into());
            decls.push("min-width: 0".into());
        }
        _ if stretch && p.layout == LayoutMode::Vertical => {
            decls.push("align-self: stretch".into());
        }
        _ => {
            if let Some(bb) = bbox {
                if !is_text || h_sizing == Some("FIXED") {
                    decls.push(format!("width: {}", format_px(bb.w)));
                }
            }
        }
    }

    match v_sizing {
        Some("FILL") => {
            if p.layout == LayoutMode::Vertical {
                decls.push("flex: 1 1 0%".into());
                decls.push("min-height: 0".into());
            } else {
                decls.push("align-self: stretch".into());
                decls.push("height: 100%".into());
            }
        }
        Some("HUG") => decls.push("height: fit-content".into()),
        _ if grow >= 1.0 && p.layout == LayoutMode::Vertical => {
            decls.push("flex: 1 1 0%".into());
            decls.push("min-height: 0".into());
        }
        _ if stretch && p.layout == LayoutMode::Horizontal => {
            decls.push("align-self: stretch".into());
        }
        _ => {
            if let Some(bb) = bbox {
                if !is_text || v_sizing == Some("FIXED") {
                    decls.push(format!("height: {}", format_px(bb.h)));
                }
            }
        }
    }
}

fn compile_type_style_decls(style: &Value, decls: &mut Vec<String>) {
    if let Some(family) = style.get("fontFamily").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        let safe = family.replace('"', "");
        decls.push(format!(
            "font-family: \"{safe}\", -apple-system, BlinkMacSystemFont, sans-serif"
        ));
    }
    if let Some(weight) = style.get("fontWeight").and_then(Value::as_f64) {
        decls.push(format!("font-weight: {}", weight.round() as i32));
    }
    if let Some(size) = style.get("fontSize").and_then(Value::as_f64).filter(|&s| s > 0.0) {
        decls.push(format!("font-size: {}", format_px(size)));
    }
    if let Some(lh) = style.get("lineHeightPx").and_then(Value::as_f64).filter(|&v| v > 0.0) {
        decls.push(format!("line-height: {}", format_px(lh)));
    } else if let Some(pct) = style
        .get("lineHeightPercentFontSize")
        .and_then(Value::as_f64)
        .filter(|&v| v > 0.0)
    {
        decls.push(format!("line-height: {:.2}", pct / 100.0));
    }
    if let Some(ls) = style.get("letterSpacing").and_then(Value::as_f64) {
        if ls.abs() > 0.005 {
            decls.push(format!("letter-spacing: {}", format_px(ls)));
        }
    }
    if let Some(align) = style.get("textAlignHorizontal").and_then(Value::as_str) {
        let css_align = match align {
            "CENTER" => Some("center"),
            "RIGHT" => Some("right"),
            "JUSTIFIED" => Some("justify"),
            "LEFT" => Some("left"),
            _ => None,
        };
        if let Some(a) = css_align {
            decls.push(format!("text-align: {a}"));
        }
    }
    if let Some(case) = style.get("textCase").and_then(Value::as_str) {
        let transform = match case {
            "UPPER" => Some("uppercase"),
            "LOWER" => Some("lowercase"),
            "TITLE" => Some("capitalize"),
            _ => None,
        };
        if let Some(t) = transform {
            decls.push(format!("text-transform: {t}"));
        }
    }
    if let Some(deco) = style.get("textDecoration").and_then(Value::as_str) {
        let css_deco = match deco {
            "UNDERLINE" => Some("underline"),
            "STRIKETHROUGH" => Some("line-through"),
            _ => None,
        };
        if let Some(d) = css_deco {
            decls.push(format!("text-decoration: {d}"));
        }
    }
    if style.get("italic").and_then(Value::as_bool) == Some(true) {
        decls.push("font-style: italic".into());
    }
    if let Some(color) = first_visible_solid_fill(style) {
        decls.push(format!("color: {color}"));
    }
}

fn format_text_characters(node: &Value) -> String {
    let chars = node.get("characters").and_then(Value::as_str).unwrap_or("");
    let overrides = node
        .get("characterStyleOverrides")
        .and_then(Value::as_array);
    let table = node
        .get("styleOverrideTable")
        .and_then(Value::as_object);

    let (Some(overrides), Some(table)) = (overrides, table) else {
        return escape_html_text(chars).replace('\n', "<br />");
    };
    if overrides.is_empty() || table.is_empty() {
        return escape_html_text(chars).replace('\n', "<br />");
    }

    let char_vec: Vec<char> = chars.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < char_vec.len() {
        let ov_id = overrides
            .get(i)
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let start = i;
        while i < char_vec.len()
            && overrides.get(i).and_then(Value::as_u64).unwrap_or(0) == ov_id
        {
            i += 1;
        }
        let run: String = char_vec[start..i].iter().collect();
        let escaped = escape_html_text(&run).replace('\n', "<br />");
        if ov_id == 0 {
            out.push_str(&escaped);
        } else if let Some(ov_style) = table.get(&ov_id.to_string()) {
            let mut decls = Vec::new();
            compile_type_style_decls(ov_style, &mut decls);
            if decls.is_empty() {
                out.push_str(&escaped);
            } else {
                let _ = write!(out, "<span style=\"{}\">{escaped}</span>", decls.join("; "));
            }
        } else {
            out.push_str(&escaped);
        }
    }
    out
}

fn first_visible_stroke_color_and_weight(node: &Value) -> Option<(String, f64)> {
    let strokes = node.get("strokes").and_then(Value::as_array)?;
    let color = strokes.iter().rev().find_map(|s| {
        if s.get("visible").and_then(Value::as_bool) == Some(false) {
            return None;
        }
        if s.get("type").and_then(Value::as_str) != Some("SOLID") {
            return None;
        }
        let op = s.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
        let (r, g, b, a) = figma_rgba(s.get("color")?, op)?;
        Some(format_css_rgba(r, g, b, a))
    })?;
    let weight = node.get("strokeWeight").and_then(Value::as_f64).unwrap_or(1.0);
    Some((color, weight))
}

fn compile_vector_svg(node: &Value, class_name: &str, indent: &str) -> Option<String> {
    let fill_geom = node.get("fillGeometry").and_then(Value::as_array);
    let stroke_geom = node.get("strokeGeometry").and_then(Value::as_array);
    let has_fill = fill_geom.is_some_and(|a| !a.is_empty());
    let has_stroke = stroke_geom.is_some_and(|a| !a.is_empty());
    if !has_fill && !has_stroke {
        return None;
    }

    let (w, h) = node_bbox(node)
        .map(|bb| (bb.w.max(1.0), bb.h.max(1.0)))
        .unwrap_or((24.0, 24.0));
    let fill_color = first_visible_solid_fill(node).unwrap_or_else(|| "none".into());
    let stroke_info = first_visible_stroke_color_and_weight(node);

    let mut svg = format!(
        "{indent}<svg class=\"{class_name}\" viewBox=\"0 0 {w:.2} {h:.2}\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n"
    );
    if let Some(paths) = fill_geom {
        for item in paths {
            let Some(d) = item.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                continue;
            };
            let rule = match item.get("windingRule").and_then(Value::as_str) {
                Some("EVENODD") => " fill-rule=\"evenodd\" clip-rule=\"evenodd\"",
                _ => "",
            };
            let stroke_attr = if !has_stroke {
                if let Some((ref sc, sw)) = stroke_info {
                    format!(" stroke=\"{sc}\" stroke-width=\"{sw:.2}\"")
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            let _ = writeln!(
                svg,
                "{indent}  <path d=\"{}\" fill=\"{fill_color}\"{rule}{stroke_attr} />",
                escape_html_text(d)
            );
        }
    }
    if let Some(paths) = stroke_geom {
        let sc = stroke_info
            .as_ref()
            .map(|(c, _)| c.as_str())
            .unwrap_or("currentColor");
        for item in paths {
            let Some(d) = item.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                continue;
            };
            let _ = writeln!(
                svg,
                "{indent}  <path d=\"{}\" fill=\"{sc}\" />",
                escape_html_text(d)
            );
        }
    }
    let _ = write!(svg, "{indent}</svg>");
    Some(svg)
}

impl<'a> HtmlCompiler<'a> {
    fn next_class(&mut self, name: &str) -> String {
        self.counter += 1;
        let slug = sanitize_slug(name, "node");
        let short: String = slug.chars().take(18).collect();
        format!("fn-{short}-{}", self.counter)
    }

    fn emit_rule(&mut self, class_name: &str, decls: &[String]) {
        if !decls.is_empty() {
            self.css_rules
                .push(format!(".{class_name} {{ {}; }}", decls.join("; ")));
        }
    }

    fn compile_node(&mut self, node: &Value, parent: Option<ParentCtx>, depth: usize) -> String {
        if node.get("visible").and_then(Value::as_bool) == Some(false) {
            return String::new();
        }
        let kind = node.get("type").and_then(Value::as_str).unwrap_or("FRAME");
        let name = node.get("name").and_then(Value::as_str).unwrap_or("layer");
        let indent = "  ".repeat(depth);
        let class_name = self.next_class(name);

        let is_text = kind == "TEXT";
        let is_vector = matches!(
            kind,
            "VECTOR" | "STAR" | "REGULAR_POLYGON" | "ELLIPSE" | "LINE" | "BOOLEAN_OPERATION"
        );
        let layout = node_layout_mode(node);
        let mut decls = vec!["box-sizing: border-box".to_string()];

        compile_child_placement(node, parent, is_text, &mut decls);
        if parent.is_some()
            && layout == LayoutMode::None
            && node
                .get("children")
                .and_then(Value::as_array)
                .is_some_and(|c| !c.is_empty())
            && !decls.iter().any(|d| d.starts_with("position:"))
        {
            decls.push("position: relative".into());
        }
        compile_autolayout_container(node, layout, &mut decls);

        if let Some(op) = node.get("opacity").and_then(Value::as_f64) {
            if op < 0.999 {
                decls.push(format!("opacity: {:.3}", op.clamp(0.0, 1.0)));
            }
        }
        if let Some(rot) = node.get("rotation").and_then(Value::as_f64) {
            if rot.abs() > 0.01 {
                decls.push(format!("transform: rotate({rot:.2}deg)"));
            }
        }
        if node.get("clipsContent").and_then(Value::as_bool) == Some(true) {
            decls.push("overflow: hidden".into());
        }

        if is_vector {
            if let Some(svg) = compile_vector_svg(node, &class_name, &indent) {
                decls.push("display: block".into());
                compile_effects(node, false, &mut decls);
                self.emit_rule(&class_name, &decls);
                return svg;
            }
            if kind == "ELLIPSE" {
                decls.push("border-radius: 9999px".into());
            }
        }

        if is_text {
            if let Some(color) = first_visible_solid_fill(node) {
                decls.push(format!("color: {color}"));
            }
            if let Some(style) = node.get("style") {
                compile_type_style_decls(style, &mut decls);
            }
            decls.push("white-space: pre-wrap".into());
            compile_effects(node, true, &mut decls);
            self.emit_rule(&class_name, &decls);
            let content = format_text_characters(node);
            return format!(
                "{indent}<div class=\"{class_name}\" data-figma-name=\"{}\">{content}</div>",
                escape_html_text(name)
            );
        }

        compile_background_fills(node, self.image_map, &mut decls);
        compile_strokes(node, &mut decls);
        compile_radii(node, &mut decls);
        compile_effects(node, false, &mut decls);
        self.emit_rule(&class_name, &decls);

        let children_html = node
            .get("children")
            .and_then(Value::as_array)
            .map(|children| {
                let my_ctx = ParentCtx {
                    layout,
                    bbox: node_bbox(node).unwrap_or_default(),
                };
                children
                    .iter()
                    .map(|child| self.compile_node(child, Some(my_ctx), depth + 1))
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();

        let safe_name = escape_html_text(name);
        if children_html.is_empty() {
            format!("{indent}<div class=\"{class_name}\" data-figma-name=\"{safe_name}\"></div>")
        } else {
            format!(
                "{indent}<div class=\"{class_name}\" data-figma-name=\"{safe_name}\">\n{children_html}\n{indent}</div>"
            )
        }
    }
}

fn compile_figma_frame_html(
    frame: &ExtractedFrame<'_>,
    image_map: &BTreeMap<String, String>,
) -> (String, Vec<String>) {
    let mut compiler = HtmlCompiler {
        css_rules: Vec::new(),
        counter: 0,
        image_map,
        warnings: Vec::new(),
    };
    let body_markup = compiler.compile_node(frame.node, None, 1);
    let safe_title = escape_html_text(&frame.name);
    let rules = compiler.css_rules.join("\n    ");
    let html = format!(
        "<!doctype html>\n\
<html lang=\"en\">\n\
<head>\n\
  <meta charset=\"utf-8\" />\n\
  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n\
  <title>{safe_title}</title>\n\
  <link rel=\"stylesheet\" href=\"../_system/tokens.css\" />\n\
  <style>\n\
    html, body {{ margin: 0; padding: 0; width: 100%; min-height: 100%; background: var(--color-bg); color: var(--color-text-primary); font-family: -apple-system, BlinkMacSystemFont, sans-serif; }}\n\
    {rules}\n\
  </style>\n\
</head>\n\
<body>\n\
{body_markup}\n\
</body>\n\
</html>\n"
    );
    (html, compiler.warnings)
}

// ---------------------------------------------------------------------------
// Palette / token extraction from Figma frames
// ---------------------------------------------------------------------------

fn solid_hex_of_paint(paint: &Value) -> Option<String> {
    if paint.get("visible").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    if paint.get("type").and_then(Value::as_str) != Some("SOLID") {
        return None;
    }
    let op = paint.get("opacity").and_then(Value::as_f64).unwrap_or(1.0);
    let (r, g, b, a) = figma_rgba(paint.get("color")?, op)?;
    if a < 0.25 {
        return None;
    }
    Some(format!("#{r:02X}{g:02X}{b:02X}"))
}

fn gather_color_evidence(node: &Value, is_root: bool, evidence: &mut ColorEvidence) {
    if node.get("visible").and_then(Value::as_bool) == Some(false) {
        return;
    }
    let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
    if let Some(fills) = node.get("fills").and_then(Value::as_array) {
        for fill in fills {
            let Some(hex) = solid_hex_of_paint(fill) else {
                continue;
            };
            let Some((r, g, b)) = studio::parse_hex(&hex) else {
                continue;
            };
            let (_, chroma, _) = studio::rgb_to_oklch(r, g, b);
            if is_root {
                *evidence.bg_counts.entry(hex.clone()).or_insert(0) += 3;
            } else if kind == "TEXT" {
                *evidence.text_counts.entry(hex.clone()).or_insert(0) += 1;
            } else {
                *evidence.surface_counts.entry(hex.clone()).or_insert(0) += 1;
            }
            if chroma >= 0.06 {
                *evidence.accent_counts.entry(hex).or_insert(0) += if is_root { 1 } else { 2 };
            }
        }
    }
    if let Some(strokes) = node.get("strokes").and_then(Value::as_array) {
        for stroke in strokes {
            if let Some(hex) = solid_hex_of_paint(stroke) {
                *evidence.border_counts.entry(hex).or_insert(0) += 1;
            }
        }
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for child in children {
            gather_color_evidence(child, false, evidence);
        }
    }
}

fn top_hex<'a>(map: &'a HashMap<String, usize>, exclude: Option<&str>) -> Option<&'a str> {
    map.iter()
        .filter(|(hex, _)| exclude.is_none_or(|ex| ex != hex.as_str()))
        .max_by(|(ha, ca), (hb, cb)| ca.cmp(cb).then_with(|| ha.cmp(hb)))
        .map(|(h, _)| h.as_str())
}

fn sync_tokens_from_frames(
    project_dir: &Path,
    frames: &[ExtractedFrame<'_>],
    changes: &mut FileChanges,
) -> Result<u32, String> {
    let mut ev = ColorEvidence::default();
    for frame in frames {
        gather_color_evidence(frame.node, true, &mut ev);
    }
    let bg = top_hex(&ev.bg_counts, None)
        .or_else(|| top_hex(&ev.surface_counts, None))
        .map(str::to_string);
    let Some(bg_hex) = bg else {
        return Ok(0);
    };
    let is_light = studio::relative_luminance(&bg_hex) >= 0.4;
    let mode_key = if is_light { "light" } else { "dark" };

    let mut role_map = Map::new();
    role_map.insert("bg".into(), dtcg::srgb(&bg_hex));

    if let Some(surface) = top_hex(&ev.surface_counts, Some(&bg_hex)) {
        role_map.insert("surface-1".into(), dtcg::srgb(surface));
    }

    // Primary text: text fill with highest contrast against bg; muted text: secondary candidate.
    let mut text_ranked: Vec<(&String, f64)> = ev
        .text_counts
        .keys()
        .map(|hex| (hex, studio::wcag_contrast_ratio(&bg_hex, hex)))
        .collect();
    text_ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    if let Some((pri, _)) = text_ranked.first() {
        role_map.insert("text-primary".into(), dtcg::srgb(pri));
        if let Some((sec, _)) = text_ranked.iter().find(|(h, _)| h != pri) {
            role_map.insert("text-muted".into(), dtcg::srgb(sec));
            role_map.insert("text-secondary".into(), dtcg::srgb(sec));
        }
    }

    if let Some(accent) = top_hex(&ev.accent_counts, Some(&bg_hex)) {
        role_map.insert("accent".into(), dtcg::srgb(accent));
        let on_accent = if studio::wcag_contrast_ratio(accent, "#FFFFFF") >= 4.5 {
            "#FFFFFF"
        } else {
            "#111113"
        };
        role_map.insert("accent-text".into(), dtcg::srgb(on_accent));
    }
    if let Some(border) = top_hex(&ev.border_counts, Some(&bg_hex)) {
        role_map.insert("border-subtle".into(), dtcg::srgb(border));
    }

    let count = role_map.len() as u32;
    if count == 0 {
        return Ok(0);
    }
    let patch = json!({ mode_key: Value::Object(role_map) });
    let mut doc = studio::token_document(project_dir)?;
    let normalized = dtcg::normalize_tokens_patch(&doc, &patch);
    dtcg::merge_patch(&mut doc, &normalized);
    let _resolved = studio::token_changes(project_dir, &doc, changes)?;
    Ok(count)
}

// ---------------------------------------------------------------------------
// Project mutation builders
// ---------------------------------------------------------------------------

pub fn build_figma_payload_changes(
    project_dir: &Path,
    page_id: &str,
    payload: &FigmaFetchedPayload,
    node_ids: &[String],
    sync_tokens: bool,
) -> Result<(FileChanges, DesignImportResult), String> {
    if !is_figma_json(&payload.document_json) {
        return Err(
            "JSON does not look like a Figma file, /nodes response, or Figma node tree.".into(),
        );
    }
    let mut warnings = payload.warnings.clone();
    let extracted = extract_candidate_frames(&payload.document_json, node_ids, &mut warnings);
    if extracted.is_empty() {
        return Err("No matching frames found in the Figma document to import.".into());
    }

    let mut project = read_manifest_only(project_dir)?;
    let target_page = resolve_target_page(&project, page_id);
    let (mut cursor_x, row_y) = next_canvas_origin(&project, &target_page);
    let mut used_ids: HashSet<String> = project.frames.iter().map(|f| f.id.clone()).collect();
    let mut used_files: HashSet<String> = project.frames.iter().map(|f| f.file.clone()).collect();

    let mut changes = FileChanges::new();
    let mut image_map = BTreeMap::new();
    for (image_ref, (rel_path, bytes)) in &payload.images {
        image_map.insert(image_ref.clone(), rel_path.clone());
        changes.insert(rel_path.into(), Some(bytes.clone()));
    }

    let mut summaries = Vec::with_capacity(extracted.len());
    for item in &extracted {
        let base_id = format!("figma-{}", sanitize_slug(&item.name, "frame"));
        let (frame_id, rel_file) = unique_frame_id_and_file(&base_id, &mut used_ids, &mut used_files);
        let (html, mut frame_warnings) = compile_figma_frame_html(item, &image_map);
        warnings.append(&mut frame_warnings);
        text_change(&mut changes, rel_file.clone(), html);

        let frame = make_imported_frame(ImportedFrameSpec {
            id: frame_id.clone(),
            page: target_page.clone(),
            title: item.name.clone(),
            file: rel_file.clone(),
            width: item.width,
            height: item.height,
            x: cursor_x,
            y: row_y,
            note: Some(format!(
                "Imported from Figma ({}, node {}).",
                item.page_name, item.node_id
            )),
        });
        cursor_x = cursor_x
            .saturating_add(frame.width)
            .saturating_add(FRAME_GAP_PX);
        summaries.push(ImportedFrameSummary {
            id: frame.id.clone(),
            title: frame.title.clone(),
            file: frame.file.clone(),
            width: frame.width,
            height: frame.height,
        });
        project.frames.push(frame);
    }

    project.validate_for_save()?;
    let serialized = serde_json::to_string_pretty(&project).map_err(|e| e.to_string())?;
    text_change(&mut changes, "manifest.json", format!("{serialized}\n"));

    let (tokens_updated, token_count) = if sync_tokens {
        let count = sync_tokens_from_frames(project_dir, &extracted, &mut changes)?;
        (count > 0, count)
    } else {
        (false, 0)
    };

    Ok((
        changes,
        DesignImportResult {
            frames: summaries,
            tokens_updated,
            token_count,
            warnings,
        },
    ))
}

pub fn build_figma_json_changes(
    project_dir: &Path,
    page_id: &str,
    json_str: &str,
    node_ids: &[String],
    sync_tokens: bool,
) -> Result<(FileChanges, DesignImportResult), String> {
    let trimmed = json_str.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() {
        return Err("Paste or load a Figma JSON payload to import.".into());
    }
    let document_json: Value =
        serde_json::from_str(trimmed).map_err(|err| format!("Invalid Figma JSON: {err}"))?;
    let payload = FigmaFetchedPayload {
        document_json,
        images: BTreeMap::new(),
        warnings: Vec::new(),
    };
    build_figma_payload_changes(project_dir, page_id, &payload, node_ids, sync_tokens)
}

#[allow(dead_code)]
pub fn import_figma_json_in_dir(
    project_dir: &Path,
    page_id: &str,
    json_str: &str,
    node_ids: &[String],
    sync_tokens: bool,
) -> Result<DesignImportResult, String> {
    let (changes, result) =
        build_figma_json_changes(project_dir, page_id, json_str, node_ids, sync_tokens)?;
    replace_files(project_dir, changes)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::DesignCanvasPage;
    use std::fs;
    use std::thread;

    fn sample_project_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let manifest = DesignProject {
            name: "Test".into(),
            summary: None,
            rounds: None,
            updated: None,
            archived: None,
            linked_repo: None,
            pages: vec![DesignCanvasPage {
                id: "page-1".into(),
                title: "Page 1".into(),
            }],
            frames: vec![make_imported_frame(ImportedFrameSpec {
                id: "screen-1".into(),
                page: "page-1".into(),
                title: "Screen 1".into(),
                file: "pages/screen-1.html".into(),
                width: 393,
                height: 852,
                x: 0,
                y: 0,
                note: None,
            })],
        };
        fs::create_dir_all(dir.path().join("pages")).unwrap();
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        studio::init_default_palette_in_dir(dir.path(), "test").unwrap();
        dir
    }

    fn rich_figma_file_json() -> Value {
        let heading = json!({
            "id": "10:3",
            "name": "Heading",
            "type": "TEXT",
            "characters": "Hello Lane",
            "style": {
                "fontFamily": "Inter",
                "fontWeight": 700,
                "fontSize": 28.0,
                "lineHeightPx": 34.0,
                "letterSpacing": -0.5,
                "textAlignHorizontal": "LEFT"
            },
            "fills": [{
                "type": "SOLID",
                "color": { "r": 0.08, "g": 0.09, "b": 0.12, "a": 1.0 }
            }],
            "characterStyleOverrides": [0, 0, 0, 0, 0, 0, 1, 1, 1, 1],
            "styleOverrideTable": {
                "1": {
                    "italic": true,
                    "fills": [{ "type": "SOLID", "color": { "r": 0.15, "g": 0.39, "b": 0.92, "a": 1.0 } }]
                }
            }
        });
        let icon = json!({
            "id": "10:4",
            "name": "Sparkle Icon",
            "type": "VECTOR",
            "absoluteBoundingBox": { "x": 40.0, "y": 90.0, "width": 24.0, "height": 24.0 },
            "fills": [{ "type": "SOLID", "color": { "r": 0.15, "g": 0.39, "b": 0.92, "a": 1.0 } }],
            "fillGeometry": [{ "path": "M12 2L14 10L22 12L14 14L12 22L10 14L2 12L10 10Z", "windingRule": "NONZERO" }]
        });
        let hero_card = json!({
            "id": "10:2",
            "name": "Hero Card",
            "type": "FRAME",
            "absoluteBoundingBox": { "x": 24.0, "y": 48.0, "width": 345.0, "height": 180.0 },
            "layoutMode": "VERTICAL",
            "layoutSizingHorizontal": "FILL",
            "layoutSizingVertical": "HUG",
            "cornerRadius": 20.0,
            "fills": [{
                "type": "GRADIENT_LINEAR",
                "gradientHandlePositions": [
                    { "x": 0.0, "y": 0.0 },
                    { "x": 1.0, "y": 1.0 }
                ],
                "gradientStops": [
                    { "position": 0.0, "color": { "r": 0.145, "g": 0.388, "b": 0.922, "a": 1.0 } },
                    { "position": 1.0, "color": { "r": 0.486, "g": 0.227, "b": 0.929, "a": 1.0 } }
                ]
            }],
            "strokes": [{
                "type": "SOLID",
                "color": { "r": 0.85, "g": 0.87, "b": 0.92, "a": 1.0 }
            }],
            "strokeWeight": 1.0,
            "strokeAlign": "INSIDE",
            "effects": [{
                "type": "DROP_SHADOW",
                "offset": { "x": 0.0, "y": 8.0 },
                "radius": 24.0,
                "spread": 0.0,
                "color": { "r": 0.0, "g": 0.0, "b": 0.0, "a": 0.12 }
            }],
            "children": [heading, icon]
        });
        let welcome = json!({
            "id": "10:1",
            "name": "Welcome Screen",
            "type": "FRAME",
            "absoluteBoundingBox": { "x": 0.0, "y": 0.0, "width": 393.0, "height": 852.0 },
            "layoutMode": "VERTICAL",
            "itemSpacing": 20.0,
            "paddingTop": 48.0,
            "paddingRight": 24.0,
            "paddingBottom": 32.0,
            "paddingLeft": 24.0,
            "primaryAxisAlignItems": "SPACE_BETWEEN",
            "counterAxisAlignItems": "CENTER",
            "clipsContent": true,
            "fills": [{
                "type": "SOLID",
                "color": { "r": 0.98, "g": 0.98, "b": 0.99, "a": 1.0 }
            }],
            "children": [
                hero_card,
                { "id": "10:5", "name": "Hidden Helper", "type": "FRAME", "visible": false, "fills": [] }
            ]
        });
        let desktop = json!({
            "id": "20:1",
            "name": "Desktop Dashboard",
            "type": "FRAME",
            "absoluteBoundingBox": { "x": 500.0, "y": 0.0, "width": 1280.0, "height": 800.0 },
            "fills": [{ "type": "SOLID", "color": { "r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0 } }],
            "children": []
        });
        json!({
            "name": "Acme Mobile App",
            "document": {
                "id": "0:0",
                "type": "DOCUMENT",
                "children": [{
                    "id": "0:1",
                    "name": "Onboarding",
                    "type": "CANVAS",
                    "children": [welcome, desktop]
                }]
            }
        })
    }

    #[test]
    fn parses_figma_urls_and_bare_keys() {
        let a = parse_figma_url("https://www.figma.com/design/AbCdEf123456/My-App?node-id=12-34&t=xyz").unwrap();
        assert_eq!(a.file_key, "AbCdEf123456");
        assert_eq!(a.node_id.as_deref(), Some("12:34"));

        let b = parse_figma_url("https://figma.com/file/Key987654/Title?node-id=55%3A99").unwrap();
        assert_eq!(b.file_key, "Key987654");
        assert_eq!(b.node_id.as_deref(), Some("55:99"));

        let c = parse_figma_url("https://www.figma.com/proto/ProtoKey123/Flow").unwrap();
        assert_eq!(c.file_key, "ProtoKey123");
        assert_eq!(c.node_id, None);

        let d = parse_figma_url("https://www.figma.com/board/BoardKey456/Jam").unwrap();
        assert_eq!(d.file_key, "BoardKey456");

        let e = parse_figma_url("BareKey12345:12-34").unwrap();
        assert_eq!(e.file_key, "BareKey12345");
        assert_eq!(e.node_id.as_deref(), Some("12:34"));

        let f = parse_figma_url("BareKey12345").unwrap();
        assert_eq!(f.file_key, "BareKey12345");
        assert_eq!(f.node_id, None);

        assert!(parse_figma_url("https://example.com/design/AbCd1234").is_err());
        assert!(parse_figma_url("").is_err());
        assert!(parse_figma_url("https://www.figma.com/unknown/AbCd1234").is_err());
    }

    #[test]
    fn token_resolution_follows_priority_and_errors_cleanly() {
        assert_eq!(
            resolve_figma_token_with(Some("figd_explicit"), Some("figd_settings"), Some("figd_env"), None).unwrap(),
            "figd_explicit"
        );
        assert_eq!(
            resolve_figma_token_with(Some("  "), Some("figd_settings"), Some("figd_env"), None).unwrap(),
            "figd_settings"
        );
        assert_eq!(
            resolve_figma_token_with(None, Some(""), Some("figd_lane"), Some("figd_alt")).unwrap(),
            "figd_lane"
        );
        assert_eq!(
            resolve_figma_token_with(None, None, None, Some("figd_alt")).unwrap(),
            "figd_alt"
        );
        let err = resolve_figma_token_with(None, None, None, None).unwrap_err();
        assert!(err.contains("Figma Personal Access Token"));
    }

    #[test]
    fn previews_and_imports_offline_figma_json_with_tokens_and_placement() {
        let dir = sample_project_dir();
        let raw = serde_json::to_string(&rich_figma_file_json()).unwrap();

        let preview = preview_figma_json(&raw).unwrap();
        assert_eq!(preview.file_name, "Acme Mobile App");
        assert_eq!(preview.frames.len(), 2);
        assert_eq!(preview.frames[0].node_id, "10:1");
        assert_eq!(preview.frames[0].page_name, "Onboarding");
        assert_eq!(preview.frames[1].width, 1280);

        let imported = import_figma_json_in_dir(
            dir.path(),
            "page-1",
            &raw,
            &["10:1".to_string(), "20:1".to_string()],
            true,
        )
        .unwrap();
        assert_eq!(imported.frames.len(), 2);
        assert!(imported.tokens_updated);
        assert!(imported.token_count >= 3);

        let manifest = read_manifest_only(dir.path()).unwrap();
        assert_eq!(manifest.frames.len(), 3);
        // Existing screen-1 is at x=0, w=393 -> first imported frame at x=457, second at 457+393+64 = 914.
        assert_eq!(manifest.frames[1].x, 393 + 64);
        assert_eq!(manifest.frames[1].device, DesignDevice::Ios);
        assert_eq!(manifest.frames[2].x, 393 + 64 + 393 + 64);
        assert_eq!(manifest.frames[2].device, DesignDevice::Desktop);

        let html = fs::read_to_string(dir.path().join(&imported.frames[0].file)).unwrap();
        assert!(html.contains("../_system/tokens.css"));
        assert!(html.contains("display: flex"));
        assert!(html.contains("flex-direction: column"));
        assert!(html.contains("linear-gradient("));
        assert!(html.contains("box-shadow:"));
        assert!(html.contains("<span style=\"font-style: italic; color:"));
        assert!(html.contains("M12 2L14 10L22 12"));
        assert!(!html.contains("Hidden Helper"));
    }

    #[test]
    fn imports_nodes_endpoint_and_standalone_node_shapes() {
        let dir = sample_project_dir();
        let nodes_json = json!({
            "name": "Nodes Payload",
            "nodes": {
                "5:1": {
                    "document": {
                        "id": "5:1",
                        "name": "Pricing Card",
                        "type": "COMPONENT",
                        "absoluteBoundingBox": { "x": 0.0, "y": 0.0, "width": 360.0, "height": 420.0 },
                        "fills": [{ "type": "SOLID", "color": { "r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0 } }],
                        "children": []
                    }
                }
            }
        });
        let preview = preview_figma_json(&nodes_json.to_string()).unwrap();
        assert_eq!(preview.frames.len(), 1);
        assert_eq!(preview.frames[0].kind, "COMPONENT");

        let standalone = json!({
            "id": "9:1",
            "name": "Standalone Card",
            "type": "FRAME",
            "absoluteBoundingBox": { "x": 0.0, "y": 0.0, "width": 400.0, "height": 300.0 },
            "fills": [{ "type": "SOLID", "color": { "r": 0.95, "g": 0.95, "b": 0.97, "a": 1.0 } }],
            "children": []
        });
        let res = import_figma_json_in_dir(dir.path(), "page-1", &standalone.to_string(), &[], false).unwrap();
        assert_eq!(res.frames.len(), 1);
        assert_eq!(res.frames[0].width, 400);
    }

    #[test]
    fn fetches_live_preview_and_images_from_mock_figma_api() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let base = format!("http://127.0.0.1:{}", addr.port());
        let img_url = format!("{base}/cdn/photo.png");
        let tiny_png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

        let handle = thread::spawn({
            let img_url = img_url.clone();
            let tiny_png = tiny_png.clone();
            move || {
                for _ in 0..4 {
                    let Ok(req) = server.recv() else { break };
                    let url = req.url().to_string();
                    let body = if url.contains("/images") {
                        json!({ "meta": { "images": { "img_ref_1": img_url } } })
                            .to_string()
                            .into_bytes()
                    } else if url.contains("/cdn/photo.png") {
                        tiny_png.clone()
                    } else if url.contains("/nodes?") {
                        json!({
                            "name": "Mock File",
                            "nodes": {
                                "1:2": {
                                    "document": {
                                        "id": "1:2",
                                        "name": "Hero Frame",
                                        "type": "FRAME",
                                        "absoluteBoundingBox": { "x": 0.0, "y": 0.0, "width": 393.0, "height": 852.0 },
                                        "fills": [{ "type": "IMAGE", "imageRef": "img_ref_1", "scaleMode": "FILL" }],
                                        "children": []
                                    }
                                }
                            }
                        })
                        .to_string()
                        .into_bytes()
                    } else {
                        rich_figma_file_json().to_string().into_bytes()
                    };
                    let _ = req.respond(tiny_http::Response::from_data(body));
                }
            }
        });

        let preview =
            fetch_figma_file_preview_with_base(&base, "https://www.figma.com/design/FileKey99/App", Some("figd_test"))
                .unwrap();
        assert_eq!(preview.frames.len(), 2);

        let payload = fetch_figma_import_payload_with_base(
            &base,
            "https://www.figma.com/design/FileKey99/App?node-id=1-2",
            Some("figd_test"),
            &[],
        )
        .unwrap();
        assert_eq!(payload.images.len(), 1);
        let dir = sample_project_dir();
        let (changes, res) =
            build_figma_payload_changes(dir.path(), "page-1", &payload, &[], false).unwrap();
        replace_files(dir.path(), changes).unwrap();
        assert_eq!(res.frames.len(), 1);
        let html = fs::read_to_string(dir.path().join(&res.frames[0].file)).unwrap();
        assert!(html.contains("background-image: url('../assets/figma-"));
        assert!(html.contains("background-size: cover"));

        drop(handle);
    }

    #[test]
    fn compiles_effects_strokes_radii_absolute_layout_and_dark_tokens() {
        let dir = sample_project_dir();
        let glass_badge = json!({
            "id": "30:2",
            "name": "Glass Badge",
            "type": "FRAME",
            "layoutPositioning": "ABSOLUTE",
            "absoluteBoundingBox": { "x": 30.0, "y": 40.0, "width": 120.0, "height": 44.0 },
            "rectangleCornerRadii": [12.0, 12.0, 4.0, 4.0],
            "rotation": 5.0,
            "opacity": 0.9,
            "fills": [{
                "type": "GRADIENT_RADIAL",
                "gradientHandlePositions": [{ "x": 0.5, "y": 0.5 }],
                "gradientStops": [
                    { "position": 0.0, "color": { "r": 0.2, "g": 0.5, "b": 1.0, "a": 1.0 } },
                    { "position": 1.0, "color": { "r": 0.1, "g": 0.2, "b": 0.6, "a": 0.8 } }
                ]
            }],
            "strokes": [{ "type": "SOLID", "color": { "r": 0.4, "g": 0.6, "b": 1.0, "a": 1.0 } }],
            "strokeWeight": 2.0,
            "strokeAlign": "OUTSIDE",
            "strokeDashes": [4.0, 2.0],
            "effects": [
                { "type": "BACKGROUND_BLUR", "radius": 16.0 },
                { "type": "INNER_SHADOW", "offset": { "x": 0.0, "y": 1.0 }, "radius": 2.0, "spread": 0.0, "color": { "r": 1.0, "g": 1.0, "b": 1.0, "a": 0.2 } }
            ],
            "children": []
        });
        let dark_frame = json!({
            "id": "30:1",
            "name": "Dark Sheet",
            "type": "FRAME",
            "absoluteBoundingBox": { "x": 10.0, "y": 10.0, "width": 393.0, "height": 852.0 },
            "fills": [{ "type": "SOLID", "color": { "r": 0.05, "g": 0.06, "b": 0.08, "a": 1.0 } }],
            "children": [
                glass_badge,
                {
                    "id": "30:3",
                    "name": "Status Dot",
                    "type": "ELLIPSE",
                    "absoluteBoundingBox": { "x": 20.0, "y": 20.0, "width": 12.0, "height": 12.0 },
                    "fills": [{ "type": "SOLID", "color": { "r": 0.06, "g": 0.72, "b": 0.5, "a": 1.0 } }]
                },
                {
                    "id": "30:4",
                    "name": "Dark Title",
                    "type": "TEXT",
                    "characters": "Midnight Mode",
                    "absoluteBoundingBox": { "x": 20.0, "y": 100.0, "width": 200.0, "height": 32.0 },
                    "style": { "fontSize": 22.0, "textCase": "UPPER", "textDecoration": "UNDERLINE" },
                    "fills": [{ "type": "SOLID", "color": { "r": 0.96, "g": 0.97, "b": 0.99, "a": 1.0 } }]
                }
            ]
        });

        let res = import_figma_json_in_dir(dir.path(), "page-1", &dark_frame.to_string(), &[], true).unwrap();
        assert!(res.tokens_updated);
        let html = fs::read_to_string(dir.path().join(&res.frames[0].file)).unwrap();
        assert!(html.contains("position: absolute; left: 20px; top: 30px"));
        assert!(html.contains("border-radius: 12px 12px 4px 4px"));
        assert!(html.contains("radial-gradient("));
        assert!(html.contains("outline: 2px dashed"));
        assert!(html.contains("backdrop-filter: blur(16px)"));
        assert!(html.contains("inset 0px 1px 2px 0px"));
        assert!(html.contains("transform: rotate(5.00deg)"));
        assert!(html.contains("border-radius: 9999px"));
        assert!(html.contains("text-transform: uppercase"));
        assert!(html.contains("text-decoration: underline"));

        let resolved = dtcg::resolve_tokens(&studio::token_document(dir.path()).unwrap()).unwrap();
        assert_eq!(resolved.dark_colors.get("bg").map(String::as_str), Some("#0D0F14"));
    }
}
