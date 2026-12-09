use crate::checkpoints::{read_manifest_only, replace_files, text_change, FileChanges};
use crate::dtcg;
use crate::figma::{
    self, escape_html_text, make_imported_frame, next_canvas_origin, resolve_target_page,
    sanitize_slug, sha256_hex12, unique_frame_id_and_file, DesignImportResult,
    ImportedFrameSpec, ImportedFrameSummary, FRAME_GAP_PX,
};
use crate::paths::{expand_home, user_home};
use crate::schema::DesignProject;
use crate::studio;
use percent_encoding::percent_decode_str;
use regex::{Captures, Regex};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_IMPORT_FILE_BYTES: u64 = 25 * 1024 * 1024;
const MAX_LOCAL_ASSET_BYTES: u64 = 10 * 1024 * 1024;
const MAX_LOCAL_ASSETS: usize = 32;

struct ImportBatch {
    project: DesignProject,
    target_page: String,
    cursor_x: i32,
    row_y: i32,
    used_ids: HashSet<String>,
    used_files: HashSet<String>,
    changes: FileChanges,
    summaries: Vec<ImportedFrameSummary>,
    warnings: Vec<String>,
    token_doc: Option<Value>,
    tokens_updated: bool,
    token_count: u32,
    copied_assets: usize,
}

impl ImportBatch {
    fn open(project_dir: &Path, page_id: &str) -> Result<Self, String> {
        let project = read_manifest_only(project_dir)?;
        let target_page = resolve_target_page(&project, page_id);
        let (cursor_x, row_y) = next_canvas_origin(&project, &target_page);
        let used_ids = project.frames.iter().map(|f| f.id.clone()).collect();
        let used_files = project.frames.iter().map(|f| f.file.clone()).collect();
        Ok(Self {
            project,
            target_page,
            cursor_x,
            row_y,
            used_ids,
            used_files,
            changes: FileChanges::new(),
            summaries: Vec::new(),
            warnings: Vec::new(),
            token_doc: None,
            tokens_updated: false,
            token_count: 0,
            copied_assets: 0,
        })
    }

    fn push_frame(&mut self, base_slug: &str, title: String, width: i32, height: i32, html: String, note: String) {
        let (id, file) = unique_frame_id_and_file(base_slug, &mut self.used_ids, &mut self.used_files);
        text_change(&mut self.changes, file.clone(), html);
        let frame = make_imported_frame(ImportedFrameSpec {
            id: id.clone(),
            page: self.target_page.clone(),
            title: title.clone(),
            file: file.clone(),
            width,
            height,
            x: self.cursor_x,
            y: self.row_y,
            note: Some(note),
        });
        self.cursor_x = self
            .cursor_x
            .saturating_add(frame.width)
            .saturating_add(FRAME_GAP_PX);
        self.summaries.push(ImportedFrameSummary {
            id: frame.id.clone(),
            title: frame.title.clone(),
            file: frame.file.clone(),
            width: frame.width,
            height: frame.height,
        });
        self.project.frames.push(frame);
    }

    fn merge_token_patch(&mut self, project_dir: &Path, patch: &Value, added_count: u32) -> Result<(), String> {
        if self.token_doc.is_none() {
            self.token_doc = Some(studio::token_document(project_dir)?);
        }
        let doc = self.token_doc.as_mut().expect("token_doc initialized");
        let normalized = dtcg::normalize_tokens_patch(doc, patch);
        dtcg::merge_patch(doc, &normalized);
        // Validate eagerly before mutating anything.
        dtcg::resolve_tokens(doc)?;
        self.tokens_updated = true;
        self.token_count = self.token_count.saturating_add(added_count);
        Ok(())
    }

    fn finish(mut self, project_dir: &Path) -> Result<(FileChanges, DesignImportResult), String> {
        if !self.summaries.is_empty() {
            self.project.validate_for_save()?;
            let serialized = serde_json::to_string_pretty(&self.project).map_err(|e| e.to_string())?;
            text_change(&mut self.changes, "manifest.json", format!("{serialized}\n"));
        }
        if let Some(doc) = &self.token_doc {
            let _resolved = studio::token_changes(project_dir, doc, &mut self.changes)?;
        }
        Ok((
            self.changes,
            DesignImportResult {
                frames: self.summaries,
                tokens_updated: self.tokens_updated,
                token_count: self.token_count,
                warnings: self.warnings,
            },
        ))
    }
}

// ---------------------------------------------------------------------------
// Auto-detection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MarkupKind {
    Svg,
    Html,
    FigmaJson,
    TokensJson,
    TokensCss,
}

fn detect_markup_kind(kind: &str, content: &str) -> Result<MarkupKind, String> {
    let trimmed = content.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() {
        return Err("Paste or provide content to import.".into());
    }
    match kind.trim().to_ascii_lowercase().as_str() {
        "svg" => return Ok(MarkupKind::Svg),
        "html" | "htm" => return Ok(MarkupKind::Html),
        "figma" | "figma-json" => return Ok(MarkupKind::FigmaJson),
        "tokens-json" | "dtcg" | "json" => {
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if figma::is_figma_json(&val) && kind.trim().eq_ignore_ascii_case("json") {
                    return Ok(MarkupKind::FigmaJson);
                }
            }
            return Ok(MarkupKind::TokensJson);
        }
        "tokens-css" | "css" => return Ok(MarkupKind::TokensCss),
        "" | "auto" => {}
        other => {
            return Err(format!(
                "Unsupported import kind `{other}`. Expected auto, svg, html, figma-json, tokens-json, or tokens-css."
            ));
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("<svg")
        || (lower.starts_with("<?xml") && lower.contains("<svg"))
    {
        return Ok(MarkupKind::Svg);
    }
    if trimmed.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            return Ok(if figma::is_figma_json(&val) {
                MarkupKind::FigmaJson
            } else {
                MarkupKind::TokensJson
            });
        }
    }
    if lower.starts_with("<!doctype")
        || lower.starts_with("<html")
        || lower.starts_with("<head")
        || lower.starts_with("<body")
        || lower.starts_with("<div")
        || lower.starts_with("<section")
        || lower.starts_with("<main")
        || lower.starts_with("<header")
        || lower.starts_with("<article")
        || lower.starts_with("<style")
    {
        return Ok(MarkupKind::Html);
    }
    if trimmed.contains("--") && trimmed.contains('{') && trimmed.contains('}') {
        return Ok(MarkupKind::TokensCss);
    }
    if trimmed.contains('<') && trimmed.contains('>') {
        if lower.contains("<svg") && !lower.contains("<body") && !lower.contains("<html") {
            return Ok(MarkupKind::Svg);
        }
        return Ok(MarkupKind::Html);
    }
    Err("Could not detect import format. Paste SVG, HTML, Figma JSON, DTCG tokens JSON, or CSS custom properties.".into())
}

