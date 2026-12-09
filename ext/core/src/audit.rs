
use crate::schema::{DesignDevice, DesignProject};
use crate::studio::{resolve_tokens_from_dir, wcag_contrast_ratio};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(PropEnum, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuditSeverity {
    Error,
    Warning,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct AuditDiagnostic {
    pub code: String,
    pub severity: AuditSeverity,
    pub target: String,
    pub message: String,
    pub hint: String,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct AuditReport {
    pub slug: String,
    pub error_count: u32,
    pub warning_count: u32,
    pub passed: bool,
    pub diagnostics: Vec<AuditDiagnostic>,
}

fn count_hex_literals(text: &str) -> usize {
    let mut count = 0;
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'#' {
            let hex_len = bytes[i + 1..]
                .iter()
                .take_while(|b| b.is_ascii_hexdigit())
                .count();
            if hex_len == 3 || hex_len == 6 || hex_len == 8 {
                let after = bytes.get(i + 1 + hex_len).copied();
                if !after.is_some_and(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
                    count += 1;
                    i += 1 + hex_len;
                    continue;
                }
            }
        }
        i += 1;
    }
    count
}

fn count_inline_hex_overrides(html: &str) -> usize {
    let mut count = 0;
    let mut rest = html;
    while let Some(idx) = rest.find("style=\"") {
        let after = &rest[idx + 7..];
        let Some(end) = after.find('"') else {
            break;
        };
        count += count_hex_literals(&after[..end]);
        rest = &after[end + 1..];
    }
    count
}

fn count_border_or_shadow_decls(html: &str) -> usize {
    static SCRIPT_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?is)<script\b[^>]*>.*?</script>").unwrap()
    });
    static DECL_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)(?:^|[;{\s"'])(border|box-shadow)\s*:\s*([^;"'}\n]+)"#).unwrap()
    });

    let without_scripts = SCRIPT_RE.replace_all(html, " ");
    DECL_RE
        .captures_iter(&without_scripts)
        .filter(|cap| {
            let prop = cap[1].trim().to_ascii_lowercase();
            let raw_val = cap[2].trim().to_ascii_lowercase();
            let val = raw_val
                .split("!important")
                .next()
                .unwrap_or("")
                .trim();
            let first = val.split_whitespace().next().unwrap_or("");
            if prop == "box-shadow" {
                !matches!(first, "" | "none" | "initial" | "unset" | "inherit" | "revert")
            } else {
                !matches!(
                    first,
                    "" | "none" | "0" | "0px" | "hidden" | "transparent" | "initial" | "unset" | "inherit" | "revert"
                )
            }
        })
        .count()
}

fn extract_style_blocks(html: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(rel_start) = lower[pos..].find("<style") {
        let start = pos + rel_start;
        let Some(gt) = lower[start..].find('>') else {
            break;
        };
        let content_start = start + gt + 1;
        if let Some(rel_end) = lower[content_start..].find("</style>") {
            let content_end = content_start + rel_end;
            blocks.push(html[content_start..content_end].to_string());
            pos = content_end + "</style>".len();
        } else {
            blocks.push(html[content_start..].to_string());
            break;
        }
    }
    blocks
}

fn extract_classic_inline_scripts(html: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(rel_start) = lower[pos..].find("<script") {
        let start = pos + rel_start;
        let after_tag = lower.as_bytes().get(start + 7).copied();
        if after_tag.is_some_and(|b| !b.is_ascii_whitespace() && b != b'>') {
            pos = start + 7;
            continue;
        }
        let Some(gt_rel) = lower[start..].find('>') else {
            break;
        };
        let open_tag = &lower[start..start + gt_rel];
        let content_start = start + gt_rel + 1;
        let Some(end_rel) = lower[content_start..].find("</script>") else {
            break;
        };
        let content_end = content_start + end_rel;
        pos = content_end + "</script>".len();
        if open_tag.contains("src=")
            || open_tag.contains("application/json")
            || open_tag.contains("application/ld+json")
            || open_tag.contains("type=\"module\"")
            || open_tag.contains("type='module'")
        {
            continue;
        }
        let code = html[content_start..content_end].trim();
        if !code.is_empty() {
            blocks.push(code.to_string());
        }
    }
    blocks
}

fn parse_svg_attr(tag: &str, attr: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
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

fn parse_svg_extent(open_tag: &str) -> (Option<f32>, Option<f32>) {
    let w = parse_svg_attr(open_tag, "width")
        .and_then(|s| s.trim_end_matches("px").parse::<f32>().ok());
    let h = parse_svg_attr(open_tag, "height")
        .and_then(|s| s.trim_end_matches("px").parse::<f32>().ok());
    if w.is_some() || h.is_some() {
        return (w, h);
    }
    if let Some(vb) = parse_svg_attr(open_tag, "viewbox") {
        let nums: Vec<f32> = vb
            .split(|c: char| c.is_ascii_whitespace() || c == ',')
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<f32>().ok())
            .collect();
        if nums.len() == 4 {
            return (Some(nums[2]), Some(nums[3]));
        }
    }
    (None, None)
}

type UnknownIconIssue = (String, String, Vec<String>);

fn inspect_frame_icons_and_svgs(html: &str) -> (Vec<UnknownIconIssue>, usize, usize) {
    let markup = strip_style_and_script_blocks(html);
    let mut unknown_icons: Vec<UnknownIconIssue> = Vec::new();
    let has_phosphor = crate::frame_server::phosphor_assets_root().is_some();

    if has_phosphor && markup.contains("<lane-icon") {
        let mut rest = markup.as_str();
        while let Some(idx) = rest.find("<lane-icon") {
            let after = &rest[idx..];
            let Some(gt) = after.find('>') else {
                break;
            };
            let tag = &after[..=gt];
            let name = parse_svg_attr(tag, "name").unwrap_or_default();
            let weight = parse_svg_attr(tag, "weight").unwrap_or_else(|| "regular".into());
            if !name.is_empty()
                && crate::frame_server::load_phosphor_svg(&weight, &name).is_none()
                && !unknown_icons.iter().any(|(n, w, _)| n == &name && w == &weight)
            {
                let suggestions = crate::frame_server::suggest_phosphor_icons(&name, 4);
                unknown_icons.push((name, weight, suggestions));
            }
            rest = &after[gt + 1..];
        }
    }

    let mut raw_small_icons = 0usize;
    let mut unstructured_large_svgs = 0usize;
    let lower = markup.to_ascii_lowercase();
    let mut pos = 0usize;
    while let Some(rel) = lower[pos..].find("<svg") {
        let start = pos + rel;
        let next_b = lower.as_bytes().get(start + 4).copied();
        if next_b.is_some_and(|b| !b.is_ascii_whitespace() && b != b'>') {
            pos = start + 4;
            continue;
        }
        let Some(gt_rel) = lower[start..].find('>') else {
            break;
        };
        let open_end = start + gt_rel;
        let open_tag = &markup[start..=open_end];
        let Some(close_rel) = lower[open_end + 1..].find("</svg>") else {
            break;
        };
        let body = &lower[open_end + 1..open_end + 1 + close_rel];
        pos = open_end + 1 + close_rel + "</svg>".len();

        let open_lower = open_tag.to_ascii_lowercase();
        if open_lower.contains("data-illustration")
            || open_lower.contains("data-chart")
            || open_lower.contains("data-animated-svg")
            || body.contains("<animatetransform")
            || body.contains("<animate ")
        {
            continue;
        }

        let (w, h) = parse_svg_extent(open_tag);
        let max_dim = w.unwrap_or(0.0).max(h.unwrap_or(0.0));
        let primitives = body.matches("<path").count()
            + body.matches("<line").count()
            + body.matches("<rect").count()
            + body.matches("<circle").count()
            + body.matches("<polygon").count()
            + body.matches("<polyline").count();

        if max_dim > 0.0 && max_dim <= 32.0 && primitives >= 1 {
            raw_small_icons += 1;
        } else if max_dim >= 120.0 && primitives >= 10 {
            unstructured_large_svgs += 1;
        }
    }

    (unknown_icons, raw_small_icons, unstructured_large_svgs)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScriptCheckInput {
    frame_index: usize,
    script_index: usize,
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScriptCheckError {
    frame_index: usize,
    #[allow(dead_code)]
    script_index: usize,
    message: String,
}

fn check_inline_scripts_batch(
    inputs: &[ScriptCheckInput],
) -> std::collections::BTreeMap<usize, String> {
    use std::io::Write;
    use std::process::Stdio;

    let mut errors = std::collections::BTreeMap::new();
    if inputs.is_empty() {
        return errors;
    }
    let Ok(payload) = serde_json::to_vec(inputs) else {
        return errors;
    };
    const SCRIPT: &str = r#"const fs = require('fs');
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
const errs = [];
for (const item of items) {
  try {
    new Function(item.code);
  } catch (e) {
    const msg = (e && e.name && e.message)
      ? `${e.name}: ${e.message}`
      : String(e || 'Inline <script> syntax error');
    errs.push({ frameIndex: item.frameIndex, scriptIndex: item.scriptIndex, message: msg });
  }
}
process.stdout.write(JSON.stringify(errs));"#;

    let Some(node_bin) = crate::paths::resolve_binary_in_paths("node", None) else {
        return errors;
    };
    let mut cmd = crate::paths::configure_command_for_program(&node_bin, &["-e", SCRIPT]);
    let Ok(mut child) = cmd
        .env("PATH", crate::paths::augmented_path_env(None))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return errors;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&payload);
    }
    let Ok(output) = child.wait_with_output() else {
        return errors;
    };
    if !output.status.success() {
        return errors;
    }
    let Ok(parsed) = serde_json::from_slice::<Vec<ScriptCheckError>>(&output.stdout) else {
        return errors;
    };
    for err in parsed {
        let summary = err
            .message
            .lines()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("Inline <script> syntax error")
            .trim()
            .to_string();
        errors.entry(err.frame_index).or_insert(summary);
    }
    errors
}

