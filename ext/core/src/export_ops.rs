use crate::checkpoints::{safe_path, TOKENS_CSS};
use crate::dtcg;
use crate::figma::{escape_html_text, sanitize_slug};
use crate::frame_server::{
    content_type_for, expand_design_components, inline_lane_icons, load_frame_html_in_dir,
    render_frame_png,
};
use crate::paths::{expand_home, user_home};
use crate::schema::DesignFrame;
use crate::studio;
use base64::{engine::general_purpose::STANDARD, Engine};
use kuchiki::{traits::TendrilSink, NodeData, NodeRef};
use nsh_core::prelude::*;
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct ExportPreviewResult {
    pub format: String,
    pub filename: String,
    pub code: String,
    pub language: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct MultiExportResult {
    pub paths: Vec<String>,
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Shared token exporters (reused by builtin_mcp.rs)
// ---------------------------------------------------------------------------

fn optional_project_text(dir: &Path, file: &str) -> Result<Option<String>, String> {
    match fs::read_to_string(safe_path(dir, Path::new(file))?) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Read {file}: {error}")),
    }
}

pub fn tokens_css(dir: &Path) -> Result<String, String> {
    match optional_project_text(dir, TOKENS_CSS)? {
        Some(css) => Ok(css),
        None => studio::compiled_project_css(dir),
    }
}

pub fn tailwind_tokens(css: &str, tokens: &dtcg::ResolvedTokens) -> String {
    fn declarations(out: &mut String, tokens: &dtcg::Tokens) {
        for (name, value) in tokens {
            let _ = writeln!(out, "  --{name}: {value};");
        }
    }
    let mut code = String::from(
        "@import \"tailwindcss\";\n\n@custom-variant dark (&:where(.dark, .dark *));\n\n@theme {\n",
    );
    declarations(&mut code, &tokens.light);
    code.push_str("}\n\n.dark {\n");
    declarations(&mut code, &tokens.dark);
    code.push_str("}\n\n");
    code.push_str(css);
    code
}

fn swift_color(css: &str, hex: Option<&String>) -> Option<String> {
    let (opaque, alpha) = css.rsplit_once(" / ").map_or((css, "1"), |(color, alpha)| {
        (color, alpha.trim_end_matches(')'))
    });
    if let Some(parts) = opaque.strip_prefix("color(") {
        let mut fields = parts.trim_end_matches(')').split_whitespace();
        let space = match fields.next()? {
            "srgb" => Some(".sRGB"),
            "srgb-linear" => Some(".sRGBLinear"),
            "display-p3" => Some(".displayP3"),
            _ => None,
        };
        if let Some(space) = space {
            let mut channel = || {
                fields
                    .next()
                    .map(|value| if value == "none" { "0" } else { value })
            };
            let (red, green, blue) = (channel()?, channel()?, channel()?);
            return Some(format!(
                "Color({space}, red: {red}, green: {green}, blue: {blue}, opacity: {alpha})"
            ));
        }
    }
    let (red, green, blue) = studio::parse_hex(css).or_else(|| studio::parse_hex(hex?))?;
    Some(format!(
        "Color(.sRGB, red: {red}.0 / 255, green: {green}.0 / 255, blue: {blue}.0 / 255, opacity: {alpha})"
    ))
}

fn swift_points(value: &str) -> Option<f64> {
    let points = if let Some(rem) = value.strip_suffix("rem") {
        rem.parse::<f64>().ok()? * 16.0
    } else {
        value.strip_suffix("px").unwrap_or(value).parse().ok()?
    };
    points.is_finite().then_some(points)
}

fn swift_token_name(token: &str, used: &mut HashSet<String>) -> String {
    let mut parts = token.split(['-', '_']).filter(|part| !part.is_empty());
    let mut base = parts.next().unwrap_or("token").to_owned();
    for part in parts {
        base.push_str(&part[..1].to_ascii_uppercase());
        base.push_str(&part[1..]);
    }
    let mut name = base.clone();
    let mut suffix = 2;
    while !used.insert(name.clone()) {
        name = format!("{base}{suffix}");
        suffix += 1;
    }
    name
}

pub fn swiftui_tokens(tokens: &dtcg::ResolvedTokens) -> Result<String, String> {
    let mut code = String::from("import SwiftUI\n\nenum DesignTokens {\n");
    let mut used = HashSet::new();
    let names: BTreeMap<_, _> = tokens
        .light
        .keys()
        .chain(tokens.dark.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(|token| (token, swift_token_name(token, &mut used)))
        .collect();
    for (theme, styles, colors) in [
        ("Light", &tokens.light, &tokens.light_colors),
        ("Dark", &tokens.dark, &tokens.dark_colors),
    ] {
        let _ = writeln!(code, "    enum {theme} {{");
        for (token, value) in styles {
            let name = &names[token];
            if let Some(role) = token.strip_prefix("color-") {
                let color = swift_color(value, colors.get(role)).ok_or_else(|| {
                    format!(
                        "{theme} token --{token} needs an sRGB fallback for SwiftUI. Export CSS or DTCG for the original color."
                    )
                })?;
                let _ = writeln!(code, "        static let {name} = {color}");
            } else if let Some(points) = ["spacing-", "space-", "radius-"]
                .iter()
                .find(|prefix| token.starts_with(*prefix))
                .and_then(|_| swift_points(value))
            {
                let _ = writeln!(code, "        static let {name}: CGFloat = {points}");
            }
        }
        code.push_str("    }\n");
    }
    code.push_str("}\n");
    Ok(code)
}

fn css_to_figma_color(css: &str, hex_fallback: Option<&String>) -> Option<Value> {
    let hex = studio::normalize_hex(css).or_else(|| hex_fallback.and_then(|h| studio::normalize_hex(h)));
    if let Some(hex_str) = hex {
        let (r, g, b) = studio::parse_hex(&hex_str)?;
        let alpha = css
            .rsplit_once(" / ")
            .and_then(|(_, a)| a.trim_end_matches(')').trim().parse::<f64>().ok())
            .unwrap_or(1.0)
            .clamp(0.0, 1.0);
        let round4 = |v: f64| (v * 10000.0).round() / 10000.0;
        return Some(json!({
            "r": round4(f64::from(r) / 255.0),
            "g": round4(f64::from(g) / 255.0),
            "b": round4(f64::from(b) / 255.0),
            "a": round4(alpha),
            "hex": hex_str,
        }));
    }
    None
}

fn figma_variable_name(token: &str) -> String {
    if let Some(role) = token.strip_prefix("color-") {
        format!("color/{role}")
    } else if let Some(rest) = token.strip_prefix("radius-") {
        format!("radius/{rest}")
    } else if let Some(rest) = token.strip_prefix("space-").or_else(|| token.strip_prefix("spacing-")) {
        format!("spacing/{rest}")
    } else {
        token.replace('-', "/")
    }
}

pub fn figma_variables_json(tokens: &dtcg::ResolvedTokens) -> Result<String, String> {
    let keys: BTreeSet<&String> = tokens.light.keys().chain(tokens.dark.keys()).collect();
    let mut variables = Vec::with_capacity(keys.len());

    for key in keys {
        let light_val = tokens.light.get(key).or_else(|| tokens.dark.get(key));
        let dark_val = tokens.dark.get(key).or_else(|| tokens.light.get(key));
        let (Some(lv), Some(dv)) = (light_val, dark_val) else {
            continue;
        };

        let (resolved_type, by_mode) = if let Some(role) = key.strip_prefix("color-") {
            let l_col = css_to_figma_color(lv, tokens.light_colors.get(role));
            let d_col = css_to_figma_color(dv, tokens.dark_colors.get(role));
            if let (Some(lc), Some(dc)) = (l_col, d_col) {
                ("COLOR", json!({ "Light": lc, "Dark": dc }))
            } else {
                ("STRING", json!({ "Light": lv, "Dark": dv }))
            }
        } else if let (Some(lf), Some(df)) = (swift_points(lv), swift_points(dv)) {
            ("FLOAT", json!({ "Light": lf, "Dark": df }))
        } else {
            ("STRING", json!({ "Light": lv, "Dark": dv }))
        };

        variables.push(json!({
            "name": figma_variable_name(key),
            "cssVar": format!("--{key}"),
            "resolvedType": resolved_type,
            "valuesByMode": by_mode,
        }));
    }

    let payload = json!({
        "version": 1,
        "collections": [
            {
                "name": "Design Tokens",
                "modes": ["Light", "Dark"],
                "variables": variables,
            }
        ]
    });
    serde_json::to_string_pretty(&payload)
        .map(|s| format!("{s}\n"))
        .map_err(|e| format!("Serialize Figma variables JSON: {e}"))
}

pub fn export_tokens_code_in_dir(
    project_dir: &Path,
    format: &str,
) -> Result<ExportPreviewResult, String> {
    let fmt = format.trim().to_ascii_lowercase();
    let (filename, language, code) = match fmt.as_str() {
        "css" => ("tokens.css", "css", tokens_css(project_dir)?),
        "dtcg" => {
            let doc = studio::token_document(project_dir)?;
            let pretty = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
            ("tokens.json", "json", format!("{pretty}\n"))
        }
        "tailwind" => {
            let doc = studio::token_document(project_dir)?;
            let resolved = dtcg::resolve_tokens(&doc)?;
            let css = tokens_css(project_dir)?;
            ("theme.css", "css", tailwind_tokens(&css, &resolved))
        }
        "swiftui" => {
            let doc = studio::token_document(project_dir)?;
            let resolved = dtcg::resolve_tokens(&doc)?;
            ("DesignTokens.swift", "swift", swiftui_tokens(&resolved)?)
        }
        "figma-variables" => {
            let doc = studio::token_document(project_dir)?;
            let resolved = dtcg::resolve_tokens(&doc)?;
            ("figma-variables.json", "json", figma_variables_json(&resolved)?)
        }
        other => {
            return Err(format!(
                "Unsupported token export format `{other}`. Expected css, tailwind, dtcg, swiftui, or figma-variables."
            ));
        }
    };
    Ok(ExportPreviewResult {
        format: fmt,
        filename: filename.to_string(),
        code,
        language: language.to_string(),
        warnings: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// Shared DOM / CSS resolution helpers for Figma SVG, React, and SwiftUI
// ---------------------------------------------------------------------------

fn to_pascal_case(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    for part in raw.split(|c: char| !c.is_ascii_alphanumeric()) {
        if part.is_empty() {
            continue;
        }
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            out.push(first.to_ascii_uppercase());
            for ch in chars {
                out.push(ch.to_ascii_lowercase());
            }
        }
    }
    if out.is_empty() {
        return fallback.to_string();
    }
    if out.as_bytes()[0].is_ascii_digit() {
        format!("Screen{out}")
    } else {
        out
    }
}

#[derive(Debug, Clone)]
struct CssRule {
    selector: String,
    specificity: u32,
    decls: Vec<(String, String)>,
}

fn strip_comments(css: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)/\*.*?\*/").expect("comment regex"))
        .replace_all(css, "")
        .into_owned()
}

fn parse_inline_decls(raw: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for item in raw.split(';') {
        let Some((k, v)) = item.split_once(':') else {
            continue;
        };
        let prop = k.trim().to_ascii_lowercase();
        let val = v.trim().trim_end_matches("!important").trim().to_string();
        if !prop.is_empty() && !val.is_empty() {
            out.push((prop, val));
        }
    }
    out
}

fn selector_specificity(sel: &str) -> u32 {
    let mut score = 0u32;
    for part in sel.split_whitespace() {
        if part.contains('#') {
            score += 100;
        }
        score += (part.matches('.').count() as u32) * 10;
        let first = part.chars().next().unwrap_or(' ');
        if first.is_ascii_alphabetic() {
            score += 1;
        }
    }
    score
}

fn parse_stylesheet_rules(css: &str, vars: &mut HashMap<String, String>, rules: &mut Vec<CssRule>) {
    let cleaned = strip_comments(css);
    let bytes = cleaned.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some(rel_open) = cleaned[pos..].find('{') else {
            break;
        };
        let open_idx = pos + rel_open;
        let header = cleaned[pos..open_idx].trim();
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
        let inner = &cleaned[open_idx + 1..idx.saturating_sub(1)];
        pos = idx;

        if header.starts_with('@') {
            continue;
        }
        let decls = parse_inline_decls(inner);
        if decls.is_empty() {
            continue;
        }
        if header.contains(":root") {
            for (k, v) in &decls {
                if let Some(name) = k.strip_prefix("--") {
                    vars.entry(name.to_string()).or_insert_with(|| v.clone());
                }
            }
        }
        for sel in header.split(',') {
            let trimmed = sel.trim();
            if trimmed.is_empty() || trimmed.contains(':') && !trimmed.starts_with(":root") {
                continue;
            }
            rules.push(CssRule {
                selector: trimmed.to_string(),
                specificity: selector_specificity(trimmed),
                decls: decls.clone(),
            });
        }
    }
}

fn simple_selector_matches(part: &str, tag: &str, id: Option<&str>, classes: &[&str]) -> bool {
    let trimmed = part.trim();
    if trimmed == "*" {
        return true;
    }
    let mut rest = trimmed;
    let mut req_tag: Option<&str> = None;
    let mut req_id: Option<&str> = None;
    let mut req_classes: Vec<&str> = Vec::new();

    if !rest.starts_with('.') && !rest.starts_with('#') {
        let end = rest.find(['.', '#', '[']).unwrap_or(rest.len());
        req_tag = Some(&rest[..end]);
        rest = &rest[end..];
    }
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix('.') {
            let end = after.find(['.', '#', '[']).unwrap_or(after.len());
            req_classes.push(&after[..end]);
            rest = &after[end..];
        } else if let Some(after) = rest.strip_prefix('#') {
            let end = after.find(['.', '#', '[']).unwrap_or(after.len());
            req_id = Some(&after[..end]);
            rest = &after[end..];
        } else {
            break;
        }
    }
    if let Some(rt) = req_tag {
        if !rt.eq_ignore_ascii_case(tag) {
            return false;
        }
    }
    if let Some(ri) = req_id {
        if id != Some(ri) {
            return false;
        }
    }
    req_classes
        .iter()
        .all(|rc| classes.iter().any(|c| c == rc))
}

fn node_identity(node: &NodeRef) -> Option<(String, Option<String>, Vec<String>)> {
    let el = node.as_element()?;
    let tag = el.name.local.as_ref().to_ascii_lowercase();
    let attrs = el.attributes.borrow();
    let id = attrs.get("id").map(str::to_string);
    let classes = attrs
        .get("class")
        .map(|c| c.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default();
    Some((tag, id, classes))
}

fn selector_matches_node(selector: &str, node: &NodeRef) -> bool {
    let parts: Vec<&str> = selector
        .split_whitespace()
        .filter(|p| *p != ">")
        .collect();
    let Some(last) = parts.last() else {
        return false;
    };
    let Some((tag, id, classes)) = node_identity(node) else {
        return false;
    };
    let class_refs: Vec<&str> = classes.iter().map(String::as_str).collect();
    if !simple_selector_matches(last, &tag, id.as_deref(), &class_refs) {
        return false;
    }
    if parts.len() == 1 {
        return true;
    }
    let mut cur = node.parent();
    let mut need = parts.len() - 1;
    while need > 0 {
        let Some(anc) = cur else {
            return false;
        };
        if let Some((atag, aid, aclasses)) = node_identity(&anc) {
            let refs: Vec<&str> = aclasses.iter().map(String::as_str).collect();
            if simple_selector_matches(parts[need - 1], &atag, aid.as_deref(), &refs) {
                need -= 1;
            }
        }
        cur = anc.parent();
    }
    true
}

fn resolve_css_vars(raw: &str, vars: &HashMap<String, String>) -> String {
    static VAR_RE: OnceLock<Regex> = OnceLock::new();
    let re = VAR_RE.get_or_init(|| {
        Regex::new(r"var\(\s*--([a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)").expect("var regex")
    });
    let mut current = raw.to_string();
    for _ in 0..4 {
        if !current.contains("var(") {
            break;
        }
        let next = re
            .replace_all(&current, |caps: &Captures| {
                let name = &caps[1];
                if let Some(found) = vars.get(name) {
                    found.clone()
                } else if let Some(fb) = caps.get(2) {
                    fb.as_str().trim().to_string()
                } else {
                    String::new()
                }
            })
            .into_owned();
        if next == current {
            break;
        }
        current = next;
    }
    current
}

fn build_theme_vars(project_dir: &Path, theme: &str) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    if let Ok(doc) = studio::token_document(project_dir) {
        if let Ok(resolved) = dtcg::resolve_tokens(&doc) {
            let is_dark = theme.eq_ignore_ascii_case("dark");
            let styles = if is_dark { &resolved.dark } else { &resolved.light };
            let colors = if is_dark {
                &resolved.dark_colors
            } else {
                &resolved.light_colors
            };
            for (k, v) in styles {
                vars.insert(k.clone(), v.clone());
            }
            for (role, hex) in colors {
                vars.entry(format!("color-{role}")).or_insert_with(|| hex.clone());
            }
        }
    }
    vars
}

fn computed_style_for_node(
    node: &NodeRef,
    rules: &[CssRule],
    vars: &HashMap<String, String>,
) -> HashMap<String, String> {
    type MatchedRule<'a> = (u32, usize, &'a [(String, String)]);
    let mut matched: Vec<MatchedRule<'_>> = Vec::new();
    for (idx, rule) in rules.iter().enumerate() {
        if selector_matches_node(&rule.selector, node) {
            matched.push((rule.specificity, idx, rule.decls.as_slice()));
        }
    }
    matched.sort_by_key(|(spec, idx, _)| (*spec, *idx));

    let mut styles = HashMap::new();
    for (_, _, decls) in matched {
        for (k, v) in decls {
            styles.insert(k.clone(), resolve_css_vars(v, vars));
        }
    }
    if let Some(el) = node.as_element() {
        if let Some(inline) = el.attributes.borrow().get("style") {
            for (k, v) in parse_inline_decls(inline) {
                styles.insert(k, resolve_css_vars(&v, vars));
            }
        }
    }
    styles
}