// ---------------------------------------------------------------------------
// SVG sanitization & import
// ---------------------------------------------------------------------------

fn parse_numeric_px(raw: &str) -> Option<i32> {
    let trimmed = raw.trim();
    if trimmed.ends_with('%') {
        return None;
    }
    let stripped = trimmed
        .strip_suffix("px")
        .or_else(|| trimmed.strip_suffix("pt"))
        .unwrap_or(trimmed)
        .trim();
    let val = stripped.parse::<f64>().ok()?;
    (val.is_finite() && val > 0.0).then_some(val.round() as i32)
}

fn extract_svg_attr(open_tag: &str, attr_name: &str) -> Option<String> {
    let re = Regex::new(&format!(
        r#"(?i)\b{}\s*=\s*(?:"([^"]*)"|'([^']*)')"#,
        regex::escape(attr_name)
    ))
    .ok()?;
    let caps = re.captures(open_tag)?;
    caps.get(1)
        .or_else(|| caps.get(2))
        .map(|m| m.as_str().trim().to_string())
}

fn parse_svg_dimensions(svg: &str) -> (i32, i32) {
    static SVG_OPEN: OnceLock<Regex> = OnceLock::new();
    let re = SVG_OPEN.get_or_init(|| Regex::new(r"(?is)<svg\b[^>]*>").expect("valid svg regex"));
    let Some(m) = re.find(svg) else {
        return (800, 600);
    };
    let open = m.as_str();
    let attr_w = extract_svg_attr(open, "width").and_then(|v| parse_numeric_px(&v));
    let attr_h = extract_svg_attr(open, "height").and_then(|v| parse_numeric_px(&v));
    if let (Some(w), Some(h)) = (attr_w, attr_h) {
        return (w.clamp(64, 4096), h.clamp(64, 4096));
    }
    if let Some(vb) = extract_svg_attr(open, "viewBox") {
        let nums: Vec<f64> = vb
            .split(|c: char| c.is_ascii_whitespace() || c == ',')
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<f64>().ok())
            .collect();
        if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
            return (
                (nums[2].round() as i32).clamp(64, 4096),
                (nums[3].round() as i32).clamp(64, 4096),
            );
        }
    }
    (800, 600)
}