#[allow(dead_code)]
fn check_inline_script_syntax(html: &str) -> Option<String> {
    let scripts = extract_classic_inline_scripts(html);
    if scripts.is_empty() {
        return None;
    }
    let inputs: Vec<ScriptCheckInput> = scripts
        .into_iter()
        .enumerate()
        .map(|(script_index, code)| ScriptCheckInput {
            frame_index: 0,
            script_index,
            code,
        })
        .collect();
    check_inline_scripts_batch(&inputs).remove(&0)
}

fn strip_css_comments(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("*/") {
            rest = &rest[start + 2 + end + 2..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn is_external_or_virtual_ref(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed.starts_with("//")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("data:")
        || trimmed.starts_with("blob:")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("tel:")
        || trimmed.starts_with("javascript:")
        || trimmed.contains("{{")
    {
        return true;
    }
    let clean = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    clean.is_empty()
        || clean.ends_with("_system/tokens.css")
        || clean.ends_with("_system/system.css")
}

fn normalize_rel_path(base: &Path, rel: &str) -> Option<PathBuf> {
    let mut acc = base.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => acc.push(seg),
            Component::ParentDir => {
                if !acc.pop() {
                    return None;
                }
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(acc)
}

fn local_asset_exists(proj_dir: &Path, frame_file: &str, raw_ref: &str) -> bool {
    let clean = raw_ref.trim().split(['?', '#']).next().unwrap_or("").trim();
    if clean.is_empty() {
        return true;
    }
    let stripped = clean.trim_start_matches('/');
    if let Some(ref_sub) = stripped.strip_prefix("canvas-ref/") {
        if let Some(rel) = normalize_rel_path(Path::new(""), stripped) {
            if proj_dir.join(&rel).is_file() {
                return true;
            }
        }
        if let Some(rel) = normalize_rel_path(Path::new("references"), ref_sub) {
            return proj_dir.join(&rel).is_file();
        }
        return false;
    }
    let frame_parent = Path::new(frame_file).parent().unwrap_or(Path::new(""));
    let Some(resolved) = normalize_rel_path(frame_parent, clean) else {
        return false;
    };
    if proj_dir.join(&resolved).is_file() {
        return true;
    }
    // Support ../canvas-ref/... resolved to canvas-ref/...
    if let Ok(ref_sub) = resolved.strip_prefix("canvas-ref") {
        return proj_dir.join("references").join(ref_sub).is_file();
    }
    false
}

fn collect_broken_local_assets(proj_dir: &Path, frame_file: &str, html: &str) -> Vec<String> {
    static SRC_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap()
    });
    static LINK_HREF_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)<(?:link|image|use)\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')"#)
            .unwrap()
    });
    static CSS_URL_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)"#).unwrap()
    });

    let mut broken = Vec::new();
    let mut check = |raw: &str| {
        if is_external_or_virtual_ref(raw) {
            return;
        }
        if !local_asset_exists(proj_dir, frame_file, raw)
            && !broken.iter().any(|existing: &String| existing == raw)
        {
            broken.push(raw.to_string());
        }
    };

    for cap in SRC_RE.captures_iter(html) {
        if let Some(m) = cap.get(1).or_else(|| cap.get(2)) {
            check(m.as_str());
        }
    }
    for cap in LINK_HREF_RE.captures_iter(html) {
        if let Some(m) = cap.get(1).or_else(|| cap.get(2)) {
            check(m.as_str());
        }
    }
    for cap in CSS_URL_RE.captures_iter(html) {
        if let Some(m) = cap.get(1).or_else(|| cap.get(2)).or_else(|| cap.get(3)) {
            check(m.as_str());
        }
    }
    broken
}

fn is_void_html_tag(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
            | "include"
    )
}

fn is_tracked_structural_tag(tag: &str) -> bool {
    matches!(
        tag,
        "html"
            | "head"
            | "body"
            | "main"
            | "header"
            | "footer"
            | "nav"
            | "section"
            | "article"
            | "aside"
            | "div"
            | "form"
            | "ul"
            | "ol"
            | "button"
            | "a"
            | "table"
            | "style"
            | "script"
    )
}

fn check_html_balance(html: &str) -> Option<String> {
    let bytes = html.as_bytes();
    let mut i = 0;
    let mut stack: Vec<String> = Vec::new();
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if html[i..].starts_with("<!--") {
            match html[i + 4..].find("-->") {
                Some(end) => {
                    i = i + 4 + end + 3;
                    continue;
                }
                None => return Some("Unclosed HTML comment `<!--`.".into()),
            }
        }
        if html[i..].starts_with("<!") || html[i..].starts_with("<?") {
            match html[i..].find('>') {
                Some(end) => {
                    i += end + 1;
                    continue;
                }
                None => return Some("Unclosed HTML declaration.".into()),
            }
        }
        let closing = bytes.get(i + 1) == Some(&b'/');
        let name_start = if closing { i + 2 } else { i + 1 };
        let mut name_end = name_start;
        while name_end < bytes.len()
            && (bytes[name_end].is_ascii_alphanumeric() || matches!(bytes[name_end], b'-' | b':'))
        {
            name_end += 1;
        }
        if name_end == name_start {
            i += 1;
            continue;
        }
        let tag = html[name_start..name_end].to_ascii_lowercase();
        let mut j = name_end;
        let mut quote: Option<u8> = None;
        while j < bytes.len() {
            let b = bytes[j];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                quote = Some(b);
            } else if b == b'>' {
                break;
            }
            j += 1;
        }
        if j >= bytes.len() {
            return Some(format!("Unclosed `<{tag}` tag."));
        }
        let self_closing = !closing && html[name_end..j].trim_end().ends_with('/');
        i = j + 1;

        if !closing && matches!(tag.as_str(), "script" | "style") && !self_closing {
            let close_pat = format!("</{tag}");
            let lower_rest = html[i..].to_ascii_lowercase();
            let Some(rel_close) = lower_rest.find(&close_pat) else {
                return Some(format!("Unclosed `<{tag}>` block."));
            };
            let after_close = i + rel_close + close_pat.len();
            let Some(gt) = html[after_close..].find('>') else {
                return Some(format!("Malformed `</{tag}>` closing tag."));
            };
            i = after_close + gt + 1;
            continue;
        }

        if is_void_html_tag(&tag) || self_closing || !is_tracked_structural_tag(&tag) {
            continue;
        }
        if closing {
            match stack.last() {
                Some(open) if open == &tag => {
                    stack.pop();
                }
                Some(open) => {
                    return Some(format!(
                        "Mismatched closing tag `</{tag}>` while `<{open}>` is still open."
                    ));
                }
                None => {
                    return Some(format!(
                        "Unexpected closing tag `</{tag}>` with no matching `<{tag}>`."
                    ));
                }
            }
        } else {
            stack.push(tag);
        }
    }
    if let Some(unclosed) = stack.pop() {
        return Some(format!("Unclosed `<{unclosed}>` tag."));
    }
    None
}