fn load_expanded_frame_dom(project_dir: &Path, frame: &DesignFrame) -> Result<(NodeRef, Vec<String>), String> {
    let raw = load_frame_html_in_dir(project_dir, &frame.file)?;
    let expanded = inline_lane_icons(&expand_design_components(project_dir, &raw));
    let doc = kuchiki::parse_html().one(expanded);
    let mut style_blocks = Vec::new();
    if let Ok(nodes) = doc.select("style") {
        for style_node in nodes {
            let text = style_node.text_contents();
            if !text.trim().is_empty() {
                style_blocks.push(text);
            }
        }
    }
    Ok((doc, style_blocks))
}

// ---------------------------------------------------------------------------
// Pure Vector Figma-Pasteable SVG Exporter (zero <foreignObject>!)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct BoxRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Debug, Clone, Copy, Default)]
struct Edges {
    top: f64,
    right: f64,
    bottom: f64,
    left: f64,
}

#[derive(Debug, Clone)]
struct InheritedStyle {
    color: String,
    font_family: String,
    font_size: f64,
    font_weight: String,
    text_align: String,
}

struct SvgExporter<'a> {
    project_dir: &'a Path,
    frame_dir: PathBuf,
    rules: Vec<CssRule>,
    vars: HashMap<String, String>,
    defs: Vec<String>,
    body: String,
    warnings: Vec<String>,
    next_id: usize,
}