pub(crate) fn sanitize_svg_markup(raw: &str) -> String {
    static SCRIPT_BLOCK: OnceLock<Regex> = OnceLock::new();
    static SCRIPT_SELF: OnceLock<Regex> = OnceLock::new();
    static EVENT_ATTR: OnceLock<Regex> = OnceLock::new();
    static JS_HREF: OnceLock<Regex> = OnceLock::new();

    let s = raw.trim().trim_start_matches('\u{feff}');
    let s = SCRIPT_BLOCK
        .get_or_init(|| Regex::new(r"(?is)<script\b[^>]*>.*?</script\s*>").expect("script regex"))
        .replace_all(s, "");
    let s = SCRIPT_SELF
        .get_or_init(|| Regex::new(r"(?is)<script\b[^>]*/\s*>").expect("script self regex"))
        .replace_all(&s, "");
    let s = EVENT_ATTR
        .get_or_init(|| {
            Regex::new(r#"(?is)\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#)
                .expect("event attr regex")
        })
        .replace_all(&s, "");
    let s = JS_HREF
        .get_or_init(|| {
            Regex::new(r#"(?is)\s+(?:xlink:)?href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')"#)
                .expect("js href regex")
        })
        .replace_all(&s, "");
    s.trim().to_string()
}

fn import_svg_into_batch(batch: &mut ImportBatch, title: &str, raw_svg: &str) -> Result<(), String> {
    let sanitized = sanitize_svg_markup(raw_svg);
    if !sanitized.to_ascii_lowercase().contains("<svg") {
        return Err("SVG import requires an <svg> root element.".into());
    }
    let (width, height) = parse_svg_dimensions(&sanitized);
    let clean_title = if title.trim().is_empty() {
        "Imported SVG".to_string()
    } else {
        title.trim().to_string()
    };
    let escaped_title = escape_html_text(&clean_title);
    let html = format!(
        "<!doctype html>\n\
<html lang=\"en\">\n\
<head>\n\
  <meta charset=\"utf-8\" />\n\
  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n\
  <title>{escaped_title}</title>\n\
  <link rel=\"stylesheet\" href=\"../_system/tokens.css\" />\n\
  <style>\n\
    html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; background: var(--color-bg); overflow: hidden; }}\n\
    .lane-svg-stage {{ width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }}\n\
    .lane-svg-stage > svg {{ width: 100%; height: 100%; display: block; }}\n\
  </style>\n\
</head>\n\
<body>\n\
  <div class=\"lane-svg-stage\">\n\
    {sanitized}\n\
  </div>\n\
</body>\n\
</html>\n"
    );
    let base_slug = sanitize_slug(&clean_title, "svg-frame");
    batch.push_frame(
        &base_slug,
        clean_title,
        width,
        height,
        html,
        "Imported from SVG.".into(),
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// HTML import (with safe local relative asset copying)
// ---------------------------------------------------------------------------

fn extract_html_title(html: &str) -> Option<String> {
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    let re = TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title\b[^>]*>(.*?)</title>").expect("title regex"));
    let cap = re.captures(html)?;
    let raw = cap.get(1)?.as_str().trim();
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then_some(collapsed)
}

fn infer_html_dimensions(html: &str) -> (i32, i32) {
    static VP_WIDTH: OnceLock<Regex> = OnceLock::new();
    static CSS_WIDTH: OnceLock<Regex> = OnceLock::new();
    static INLINE_WIDTH: OnceLock<Regex> = OnceLock::new();
    static CSS_HEIGHT: OnceLock<Regex> = OnceLock::new();

    if let Some(cap) = VP_WIDTH
        .get_or_init(|| Regex::new(r"(?i)content\s*=\s*[^>]*\bwidth\s*=\s*(\d{3,4})\b").expect("vp regex"))
        .captures(html)
    {
        if let Some(w) = cap.get(1).and_then(|m| m.as_str().parse::<i32>().ok()) {
            let clamped = w.clamp(64, 4096);
            return if clamped <= 450 { (clamped, 852) } else { (clamped, 832) };
        }
    }

    let css_w = CSS_WIDTH
        .get_or_init(|| {
            Regex::new(r"(?is)(?:html|body|\.frame|\.screen|#app)[^{]*\{[^}]*\b(?:max-)?width\s*:\s*(\d{3,4})px")
                .expect("css width regex")
        })
        .captures(html)
        .and_then(|c| c.get(1)?.as_str().parse::<i32>().ok())
        .or_else(|| {
            INLINE_WIDTH
                .get_or_init(|| {
                    Regex::new(r#"(?is)style\s*=\s*["'][^"']*\b(?:max-)?width\s*:\s*(\d{3,4})px"#)
                        .expect("inline width regex")
                })
                .captures(html)
                .and_then(|c| c.get(1)?.as_str().parse::<i32>().ok())
        });
    let css_h = CSS_HEIGHT
        .get_or_init(|| {
            Regex::new(r"(?is)(?:html|body|\.frame|\.screen|#app)[^{]*\{[^}]*\b(?:min-)?height\s*:\s*(\d{3,4})px")
                .expect("css height regex")
        })
        .captures(html)
        .and_then(|c| c.get(1)?.as_str().parse::<i32>().ok());

    match (css_w, css_h) {
        (Some(w), Some(h)) => (w.clamp(64, 4096), h.clamp(64, 4096)),
        (Some(w), None) if w <= 450 => (w.clamp(320, 450), 852),
        (Some(w), None) => (w.clamp(64, 4096), 832),
        _ => (1280, 832),
    }
}

fn ensure_html_shell_and_tokens(raw_html: &str, title: &str) -> String {
    let trimmed = raw_html.trim().trim_start_matches('\u{feff}');
    let lower = trimmed.to_ascii_lowercase();
    let escaped_title = escape_html_text(title);
    let tokens_link = "<link rel=\"stylesheet\" href=\"../_system/tokens.css\" />";

    if !lower.contains("<html") && !lower.contains("<body") {
        return format!(
            "<!doctype html>\n\
<html lang=\"en\">\n\
<head>\n\
  <meta charset=\"utf-8\" />\n\
  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n\
  <title>{escaped_title}</title>\n\
  {tokens_link}\n\
</head>\n\
<body>\n\
{trimmed}\n\
</body>\n\
</html>\n"
        );
    }

    if lower.contains("_system/tokens.css") {
        return trimmed.to_string();
    }

    static HEAD_OPEN: OnceLock<Regex> = OnceLock::new();
    let re = HEAD_OPEN.get_or_init(|| Regex::new(r"(?i)<head\b[^>]*>").expect("head regex"));
    if let Some(m) = re.find(trimmed) {
        let mut out = String::with_capacity(trimmed.len() + 80);
        out.push_str(&trimmed[..m.end()]);
        out.push_str("\n  ");
        out.push_str(tokens_link);
        out.push_str(&trimmed[m.end()..]);
        return out;
    }
    trimmed.to_string()
}

fn is_external_or_special_url(url: &str) -> bool {
    let t = url.trim();
    if t.is_empty() || t.starts_with('#') || t.starts_with("//") || t.starts_with('/') {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    lower.starts_with("http:")
        || lower.starts_with("https:")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with("javascript:")
        || lower.contains("_system/tokens.css")
}

fn copy_local_asset(
    batch: &mut ImportBatch,
    canon_root: &Path,
    base_dir: &Path,
    raw_ref: &str,
    copied_map: &mut BTreeMap<PathBuf, String>,
) -> Option<String> {
    if is_external_or_special_url(raw_ref) {
        return None;
    }
    let (without_hash, fragment) = raw_ref.split_once('#').unwrap_or((raw_ref, ""));
    let path_part = without_hash.split('?').next().unwrap_or("").trim();
    let decoded = percent_decode_str(path_part).decode_utf8().ok()?;
    if decoded.is_empty() || decoded.contains('\\') || decoded.contains('\0') {
        return None;
    }
    let candidate = base_dir.join(decoded.as_ref());
    let canon = fs::canonicalize(&candidate).ok()?;
    if !canon.starts_with(canon_root) || !canon.is_file() {
        return None;
    }
    let suffix = if fragment.is_empty() {
        String::new()
    } else {
        format!("#{fragment}")
    };
    if let Some(existing_rel) = copied_map.get(&canon) {
        return Some(format!("../{existing_rel}{suffix}"));
    }
    if batch.copied_assets >= MAX_LOCAL_ASSETS {
        batch.warnings.push(format!(
            "Skipped copying local asset `{raw_ref}` (max {MAX_LOCAL_ASSETS} assets per import)."
        ));
        return None;
    }
    let meta = fs::metadata(&canon).ok()?;
    if meta.len() > MAX_LOCAL_ASSET_BYTES {
        batch.warnings.push(format!(
            "Skipped oversized local asset `{raw_ref}` (> 10 MB)."
        ));
        return None;
    }
    let bytes = fs::read(&canon).ok()?;
    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|e| e.bytes().all(|b| b.is_ascii_alphanumeric()) && e.len() <= 8)
        .unwrap_or_else(|| "bin".to_string());
    let hash = sha256_hex12(&bytes);
    let rel_path = format!("assets/imported-{hash}.{ext}");
    batch.copied_assets += 1;
    copied_map.insert(canon.clone(), rel_path.clone());

    let final_bytes = if ext == "css" {
        if let Ok(css_text) = String::from_utf8(bytes.clone()) {
            let css_dir = canon.parent().unwrap_or(base_dir);
            let rewritten = rewrite_css_local_urls(batch, canon_root, css_dir, &css_text, copied_map);
            rewritten.into_bytes()
        } else {
            bytes
        }
    } else {
        bytes
    };
    batch.changes.insert(PathBuf::from(&rel_path), Some(final_bytes));
    Some(format!("../{rel_path}{suffix}"))
}

fn rewrite_css_local_urls(
    batch: &mut ImportBatch,
    canon_root: &Path,
    base_dir: &Path,
    css: &str,
    copied_map: &mut BTreeMap<PathBuf, String>,
) -> String {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    let re = URL_RE.get_or_init(|| {
        Regex::new(r#"(?i)url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)"#).expect("css url regex")
    });
    re.replace_all(css, |caps: &Captures| {
        let raw = caps
            .get(1)
            .or_else(|| caps.get(2))
            .or_else(|| caps.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        if let Some(rewritten) = copy_local_asset(batch, canon_root, base_dir, raw, copied_map) {
            format!("url(\"{rewritten}\")")
        } else {
            caps[0].to_string()
        }
    })
    .into_owned()
}

fn rewrite_html_local_assets(batch: &mut ImportBatch, source_dir: &Path, html: &str) -> String {
    let Ok(canon_root) = fs::canonicalize(source_dir) else {
        return html.to_string();
    };
    let mut copied_map = BTreeMap::new();
    static ATTR_URL: OnceLock<Regex> = OnceLock::new();
    let re = ATTR_URL.get_or_init(|| {
        Regex::new(r#"(?i)\b(src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')"#)
            .expect("html url attr regex")
    });
    let after_attrs = re
        .replace_all(html, |caps: &Captures| {
            let attr = &caps[1];
            let raw = caps.get(2).or_else(|| caps.get(3)).map(|m| m.as_str()).unwrap_or("");
            if let Some(rewritten) =
                copy_local_asset(batch, &canon_root, &canon_root, raw, &mut copied_map)
            {
                format!("{attr}=\"{rewritten}\"")
            } else {
                caps[0].to_string()
            }
        })
        .into_owned();
    rewrite_css_local_urls(batch, &canon_root, &canon_root, &after_attrs, &mut copied_map)
}

fn import_html_into_batch(
    batch: &mut ImportBatch,
    title_hint: &str,
    raw_html: &str,
    source_dir: Option<&Path>,
) {
    let title = extract_html_title(raw_html)
        .or_else(|| {
            let t = title_hint.trim();
            (!t.is_empty()).then(|| t.to_string())
        })
        .unwrap_or_else(|| "Imported HTML".to_string());
    let (width, height) = infer_html_dimensions(raw_html);
    let mut html = ensure_html_shell_and_tokens(raw_html, &title);
    if let Some(dir) = source_dir {
        html = rewrite_html_local_assets(batch, dir, &html);
    }
    let base_slug = sanitize_slug(&title, "html-frame");
    batch.push_frame(
        &base_slug,
        title,
        width,
        height,
        html,
        "Imported from HTML.".into(),
    );
}

// ---------------------------------------------------------------------------
// Design Tokens JSON import (W3C DTCG & Tokens Studio)
// ---------------------------------------------------------------------------

fn parse_css_rgb_to_hex(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let inner = lower
        .strip_prefix("rgb(")
        .or_else(|| lower.strip_prefix("rgba("))?
        .strip_suffix(')')?;
    let parts: Vec<&str> = inner
        .split(|c: char| c == ',' || c == '/' || c.is_ascii_whitespace())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() < 3 {
        return None;
    }
    let parse_chan = |s: &str| -> Option<u8> {
        let v = s.parse::<f64>().ok()?;
        Some(v.round().clamp(0.0, 255.0) as u8)
    };
    let r = parse_chan(parts[0])?;
    let g = parse_chan(parts[1])?;
    let b = parse_chan(parts[2])?;
    Some(format!("#{r:02X}{g:02X}{b:02X}"))
}

fn json_number(n: f64) -> Value {
    if n.fract().abs() < 1e-9 && n >= (i64::MIN as f64) && n <= (i64::MAX as f64) {
        json!(n.round() as i64)
    } else {
        json!(n)
    }
}

fn parse_dimension_str(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    for unit in ["rem", "px"] {
        if let Some(num_str) = trimmed.strip_suffix(unit) {
            if let Ok(n) = num_str.trim().parse::<f64>() {
                if n.is_finite() {
                    return Some(json!({ "value": json_number(n), "unit": unit }));
                }
            }
        }
    }
    None
}

fn parse_duration_str(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    for unit in ["ms", "s"] {
        if let Some(num_str) = trimmed.strip_suffix(unit) {
            if let Ok(n) = num_str.trim().parse::<f64>() {
                if n.is_finite() && n >= 0.0 {
                    return Some(json!({ "value": json_number(n), "unit": unit }));
                }
            }
        }
    }
    None
}

fn map_tokens_studio_type(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "color" => Some("color"),
        "dimension" | "spacing" | "sizing" | "borderradius" | "border-radius" | "fontsize"
        | "font-size" | "borderwidth" | "border-width" => Some("dimension"),
        "duration" => Some("duration"),
        "number" | "opacity" | "lineheight" | "line-height" => Some("number"),
        "fontweight" | "font-weight" | "fontweights" => Some("fontWeight"),
        "fontfamily" | "font-family" | "fontfamilies" => Some("fontFamily"),
        "cubicbezier" | "cubic-bezier" => Some("cubicBezier"),
        _ => None,
    }
}

fn convert_token_leaf(raw_type: Option<&str>, raw_val: &Value, count: &mut u32) -> Option<Value> {
    let kind = raw_type.and_then(map_tokens_studio_type).or_else(|| {
        let s = raw_val.as_str()?;
        if studio::normalize_hex(s).is_some() || parse_css_rgb_to_hex(s).is_some() {
            Some("color")
        } else if parse_dimension_str(s).is_some() {
            Some("dimension")
        } else if parse_duration_str(s).is_some() {
            Some("duration")
        } else {
            None
        }
    })?;

    let value = match kind {
        "color" => {
            if let Some(s) = raw_val.as_str() {
                if s.starts_with('{') && s.ends_with('}') {
                    Value::String(s.to_string())
                } else if let Some(hex) = studio::normalize_hex(s).or_else(|| parse_css_rgb_to_hex(s)) {
                    *count += 1;
                    return Some(dtcg::srgb(&hex));
                } else {
                    raw_val.clone()
                }
            } else {
                raw_val.clone()
            }
        }
        "dimension" => {
            if let Some(s) = raw_val.as_str() {
                if s.starts_with('{') && s.ends_with('}') {
                    Value::String(s.to_string())
                } else if let Some(dim) = parse_dimension_str(s) {
                    dim
                } else if let Ok(n) = s.trim().parse::<f64>() {
                    json!({ "value": json_number(n), "unit": "px" })
                } else {
                    return None;
                }
            } else if let Some(n) = raw_val.as_f64() {
                json!({ "value": json_number(n), "unit": "px" })
            } else if raw_val.get("value").is_some() && raw_val.get("unit").is_some() {
                raw_val.clone()
            } else {
                return None;
            }
        }
        "duration" => {
            if let Some(s) = raw_val.as_str() {
                parse_duration_str(s)?
            } else {
                raw_val.clone()
            }
        }
        "number" => {
            if let Some(s) = raw_val.as_str() {
                let n = s.trim().parse::<f64>().ok()?;
                json!(n)
            } else {
                raw_val.clone()
            }
        }
        _ => raw_val.clone(),
    };

    *count += 1;
    Some(json!({ "$type": kind, "$value": value }))
}

fn sanitize_token_key(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "token".into()
    } else {
        trimmed.to_string()
    }
}

fn convert_tokens_tree(
    node: &Value,
    inherited_type: Option<&str>,
    count: &mut u32,
) -> Option<Value> {
    let obj = node.as_object()?;
    let own_type = obj
        .get("$type")
        .or_else(|| obj.get("type"))
        .and_then(Value::as_str)
        .or(inherited_type);

    if let Some(val) = obj.get("$value").or_else(|| obj.get("value")) {
        return convert_token_leaf(own_type, val, count);
    }

    let mut out = Map::new();
    for (k, v) in obj {
        if k.starts_with('$') {
            continue;
        }
        let clean_k = sanitize_token_key(k);
        if let Some(converted) = convert_tokens_tree(v, own_type, count) {
            out.insert(clean_k, converted);
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn import_tokens_json_into_batch(
    batch: &mut ImportBatch,
    project_dir: &Path,
    raw_json: &str,
) -> Result<(), String> {
    let parsed: Value = serde_json::from_str(raw_json.trim().trim_start_matches('\u{feff}'))
        .map_err(|err| format!("Invalid tokens JSON: {err}"))?;
    let Some(root_obj) = parsed.as_object() else {
        return Err("Design tokens JSON must be a JSON object.".into());
    };

    // Unwrap common Tokens Studio wrapper sets (`global`, `core`) while preserving `light`/`dark`.
    let mut normalized_root = Map::new();
    let mut count = 0u32;
    for (k, v) in root_obj {
        if k.starts_with('$') {
            continue;
        }
        if matches!(k.as_str(), "global" | "core") {
            if let Some(Value::Object(inner)) = convert_tokens_tree(v, None, &mut count) {
                for (ik, iv) in inner {
                    normalized_root.insert(ik, iv);
                }
            }
        } else if let Some(converted) = convert_tokens_tree(v, None, &mut count) {
            normalized_root.insert(sanitize_token_key(k), converted);
        }
    }
    if count == 0 {
        return Err(
            "No valid W3C DTCG ($value/$type) or Tokens Studio (value/type) tokens found.".into(),
        );
    }
    batch.merge_token_patch(project_dir, &Value::Object(normalized_root), count)
}

// ---------------------------------------------------------------------------
// Design Tokens CSS import
// ---------------------------------------------------------------------------

fn strip_css_comments(css: &str) -> String {
    static COMMENT_RE: OnceLock<Regex> = OnceLock::new();
    COMMENT_RE
        .get_or_init(|| Regex::new(r"(?s)/\*.*?\*/").expect("css comment regex"))
        .replace_all(css, "")
        .into_owned()
}

#[derive(Default)]
struct CssTokenAcc {
    light_colors: Map<String, Value>,
    dark_colors: Map<String, Value>,
    shared: Map<String, Value>,
    count: u32,
}

fn insert_css_token_prop(prop_name: &str, raw_val: &str, is_dark: bool, acc: &mut CssTokenAcc) {
    let Some(stripped) = prop_name.trim().strip_prefix("--") else {
        return;
    };
    let clean_name = sanitize_token_key(stripped);
    let val = raw_val.trim().trim_end_matches("!important").trim();
    if val.is_empty() || val.contains("var(") {
        return;
    }

    if let Some(hex) = studio::normalize_hex(val).or_else(|| parse_css_rgb_to_hex(val)) {
        let role = clean_name
            .strip_prefix("color-")
            .unwrap_or(&clean_name)
            .to_string();
        let target = if is_dark {
            &mut acc.dark_colors
        } else {
            &mut acc.light_colors
        };
        target.insert(role, dtcg::srgb(&hex));
        acc.count += 1;
        return;
    }

    if let Some(dim) = parse_dimension_str(val) {
        if clean_name.starts_with("radius")
            || clean_name.starts_with("space")
            || clean_name.starts_with("spacing")
        {
            acc.shared
                .insert(clean_name, json!({ "$type": "dimension", "$value": dim }));
            acc.count += 1;
        }
        return;
    }

    if let Some(dur) = parse_duration_str(val) {
        if clean_name.starts_with("dur") || clean_name.starts_with("duration") {
            acc.shared
                .insert(clean_name, json!({ "$type": "duration", "$value": dur }));
            acc.count += 1;
        }
    }
}

fn parse_css_decl_block(body: &str, is_dark: bool, acc: &mut CssTokenAcc) {
    for raw_decl in body.split(';') {
        let Some((name, val)) = raw_decl.split_once(':') else {
            continue;
        };
        if name.trim().starts_with("--") {
            insert_css_token_prop(name, val, is_dark, acc);
        }
    }
}

fn selector_is_dark(selector: &str) -> bool {
    let lower = selector.to_ascii_lowercase();
    lower.contains("data-theme=\"dark\"")
        || lower.contains("data-theme='dark'")
        || lower.contains(".dark")
        || lower.contains(".theme-dark")
}

fn scan_css_blocks(css: &str, inherited_dark: bool, acc: &mut CssTokenAcc) {
    let bytes = css.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some(rel_open) = css[pos..].find('{') else {
            break;
        };
        let open_idx = pos + rel_open;
        let selector = css[pos..open_idx].trim();

        // Find matching closing brace accounting for nested blocks (e.g. @media).
        let mut depth = 1usize;
        let mut idx = open_idx + 1;
        while idx < bytes.len() && depth > 0 {
            match bytes[idx] {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                _ => {}
            }
            idx += 1;
        }
        let close_idx = idx.saturating_sub(1);
        let inner = &css[open_idx + 1..close_idx];
        let lower_sel = selector.to_ascii_lowercase();

        if lower_sel.starts_with("@media") {
            let media_dark = inherited_dark
                || (lower_sel.contains("prefers-color-scheme") && lower_sel.contains("dark"));
            scan_css_blocks(inner, media_dark, acc);
        } else {
            let block_dark = inherited_dark || selector_is_dark(selector);
            parse_css_decl_block(inner, block_dark, acc);
        }
        pos = idx;
    }
}

fn import_tokens_css_into_batch(
    batch: &mut ImportBatch,
    project_dir: &Path,
    raw_css: &str,
) -> Result<(), String> {
    let cleaned = strip_css_comments(raw_css);
    let mut acc = CssTokenAcc::default();
    scan_css_blocks(&cleaned, false, &mut acc);
    if acc.count == 0 {
        return Err(
            "No supported CSS custom properties (--color-*, --bg, --surface*, --text*, --accent*, --border*, --radius*, --space*) found.".into(),
        );
    }

    let mut patch = acc.shared;
    if !acc.light_colors.is_empty() {
        patch.insert("light".into(), Value::Object(acc.light_colors));
    }
    if !acc.dark_colors.is_empty() {
        patch.insert("dark".into(), Value::Object(acc.dark_colors));
    }
    batch.merge_token_patch(project_dir, &Value::Object(patch), acc.count)
}

// ---------------------------------------------------------------------------
// Figma JSON delegation into ImportBatch
// ---------------------------------------------------------------------------

fn import_figma_json_into_batch(
    batch: &mut ImportBatch,
    project_dir: &Path,
    raw_json: &str,
) -> Result<(), String> {
    // Write current manifest snapshot if previous items in this batch mutated frames.
    let (figma_changes, figma_res) =
        figma::build_figma_json_changes(project_dir, &batch.target_page, raw_json, &[], true)?;
    let existing_count = batch.project.frames.len();
    for (path, bytes) in figma_changes {
        if path == Path::new("manifest.json") {
            if let Some(raw) = bytes {
                if let Ok(updated) = serde_json::from_slice::<DesignProject>(&raw) {
                    for mut frame in updated.frames.into_iter().skip(existing_count.min(batch.project.frames.len())) {
                        // Re-anchor X/Y cleanly if other files were already added in this batch.
                        if !batch.summaries.is_empty() {
                            frame.x = batch.cursor_x;
                            frame.y = batch.row_y;
                            batch.cursor_x = batch
                                .cursor_x
                                .saturating_add(frame.width)
                                .saturating_add(FRAME_GAP_PX);
                        } else {
                            batch.cursor_x = frame.x.saturating_add(frame.width).saturating_add(FRAME_GAP_PX);
                            batch.row_y = frame.y;
                        }
                        batch.used_ids.insert(frame.id.clone());
                        batch.used_files.insert(frame.file.clone());
                        batch.project.frames.push(frame);
                    }
                }
            }
        } else if path == Path::new(crate::checkpoints::TOKENS_JSON) {
            if let Some(raw) = bytes {
                if let Ok(val) = serde_json::from_slice::<Value>(&raw) {
                    batch.token_doc = Some(val);
                    batch.tokens_updated = true;
                    batch.token_count = batch.token_count.saturating_add(figma_res.token_count);
                }
            }
        } else if path != Path::new(crate::checkpoints::TOKENS_CSS) {
            batch.changes.insert(path, bytes);
        }
    }
    batch.summaries.extend(figma_res.frames);
    batch.warnings.extend(figma_res.warnings);
    Ok(())
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

pub fn build_import_markup_changes(
    project_dir: &Path,
    page_id: &str,
    title: &str,
    kind: &str,
    content: &str,
) -> Result<(FileChanges, DesignImportResult), String> {
    let detected = detect_markup_kind(kind, content)?;
    if detected == MarkupKind::FigmaJson {
        return figma::build_figma_json_changes(project_dir, page_id, content, &[], true);
    }
    let mut batch = ImportBatch::open(project_dir, page_id)?;
    match detected {
        MarkupKind::Svg => import_svg_into_batch(&mut batch, title, content)?,
        MarkupKind::Html => import_html_into_batch(&mut batch, title, content, None),
        MarkupKind::TokensJson => import_tokens_json_into_batch(&mut batch, project_dir, content)?,
        MarkupKind::TokensCss => import_tokens_css_into_batch(&mut batch, project_dir, content)?,
        MarkupKind::FigmaJson => unreachable!("handled above"),
    }
    batch.finish(project_dir)
}

#[allow(dead_code)]
pub fn import_markup_in_dir(
    project_dir: &Path,
    page_id: &str,
    title: &str,
    kind: &str,
    content: &str,
) -> Result<DesignImportResult, String> {
    let (changes, result) = build_import_markup_changes(project_dir, page_id, title, kind, content)?;
    replace_files(project_dir, changes)?;
    Ok(result)
}

fn import_single_file(
    batch: &mut ImportBatch,
    project_dir: &Path,
    raw_path: &str,
) -> Result<(), String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid empty file path.".into());
    }
    let path = expand_home(trimmed, &user_home());
    let meta = fs::metadata(&path)
        .map_err(|err| format!("Could not access `{}`: {err}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("`{}` is not a file.", path.display()));
    }
    if meta.len() > MAX_IMPORT_FILE_BYTES {
        return Err(format!("`{}` exceeds the 25 MB import limit.", path.display()));
    }
    let content = fs::read_to_string(&path)
        .map_err(|err| format!("Could not read `{}` as UTF-8 text: {err}", path.display()))?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Imported");
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "svg" => import_svg_into_batch(batch, stem, &content),
        "html" | "htm" => {
            import_html_into_batch(batch, stem, &content, path.parent());
            Ok(())
        }
        "css" => import_tokens_css_into_batch(batch, project_dir, &content),
        "json" => {
            let parsed: Value = serde_json::from_str(content.trim().trim_start_matches('\u{feff}'))
                .map_err(|err| format!("Invalid JSON in `{}`: {err}", path.display()))?;
            if figma::is_figma_json(&parsed) {
                import_figma_json_into_batch(batch, project_dir, &content)
            } else {
                import_tokens_json_into_batch(batch, project_dir, &content)
            }
        }
        _ => Err(format!(
            "Unsupported file extension `.{ext}` for `{}`. Supported: .svg, .html, .htm, .json, .css.",
            path.file_name().and_then(|n| n.to_str()).unwrap_or(trimmed)
        )),
    }
}

pub fn build_import_files_changes(
    project_dir: &Path,
    page_id: &str,
    paths: &[String],
) -> Result<(FileChanges, DesignImportResult), String> {
    if paths.is_empty() {
        return Err("Choose at least one file to import.".into());
    }
    let mut batch = ImportBatch::open(project_dir, page_id)?;
    let mut imported_any = false;
    let mut last_err = None;
    for path in paths {
        match import_single_file(&mut batch, project_dir, path) {
            Ok(()) => imported_any = true,
            Err(err) => {
                if paths.len() == 1 {
                    return Err(err);
                }
                batch.warnings.push(err.clone());
                last_err = Some(err);
            }
        }
    }
    if !imported_any {
        return Err(last_err.unwrap_or_else(|| "No supported files were imported.".into()));
    }
    batch.finish(project_dir)
}

#[allow(dead_code)]
pub fn import_files_in_dir(
    project_dir: &Path,
    page_id: &str,
    paths: &[String],
) -> Result<DesignImportResult, String> {
    let (changes, result) = build_import_files_changes(project_dir, page_id, paths)?;
    replace_files(project_dir, changes)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::DesignCanvasPage;

    fn sample_project_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let manifest = DesignProject {
            name: "Import Demo".into(),
            summary: None,
            rounds: None,
            updated: None,
            archived: None,
            linked_repo: None,
            pages: vec![DesignCanvasPage {
                id: "page-1".into(),
                title: "Page 1".into(),
            }],
            frames: vec![],
        };
        fs::create_dir_all(dir.path().join("pages")).unwrap();
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        studio::init_default_palette_in_dir(dir.path(), "import-demo").unwrap();
        dir
    }

    #[test]
    fn imports_and_sanitizes_svg_markup_auto_detected() {
        let dir = sample_project_dir();
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 393 852" onload="alert(1)"><script>evil()</script><rect width="393" height="852" fill="#FFFFFF" onclick="bad()"/><a href="javascript:alert(2)"><text x="20" y="40">Hi</text></a></svg>"##;
        let res = import_markup_in_dir(dir.path(), "page-1", "Figma Copy", "auto", svg).unwrap();
        assert_eq!(res.frames.len(), 1);
        assert_eq!(res.frames[0].width, 393);
        assert_eq!(res.frames[0].height, 852);

        let html = fs::read_to_string(dir.path().join(&res.frames[0].file)).unwrap();
        assert!(html.contains("../_system/tokens.css"));
        assert!(html.contains("viewBox=\"0 0 393 852\""));
        assert!(!html.contains("<script"));
        assert!(!html.contains("onload="));
        assert!(!html.contains("onclick="));
        assert!(!html.contains("javascript:"));
    }

    #[test]
    fn imports_html_file_and_copies_local_assets_safely() {
        let dir = sample_project_dir();
        let src_dir = tempfile::tempdir().unwrap();
        fs::write(src_dir.path().join("hero.png"), [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]).unwrap();
        fs::write(src_dir.path().join("extra.css"), "body { background-image: url('./hero.png'); }").unwrap();
        let html_path = src_dir.path().join("landing.html");
        fs::write(
            &html_path,
            r#"<!doctype html><html><head><title>Landing Page</title><link rel="stylesheet" href="./extra.css"/></head><body><img src="./hero.png"/><img src="../outside-secret.png"/></body></html>"#,
        )
        .unwrap();

        let res = import_files_in_dir(
            dir.path(),
            "page-1",
            &[html_path.to_string_lossy().into_owned()],
        )
        .unwrap();
        assert_eq!(res.frames.len(), 1);
        assert_eq!(res.frames[0].title, "Landing Page");
        let saved = fs::read_to_string(dir.path().join(&res.frames[0].file)).unwrap();
        assert!(saved.contains("../_system/tokens.css"));
        assert!(saved.contains("../assets/imported-"));
        assert!(!saved.contains("href=\"./extra.css\""));
        // Outside traversal path must NOT be copied.
        assert!(saved.contains("src=\"../outside-secret.png\""));
    }

    #[test]
    fn imports_dtcg_and_tokens_studio_json() {
        let dir = sample_project_dir();
        let studio_json = r##"{
            "light": {
                "accent": { "value": "#7C3AED", "type": "color" },
                "bg": { "value": "#FAFAFC", "type": "color" }
            },
            "global": {
                "radius": {
                    "card": { "value": "20px", "type": "borderRadius" }
                }
            }
        }"##;
        let res = import_markup_in_dir(dir.path(), "page-1", "Tokens", "auto", studio_json).unwrap();
        assert!(res.tokens_updated);
        assert_eq!(res.token_count, 3);
        assert!(res.frames.is_empty());

        let css = fs::read_to_string(dir.path().join("_system/tokens.css")).unwrap();
        assert!(css.contains("#7C3AED"));
        assert!(css.contains("#FAFAFC"));
        assert!(css.contains("--radius-card: 20px;"));
    }

    #[test]
    fn imports_css_custom_properties_including_dark_media_query() {
        let dir = sample_project_dir();
        let css = r#"
            :root {
                --bg: #F8FAFC;
                --surface-1: #FFFFFF;
                --accent: #E11D48;
                --radius-card: 18px;
                --space-md: 16px;
            }
            @media (prefers-color-scheme: dark) {
                :root {
                    --bg: #0B1120;
                    --accent: #FB7185;
                }
            }
        "#;
        let res = import_markup_in_dir(dir.path(), "page-1", "Palette", "auto", css).unwrap();
        assert!(res.tokens_updated);
        assert!(res.token_count >= 6);

        let resolved = dtcg::resolve_tokens(&studio::token_document(dir.path()).unwrap()).unwrap();
        assert_eq!(resolved.light_colors.get("bg").map(String::as_str), Some("#F8FAFC"));
        assert_eq!(resolved.light_colors.get("accent").map(String::as_str), Some("#E11D48"));
        assert_eq!(resolved.dark_colors.get("bg").map(String::as_str), Some("#0B1120"));
        assert_eq!(resolved.dark_colors.get("accent").map(String::as_str), Some("#FB7185"));
        assert_eq!(resolved.light.get("radius-card").map(String::as_str), Some("18px"));
    }

    #[test]
    fn auto_detects_and_delegates_figma_json_file() {
        let dir = sample_project_dir();
        let src_dir = tempfile::tempdir().unwrap();
        let figma_path = src_dir.path().join("figma-export.json");
        fs::write(
            &figma_path,
            json!({
                "id": "1:1",
                "name": "Settings Sheet",
                "type": "FRAME",
                "absoluteBoundingBox": { "x": 0.0, "y": 0.0, "width": 393.0, "height": 852.0 },
                "fills": [{ "type": "SOLID", "color": { "r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0 } }],
                "children": []
            })
            .to_string(),
        )
        .unwrap();

        let res = import_files_in_dir(
            dir.path(),
            "page-1",
            &[figma_path.to_string_lossy().into_owned()],
        )
        .unwrap();
        assert_eq!(res.frames.len(), 1);
        assert_eq!(res.frames[0].title, "Settings Sheet");
    }

    #[test]
    fn imports_w3c_dtcg_json_and_mixed_multi_file_batch_without_overlap() {
        let dir = sample_project_dir();
        let src_dir = tempfile::tempdir().unwrap();
        let svg_path = src_dir.path().join("badge.svg");
        let html_path = src_dir.path().join("card.html");
        let dtcg_path = src_dir.path().join("tokens.json");

        fs::write(
            &svg_path,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#111827"/></svg>"##,
        )
        .unwrap();
        fs::write(&html_path, "<div style=\"max-width:393px\"><h1>Fragment</h1></div>").unwrap();
        fs::write(
            &dtcg_path,
            r##"{
                "light": {
                    "accent": { "$type": "color", "$value": "#0EA5E9" }
                },
                "spacing": {
                    "lg": { "$type": "dimension", "$value": { "value": 24, "unit": "px" } }
                }
            }"##,
        )
        .unwrap();

        let res = import_files_in_dir(
            dir.path(),
            "page-1",
            &[
                svg_path.to_string_lossy().into_owned(),
                html_path.to_string_lossy().into_owned(),
                dtcg_path.to_string_lossy().into_owned(),
            ],
        )
        .unwrap();
        assert_eq!(res.frames.len(), 2);
        assert!(res.tokens_updated);
        assert_eq!(res.token_count, 2);

        let manifest = read_manifest_only(dir.path()).unwrap();
        assert_eq!(manifest.frames.len(), 2);
        assert_eq!(manifest.frames[0].x, 0);
        assert_eq!(manifest.frames[1].x, 320 + FRAME_GAP_PX);
        assert_eq!(manifest.frames[1].width, 393);

        let resolved = dtcg::resolve_tokens(&studio::token_document(dir.path()).unwrap()).unwrap();
        assert_eq!(resolved.light_colors.get("accent").map(String::as_str), Some("#0EA5E9"));
        assert_eq!(resolved.light.get("spacing-lg").map(String::as_str), Some("24px"));
    }
}