fn has_semantic_structure(html: &str) -> bool {
    static SEMANTIC_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)<(?:main|header|nav|section|article|aside|footer|h[1-6])\b").unwrap()
    });
    SEMANTIC_RE.is_match(html)
}

fn has_hardcoded_canvas_colors(css: &str) -> bool {
    let cleaned = strip_css_comments(css);
    let mut rest = cleaned.as_str();
    while let Some(open) = rest.find('{') {
        let selector = rest[..open].trim().to_ascii_lowercase();
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            break;
        };
        let body = &after[..close];
        rest = &after[close + 1..];
        if selector.starts_with('@') {
            // Recurse into @media blocks rather than treating them as selector rules
            continue;
        }
        let targets_canvas = selector.split(',').any(|part| {
            let s = part.trim();
            matches!(s, "body" | "html" | "html, body" | ":root" | ".app" | ".screen")
        });
        if !targets_canvas {
            continue;
        }
        for decl in body.split(';') {
            let Some((prop, val)) = decl.split_once(':') else {
                continue;
            };
            let prop = prop.trim().to_ascii_lowercase();
            let val = val.trim().to_ascii_lowercase();
            if matches!(prop.as_str(), "background" | "background-color" | "color")
                && !val.contains("var(--")
                && !matches!(val.as_str(), "transparent" | "inherit" | "currentcolor" | "none")
                && (count_hex_literals(&val) > 0
                    || val.contains("rgb(")
                    || val.contains("rgba(")
                    || val.contains("hsl(")
                    || matches!(val.as_str(), "white" | "black"))
            {
                return true;
            }
        }
    }
    false
}

fn find_viewport_overflow_px(html: &str, frame_width: i32) -> Option<f64> {
    if frame_width <= 0 {
        return None;
    }
    static WIDTH_DECL_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:^|[;{\s])(min-width|width)\s*:\s*(\d+(?:\.\d+)?)px\b").unwrap()
    });
    let limit = frame_width as f64;
    let check_decls = |decls: &str| -> Option<f64> {
        for cap in WIDTH_DECL_RE.captures_iter(decls) {
            if let Ok(px) = cap[2].parse::<f64>() {
                if px > limit + 1.0 {
                    return Some(px);
                }
            }
        }
        None
    };

    // Inline styles
    let mut rest = html;
    while let Some(idx) = rest.find("style=\"") {
        let after = &rest[idx + 7..];
        let Some(end) = after.find('"') else {
            break;
        };
        if let Some(px) = check_decls(&after[..end]) {
            return Some(px);
        }
        rest = &after[end + 1..];
    }

    // <style> declaration bodies only (excludes @media (...) headers)
    for block in extract_style_blocks(html) {
        let cleaned = strip_css_comments(&block);
        let mut cursor = cleaned.as_str();
        while let Some(open) = cursor.find('{') {
            let selector = cursor[..open].trim().to_ascii_lowercase();
            let after = &cursor[open + 1..];
            if selector.starts_with("@media") || selector.starts_with("@supports") {
                cursor = after;
                continue;
            }
            let Some(close) = after.find('}') else {
                break;
            };
            if let Some(px) = check_decls(&after[..close]) {
                return Some(px);
            }
            cursor = &after[close + 1..];
        }
    }
    None
}

fn parse_explicit_css_hex_tokens(
    css: &str,
) -> (std::collections::BTreeMap<String, String>, std::collections::BTreeMap<String, String>) {
    let mut light = std::collections::BTreeMap::new();
    let mut dark = std::collections::BTreeMap::new();
    let cleaned = strip_css_comments(css);
    let mut rest = cleaned.as_str();
    while let Some(open) = rest.find('{') {
        let selector = rest[..open].trim();
        let after = &rest[open + 1..];
        if selector.starts_with("@media") {
            rest = after;
            continue;
        }
        let Some(close) = after.find('}') else {
            break;
        };
        let body = &after[..close];
        rest = &after[close + 1..];
        let is_dark = selector.contains("data-theme=\"dark\"")
            || selector.contains("data-theme='dark'")
            || selector.contains(".theme-dark")
            || selector.contains(".dark");
        let is_light = selector.contains(":root")
            || selector.contains("data-theme=\"light\"")
            || selector.contains("data-theme='light'")
            || selector.contains(".theme-light");
        let target = if is_dark && !selector.contains(":not(") {
            Some(&mut dark)
        } else if is_light && !selector.contains(":not(") {
            Some(&mut light)
        } else {
            None
        };
        if let Some(map) = target {
            for raw_line in body.split(';') {
                let line = raw_line.trim();
                if let Some((name, val)) = line.strip_prefix("--color-").and_then(|s| s.split_once(':')) {
                    if let Some(hex) = crate::studio::normalize_hex(val.trim()) {
                        map.insert(name.trim().to_string(), hex);
                    }
                }
            }
        }
    }
    (light, dark)
}

fn strip_style_and_script_blocks(html: &str) -> String {
    static SCRIPT_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?is)<script\b[^>]*>.*?</script>").unwrap()
    });
    static STYLE_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?is)<style\b[^>]*>.*?</style>").unwrap()
    });
    let no_scripts = SCRIPT_RE.replace_all(html, " ");
    STYLE_RE.replace_all(&no_scripts, " ").into_owned()
}

fn detect_flat_type_hierarchy(html: &str) -> Option<(f64, f64)> {
    static FONT_SIZE_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\bfont-size\s*:\s*(\d+(?:\.\d+)?)\s*(px|rem)\b").unwrap()
    });
    let mut distinct_tenths: Vec<u32> = Vec::new();
    let mut min_body_px: Option<f64> = None;
    let mut max_px: f64 = 0.0;

    for cap in FONT_SIZE_RE.captures_iter(html) {
        let Ok(raw) = cap[1].parse::<f64>() else {
            continue;
        };
        if !raw.is_finite() || raw <= 0.0 {
            continue;
        }
        let px = if cap[2].eq_ignore_ascii_case("rem") {
            raw * 16.0
        } else {
            raw
        };
        let key = (px * 10.0).round() as u32;
        if !distinct_tenths.contains(&key) {
            distinct_tenths.push(key);
        }
        if px > max_px {
            max_px = px;
        }
        if (11.0..=18.0).contains(&px) {
            min_body_px = Some(min_body_px.map_or(px, |cur| cur.min(px)));
        }
    }

    if distinct_tenths.len() >= 2 {
        if let Some(body) = min_body_px {
            if max_px / body < 1.55 {
                return Some((max_px, body));
            }
        }
    }
    None
}

fn detect_emoji_as_icon(html: &str) -> Option<&'static str> {
    if html.is_ascii() {
        return None;
    }
    const UI_EMOJIS: &[&str] = &[
        "🚀", "✨", "🔥", "📊", "⚙️", "⚙", "💡", "🎯", "✅", "⚡", "📈", "🔔", "🔒", "⭐",
    ];
    if !UI_EMOJIS.iter().any(|e| html.contains(e)) {
        return None;
    }
    static INTERACTIVE_INLINE_RE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| {
            regex::Regex::new(r"(?is)<(?:button|nav|a|span)\b[^>]*>([^<]*)").unwrap()
        });
    static INTERACTIVE_BLOCK_RE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| {
            regex::Regex::new(r"(?is)<(?:button|nav|a)\b[^>]*>(.*?)</(?:button|nav|a)>").unwrap()
        });
    static ICON_CLASS_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?is)<[a-z0-9-]+\b[^>]*\bclass\s*=\s*(?:"[^"]*\bicon[^"]*"|'[^']*\bicon[^']*')[^>]*>([^<]*)"#,
        )
        .unwrap()
    });

    let find_emoji = |snippet: &str| UI_EMOJIS.iter().copied().find(|e| snippet.contains(e));

    for cap in INTERACTIVE_INLINE_RE.captures_iter(html) {
        if let Some(hit) = cap.get(1).and_then(|m| find_emoji(m.as_str())) {
            return Some(hit);
        }
    }
    for cap in INTERACTIVE_BLOCK_RE.captures_iter(html) {
        if let Some(hit) = cap.get(1).and_then(|m| find_emoji(m.as_str())) {
            return Some(hit);
        }
    }
    for cap in ICON_CLASS_RE.captures_iter(html) {
        if let Some(hit) = cap.get(1).and_then(|m| find_emoji(m.as_str())) {
            return Some(hit);
        }
    }
    None
}