fn parse_len(raw: &str, basis: f64) -> Option<f64> {
    let t = raw.trim();
    if t == "0" {
        return Some(0.0);
    }
    if let Some(p) = t.strip_suffix("px") {
        return p.trim().parse::<f64>().ok().filter(|v| v.is_finite());
    }
    if let Some(r) = t.strip_suffix("rem").or_else(|| t.strip_suffix("em")) {
        return r
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(|v| v * 16.0);
    }
    if let Some(pct) = t.strip_suffix('%') {
        return pct
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(|v| basis * v / 100.0);
    }
    if t.starts_with("max(") || t.starts_with("min(") || t.starts_with("clamp(") {
        // Pick first concrete px number from CSS math expressions like max(20px, env(...)).
        static PX_RE: OnceLock<Regex> = OnceLock::new();
        let re = PX_RE.get_or_init(|| Regex::new(r"(-?\d+(?:\.\d+)?)px").expect("px regex"));
        return re
            .captures(t)
            .and_then(|c| c.get(1)?.as_str().parse::<f64>().ok());
    }
    None
}

fn parse_edges(styles: &HashMap<String, String>, prop: &str, basis: f64) -> Edges {
    let mut e = Edges::default();
    if let Some(raw) = styles.get(prop) {
        let parts: Vec<f64> = raw
            .split_whitespace()
            .filter_map(|tok| parse_len(tok, basis))
            .collect();
        match parts.as_slice() {
            [a] => e = Edges { top: *a, right: *a, bottom: *a, left: *a },
            [v, h] => e = Edges { top: *v, right: *h, bottom: *v, left: *h },
            [t, h, b] => e = Edges { top: *t, right: *h, bottom: *b, left: *h },
            [t, r, b, l, ..] => e = Edges { top: *t, right: *r, bottom: *b, left: *l },
            _ => {}
        }
    }
    if let Some(v) = styles.get(&format!("{prop}-top")).and_then(|s| parse_len(s, basis)) {
        e.top = v;
    }
    if let Some(v) = styles.get(&format!("{prop}-right")).and_then(|s| parse_len(s, basis)) {
        e.right = v;
    }
    if let Some(v) = styles.get(&format!("{prop}-bottom")).and_then(|s| parse_len(s, basis)) {
        e.bottom = v;
    }
    if let Some(v) = styles.get(&format!("{prop}-left")).and_then(|s| parse_len(s, basis)) {
        e.left = v;
    }
    e
}

fn extract_css_color_token(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("transparent") || t.eq_ignore_ascii_case("none") {
        return None;
    }
    if let Some(hex) = studio::normalize_hex(t) {
        return Some(hex);
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("rgb(")
        || lower.starts_with("rgba(")
        || lower.starts_with("hsl(")
        || lower.starts_with("oklch(")
        || lower.starts_with("color(")
    {
        return Some(t.to_string());
    }
    match lower.as_str() {
        "white" => Some("#FFFFFF".into()),
        "black" => Some("#000000".into()),
        _ => None,
    }
}

fn parse_border_stroke(styles: &HashMap<String, String>) -> Option<(f64, String)> {
    let raw = styles.get("border")?;
    if raw.trim().eq_ignore_ascii_case("none") || raw.trim() == "0" {
        return None;
    }
    let mut width = 1.0;
    let mut color = None;
    for tok in raw.split_whitespace() {
        if let Some(len) = parse_len(tok, 100.0) {
            width = len;
        } else if let Some(col) = extract_css_color_token(tok) {
            color = Some(col);
        }
    }
    if color.is_none() {
        // Handle rgba(...) with spaces inside border shorthand.
        if let Some(idx) = raw.find("rgb") {
            color = extract_css_color_token(&raw[idx..]);
        }
    }
    let col = color.or_else(|| styles.get("border-color").and_then(|c| extract_css_color_token(c)))?;
    (width > 0.0).then_some((width, col))
}

fn default_tag_font_size(tag: &str, inherited: f64) -> f64 {
    match tag {
        "h1" => 28.0,
        "h2" => 22.0,
        "h3" => 18.0,
        "h4" => 16.0,
        "small" => 12.0,
        _ => inherited,
    }
}

fn default_tag_font_weight<'a>(tag: &str, inherited: &'a str) -> &'a str {
    match tag {
        "h1" | "h2" | "h3" | "h4" | "strong" | "b" => "700",
        "button" | "label" | "th" => "600",
        _ => inherited,
    }
}

fn direct_text_content(node: &NodeRef) -> String {
    let mut out = String::new();
    for child in node.children() {
        if let NodeData::Text(t) = child.data() {
            out.push_str(&t.borrow());
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn all_text_content(node: &NodeRef) -> String {
    node.text_contents()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn element_children(node: &NodeRef) -> Vec<NodeRef> {
    node.children()
        .filter(|child| {
            let Some(el) = child.as_element() else {
                return false;
            };
            let tag = el.name.local.as_ref();
            !matches!(tag, "script" | "style" | "meta" | "link" | "head" | "title")
                && !el.attributes.borrow().contains("data-lane-bridge")
                && !el.attributes.borrow().contains("data-lane-pick-ui")
        })
        .collect()
}

fn wrap_text_lines(text: &str, font_size: f64, max_width: f64) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let avg_char_w = (font_size * 0.56).max(4.0);
    let max_chars = ((max_width / avg_char_w).floor() as usize).max(6);
    let mut lines = Vec::new();
    let mut current = String::new();

    for word in text.split_whitespace() {
        if current.is_empty() {
            current.push_str(word);
        } else if current.chars().count() + 1 + word.chars().count() <= max_chars {
            current.push(' ');
            current.push_str(word);
        } else {
            lines.push(current);
            current = word.to_string();
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines
}

fn is_inline_text_only(node: &NodeRef) -> bool {
    let children = element_children(node);
    if children.is_empty() {
        return true;
    }
    children.iter().all(|c| {
        c.as_element().is_some_and(|el| {
            matches!(
                el.name.local.as_ref(),
                "span" | "strong" | "b" | "em" | "i" | "small" | "code" | "br"
            ) && element_children(c).is_empty()
        })
    })
}

fn parse_grid_columns(raw: &str) -> usize {
    static REPEAT_RE: OnceLock<Regex> = OnceLock::new();
    let re = REPEAT_RE.get_or_init(|| Regex::new(r"repeat\(\s*(\d+)").expect("repeat regex"));
    if let Some(cap) = re.captures(raw) {
        if let Some(n) = cap.get(1).and_then(|m| m.as_str().parse::<usize>().ok()) {
            return n.clamp(1, 12);
        }
    }
    raw.split_whitespace().count().clamp(1, 12)
}

impl<'a> SvgExporter<'a> {
    fn next_def_id(&mut self, prefix: &str) -> String {
        self.next_id += 1;
        format!("{prefix}-{}", self.next_id)
    }

    fn resolve_fill_attr(&mut self, styles: &HashMap<String, String>) -> Option<String> {
        let bg = styles
            .get("background")
            .or_else(|| styles.get("background-color"))?;
        let trimmed = bg.trim();
        if trimmed.to_ascii_lowercase().contains("linear-gradient(") {
            return self.register_linear_gradient(trimmed);
        }
        extract_css_color_token(trimmed)
    }

    fn register_linear_gradient(&mut self, raw: &str) -> Option<String> {
        static COLOR_RE: OnceLock<Regex> = OnceLock::new();
        let re = COLOR_RE.get_or_init(|| {
            Regex::new(r"#[0-9a-fA-F]{3,6}|rgba?\([^)]+\)").expect("grad color regex")
        });
        let colors: Vec<&str> = re.find_iter(raw).map(|m| m.as_str()).collect();
        if colors.len() < 2 {
            return colors.first().and_then(|c| extract_css_color_token(c));
        }
        let id = self.next_def_id("grad");
        let mut def = format!(
            "    <linearGradient id=\"{id}\" x1=\"0%\" y1=\"0%\" x2=\"100%\" y2=\"100%\">\n"
        );
        let last = (colors.len() - 1) as f64;
        for (i, c) in colors.iter().enumerate() {
            let pct = (i as f64 / last) * 100.0;
            let _ = writeln!(
                def,
                "      <stop offset=\"{pct:.1}%\" stop-color=\"{}\" />",
                escape_html_text(c)
            );
        }
        def.push_str("    </linearGradient>");
        self.defs.push(def);
        Some(format!("url(#{id})"))
    }

    fn compute_inherited(&self, tag: &str, styles: &HashMap<String, String>, parent: &InheritedStyle) -> InheritedStyle {
        let color = styles
            .get("color")
            .and_then(|c| extract_css_color_token(c))
            .unwrap_or_else(|| parent.color.clone());
        let font_family = styles
            .get("font-family")
            .map(|f| f.split(',').next().unwrap_or(f).trim().trim_matches(['"', '\'']).to_string())
            .filter(|f| !f.is_empty())
            .unwrap_or_else(|| parent.font_family.clone());
        let font_size = styles
            .get("font-size")
            .and_then(|s| parse_len(s, parent.font_size))
            .unwrap_or_else(|| default_tag_font_size(tag, parent.font_size));
        let font_weight = styles
            .get("font-weight")
            .cloned()
            .unwrap_or_else(|| default_tag_font_weight(tag, &parent.font_weight).to_string());
        let text_align = styles
            .get("text-align")
            .cloned()
            .unwrap_or_else(|| parent.text_align.clone());
        InheritedStyle {
            color,
            font_family,
            font_size,
            font_weight,
            text_align,
        }
    }

    fn estimate_height(&self, node: &NodeRef, avail_w: f64, parent_inh: &InheritedStyle) -> f64 {
        let Some(el) = node.as_element() else {
            return 0.0;
        };
        let tag = el.name.local.as_ref().to_ascii_lowercase();
        let styles = computed_style_for_node(node, &self.rules, &self.vars);
        if styles.get("display").map(String::as_str) == Some("none") {
            return 0.0;
        }
        let inh = self.compute_inherited(&tag, &styles, parent_inh);
        if let Some(h) = styles.get("height").and_then(|s| parse_len(s, 800.0)) {
            return h.max(1.0);
        }
        let pad = parse_edges(&styles, "padding", avail_w);
        let inner_w = (avail_w - pad.left - pad.right).max(24.0);
        let min_h = styles
            .get("min-height")
            .and_then(|s| parse_len(s, 800.0))
            .unwrap_or(0.0);

        if tag == "hr" {
            return 2.0_f64.max(min_h);
        }
        if tag == "svg" || tag == "img" {
            let attr_h = el
                .attributes
                .borrow()
                .get("height")
                .and_then(|v| v.trim_end_matches("px").parse::<f64>().ok());
            return attr_h.unwrap_or(if tag == "svg" { 24.0 } else { 140.0 }).max(min_h);
        }
        if tag == "input" || tag == "textarea" {
            let base: f64 = if tag == "textarea" { 88.0 } else { 42.0 };
            return base.max(min_h);
        }

        let children = element_children(node);
        if children.is_empty() || is_inline_text_only(node) {
            let text = all_text_content(node);
            if text.is_empty() {
                return (pad.top + pad.bottom).max(min_h);
            }
            let lines = wrap_text_lines(&text, inh.font_size, inner_w);
            let line_h = inh.font_size * 1.38;
            let extra = if tag == "button" { 16.0 } else { 0.0 };
            return (lines.len() as f64 * line_h + pad.top + pad.bottom + extra).max(min_h);
        }

        let gap = styles
            .get("gap")
            .or_else(|| styles.get("row-gap"))
            .and_then(|g| parse_len(g, avail_w))
            .unwrap_or(8.0);
        let display = styles.get("display").map(String::as_str).unwrap_or("block");
        let is_row = (display == "flex" || display == "inline-flex")
            && styles.get("flex-direction").map(String::as_str).unwrap_or("row") == "row";

        if is_row {
            let count = children.len().max(1) as f64;
            let child_w = ((inner_w - gap * (count - 1.0)) / count).max(24.0);
            let max_h = children
                .iter()
                .map(|c| self.estimate_height(c, child_w, &inh))
                .fold(0.0_f64, f64::max);
            return (max_h + pad.top + pad.bottom).max(min_h);
        }

        if display == "grid" {
            let cols = styles
                .get("grid-template-columns")
                .map(|s| parse_grid_columns(s))
                .unwrap_or(2);
            let cell_w = ((inner_w - gap * (cols.saturating_sub(1) as f64)) / cols as f64).max(24.0);
            let mut total = 0.0;
            for chunk in children.chunks(cols) {
                let row_h = chunk
                    .iter()
                    .map(|c| self.estimate_height(c, cell_w, &inh))
                    .fold(0.0_f64, f64::max);
                if total > 0.0 {
                    total += gap;
                }
                total += row_h;
            }
            return (total + pad.top + pad.bottom).max(min_h);
        }

        let mut total = 0.0;
        let own_text = direct_text_content(node);
        if !own_text.is_empty() {
            let lines = wrap_text_lines(&own_text, inh.font_size, inner_w);
            total += lines.len() as f64 * (inh.font_size * 1.38) + gap;
        }
        for (i, child) in children.iter().enumerate() {
            let c_styles = computed_style_for_node(child, &self.rules, &self.vars);
            let m = parse_edges(&c_styles, "margin", inner_w);
            let ch = self.estimate_height(child, (inner_w - m.left - m.right).max(20.0), &inh);
            if i > 0 {
                total += gap;
            }
            total += ch + m.top + m.bottom;
        }
        (total + pad.top + pad.bottom).max(min_h)
    }

    fn emit_text_lines(
        &mut self,
        text: &str,
        rect: BoxRect,
        inh: &InheritedStyle,
        indent: &str,
    ) {
        let lines = wrap_text_lines(text, inh.font_size, rect.w.max(24.0));
        if lines.is_empty() {
            return;
        }
        let line_h = inh.font_size * 1.38;
        let (tx, anchor) = match inh.text_align.as_str() {
            "center" => (rect.x + rect.w / 2.0, "middle"),
            "right" | "end" => (rect.x + rect.w, "end"),
            _ => (rect.x, "start"),
        };
        let first_y = rect.y + inh.font_size;
        let font_fam = escape_html_text(&inh.font_family);
        let fill = escape_html_text(&inh.color);
        let _ = write!(
            self.body,
            "{indent}<text x=\"{tx:.1}\" y=\"{first_y:.1}\" fill=\"{fill}\" font-family=\"{font_fam}, -apple-system, sans-serif\" font-size=\"{:.1}\" font-weight=\"{}\" text-anchor=\"{anchor}\">",
            inh.font_size,
            escape_html_text(&inh.font_weight),
        );
        if lines.len() == 1 {
            self.body.push_str(&escape_html_text(&lines[0]));
        } else {
            self.body.push('\n');
            for (idx, line) in lines.iter().enumerate() {
                let ly = first_y + idx as f64 * line_h;
                let _ = writeln!(
                    self.body,
                    "{indent}  <tspan x=\"{tx:.1}\" y=\"{ly:.1}\">{}</tspan>",
                    escape_html_text(line)
                );
            }
            self.body.push_str(indent);
        }
        self.body.push_str("</text>\n");
    }

    fn emit_inline_svg_node(&mut self, node: &NodeRef, rect: BoxRect, inh: &InheritedStyle, indent: &str) {
        let Some(el) = node.as_element() else {
            return;
        };
        let attrs = el.attributes.borrow();
        let (vb_w, vb_h) = attrs
            .get("viewbox")
            .or_else(|| attrs.get("viewBox"))
            .and_then(|vb| {
                let nums: Vec<f64> = vb
                    .split(|c: char| c.is_ascii_whitespace() || c == ',')
                    .filter(|s| !s.is_empty())
                    .filter_map(|s| s.parse::<f64>().ok())
                    .collect();
                (nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0).then_some((nums[2], nums[3]))
            })
            .unwrap_or((24.0, 24.0));
        let target_w = rect.w.min(rect.h).max(16.0);
        let sx = target_w / vb_w;
        let sy = target_w / vb_h;

        let mut inner = String::new();
        for child in node.children() {
            let mut buf = Vec::new();
            if child.serialize(&mut buf).is_ok() {
                if let Ok(s) = String::from_utf8(buf) {
                    inner.push_str(&s);
                }
            }
        }
        let resolved_inner = inner.replace("currentColor", &inh.color);
        let _ = writeln!(
            self.body,
            "{indent}<g transform=\"translate({:.1}, {:.1}) scale({sx:.4}, {sy:.4})\">{resolved_inner}</g>",
            rect.x, rect.y
        );
    }

    fn emit_image_node(&mut self, node: &NodeRef, rect: BoxRect, radius: f64, indent: &str) {
        let Some(el) = node.as_element() else {
            return;
        };
        let src = el.attributes.borrow().get("src").unwrap_or("").trim().to_string();
        if src.starts_with("data:") {
            let _ = writeln!(
                self.body,
                "{indent}<image x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" href=\"{}\" preserveAspectRatio=\"xMidYMid slice\" />",
                rect.x, rect.y, rect.w, rect.h, escape_html_text(&src)
            );
            return;
        }
        if !src.is_empty() && !src.starts_with("http://") && !src.starts_with("https://") {
            let clean = src.split(['?', '#']).next().unwrap_or("");
            let mut rel = self.frame_dir.clone();
            let mut ok = true;
            for seg in clean.split('/') {
                match seg {
                    "" | "." => {}
                    ".." => {
                        if !rel.pop() {
                            ok = false;
                            break;
                        }
                    }
                    other => rel.push(other),
                }
            }
            if ok {
                if let Ok(full) = safe_path(self.project_dir, &rel) {
                    if let Ok(bytes) = fs::read(&full) {
                        let mime = content_type_for(&full)
                            .split(';')
                            .next()
                            .unwrap_or("image/png");
                        let uri = format!("data:{mime};base64,{}", STANDARD.encode(bytes));
                        let _ = writeln!(
                            self.body,
                            "{indent}<image x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" href=\"{uri}\" preserveAspectRatio=\"xMidYMid slice\" />",
                            rect.x, rect.y, rect.w, rect.h
                        );
                        return;
                    }
                }
            }
        }
        // Fallback placeholder vector shape for remote/missing image.
        let _ = writeln!(
            self.body,
            "{indent}<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" rx=\"{radius:.1}\" fill=\"#E5E7EB\" />",
            rect.x, rect.y, rect.w, rect.h
        );
    }

    fn emit_box_rect(
        &mut self,
        rect: BoxRect,
        radius: f64,
        fill: Option<&str>,
        stroke: Option<&(f64, String)>,
        opacity: f64,
        indent: &str,
    ) {
        if fill.is_none() && stroke.is_none() {
            return;
        }
        let fill_attr = fill.unwrap_or("none");
        let mut extra = String::new();
        if radius > 0.0 {
            let _ = write!(extra, " rx=\"{:.1}\"", radius.min(rect.w / 2.0).min(rect.h / 2.0));
        }
        if let Some((sw, sc)) = stroke {
            let _ = write!(extra, " stroke=\"{}\" stroke-width=\"{sw:.1}\"", escape_html_text(sc));
        }
        if opacity < 0.999 {
            let _ = write!(extra, " opacity=\"{opacity:.3}\"");
        }
        let _ = writeln!(
            self.body,
            "{indent}<rect x=\"{:.1}\" y=\"{:.1}\" width=\"{:.1}\" height=\"{:.1}\" fill=\"{}\"{extra} />",
            rect.x,
            rect.y,
            rect.w.max(1.0),
            rect.h.max(1.0),
            escape_html_text(fill_attr)
        );
    }

    fn render_node(&mut self, node: &NodeRef, rect: BoxRect, parent_inh: &InheritedStyle, depth: usize) {
        let Some(el) = node.as_element() else {
            return;
        };
        let tag = el.name.local.as_ref().to_ascii_lowercase();
        let styles = computed_style_for_node(node, &self.rules, &self.vars);
        if styles.get("display").map(String::as_str) == Some("none") {
            return;
        }
        let indent = "  ".repeat(depth);
        let inh = self.compute_inherited(&tag, &styles, parent_inh);
        let opacity = styles
            .get("opacity")
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(1.0)
            .clamp(0.0, 1.0);
        let radius = styles
            .get("border-radius")
            .and_then(|r| parse_len(r, rect.w.min(rect.h)))
            .unwrap_or_else(|| if tag == "button" || tag == "input" { 10.0 } else { 0.0 });

        if tag == "hr" {
            let stroke = styles
                .get("border-color")
                .or_else(|| styles.get("background-color"))
                .and_then(|c| extract_css_color_token(c))
                .unwrap_or_else(|| "#E5E7EB".to_string());
            let _ = writeln!(
                self.body,
                "{indent}<line x1=\"{:.1}\" y1=\"{:.1}\" x2=\"{:.1}\" y2=\"{:.1}\" stroke=\"{}\" stroke-width=\"1\" />",
                rect.x, rect.y + 1.0, rect.x + rect.w, rect.y + 1.0, escape_html_text(&stroke)
            );
            return;
        }
        if tag == "svg" {
            self.emit_inline_svg_node(node, rect, &inh, &indent);
            return;
        }
        if tag == "img" {
            self.emit_image_node(node, rect, radius, &indent);
            return;
        }

        let attrs = el.attributes.borrow();
        let layer_id = attrs
            .get("id")
            .or_else(|| attrs.get("data-figma-name"))
            .map(|s| sanitize_slug(s, &tag))
            .unwrap_or_else(|| format!("{tag}-{}", self.next_id + 1));
        drop(attrs);
        self.next_id += 1;
        let _ = writeln!(self.body, "{indent}<g id=\"{layer_id}\">");

        let fill = self.resolve_fill_attr(&styles).or_else(|| {
            if tag == "button" {
                self.vars.get("color-action-primary-bg").cloned().or_else(|| Some("#131315".into()))
            } else if tag == "input" || tag == "textarea" {
                self.vars.get("color-control-bg").cloned().or_else(|| Some("#FFFFFF".into()))
            } else {
                None
            }
        });
        let stroke = parse_border_stroke(&styles).or_else(|| {
            if tag == "input" || tag == "textarea" {
                Some((
                    1.0,
                    self.vars
                        .get("color-control-border")
                        .cloned()
                        .unwrap_or_else(|| "#D1D5DB".into()),
                ))
            } else {
                None
            }
        });
        self.emit_box_rect(rect, radius, fill.as_deref(), stroke.as_ref(), opacity, &format!("{indent}  "));

        let pad = parse_edges(&styles, "padding", rect.w);
        let pad_x = if tag == "button" || tag == "input" { pad.left.max(12.0) } else { pad.left };
        let pad_y = if tag == "button" || tag == "input" { pad.top.max(10.0) } else { pad.top };
        let content_rect = BoxRect {
            x: rect.x + pad_x,
            y: rect.y + pad_y,
            w: (rect.w - pad_x - pad.right.max(if tag == "button" || tag == "input" { 12.0 } else { 0.0 })).max(12.0),
            h: (rect.h - pad_y - pad.bottom).max(12.0),
        };

        if tag == "input" || tag == "textarea" {
            let attrs = el.attributes.borrow();
            let val = attrs
                .get("value")
                .or_else(|| attrs.get("placeholder"))
                .unwrap_or("")
                .to_string();
            drop(attrs);
            if !val.is_empty() {
                self.emit_text_lines(&val, content_rect, &inh, &format!("{indent}  "));
            }
            let _ = writeln!(self.body, "{indent}</g>");
            return;
        }

        let children = element_children(node);
        if children.is_empty() || is_inline_text_only(node) {
            let text = all_text_content(node);
            if !text.is_empty() {
                let mut text_inh = inh.clone();
                if tag == "button" && !styles.contains_key("color") {
                    text_inh.color = self
                        .vars
                        .get("color-action-primary-text")
                        .cloned()
                        .unwrap_or_else(|| "#FFFFFF".into());
                }
                self.emit_text_lines(&text, content_rect, &text_inh, &format!("{indent}  "));
            }
            let _ = writeln!(self.body, "{indent}</g>");
            return;
        }

        self.layout_children(node, &children, &styles, content_rect, &inh, depth + 1);
        let _ = writeln!(self.body, "{indent}</g>");
    }

    fn layout_children(
        &mut self,
        parent: &NodeRef,
        children: &[NodeRef],
        styles: &HashMap<String, String>,
        content_rect: BoxRect,
        inh: &InheritedStyle,
        depth: usize,
    ) {
        let gap = styles
            .get("gap")
            .or_else(|| styles.get("row-gap"))
            .and_then(|g| parse_len(g, content_rect.w))
            .unwrap_or(8.0);
        let display = styles.get("display").map(String::as_str).unwrap_or("block");
        let is_row = (display == "flex" || display == "inline-flex")
            && styles.get("flex-direction").map(String::as_str).unwrap_or("row") == "row";

        if is_row {
            let count = children.len().max(1) as f64;
            let default_w = ((content_rect.w - gap * (count - 1.0)) / count).max(20.0);
            let mut cx = content_rect.x;
            for child in children {
                let c_styles = computed_style_for_node(child, &self.rules, &self.vars);
                let cw = c_styles
                    .get("width")
                    .and_then(|s| parse_len(s, content_rect.w))
                    .unwrap_or(default_w)
                    .min(content_rect.w);
                let ch = self.estimate_height(child, cw, inh).min(content_rect.h.max(40.0));
                self.render_node(child, BoxRect { x: cx, y: content_rect.y, w: cw, h: ch }, inh, depth);
                cx += cw + gap;
            }
            return;
        }

        if display == "grid" {
            let cols = styles
                .get("grid-template-columns")
                .map(|s| parse_grid_columns(s))
                .unwrap_or(2);
            let cell_w = ((content_rect.w - gap * (cols.saturating_sub(1) as f64)) / cols as f64).max(24.0);
            let mut cy = content_rect.y;
            for chunk in children.chunks(cols) {
                let row_h = chunk
                    .iter()
                    .map(|c| self.estimate_height(c, cell_w, inh))
                    .fold(0.0_f64, f64::max);
                for (ci, child) in chunk.iter().enumerate() {
                    let cx = content_rect.x + ci as f64 * (cell_w + gap);
                    self.render_node(child, BoxRect { x: cx, y: cy, w: cell_w, h: row_h }, inh, depth);
                }
                cy += row_h + gap;
            }
            return;
        }

        let mut cy = content_rect.y;
        let own_text = direct_text_content(parent);
        if !own_text.is_empty() {
            let lines = wrap_text_lines(&own_text, inh.font_size, content_rect.w);
            let h = lines.len() as f64 * (inh.font_size * 1.38);
            self.emit_text_lines(
                &own_text,
                BoxRect { x: content_rect.x, y: cy, w: content_rect.w, h },
                inh,
                &"  ".repeat(depth),
            );
            cy += h + gap;
        }

        for child in children {
            let c_styles = computed_style_for_node(child, &self.rules, &self.vars);
            let pos = c_styles.get("position").map(String::as_str).unwrap_or("static");
            if pos == "absolute" || pos == "fixed" {
                let cw = c_styles
                    .get("width")
                    .and_then(|s| parse_len(s, content_rect.w))
                    .unwrap_or(content_rect.w);
                let ch = self.estimate_height(child, cw, inh);
                let ax = c_styles
                    .get("left")
                    .and_then(|s| parse_len(s, content_rect.w))
                    .map(|l| content_rect.x + l)
                    .unwrap_or(content_rect.x);
                let ay = c_styles
                    .get("top")
                    .and_then(|s| parse_len(s, content_rect.h))
                    .map(|t| content_rect.y + t)
                    .unwrap_or(cy);
                self.render_node(child, BoxRect { x: ax, y: ay, w: cw, h: ch }, inh, depth);
                continue;
            }

            let m = parse_edges(&c_styles, "margin", content_rect.w);
            let avail_w = (content_rect.w - m.left - m.right).max(20.0);
            let cw = c_styles
                .get("width")
                .and_then(|s| parse_len(s, content_rect.w))
                .unwrap_or(avail_w)
                .min(avail_w);
            let ch = self.estimate_height(child, cw, inh);
            cy += m.top;
            self.render_node(
                child,
                BoxRect { x: content_rect.x + m.left, y: cy, w: cw, h: ch },
                inh,
                depth,
            );
            cy += ch + m.bottom + gap;
        }
    }
}

fn export_frame_figma_svg(
    project_dir: &Path,
    frame: &DesignFrame,
    theme: &str,
) -> Result<ExportPreviewResult, String> {
    let (doc, style_blocks) = load_expanded_frame_dom(project_dir, frame)?;
    let mut vars = build_theme_vars(project_dir, theme);
    let mut rules = Vec::new();
    if let Ok(Some(sys_css)) = optional_project_text(project_dir, "_system/system.css") {
        parse_stylesheet_rules(&sys_css, &mut vars, &mut rules);
    }
    for block in &style_blocks {
        parse_stylesheet_rules(block, &mut vars, &mut rules);
    }

    let w = frame.width.max(64) as f64;
    let h = frame.height.max(64) as f64;
    let body_node = doc
        .select_first("body")
        .map_err(|_| "Frame HTML has no <body> element")?;
    let body_styles = computed_style_for_node(body_node.as_node(), &rules, &vars);

    let bg = body_styles
        .get("background")
        .or_else(|| body_styles.get("background-color"))
        .and_then(|c| extract_css_color_token(c))
        .or_else(|| vars.get("color-bg").cloned())
        .unwrap_or_else(|| {
            if theme.eq_ignore_ascii_case("dark") {
                "#0C0C0C".into()
            } else {
                "#FFFFFF".into()
            }
        });
    let text_color = body_styles
        .get("color")
        .and_then(|c| extract_css_color_token(c))
        .or_else(|| vars.get("color-text-primary").cloned())
        .unwrap_or_else(|| {
            if theme.eq_ignore_ascii_case("dark") {
                "#FFFFFF".into()
            } else {
                "#131315".into()
            }
        });

    let root_inh = InheritedStyle {
        color: text_color,
        font_family: "Inter".into(),
        font_size: 15.0,
        font_weight: "400".into(),
        text_align: "left".into(),
    };
    let frame_dir = Path::new(&frame.file)
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .to_path_buf();

    let mut exporter = SvgExporter {
        project_dir,
        frame_dir,
        rules,
        vars,
        defs: Vec::new(),
        body: String::new(),
        warnings: Vec::new(),
        next_id: 0,
    };

    let root_pad = parse_edges(&body_styles, "padding", w);
    let content_rect = BoxRect {
        x: root_pad.left,
        y: root_pad.top,
        w: (w - root_pad.left - root_pad.right).max(32.0),
        h: (h - root_pad.top - root_pad.bottom).max(32.0),
    };
    let children = element_children(body_node.as_node());
    exporter.layout_children(body_node.as_node(), &children, &body_styles, content_rect, &root_inh, 2);

    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\" fill=\"none\">\n",
        frame.width.max(64),
        frame.height.max(64),
        frame.width.max(64),
        frame.height.max(64),
    );
    if !exporter.defs.is_empty() {
        svg.push_str("  <defs>\n");
        for def in &exporter.defs {
            svg.push_str(def);
            svg.push('\n');
        }
        svg.push_str("  </defs>\n");
    }
    let root_id = sanitize_slug(&frame.id, "frame");
    let _ = writeln!(svg, "  <g id=\"{root_id}\">");
    let _ = writeln!(
        svg,
        "    <rect x=\"0\" y=\"0\" width=\"{}\" height=\"{}\" fill=\"{}\" />",
        frame.width.max(64),
        frame.height.max(64),
        escape_html_text(&bg)
    );
    svg.push_str(&exporter.body);
    svg.push_str("  </g>\n</svg>\n");

    Ok(ExportPreviewResult {
        format: "figma-svg".into(),
        filename: format!("{}.svg", sanitize_slug(&frame.id, "frame")),
        code: svg,
        language: "svg".into(),
        warnings: exporter.warnings,
    })
}

// ---------------------------------------------------------------------------
// React + Tailwind JSX Exporter
// ---------------------------------------------------------------------------

fn css_prop_to_camel(prop: &str) -> String {
    let trimmed = prop.trim();
    if trimmed.starts_with("--") {
        return format!("'{trimmed}'");
    }
    let mut out = String::new();
    let mut upper_next = false;
    for ch in trimmed.chars() {
        if ch == '-' {
            upper_next = true;
        } else if upper_next {
            out.push(ch.to_ascii_uppercase());
            upper_next = false;
        } else {
            out.push(ch);
        }
    }
    out
}

fn convert_inline_style_to_jsx(style_str: &str) -> String {
    let pairs: Vec<String> = parse_inline_decls(style_str)
        .into_iter()
        .map(|(k, v)| {
            let key = css_prop_to_camel(&k);
            let escaped = v.replace('\\', "\\\\").replace('"', "\\\"");
            format!("{key}: \"{escaped}\"")
        })
        .collect();
    format!("{{{{ {} }}}}", pairs.join(", "))
}

fn map_jsx_attr_name(name: &str) -> Option<&'static str> {
    let mapped = match name {
        "class" => "className",
        "for" => "htmlFor",
        "tabindex" => "tabIndex",
        "readonly" => "readOnly",
        "maxlength" => "maxLength",
        "minlength" => "minLength",
        "colspan" => "colSpan",
        "rowspan" => "rowSpan",
        "autocomplete" => "autoComplete",
        "autofocus" => "autoFocus",
        "contenteditable" => "contentEditable",
        "crossorigin" => "crossOrigin",
        "checked" => "defaultChecked",
        "value" => "defaultValue",
        "stroke-width" => "strokeWidth",
        "fill-rule" => "fillRule",
        "clip-path" => "clipPath",
        "clip-rule" => "clipRule",
        "stroke-linecap" => "strokeLinecap",
        "stroke-linejoin" => "strokeLinejoin",
        "stroke-dasharray" => "strokeDasharray",
        "stroke-dashoffset" => "strokeDashoffset",
        "stroke-miterlimit" => "strokeMiterlimit",
        "stroke-opacity" => "strokeOpacity",
        "fill-opacity" => "fillOpacity",
        "stop-color" => "stopColor",
        "stop-opacity" => "stopOpacity",
        "font-family" => "fontFamily",
        "font-size" => "fontSize",
        "font-weight" => "fontWeight",
        "text-anchor" => "textAnchor",
        "dominant-baseline" => "dominantBaseline",
        "viewbox" => "viewBox",
        "preserveaspectratio" => "preserveAspectRatio",
        "gradientunits" => "gradientUnits",
        "xlink:href" => "xlinkHref",
        _ => return None,
    };
    Some(mapped)
}

fn is_void_html_tag(tag: &str) -> bool {
    matches!(
        tag,
        "area" | "base" | "br" | "col" | "embed" | "hr" | "img" | "input" | "link" | "meta"
            | "param" | "source" | "track" | "wbr"
    )
}

fn escape_jsx_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '{' => out.push_str("{\"{\"}"),
            '}' => out.push_str("{\"}\"}"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn render_jsx_node(node: &NodeRef, depth: usize, out: &mut String) {
    match node.data() {
        NodeData::Text(t) => {
            let collapsed = t.borrow().split_whitespace().collect::<Vec<_>>().join(" ");
            if !collapsed.is_empty() {
                let _ = writeln!(out, "{}{}", "  ".repeat(depth), escape_jsx_text(&collapsed));
            }
        }
        NodeData::Element(el) => {
            let tag = el.name.local.as_ref();
            if matches!(tag, "script" | "style" | "meta" | "link" | "title") {
                return;
            }
            let attrs = el.attributes.borrow();
            if attrs.contains("data-lane-bridge") || attrs.contains("data-lane-pick-ui") {
                return;
            }
            let indent = "  ".repeat(depth);
            let mut attr_parts = Vec::new();
            for (name, attr) in &attrs.map {
                let local = name.local.as_ref();
                let lower = local.to_ascii_lowercase();
                if lower.starts_with("on") || lower == "xmlns:xlink" {
                    continue;
                }
                if lower == "style" {
                    if !attr.value.trim().is_empty() {
                        attr_parts.push(format!("style={}", convert_inline_style_to_jsx(&attr.value)));
                    }
                    continue;
                }
                let jsx_name = map_jsx_attr_name(&lower).unwrap_or(local);
                let escaped_val = attr.value.replace('"', "&quot;");
                if attr.value.is_empty() && matches!(lower.as_str(), "disabled" | "hidden" | "required" | "selected") {
                    attr_parts.push(jsx_name.to_string());
                } else {
                    attr_parts.push(format!("{jsx_name}=\"{escaped_val}\""));
                }
            }
            let attr_str = if attr_parts.is_empty() {
                String::new()
            } else {
                format!(" {}", attr_parts.join(" "))
            };

            let has_children = node.children().any(|c| match c.data() {
                NodeData::Text(t) => !t.borrow().trim().is_empty(),
                NodeData::Element(cel) => !matches!(cel.name.local.as_ref(), "script" | "style"),
                _ => false,
            });

            if is_void_html_tag(tag) || !has_children {
                let _ = writeln!(out, "{indent}<{tag}{attr_str} />");
                return;
            }
            let _ = writeln!(out, "{indent}<{tag}{attr_str}>");
            for child in node.children() {
                render_jsx_node(&child, depth + 1, out);
            }
            let _ = writeln!(out, "{indent}</{tag}>");
        }
        _ => {}
    }
}

fn export_frame_react_tailwind(
    project_dir: &Path,
    frame: &DesignFrame,
) -> Result<ExportPreviewResult, String> {
    let (doc, style_blocks) = load_expanded_frame_dom(project_dir, frame)?;
    let component_name = to_pascal_case(&frame.title, "LaneFrame");
    let body = doc
        .select_first("body")
        .map_err(|_| "Frame HTML has no <body> element")?;

    let mut jsx_body = String::new();
    for child in body.as_node().children() {
        render_jsx_node(&child, 3, &mut jsx_body);
    }

    let mut header_comment = String::from(
        "/**\n * Generated by Lane from frame HTML.\n * Import your project's Tailwind v4 theme tokens (`theme.css`) before rendering.\n",
    );
    if !style_blocks.is_empty() {
        header_comment.push_str(" *\n * Scoped CSS extracted from frame:\n");
        let combined = style_blocks.join("\n").replace("*/", "* /");
        for line in combined.lines().take(60) {
            let trimmed = line.trim_end();
            if !trimmed.is_empty() {
                let _ = writeln!(header_comment, " * {trimmed}");
            }
        }
    }
    header_comment.push_str(" */\n\n");

    let code = format!(
        "{header_comment}import React from \"react\";\n\nexport function {component_name}() {{\n  return (\n    <div className=\"min-h-screen bg-[var(--color-bg)] text-[var(--color-text-primary)]\">\n{jsx_body}    </div>\n  );\n}}\n\nexport default {component_name};\n"
    );

    Ok(ExportPreviewResult {
        format: "react-tailwind".into(),
        filename: format!("{component_name}.tsx"),
        code,
        language: "tsx".into(),
        warnings: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// SwiftUI View Exporter
// ---------------------------------------------------------------------------

fn swift_escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

fn swift_color_ref(raw_val: Option<&String>, theme_enum: &str) -> Option<String> {
    let raw = raw_val?.trim();
    if let Some(start) = raw.find("--color-") {
        let rest = &raw[start + "--".len()..];
        let token: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        if !token.is_empty() {
            let mut used = HashSet::new();
            let camel = swift_token_name(&token, &mut used);
            return Some(format!("DesignTokens.{theme_enum}.{camel}"));
        }
    }
    None
}

fn render_swiftui_node(
    node: &NodeRef,
    rules: &[CssRule],
    vars: &HashMap<String, String>,
    theme_enum: &str,
    depth: usize,
    out: &mut String,
) {
    let Some(el) = node.as_element() else {
        return;
    };
    let tag = el.name.local.as_ref().to_ascii_lowercase();
    if matches!(tag.as_str(), "script" | "style" | "meta" | "link" | "title") {
        return;
    }
    let attrs = el.attributes.borrow();
    if attrs.contains("data-lane-bridge") || attrs.contains("data-lane-pick-ui") {
        return;
    }
    let indent = "    ".repeat(depth);

    // Collect raw (pre-var-substitution) declarations too so we can map `var(--color-*)` to DesignTokens!
    let mut raw_styles = HashMap::new();
    for rule in rules {
        if selector_matches_node(&rule.selector, node) {
            for (k, v) in &rule.decls {
                raw_styles.insert(k.clone(), v.clone());
            }
        }
    }
    if let Some(inline) = attrs.get("style") {
        for (k, v) in parse_inline_decls(inline) {
            raw_styles.insert(k, v);
        }
    }
    let resolved = computed_style_for_node(node, rules, vars);
    if resolved.get("display").map(String::as_str) == Some("none") {
        return;
    }

    match tag.as_str() {
        "hr" => {
            let _ = writeln!(out, "{indent}Divider()");
            return;
        }
        "svg" => {
            let _ = writeln!(out, "{indent}Image(systemName: \"sparkles\") // Vector icon");
            return;
        }
        "img" => {
            let alt = attrs.get("alt").unwrap_or("image");
            let _ = writeln!(
                out,
                "{indent}Image(\"{}\")\n{indent}    .resizable()\n{indent}    .scaledToFill()",
                swift_escape(alt)
            );
            return;
        }
        "input" | "textarea" => {
            let placeholder = attrs.get("placeholder").unwrap_or("Enter text");
            let _ = writeln!(
                out,
                "{indent}TextField(\"{}\", text: .constant(\"\"))\n{indent}    .textFieldStyle(.roundedBorder)",
                swift_escape(placeholder)
            );
            return;
        }
        "button" => {
            let label = all_text_content(node);
            let bg = swift_color_ref(raw_styles.get("background").or_else(|| raw_styles.get("background-color")), theme_enum)
                .unwrap_or_else(|| format!("DesignTokens.{theme_enum}.colorActionPrimaryBg"));
            let fg = swift_color_ref(raw_styles.get("color"), theme_enum)
                .unwrap_or_else(|| format!("DesignTokens.{theme_enum}.colorActionPrimaryText"));
            let _ = writeln!(out, "{indent}Button(action: {{}}) {{");
            let _ = writeln!(out, "{indent}    Text(\"{}\")", swift_escape(&label));
            let _ = writeln!(out, "{indent}        .fontWeight(.semibold)");
            let _ = writeln!(out, "{indent}        .padding(.horizontal, 16)");
            let _ = writeln!(out, "{indent}        .padding(.vertical, 10)");
            let _ = writeln!(out, "{indent}        .foregroundStyle({fg})");
            let _ = writeln!(out, "{indent}        .background({bg})");
            let _ = writeln!(out, "{indent}        .clipShape(RoundedRectangle(cornerRadius: 12))");
            let _ = writeln!(out, "{indent}}}");
            return;
        }
        _ => {}
    }

    let children = element_children(node);
    if children.is_empty() || is_inline_text_only(node) {
        let text = all_text_content(node);
        if text.is_empty() {
            return;
        }
        let size = resolved
            .get("font-size")
            .and_then(|s| parse_len(s, 16.0))
            .unwrap_or_else(|| default_tag_font_size(&tag, 15.0));
        let weight = match default_tag_font_weight(
            &tag,
            resolved.get("font-weight").map(String::as_str).unwrap_or("400"),
        ) {
            "700" | "800" | "900" | "bold" => ".bold",
            "600" => ".semibold",
            "500" => ".medium",
            _ => ".regular",
        };
        let fg = swift_color_ref(raw_styles.get("color"), theme_enum)
            .unwrap_or_else(|| format!("DesignTokens.{theme_enum}.colorTextPrimary"));
        let _ = writeln!(out, "{indent}Text(\"{}\")", swift_escape(&text));
        let _ = writeln!(out, "{indent}    .font(.system(size: {size:.0}, weight: {weight}))");
        let _ = writeln!(out, "{indent}    .foregroundStyle({fg})");
        return;
    }

    let display = resolved.get("display").map(String::as_str).unwrap_or("block");
    let is_row = matches!(tag.as_str(), "header" | "nav")
        || ((display == "flex" || display == "inline-flex")
            && resolved.get("flex-direction").map(String::as_str).unwrap_or("row") == "row");
    let gap = resolved
        .get("gap")
        .and_then(|g| parse_len(g, 16.0))
        .unwrap_or(12.0);
    let container = if is_row {
        format!("HStack(spacing: {gap:.0})")
    } else {
        format!("VStack(alignment: .leading, spacing: {gap:.0})")
    };

    let _ = writeln!(out, "{indent}{container} {{");
    for child in &children {
        render_swiftui_node(child, rules, vars, theme_enum, depth + 1, out);
    }
    let _ = writeln!(out, "{indent}}}");

    if resolved.contains_key("padding") {
        let pad = parse_edges(&resolved, "padding", 393.0);
        let avg = ((pad.top + pad.left) / 2.0).max(8.0);
        let _ = writeln!(out, "{indent}.padding({avg:.0})");
    }
    if let Some(bg_ref) = swift_color_ref(
        raw_styles.get("background").or_else(|| raw_styles.get("background-color")),
        theme_enum,
    ) {
        let _ = writeln!(out, "{indent}.background({bg_ref})");
    }
    if let Some(rad) = resolved.get("border-radius").and_then(|r| parse_len(r, 100.0)) {
        if rad > 0.0 {
            let _ = writeln!(
                out,
                "{indent}.clipShape(RoundedRectangle(cornerRadius: {rad:.0}))"
            );
        }
    }
}

fn export_frame_swiftui(
    project_dir: &Path,
    frame: &DesignFrame,
    theme: &str,
) -> Result<ExportPreviewResult, String> {
    let (doc, style_blocks) = load_expanded_frame_dom(project_dir, frame)?;
    let mut vars = build_theme_vars(project_dir, theme);
    let mut rules = Vec::new();
    if let Ok(Some(sys_css)) = optional_project_text(project_dir, "_system/system.css") {
        parse_stylesheet_rules(&sys_css, &mut vars, &mut rules);
    }
    for block in &style_blocks {
        parse_stylesheet_rules(block, &mut vars, &mut rules);
    }

    let struct_name = format!("{}View", to_pascal_case(&frame.title, "LaneFrame"));
    let theme_enum = if theme.eq_ignore_ascii_case("dark") {
        "Dark"
    } else {
        "Light"
    };
    let body = doc
        .select_first("body")
        .map_err(|_| "Frame HTML has no <body> element")?;

    let mut inner = String::new();
    for child in element_children(body.as_node()) {
        render_swiftui_node(&child, &rules, &vars, theme_enum, 4, &mut inner);
    }
    if inner.trim().is_empty() {
        inner.push_str("                EmptyView()\n");
    }

    let code = format!(
        "import SwiftUI\n\nstruct {struct_name}: View {{\n    var body: some View {{\n        ScrollView {{\n            VStack(alignment: .leading, spacing: 16) {{\n{inner}            }}\n            .frame(maxWidth: .infinity, alignment: .leading)\n            .padding(20)\n        }}\n        .background(DesignTokens.{theme_enum}.colorBg.ignoresSafeArea())\n    }}\n}}\n\n#Preview {{\n    {struct_name}()\n}}\n"
    );

    Ok(ExportPreviewResult {
        format: "swiftui".into(),
        filename: format!("{struct_name}.swift"),
        code,
        language: "swift".into(),
        warnings: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// Single-frame HTML & unified frame code entry point
// ---------------------------------------------------------------------------

pub fn export_frame_code_in_dir(
    project_dir: &Path,
    frame: &DesignFrame,
    format: &str,
    theme: &str,
) -> Result<ExportPreviewResult, String> {
    let fmt = format.trim().to_ascii_lowercase();
    match fmt.as_str() {
        "figma-svg" => export_frame_figma_svg(project_dir, frame, theme),
        "react-tailwind" => export_frame_react_tailwind(project_dir, frame),
        "swiftui" => export_frame_swiftui(project_dir, frame, theme),
        "html" => {
            let doc = crate::html_export::build_single(project_dir, &frame.file)?;
            let code = inline_lane_icons(&doc.html);
            Ok(ExportPreviewResult {
                format: "html".into(),
                filename: format!("{}.html", sanitize_slug(&frame.id, "frame")),
                code,
                language: "html".into(),
                warnings: doc.warnings,
            })
        }
        other => Err(format!(
            "Unsupported frame export format `{other}`. Expected figma-svg, react-tailwind, swiftui, or html."
        )),
    }
}

// ---------------------------------------------------------------------------
// Safe file writing & batch multi-frame export
// ---------------------------------------------------------------------------

pub fn write_exported_text(dest_path: &str, content: &str) -> Result<String, String> {
    let trimmed = dest_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Destination path cannot be empty or contain null bytes.".into());
    }
    let target = expand_home(trimmed, &user_home());
    if target.is_dir() {
        return Err(format!("Destination `{}` is a directory.", target.display()));
    }
    crate::atomic_write_file(&target, content, "exported file")?;
    Ok(target.to_string_lossy().into_owned())
}

fn unique_filename(desired: &str, used: &mut HashSet<String>) -> String {
    if used.insert(desired.to_string()) {
        return desired.to_string();
    }
    let path = Path::new(desired);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("export");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let mut n = 2u32;
    loop {
        let candidate = if ext.is_empty() {
            format!("{stem}-{n}")
        } else {
            format!("{stem}-{n}.{ext}")
        };
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

pub fn export_frames_batch_in_dir(
    project_dir: &Path,
    _slug: &str,
    frames: &[DesignFrame],
    format: &str,
    theme: &str,
    dest_dir: &str,
) -> Result<MultiExportResult, String> {
    if frames.is_empty() {
        return Err("Select at least one frame to export.".into());
    }
    let trimmed_dir = dest_dir.trim();
    if trimmed_dir.is_empty() || trimmed_dir.contains('\0') {
        return Err("Export destination directory cannot be empty.".into());
    }
    let out_dir = expand_home(trimmed_dir, &user_home());
    fs::create_dir_all(&out_dir)
        .map_err(|err| format!("Create export directory `{}`: {err}", out_dir.display()))?;

    let fmt = format.trim().to_ascii_lowercase();
    let mut used_names = HashSet::new();
    let mut paths = Vec::with_capacity(frames.len());
    let mut warnings = Vec::new();

    for frame in frames {
        if fmt == "png" {
            let name = unique_filename(&format!("{}.png", sanitize_slug(&frame.id, "frame")), &mut used_names);
            let target = out_dir.join(name);
            let theme_opt = (!theme.trim().is_empty()).then_some(theme.trim());
            let png = render_frame_png(
                project_dir,
                &frame.file,
                theme_opt,
                frame.width.max(64) as u32,
                frame.height.max(64) as u32,
            )?;
            fs::write(&target, png)
                .map_err(|err| format!("Write PNG `{}`: {err}", target.display()))?;
            paths.push(target.to_string_lossy().into_owned());
        } else {
            let preview = export_frame_code_in_dir(project_dir, frame, &fmt, theme)?;
            let name = unique_filename(&preview.filename, &mut used_names);
            let target = out_dir.join(name);
            crate::atomic_write_file(&target, &preview.code, "batch exported frame")?;
            paths.push(target.to_string_lossy().into_owned());
            warnings.extend(preview.warnings);
        }
    }

    Ok(MultiExportResult { paths, warnings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::figma::{make_imported_frame, ImportedFrameSpec};
    use crate::schema::{DesignCanvasPage, DesignProject};

    fn sample_export_project() -> (tempfile::TempDir, DesignFrame) {
        let dir = tempfile::tempdir().unwrap();
        let frame = make_imported_frame(ImportedFrameSpec {
            id: "checkout-home".into(),
            page: "page-1".into(),
            title: "Checkout Home".into(),
            file: "pages/checkout-home.html".into(),
            width: 393,
            height: 852,
            x: 0,
            y: 0,
            note: None,
        });
        let manifest = DesignProject {
            name: "Shop".into(),
            summary: None,
            rounds: None,
            updated: None,
            archived: None,
            linked_repo: None,
            pages: vec![DesignCanvasPage {
                id: "page-1".into(),
                title: "Page 1".into(),
            }],
            frames: vec![frame.clone()],
        };
        fs::create_dir_all(dir.path().join("pages")).unwrap();
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        studio::init_default_palette_in_dir(dir.path(), "shop").unwrap();

        let html = r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Checkout Home</title>
  <link rel="stylesheet" href="../_system/tokens.css" />
  <style>
    body { padding: 24px; background: var(--color-bg); color: var(--color-text-primary); }
    .card { padding: 16px; border-radius: 16px; background: var(--color-surface-1); border: 1px solid var(--color-border-subtle); }
    .row { display: flex; flex-direction: row; gap: 12px; }
  </style>
</head>
<body>
  <header class="row">
    <h1>Checkout</h1>
    <svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 12H20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
  </header>
  <section class="card">
    <p>Total due today: $42.00</p>
    <label for="coupon">Coupon</label>
    <input id="coupon" placeholder="SAVE20" style="border-radius: 8px; padding: 8px" />
    <hr />
    <button style="background: var(--color-accent); color: var(--color-accent-text)">Pay Now</button>
  </section>
  <script>console.log("should be stripped in React")</script>
</body>
</html>
"#;
        fs::write(dir.path().join(&frame.file), html).unwrap();
        (dir, frame)
    }

    #[test]
    fn exports_tokens_in_all_supported_formats() {
        let (dir, _) = sample_export_project();

        let css = export_tokens_code_in_dir(dir.path(), "css").unwrap();
        assert_eq!(css.filename, "tokens.css");
        assert!(css.code.contains("--color-bg:"));

        let tw = export_tokens_code_in_dir(dir.path(), "tailwind").unwrap();
        assert_eq!(tw.filename, "theme.css");
        assert!(tw.code.contains("@theme {"));

        let dtcg_res = export_tokens_code_in_dir(dir.path(), "dtcg").unwrap();
        assert_eq!(dtcg_res.filename, "tokens.json");
        assert!(serde_json::from_str::<Value>(&dtcg_res.code).is_ok());

        let swift = export_tokens_code_in_dir(dir.path(), "swiftui").unwrap();
        assert_eq!(swift.filename, "DesignTokens.swift");
        assert!(swift.code.contains("enum DesignTokens"));

        let figma_vars = export_tokens_code_in_dir(dir.path(), "figma-variables").unwrap();
        assert_eq!(figma_vars.filename, "figma-variables.json");
        let parsed: Value = serde_json::from_str(&figma_vars.code).unwrap();
        let vars = parsed["collections"][0]["variables"].as_array().unwrap();
        assert!(vars.iter().any(|v| v["name"] == "color/bg" && v["resolvedType"] == "COLOR"));
        assert!(vars.iter().any(|v| v["valuesByMode"]["Light"].is_object() && v["valuesByMode"]["Dark"].is_object()));
    }

    #[test]
    fn exports_pure_vector_figma_svg_without_foreign_object() {
        let (dir, frame) = sample_export_project();
        let light = export_frame_code_in_dir(dir.path(), &frame, "figma-svg", "light").unwrap();
        assert_eq!(light.filename, "checkout-home.svg");
        assert!(light.code.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"393\" height=\"852\" viewBox=\"0 0 393 852\""));
        assert!(!light.code.contains("foreignObject"));
        assert!(light.code.contains("<rect "));
        assert!(light.code.contains("<text "));
        assert!(light.code.contains("Checkout"));
        assert!(light.code.contains("Pay Now"));
        assert!(light.code.contains("<line "));
        assert!(light.code.contains("M4 12H20"));
        assert!(!light.code.contains("currentColor"));

        let dark = export_frame_code_in_dir(dir.path(), &frame, "figma-svg", "dark").unwrap();
        assert!(dark.code.contains("#0C0C0C"));
    }

    #[test]
    fn exports_react_tailwind_and_swiftui_and_html_frames() {
        let (dir, frame) = sample_export_project();

        let react = export_frame_code_in_dir(dir.path(), &frame, "react-tailwind", "light").unwrap();
        assert_eq!(react.filename, "CheckoutHome.tsx");
        assert!(react.code.contains("export function CheckoutHome()"));
        assert!(react.code.contains("className=\"card\""));
        assert!(react.code.contains("htmlFor=\"coupon\""));
        assert!(react.code.contains("strokeWidth=\"2\""));
        assert!(react.code.contains("strokeLinecap=\"round\""));
        assert!(react.code.contains("viewBox=\"0 0 24 24\""));
        assert!(react.code.contains("borderRadius: \"8px\""));
        assert!(react.code.contains("<hr />"));
        assert!(!react.code.contains("<script"));

        let swift = export_frame_code_in_dir(dir.path(), &frame, "swiftui", "dark").unwrap();
        assert_eq!(swift.filename, "CheckoutHomeView.swift");
        assert!(swift.code.contains("struct CheckoutHomeView: View"));
        assert!(swift.code.contains("HStack("));
        assert!(swift.code.contains("Button(action: {})"));
        assert!(swift.code.contains("DesignTokens.Dark.colorAccent"));
        assert!(swift.code.contains("Divider()"));

        let html = export_frame_code_in_dir(dir.path(), &frame, "html", "light").unwrap();
        assert_eq!(html.filename, "checkout-home.html");
        assert!(html.code.to_ascii_lowercase().starts_with("<!doctype html>"));
        assert!(html.code.contains("Pay Now"));
    }

    #[test]
    fn writes_exported_text_and_runs_batch_export() {
        let (dir, frame) = sample_export_project();
        let out = tempfile::tempdir().unwrap();

        let single_path = out.path().join("nested").join("tokens.css");
        let written = write_exported_text(single_path.to_str().unwrap(), ":root { --a: 1; }\n").unwrap();
        assert_eq!(fs::read_to_string(&written).unwrap(), ":root { --a: 1; }\n");
        assert!(write_exported_text("", "x").is_err());
        assert!(write_exported_text("bad\0path", "x").is_err());

        let batch = export_frames_batch_in_dir(
            dir.path(),
            "shop",
            &[frame.clone(), frame],
            "figma-svg",
            "light",
            out.path().join("batch").to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(batch.paths.len(), 2);
        assert_ne!(batch.paths[0], batch.paths[1]);
        assert!(fs::read_to_string(&batch.paths[0]).unwrap().contains("<svg "));
    }

    #[test]
    fn exports_figma_svg_gradients_grid_absolute_and_jsx_braces() {
        let (dir, mut frame) = sample_export_project();
        frame.id = "analytics-grid".into();
        frame.title = "Analytics Grid".into();
        frame.file = "pages/analytics-grid.html".into();
        let html = r##"<!doctype html>
<html>
<head>
  <style>
    .hero { background: linear-gradient(135deg, #2563EB, #7C3AED); padding: 16px; border-radius: 16px; }
    .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
    .pill { position: absolute; top: 10px; left: 20px; width: 80px; background: #111827; color: #FFFFFF; }
  </style>
</head>
<body>
  <div class="hero"><h2>Metrics {Q4}</h2></div>
  <div class="grid">
    <div style="--custom-tone: #2563EB; border-radius: 12px">Card A</div>
    <div>Card B</div>
  </div>
  <div class="pill">Live</div>
</body>
</html>"##;
        fs::write(dir.path().join(&frame.file), html).unwrap();

        let svg = export_frame_code_in_dir(dir.path(), &frame, "figma-svg", "light").unwrap();
        assert!(!svg.code.contains("foreignObject"));
        assert!(svg.code.contains("<linearGradient"));
        assert!(svg.code.contains("url(#grad-"));
        assert!(svg.code.contains("Card A"));
        assert!(svg.code.contains("Card B"));
        assert!(svg.code.contains("Live"));

        let react = export_frame_code_in_dir(dir.path(), &frame, "react-tailwind", "light").unwrap();
        assert!(react.code.contains("'--custom-tone': \"#2563EB\""));
        assert!(react.code.contains("{\"{\"}Q4{\"}\"}"));
    }
}