fn detect_placeholder_copy(lower_html: &str) -> Option<&'static str> {
    const PLACEHOLDERS: &[(&str, &str)] = &[
        ("lorem ipsum", "Lorem ipsum"),
        ("acme corp", "Acme Corp"),
        ("john doe", "John Doe"),
        ("jane doe", "Jane Doe"),
        ("feature 1", "Feature 1"),
        ("card title", "Card title"),
        ("subtitle here", "Subtitle here"),
    ];
    PLACEHOLDERS
        .iter()
        .find_map(|(needle, label)| lower_html.contains(needle).then_some(*label))
}

fn has_interactive_motion_feedback(lower_text: &str) -> bool {
    const SIGNALS: &[&str] = &[
        ":active",
        ":hover",
        "transition",
        "@keyframes",
        ".tactile",
        ".enter-stagger",
        "data-transition",
        "data-state",
    ];
    if SIGNALS.iter().any(|sig| lower_text.contains(sig)) {
        return true;
    }
    static MOTION_CLASS_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"\bclass\s*=\s*(?:"[^"]*\b(?:tactile|enter-stagger)\b[^"]*"|'[^']*\b(?:tactile|enter-stagger)\b[^']*')"#,
        )
        .unwrap()
    });
    MOTION_CLASS_RE.is_match(lower_text)
}

fn is_static_dead_ui(html: &str, lower_html: &str, lower_system_css: &str) -> bool {
    static INTERACTIVE_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)<(?:(?:button|a|input)\b|[a-z0-9-]+\b[^>]*\b(?:data-goto|role\s*=\s*["']tab["']))"#,
        )
        .unwrap()
    });
    let control_count = INTERACTIVE_RE.find_iter(html).take(3).count();
    if control_count < 3 {
        return false;
    }
    !has_interactive_motion_feedback(lower_html) && !has_interactive_motion_feedback(lower_system_css)
}

fn detect_uniform_card_grid(html: &str) -> Option<usize> {
    static CLASS_OR_ID_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\b(class|id)\s*=\s*(?:"([^"]+)"|'([^']+)')"#).unwrap()
    });
    static BORDERED_TILE_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)<(?:div|article|section|li)\b[^>]*\bstyle\s*=\s*(?:"[^"]*border\s*:[^"]*"|'[^']*border\s*:[^']*')"#,
        )
        .unwrap()
    });

    let body = strip_style_and_script_blocks(html);
    let mut card_counts: std::collections::BTreeMap<String, usize> =
        std::collections::BTreeMap::new();

    for cap in CLASS_OR_ID_RE.captures_iter(&body) {
        let attr = &cap[1];
        let val = cap
            .get(2)
            .or_else(|| cap.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        let lower_val = val.to_ascii_lowercase();
        let tokens: Vec<&str> = lower_val.split_whitespace().collect();
        let is_focal = tokens.iter().any(|tok| {
            tok.split(['-', '_']).any(|seg| {
                matches!(
                    seg,
                    "hero" | "stage" | "spotlight" | "featured" | "focal" | "banner"
                )
            })
        });
        if is_focal {
            return None;
        }
        if attr.eq_ignore_ascii_case("class") {
            let is_card_or_tile = tokens.iter().any(|tok| {
                tok.split(['-', '_'])
                    .any(|seg| matches!(seg, "card" | "tile"))
            });
            if is_card_or_tile {
                let normalized = tokens.join(" ");
                *card_counts.entry(normalized).or_insert(0) += 1;
            }
        }
    }

    let max_cards = card_counts.values().copied().max().unwrap_or(0);
    if max_cards >= 4 {
        return Some(max_cards);
    }
    let bordered_tiles = BORDERED_TILE_RE.find_iter(&body).count();
    if bordered_tiles >= 4 {
        return Some(bordered_tiles);
    }
    None
}

fn is_untouched_default_palette(proj_dir: &Path, slug: &str) -> bool {
    if slug == "starter-ios-app" || !proj_dir.join("_system/tokens.json").is_file() {
        return false;
    }
    let Ok(doc) = crate::studio::token_document(proj_dir) else {
        return false;
    };
    let Ok(resolved) = crate::dtcg::resolve_tokens(&doc) else {
        return false;
    };
    let bg = resolved
        .light
        .get("color-bg")
        .map(String::as_str)
        .unwrap_or("#FFFFFF");
    let accent = resolved
        .light
        .get("color-accent")
        .map(String::as_str)
        .unwrap_or("#2563EB");
    bg.eq_ignore_ascii_case("#FFFFFF") && accent.eq_ignore_ascii_case("#2563EB")
}

pub fn audit_project_dir(proj_dir: &Path, slug: &str) -> AuditReport {
    audit_project_frames(proj_dir, slug, None)
}

fn push_contrast_diagnostic(
    diagnostics: &mut Vec<AuditDiagnostic>,
    mode_label: &str,
    role_label: &str,
    ratio: f64,
    min_err: f64,
    min_warn: f64,
) {
    if ratio < min_err {
        diagnostics.push(AuditDiagnostic {
            code: "optical.low-contrast".into(),
            severity: AuditSeverity::Error,
            target: format!("_system/tokens.css ({mode_label})"),
            message: format!("{role_label} contrast is {ratio:.2}:1 (minimum {min_err:.1}:1)"),
            hint: "Adjust token lightness in Theme tab or run Derive OKLCH palette.".into(),
        });
    } else if ratio < min_warn {
        diagnostics.push(AuditDiagnostic {
            code: "optical.low-contrast".into(),
            severity: AuditSeverity::Warning,
            target: format!("_system/tokens.css ({mode_label})"),
            message: format!("{role_label} contrast is {ratio:.2}:1 (target >= {min_warn:.1}:1)"),
            hint: "Increase contrast margin in Theme tab for crisp legibility.".into(),
        });
    }
}

fn audit_tokens_css_drift(
    proj_dir: &Path,
    snap: &crate::studio::StudioTokensSnapshot,
    diagnostics: &mut Vec<AuditDiagnostic>,
) {
    if !proj_dir.join("_system/tokens.json").is_file() {
        return;
    }
    let Ok(css_raw) = fs::read_to_string(proj_dir.join("_system/tokens.css")) else {
        return;
    };
    let (css_light, css_dark) = parse_explicit_css_hex_tokens(&css_raw);
    let mut drifted = Vec::new();
    for role in &snap.roles {
        let light_diff = css_light
            .get(&role.key)
            .is_some_and(|hex| !hex.eq_ignore_ascii_case(&role.light_hex));
        let dark_diff = css_dark
            .get(&role.key)
            .is_some_and(|hex| !hex.eq_ignore_ascii_case(&role.dark_hex));
        if light_diff || dark_diff {
            drifted.push(role.key.as_str());
        }
    }
    if !drifted.is_empty() {
        diagnostics.push(AuditDiagnostic {
            code: "contract.tokens-drift".into(),
            severity: AuditSeverity::Warning,
            target: "_system/tokens.json".into(),
            message: format!(
                "_system/tokens.css and _system/tokens.json disagree on: {}.",
                drifted.join(", ")
            ),
            hint: "Update tokens via apply_changes tokensPatch (_system/tokens.json) so renders and Theme tab stay in sync.".into(),
        });
    }
}

fn audit_project_tokens(proj_dir: &Path, slug: &str, diagnostics: &mut Vec<AuditDiagnostic>) {
    let snap = match resolve_tokens_from_dir(proj_dir, slug) {
        Ok(snap) => snap,
        Err(error) => {
            diagnostics.push(AuditDiagnostic {
                code: "contract.invalid-tokens".into(),
                severity: AuditSeverity::Error,
                target: "_system/tokens.json".into(),
                message: error,
                hint: "Fix the token structure and aliases in _system/tokens.json.".into(),
            });
            return;
        }
    };

    push_contrast_diagnostic(diagnostics, "light", "Primary Text on App Background", snap.primary_contrast_light, 4.5, 7.0);
    push_contrast_diagnostic(diagnostics, "light", "Secondary Text on App Background", snap.secondary_contrast_light, 3.0, 4.5);
    push_contrast_diagnostic(diagnostics, "dark", "Primary Text on App Background", snap.primary_contrast_dark, 4.5, 7.0);
    push_contrast_diagnostic(diagnostics, "dark", "Secondary Text on App Background", snap.secondary_contrast_dark, 3.0, 4.5);

    if let (Some(act_bg), Some(act_txt)) = (
        snap.roles.iter().find(|r| r.key == "action-primary-bg"),
        snap.roles.iter().find(|r| r.key == "action-primary-text"),
    ) {
        let light_cta = wcag_contrast_ratio(&act_bg.light_hex, &act_txt.light_hex);
        let dark_cta = wcag_contrast_ratio(&act_bg.dark_hex, &act_txt.dark_hex);
        push_contrast_diagnostic(diagnostics, "light", "Primary Action CTA", light_cta, 4.5, 4.5);
        push_contrast_diagnostic(diagnostics, "dark", "Primary Action CTA", dark_cta, 4.5, 4.5);
    }

    if let Some(bg) = snap.roles.iter().find(|r| r.key == "bg") {
        if bg.light_hex.eq_ignore_ascii_case(&bg.dark_hex) {
            diagnostics.push(AuditDiagnostic {
                code: "theme.dark-mode-parity".into(),
                severity: AuditSeverity::Warning,
                target: "_system/tokens.json".into(),
                message: format!(
                    "Light and Dark `--color-bg` are identical ({}).",
                    bg.light_hex
                ),
                hint: "Differentiate `dark.bg` and dark surface/text roles in _system/tokens.json.".into(),
            });
        }
    }

    // Detect drift when _system/tokens.css was edited directly with explicit hex values
    // without updating _system/tokens.json (skip non-hex values like oklch/display-p3).
    audit_tokens_css_drift(proj_dir, &snap, diagnostics);
}

struct FrameAuditContext<'a> {
    proj_dir: &'a Path,
    has_tokens_file: bool,
    system_css: &'a str,
    lower_system_css: &'a str,
}

fn audit_frame_contract(
    ctx: &FrameAuditContext<'_>,
    frame: &crate::schema::DesignFrame,
    html: &str,
    diagnostics: &mut Vec<AuditDiagnostic>,
) {
    if !html.contains("tokens.css") {
        diagnostics.push(AuditDiagnostic {
            code: "contract.missing-stylesheets".into(),
            severity: AuditSeverity::Error,
            target: frame.file.clone(),
            message: format!("Frame `{}` does not link `_system/tokens.css`.", frame.title),
            hint: "Add <link rel=\"stylesheet\" href=\"../_system/tokens.css\"> in <head>.".into(),
        });
    }

    for broken in collect_broken_local_assets(ctx.proj_dir, &frame.file, html) {
        diagnostics.push(AuditDiagnostic {
            code: "asset.broken-path".into(),
            severity: AuditSeverity::Error,
            target: frame.file.clone(),
            message: format!("Missing local asset or reference `{broken}`."),
            hint: "Create/crop the asset into assets/ or fix the relative path.".into(),
        });
    }

    if let Some(err_msg) = check_html_balance(html) {
        diagnostics.push(AuditDiagnostic {
            code: "html.malformed".into(),
            severity: AuditSeverity::Error,
            target: frame.file.clone(),
            message: format!("Frame `{}` has malformed HTML: {err_msg}", frame.title),
            hint: "Close all open tags and remove stray closing tags.".into(),
        });
    } else if !has_semantic_structure(html) {
        diagnostics.push(AuditDiagnostic {
            code: "html.missing-structure".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` lacks semantic landmarks (<main>/<header>/<section>) or headings (<h1>-<h6>).",
                frame.title
            ),
            hint: "Use semantic landmarks and headings so hierarchy and handoff stay clean.".into(),
        });
    }

    if let Some(overflow_px) = find_viewport_overflow_px(html, frame.width) {
        diagnostics.push(AuditDiagnostic {
            code: "layout.viewport-overflow".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` sets fixed width {overflow_px:.0}px exceeding frame width {}px.",
                frame.title, frame.width
            ),
            hint: "Use 100%, max-width, or values within the frame viewport width.".into(),
        });
    }
}

fn audit_frame_colors_and_safe_area(
    ctx: &FrameAuditContext<'_>,
    frame: &crate::schema::DesignFrame,
    html: &str,
    diagnostics: &mut Vec<AuditDiagnostic>,
) {
    let style_blocks = extract_style_blocks(html);
    let combined_css = style_blocks.join("\n");
    let uses_color_vars = html.contains("var(--color-");
    let css_hex_count = count_hex_literals(&combined_css);
    if ctx.has_tokens_file
        && (has_hardcoded_canvas_colors(&combined_css) || (!uses_color_vars && css_hex_count >= 4))
    {
        diagnostics.push(AuditDiagnostic {
            code: "tokens.hardcoded-canvas".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` hardcodes canvas/theme colors instead of var(--color-*) tokens.",
                frame.title
            ),
            hint: "Use var(--color-bg), var(--color-surface-1), and var(--color-text-primary) from _system/tokens.css.".into(),
        });
    }

    if !uses_color_vars && css_hex_count >= 3 {
        let lower_css = combined_css.to_ascii_lowercase();
        let has_dark_rules = lower_css.contains("data-theme=\"dark\"")
            || lower_css.contains("data-theme='dark'")
            || lower_css.contains(".dark")
            || lower_css.contains(".theme-dark")
            || lower_css.contains("prefers-color-scheme: dark");
        if !has_dark_rules {
            diagnostics.push(AuditDiagnostic {
                code: "theme.dark-mode-parity".into(),
                severity: AuditSeverity::Warning,
                target: frame.file.clone(),
                message: format!(
                    "Frame `{}` hardcodes {css_hex_count} CSS hex colors with no var(--color-*) tokens or dark-mode overrides.",
                    frame.title
                ),
                hint: "Consume var(--color-*) variables so Light and Dark modes work automatically.".into(),
            });
        }
    }

    if frame.device == DesignDevice::Ios {
        let has_safe = html.contains("safe-area-inset")
            || html.contains("ios-safe-")
            || html.contains("--safe-top")
            || html.contains("--safe-bottom")
            || ctx.system_css.contains("safe-area-inset");
        if !has_safe {
            diagnostics.push(AuditDiagnostic {
                code: "contract.safe-area".into(),
                severity: AuditSeverity::Warning,
                target: frame.file.clone(),
                message: format!("iOS frame `{}` lacks safe-area inset handling.", frame.title),
                hint: "Reserve safe areas using var(--safe-top, 54px) / var(--safe-bottom, 34px) or env(safe-area-inset-top/bottom).".into(),
            });
        }
    }
}

fn audit_frame_icons_and_taste(
    ctx: &FrameAuditContext<'_>,
    frame: &crate::schema::DesignFrame,
    html: &str,
    diagnostics: &mut Vec<AuditDiagnostic>,
) {
    let inline_hex = count_inline_hex_overrides(html);
    if inline_hex >= 3 {
        diagnostics.push(AuditDiagnostic {
            code: "slop.raw-hex-inline".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!("Frame `{}` has {inline_hex} hardcoded inline hex colors.", frame.title),
            hint: "Replace inline hex values with semantic var(--color-*) tokens.".into(),
        });
    }

    let boxes = count_border_or_shadow_decls(html);
    if boxes >= 6 {
        diagnostics.push(AuditDiagnostic {
            code: "slop.boxitis".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` has {boxes} inline border/box-shadow declarations (possible card-inside-card boxitis).",
                frame.title
            ),
            hint: "Use spacing and subtle surface stepping instead of nested borders.".into(),
        });
    }

    if let Some((max_px, body_px)) = detect_flat_type_hierarchy(html) {
        diagnostics.push(AuditDiagnostic {
            code: "taste.flat-type-hierarchy".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` has flat type hierarchy ({max_px:.0}px max vs {body_px:.0}px body, ratio {:.2}x < 1.55x).",
                frame.title,
                max_px / body_px
            ),
            hint: "Increase display-to-body font-size contrast (>=1.6x) and tighten display tracking (--tracking-display).".into(),
        });
    }

    if let Some(emoji) = detect_emoji_as_icon(html) {
        diagnostics.push(AuditDiagnostic {
            code: "taste.emoji-as-icon".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` uses UI-substitute emoji `{emoji}` inside interactive or icon markup.",
                frame.title
            ),
            hint: "Replace emoji icons with crisp inline SVG or a living animated SVG (or connected motion MCP plugin).".into(),
        });
    }

    let (unknown_icons, raw_small_icons, unstructured_large_svgs) =
        inspect_frame_icons_and_svgs(html);
    for (name, weight, suggestions) in unknown_icons {
        let suggest_text = if suggestions.is_empty() {
            String::new()
        } else {
            format!(" Closest Phosphor icons: {}.", suggestions.join(", "))
        };
        diagnostics.push(AuditDiagnostic {
            code: "icon.unknown-phosphor".into(),
            severity: AuditSeverity::Error,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` references unknown Phosphor icon `<lane-icon name=\"{name}\" weight=\"{weight}\">`.{suggest_text}",
                frame.title
            ),
            hint: "Use a valid official Phosphor icon name (regular, bold, light, thin, fill, duotone).".into(),
        });
    }
    if raw_small_icons >= 2 {
        diagnostics.push(AuditDiagnostic {
            code: "icon.raw-svg-icon".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` hand-codes {raw_small_icons} raw inline <svg> UI icons instead of official Phosphor <lane-icon>.",
                frame.title
            ),
            hint: "Replace hand-coded UI <svg> icons with `<lane-icon name=\"...\" size=\"18\" weight=\"regular|bold|fill|duotone\"></lane-icon>` (Phosphor Icons only).".into(),
        });
    }
    if unstructured_large_svgs > 0 {
        diagnostics.push(AuditDiagnostic {
            code: "svg.unstructured-large".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` embeds {unstructured_large_svgs} large unstructured hand-drawn inline <svg> (e.g. fake map or illustration).",
                frame.title
            ),
            hint: "Use real interactive maps (Leaflet/MapLibre monochrome tiles), 2K BiRefNet cutouts (generate_asset), animated SVGs (or connected motion MCP plugin), or WebGPU/Canvas instead of hand-drawn large SVGs.".into(),
        });
    }

    let lower_html = html.to_ascii_lowercase();
    if let Some(copy) = detect_placeholder_copy(&lower_html) {
        diagnostics.push(AuditDiagnostic {
            code: "taste.placeholder-copy".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!("Frame `{}` contains placeholder copy (`{copy}`).", frame.title),
            hint: "Replace filler text with realistic, domain-specific copy.".into(),
        });
    }

    if is_static_dead_ui(html, &lower_html, ctx.lower_system_css) {
        diagnostics.push(AuditDiagnostic {
            code: "taste.static-dead-ui".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` has 3+ interactive controls with no hover/active or motion feedback.",
                frame.title
            ),
            hint: "Add tactile press/hover states (:active, .tactile, transition, @keyframes, or data-transition).".into(),
        });
    }

    if let Some(tile_count) = detect_uniform_card_grid(html) {
        diagnostics.push(AuditDiagnostic {
            code: "taste.uniform-card-grid".into(),
            severity: AuditSeverity::Warning,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` repeats {tile_count} identical card/tile blocks without a distinct focal hero section.",
                frame.title
            ),
            hint: "Introduce a dominant focal hero stage (45%+ viewport) or group secondary rows instead of a uniform card grid.".into(),
        });
    }
}

fn audit_project_manifest(
    ctx: &FrameAuditContext<'_>,
    slug: &str,
    only_frame_ids: Option<&[String]>,
    diagnostics: &mut Vec<AuditDiagnostic>,
) {
    let manifest_path = ctx.proj_dir.join("manifest.json");
    let Ok(raw) = fs::read_to_string(&manifest_path) else {
        return;
    };
    let project = match serde_json::from_str::<DesignProject>(&raw) {
        Ok(project) => project,
        Err(err) if raw.contains("\"frames\"") => {
            diagnostics.push(AuditDiagnostic {
                code: "contract.invalid-manifest".into(),
                severity: AuditSeverity::Error,
                target: "manifest.json".into(),
                message: format!("Cannot parse manifest.json: {err}"),
                hint: "Keep manifest.json valid; frame `status` must be `draft`, `approved`, or `rejected`.".into(),
            });
            return;
        }
        Err(_) => return,
    };

    if !project.frames.is_empty() && is_untouched_default_palette(ctx.proj_dir, slug) {
        diagnostics.push(AuditDiagnostic {
            code: "taste.default-palette-untouched".into(),
            severity: AuditSeverity::Warning,
            target: "_system/tokens.json".into(),
            message: "Light palette still uses the untouched default #FFFFFF background and #2563EB accent.".into(),
            hint: "Define a domain-appropriate palette via tokensPatch on _system/tokens.json (tinted neutrals + intentional brand accent, Light & Dark parity).".into(),
        });
    }

    let mut pending_scripts: Vec<ScriptCheckInput> = Vec::new();
    for (frame_index, frame) in project.frames.iter().enumerate() {
        if only_frame_ids.is_some_and(|filter| !filter.iter().any(|id| id == &frame.id)) {
            continue;
        }
        let Ok(html) = crate::frame_server::load_frame_html_in_dir(ctx.proj_dir, &frame.file) else {
            diagnostics.push(AuditDiagnostic {
                code: "contract.missing-frame".into(),
                severity: AuditSeverity::Error,
                target: frame.file.clone(),
                message: format!("Cannot read HTML for frame `{}`.", frame.title),
                hint: "Check the frame's file path in manifest.json.".into(),
            });
            continue;
        };

        audit_frame_contract(ctx, frame, &html, diagnostics);
        audit_frame_colors_and_safe_area(ctx, frame, &html, diagnostics);
        audit_frame_icons_and_taste(ctx, frame, &html, diagnostics);

        for (script_index, code) in extract_classic_inline_scripts(&html).into_iter().enumerate() {
            pending_scripts.push(ScriptCheckInput {
                frame_index,
                script_index,
                code,
            });
        }
    }

    for (frame_index, script_err) in check_inline_scripts_batch(&pending_scripts) {
        let frame = &project.frames[frame_index];
        diagnostics.push(AuditDiagnostic {
            code: "script.syntax-error".into(),
            severity: AuditSeverity::Error,
            target: frame.file.clone(),
            message: format!(
                "Frame `{}` inline <script> failed JS syntax check: {script_err}",
                frame.title
            ),
            hint: "Fix the JavaScript syntax error so interactive controls, physics, and WebGL shaders run cleanly.".into(),
        });
    }
}

pub fn audit_project_frames(
    proj_dir: &Path,
    slug: &str,
    only_frame_ids: Option<&[String]>,
) -> AuditReport {
    let mut diagnostics = Vec::new();
    audit_project_tokens(proj_dir, slug, &mut diagnostics);

    let system_css =
        fs::read_to_string(proj_dir.join("_system").join("system.css")).unwrap_or_default();
    let lower_system_css = system_css.to_ascii_lowercase();
    let ctx = FrameAuditContext {
        proj_dir,
        has_tokens_file: proj_dir.join("_system/tokens.css").is_file()
            || proj_dir.join("_system/tokens.json").is_file(),
        system_css: &system_css,
        lower_system_css: &lower_system_css,
    };
    audit_project_manifest(&ctx, slug, only_frame_ids, &mut diagnostics);

    let error_count = diagnostics
        .iter()
        .filter(|d| d.severity == AuditSeverity::Error)
        .count() as u32;
    let warning_count = diagnostics
        .iter()
        .filter(|d| d.severity == AuditSeverity::Warning)
        .count() as u32;

    AuditReport {
        slug: slug.to_string(),
        error_count,
        warning_count,
        passed: error_count == 0,
        diagnostics,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::studio::{apply_token_in_dir, TokenMode};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lane-audit-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn clean_project_passes_audit() {
        let dir = temp_dir("clean");
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Clean","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top: env(safe-area-inset-top)\"><h1>Hello</h1></body>",
        )
        .unwrap();

        let report = audit_project_dir(&dir, "clean");
        assert!(report.passed);
        assert_eq!(report.error_count, 0);
        assert_eq!(report.warning_count, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn broken_project_flags_contrast_missing_css_and_inline_hex() {
        let dir = temp_dir("broken");
        fs::create_dir_all(dir.join("pages")).unwrap();
        let _ = apply_token_in_dir(&dir, "broken", TokenMode::Light, "text-primary", "#E5E5E5").unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Broken","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            "<!doctype html><body><div style=\"color:#111111;background:#222222;border-color:#333333\">Hi</div></body>",
        )
        .unwrap();

        let report = audit_project_dir(&dir, "broken");
        assert!(!report.passed);
        assert!(report.diagnostics.iter().any(|d| d.code == "optical.low-contrast"));
        assert!(report.diagnostics.iter().any(|d| d.code == "contract.missing-stylesheets"));
        assert!(report.diagnostics.iter().any(|d| d.code == "slop.raw-hex-inline"));
        assert!(report.diagnostics.iter().all(|d| !d.hint.contains("ios-27-glass")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_top_css_var_satisfies_ios_safe_area_audit() {
        let dir = temp_dir("safe-var");
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"SafeVar","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top: var(--safe-top, 54px); padding-bottom: var(--safe-bottom, 34px)\"><h1>Hello</h1></body>",
        )
        .unwrap();

        let report = audit_project_dir(&dir, "safe-var");
        assert!(report.passed);
        assert_eq!(report.warning_count, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_broken_assets_malformed_html_overflow_hardcoded_canvas_and_dark_parity() {
        let dir = temp_dir("inline-checks");
        fs::create_dir_all(dir.join("pages")).unwrap();
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::create_dir_all(dir.join("references")).unwrap();
        fs::write(dir.join("assets/ok.png"), b"png").unwrap();
        fs::write(dir.join("references/ref.png"), b"png").unwrap();
        let _ = crate::studio::init_default_palette_in_dir(&dir, "inline-checks").unwrap();
        // Make dark bg identical to light bg to trigger dark-mode parity
        let _ = apply_token_in_dir(&dir, "inline-checks", TokenMode::Dark, "bg", "#FFFFFF").unwrap();
        let _ = apply_token_in_dir(&dir, "inline-checks", TokenMode::Dark, "text-primary", "#131315").unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Checks","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            concat!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\">",
                "<style>body { background: #ffffff; color: #111111; } .card { background: #fafafa; width: 460px; border-color: #cccccc; }</style>",
                "</head><body style=\"padding-top: var(--safe-top, 54px)\">",
                "<main><img src=\"../assets/ok.png\"><img src=\"../assets/missing.png\"><img src=\"canvas-ref/ref.png\"><img src=\"canvas-ref/ghost.png\">",
                "<div><span>unclosed</main></body>"
            ),
        )
        .unwrap();

        let report = audit_project_dir(&dir, "inline-checks");
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"asset.broken-path"), "{codes:?}");
        assert!(report.diagnostics.iter().any(|d| d.message.contains("../assets/missing.png")));
        assert!(report.diagnostics.iter().any(|d| d.message.contains("canvas-ref/ghost.png")));
        assert!(!report.diagnostics.iter().any(|d| d.message.contains("../assets/ok.png")));
        assert!(!report.diagnostics.iter().any(|d| d.message.contains("canvas-ref/ref.png")));
        assert!(codes.contains(&"html.malformed"), "{codes:?}");
        assert!(codes.contains(&"layout.viewport-overflow"), "{codes:?}");
        assert!(codes.contains(&"tokens.hardcoded-canvas"), "{codes:?}");
        assert!(codes.contains(&"theme.dark-mode-parity"), "{codes:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_token_drift_between_tokens_css_and_tokens_json() {
        let dir = temp_dir("token-drift");
        fs::create_dir_all(dir.join("pages")).unwrap();
        let _ = crate::studio::init_default_palette_in_dir(&dir, "token-drift").unwrap();
        // Simulate an agent editing tokens.css directly without updating tokens.json.
        let css = fs::read_to_string(dir.join("_system/tokens.css")).unwrap();
        fs::write(
            dir.join("_system/tokens.css"),
            css.replace("--color-accent: #2563EB;", "--color-accent: #C96442;"),
        )
        .unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Drift","pages":[{"id":"p1","title":"P1"}],"frames":[]}"#,
        )
        .unwrap();

        let report = audit_project_dir(&dir, "token-drift");
        assert!(
            report.diagnostics.iter().any(|d| d.code == "contract.tokens-drift" && d.message.contains("accent")),
            "{:?}",
            report.diagnostics
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_invalid_manifest_frame_status_instead_of_silently_passing() {
        let dir = temp_dir("invalid-manifest");
        fs::create_dir_all(dir.join("_system")).unwrap();
        crate::studio::init_default_palette_in_dir(&dir, "invalid-manifest").unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Bad","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"ready"}]}"#,
        )
        .unwrap();

        let report = audit_project_dir(&dir, "invalid-manifest");
        assert!(!report.passed);
        assert!(
            report
                .diagnostics
                .iter()
                .any(|d| d.code == "contract.invalid-manifest"),
            "{:?}",
            report.diagnostics
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_all_six_taste_rules_with_warning_severity() {
        let dir = temp_dir("taste-all");
        fs::create_dir_all(dir.join("pages")).unwrap();
        crate::studio::init_default_palette_in_dir(&dir, "taste-all").unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Taste","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            concat!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\">",
                "<style>h1 { font-size: 18px; } p { font-size: 14px; } body { background: var(--color-bg); color: var(--color-text-primary); }</style>",
                "</head><body style=\"padding-top: var(--safe-top, 54px)\"><main>",
                "<h1>Acme Corp</h1><p>Subtitle here</p>",
                "<button>🚀 Launch</button><a href=\"#\">Docs</a><input type=\"text\" />",
                "<div class=\"card\">1</div><div class=\"card\">2</div><div class=\"card\">3</div><div class=\"card\">4</div>",
                "</main></body>"
            ),
        )
        .unwrap();

        let report = audit_project_dir(&dir, "taste-all");
        assert!(report.passed, "taste checks must be warnings, not errors");
        for code in [
            "taste.default-palette-untouched",
            "taste.flat-type-hierarchy",
            "taste.emoji-as-icon",
            "taste.placeholder-copy",
            "taste.static-dead-ui",
            "taste.uniform-card-grid",
        ] {
            let diag = report
                .diagnostics
                .iter()
                .find(|d| d.code == code)
                .unwrap_or_else(|| panic!("expected `{code}` in {:?}", report.diagnostics));
            assert_eq!(diag.severity, AuditSeverity::Warning);
        }

        // Starter template slug skips taste.default-palette-untouched.
        let starter_report = audit_project_dir(&dir, "starter-ios-app");
        assert!(
            !starter_report
                .diagnostics
                .iter()
                .any(|d| d.code == "taste.default-palette-untouched"),
            "starter-ios-app should skip taste.default-palette-untouched"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn crafted_screen_clears_all_taste_warnings() {
        let dir = temp_dir("taste-clean");
        fs::create_dir_all(dir.join("pages")).unwrap();
        crate::studio::derive_palette_in_dir(&dir, "taste-clean", "#D97706", TokenMode::Light)
            .unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Roastery","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/home.html"),
            concat!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\">",
                "<style>h1 { font-size: 36px; } p { font-size: 15px; } body { background: var(--color-bg); color: var(--color-text-primary); } button:active { transform: scale(0.96); }</style>",
                "</head><body style=\"padding-top: var(--safe-top, 54px)\"><main>",
                "<section class=\"ios-hero-stage\"><h1>Single Origin</h1><p>Fresh roast shipped 🚀 weekly.</p></section>",
                "<button data-goto=\"bag\">Order</button><button>Roasts</button><button>Account</button>",
                "<div class=\"card\">A</div><div class=\"card\">B</div><div class=\"card\">C</div><div class=\"card\">D</div>",
                "</main></body>"
            ),
        )
        .unwrap();

        let report = audit_project_dir(&dir, "taste-clean");
        assert!(report.passed);
        assert!(
            !report
                .diagnostics
                .iter()
                .any(|d| d.code.starts_with("taste.")),
            "expected zero taste warnings, got {:?}",
            report.diagnostics
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flags_invalid_phosphor_raw_svg_large_svg_and_broken_script() {
        let dir = temp_dir("icons-and-script");
        fs::create_dir_all(dir.join("pages")).unwrap();
        crate::studio::derive_palette_in_dir(&dir, "icons-and-script", "#2563EB", TokenMode::Dark)
            .unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Icons","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Home","file":"pages/home.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        let big_svg_paths = "<line x1=\"0\" y1=\"0\" x2=\"100\" y2=\"100\"/>".repeat(12);
        let html = format!(
            concat!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head>",
                "<body style=\"padding-top: var(--safe-top, 54px); background: var(--color-bg); color: var(--color-text-primary);\">",
                "<lane-icon name=\"not-a-real-phosphor-icon\" weight=\"regular\"></lane-icon>",
                "<svg width=\"16\" height=\"16\"><path d=\"M0 0h16\"/></svg>",
                "<svg width=\"18\" height=\"18\"><path d=\"M0 0h18\"/></svg>",
                "<svg viewBox=\"0 0 400 300\">{}</svg>",
                "<script>const broken = {{;</script>",
                "</body>"
            ),
            big_svg_paths
        );
        fs::write(dir.join("pages/home.html"), html).unwrap();

        let report = audit_project_dir(&dir, "icons-and-script");
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(codes.contains(&"script.syntax-error"), "{codes:?}");
        assert!(codes.contains(&"icon.raw-svg-icon"), "{codes:?}");
        assert!(codes.contains(&"svg.unstructured-large"), "{codes:?}");
        if crate::frame_server::phosphor_assets_root().is_some() {
            assert!(codes.contains(&"icon.unknown-phosphor"), "{codes:?}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_border_none_resets_and_script_template_lane_icons() {
        let dir = temp_dir("false-positive-guards");
        fs::create_dir_all(dir.join("pages")).unwrap();
        crate::studio::derive_palette_in_dir(&dir, "false-positive-guards", "#0F766E", TokenMode::Dark)
            .unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"name":"Clean","pages":[{"id":"p1","title":"P1"}],"frames":[{"id":"f1","page":"p1","title":"Clean","file":"pages/clean.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"}]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("pages/clean.html"),
            concat!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\">",
                "<style>body { background: var(--color-bg); color: var(--color-text-primary); } h1 { font-size: 36px; } p { font-size: 15px; } button { border: none; box-shadow: none; } button:active { transform: scale(0.96); }</style>",
                "</head><body style=\"padding-top: var(--safe-top, 54px)\"><main>",
                "<h1>Clean</h1><p>Zero boxitis.</p>",
                "<button style=\"border:none;\">A</button><button style=\"border: 0;\">B</button>",
                "<button style=\"border:none;\">C</button><button style=\"border:none;\">D</button>",
                "<button style=\"border:none;\">E</button><button style=\"border:none;\">F</button>",
                "<button style=\"box-shadow: none;\">G</button>",
                "<script>const tpl = '<lane-icon name=\"' + iconName + '\" weight=\"regular\"></lane-icon>';</script>",
                "</main></body>"
            ),
        )
        .unwrap();

        let report = audit_project_dir(&dir, "false-positive-guards");
        let codes: Vec<&str> = report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(!codes.contains(&"slop.boxitis"), "border:none should not trigger slop.boxitis: {codes:?}");
        assert!(!codes.contains(&"icon.unknown-phosphor"), "script templates should not trigger icon.unknown-phosphor: {codes:?}");
        assert!(report.passed, "expected clean report, got {:?}", report.diagnostics);

        // Positive boxitis check: real box-shadows starting with 0 x-offset MUST still trigger slop.boxitis
        fs::write(
            dir.join("pages/clean.html"),
            concat!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\">",
                "<style>body { background: var(--color-bg); color: var(--color-text-primary); } h1 { font-size: 36px; } p { font-size: 15px; } button:active { transform: scale(0.96); }</style>",
                "</head><body style=\"padding-top: var(--safe-top, 54px)\"><main><h1>Boxy</h1><p>Too many shadows.</p>",
                "<div style=\"box-shadow: 0 4px 12px rgba(0,0,0,0.1);\">1</div>",
                "<div style=\"box-shadow: 0px 2px 8px rgba(0,0,0,0.1);\">2</div>",
                "<div style=\"box-shadow: 0 1px 4px rgba(0,0,0,0.1);\">3</div>",
                "<div style=\"border: 1px solid var(--color-border-subtle);\">4</div>",
                "<div style=\"border: 1px solid var(--color-border-subtle);\">5</div>",
                "<div style=\"border: 1px solid var(--color-border-subtle);\">6</div>",
                "</main></body>"
            ),
        )
        .unwrap();
        let boxy_report = audit_project_dir(&dir, "false-positive-guards");
        let boxy_codes: Vec<&str> = boxy_report.diagnostics.iter().map(|d| d.code.as_str()).collect();
        assert!(boxy_codes.contains(&"slop.boxitis"), "real 0-offset box-shadows and borders must trigger slop.boxitis: {boxy_codes:?}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batches_inline_script_syntax_checks_across_multiple_frames() {
        let dir = temp_dir("batched-scripts");
        fs::create_dir_all(dir.join("pages")).unwrap();
        crate::studio::derive_palette_in_dir(&dir, "batched-scripts", "#2563EB", TokenMode::Light)
            .unwrap();
        fs::write(
            dir.join("manifest.json"),
            concat!(
                r#"{"name":"Batched","pages":[{"id":"p1","title":"P1"}],"frames":["#,
                r#"{"id":"f1","page":"p1","title":"Ok One","file":"pages/ok-1.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":0,"y":0,"round":1,"status":"draft"},"#,
                r#"{"id":"f2","page":"p1","title":"Bad One","file":"pages/bad-1.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":420,"y":0,"round":1,"status":"draft"},"#,
                r#"{"id":"f3","page":"p1","title":"Ok Two","file":"pages/ok-2.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":840,"y":0,"round":1,"status":"draft"},"#,
                r#"{"id":"f4","page":"p1","title":"Bad Two","file":"pages/bad-2.html","device":"ios","profile":"iphone-15","width":393,"height":852,"x":1260,"y":0,"round":1,"status":"draft"}"#,
                r#"]}"#
            ),
        )
        .unwrap();
        let wrap = |scripts: &str| {
            format!(
                "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top: var(--safe-top, 54px); background: var(--color-bg); color: var(--color-text-primary);\"><h1>Screen</h1>{scripts}</body>"
            )
        };
        fs::write(
            dir.join("pages/ok-1.html"),
            wrap("<script>const x = 1 + 2;</script>"),
        )
        .unwrap();
        fs::write(
            dir.join("pages/bad-1.html"),
            wrap("<script>const broken = {{;</script>"),
        )
        .unwrap();
        fs::write(
            dir.join("pages/ok-2.html"),
            wrap("<script>function ok() { return 42; }</script><script>const y = ok();</script>"),
        )
        .unwrap();
        fs::write(
            dir.join("pages/bad-2.html"),
            wrap("<script>const firstOk = true;</script><script>function oops( {</script>"),
        )
        .unwrap();

        let report = audit_project_dir(&dir, "batched-scripts");
        assert!(!report.passed);
        let script_targets: Vec<&str> = report
            .diagnostics
            .iter()
            .filter(|d| d.code == "script.syntax-error")
            .map(|d| d.target.as_str())
            .collect();
        assert_eq!(
            script_targets,
            vec!["pages/bad-1.html", "pages/bad-2.html"],
            "expected batched check to flag both broken frames and neither clean frame: {:?}",
            report.diagnostics
        );
        assert!(check_inline_script_syntax("<script>const ok = 1;</script>").is_none());
        assert!(check_inline_script_syntax("<script>const bad = {{;</script>").is_some());

        let _ = fs::remove_dir_all(&dir);
    }
}
