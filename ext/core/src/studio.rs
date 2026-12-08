
use crate::checkpoints::{replace_files, safe_path, text_change, FileChanges, TOKENS_CSS, TOKENS_JSON};
use crate::dtcg::{self, ResolvedTokens, Tokens};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

pub const PALETTE_START: &str = "/* Lane palette: start */";
pub const PALETTE_END: &str = "/* Lane palette: end */";

const CRAFT_TOKENS: &[(&str, &str)] = &[
    // Named continuity easings & physics springs
    ("ease-continuity", "cubic-bezier(0.32, 0.72, 0, 1)"),
    ("ease-out-enter", "cubic-bezier(0.22, 1, 0.36, 1)"),
    (
        "ease-spring-snappy",
        "linear(0, 0.18 6%, 0.56 16%, 0.85 28%, 0.98 42%, 1.01 56%, 1.004 72%, 1)",
    ),
    (
        "ease-spring-spatial",
        "linear(0, 0.09 5%, 0.32 14%, 0.62 26%, 0.84 40%, 0.95 56%, 0.99 74%, 1)",
    ),
    (
        "ease-spring-playful",
        "linear(0, 0.12 5%, 0.45 14%, 0.86 25%, 1.07 38%, 1.05 49%, 0.99 63%, 1.01 77%, 1)",
    ),
    // Durations & stagger
    ("dur-press", "90ms"),
    ("dur-fast", "180ms"),
    ("dur-base", "280ms"),
    ("dur-sheet", "420ms"),
    ("stagger", "45ms"),
    // Typography & concentric radius rhythm
    ("tracking-display", "-0.032em"),
    ("leading-display", "1.1"),
    ("radius-card", "24px"),
    ("radius-pill", "9999px"),
    ("radius-sheet", "36px"),
];

#[derive(PropEnum, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TokenMode {
    Light,
    Dark,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct ColorRoleToken {
    pub key: String,
    pub css_var: String,
    pub group: String,
    pub label: String,
    pub light_hex: String,
    pub dark_hex: String,
    pub light_oklch: String,
    pub dark_oklch: String,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct StudioTokensSnapshot {
    pub slug: String,
    pub tokens_path: String,
    pub exists: bool,
    pub primary_contrast_light: f64,
    pub secondary_contrast_light: f64,
    pub primary_contrast_dark: f64,
    pub secondary_contrast_dark: f64,
    pub roles: Vec<ColorRoleToken>,
}

struct RoleSpec {
    key: &'static str,
    group: &'static str,
    label: &'static str,
    default_light: &'static str,
    default_dark: &'static str,
}

const ROLE_SPECS: &[RoleSpec] = &[
    RoleSpec { key: "bg", group: "Surfaces", label: "App Background", default_light: "#FFFFFF", default_dark: "#0C0C0C" },
    RoleSpec { key: "surface-1", group: "Surfaces", label: "Surface 1", default_light: "#F9F9F9", default_dark: "#161719" },
    RoleSpec { key: "surface-2", group: "Surfaces", label: "Surface 2", default_light: "#F2F2F4", default_dark: "#1E1F22" },
    RoleSpec { key: "surface-inset", group: "Surfaces", label: "Inset Surface", default_light: "#F4F4F4", default_dark: "#191A1C" },
    RoleSpec { key: "surface-overlay", group: "Surfaces", label: "Overlay Surface", default_light: "#F9F9F9", default_dark: "#242529" },
    RoleSpec { key: "text-primary", group: "Text and borders", label: "Primary Text", default_light: "#131315", default_dark: "#FFFFFF" },
    RoleSpec { key: "text-secondary", group: "Text and borders", label: "Secondary Text", default_light: "#6B6B6B", default_dark: "#B6B6BB" },
    RoleSpec { key: "text-muted", group: "Text and borders", label: "Muted Text", default_light: "#66666C", default_dark: "#A0A0A6" },
    RoleSpec { key: "border-subtle", group: "Text and borders", label: "Subtle Border", default_light: "#F2F2F2", default_dark: "#1F2022" },
    RoleSpec { key: "border-strong", group: "Text and borders", label: "Strong Border", default_light: "#828288", default_dark: "#73737C" },
    RoleSpec { key: "control-bg", group: "Controls and actions", label: "Control Fill", default_light: "#FFFFFF", default_dark: "#222325" },
    RoleSpec { key: "control-border", group: "Controls and actions", label: "Control Border", default_light: "#F2F2F2", default_dark: "#2E2F33" },
    RoleSpec { key: "action-primary-bg", group: "Controls and actions", label: "Primary Action Fill", default_light: "#131315", default_dark: "#F7F7F8" },
    RoleSpec { key: "action-primary-text", group: "Controls and actions", label: "Primary Action Text", default_light: "#FFFFFF", default_dark: "#111113" },
    RoleSpec { key: "accent", group: "Controls and actions", label: "Accent", default_light: "#2563EB", default_dark: "#60A5FA" },
    RoleSpec { key: "accent-text", group: "Controls and actions", label: "Text on Accent", default_light: "#F7F7F7", default_dark: "#0E172A" },
];

pub fn parse_hex(raw: &str) -> Option<(u8, u8, u8)> {
    let s = raw.trim().strip_prefix('#').unwrap_or(raw.trim());
    if !s.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
    if s.len() == 3 {
        let r = u8::from_str_radix(&s[0..1], 16).ok()?;
        let g = u8::from_str_radix(&s[1..2], 16).ok()?;
        let b = u8::from_str_radix(&s[2..3], 16).ok()?;
        Some((r * 17, g * 17, b * 17))
    } else if s.len() == 6 {
        let r = u8::from_str_radix(&s[0..2], 16).ok()?;
        let g = u8::from_str_radix(&s[2..4], 16).ok()?;
        let b = u8::from_str_radix(&s[4..6], 16).ok()?;
        Some((r, g, b))
    } else {
        None
    }
}

pub fn normalize_hex(raw: &str) -> Option<String> {
    let (r, g, b) = parse_hex(raw)?;
    Some(format!("#{r:02X}{g:02X}{b:02X}"))
}

fn srgb_channel_to_linear(c: u8) -> f64 {
    let v = (c as f64) / 255.0;
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb_channel(v: f64) -> u8 {
    let clamped = v.clamp(0.0, 1.0);
    let encoded = if clamped <= 0.0031308 {
        12.92 * clamped
    } else {
        1.055 * clamped.powf(1.0 / 2.4) - 0.055
    };
    (encoded * 255.0).round().clamp(0.0, 255.0) as u8
}

/// Converts 8-bit sRGB into OKLCH `(L in 0..1, C >= 0, H in 0..360)`.
/// Uses Björn Ottosson's exact OKLab D65 matrices.
pub fn rgb_to_oklch(r: u8, g: u8, b: u8) -> (f64, f64, f64) {
    let lr = srgb_channel_to_linear(r);
    let lg = srgb_channel_to_linear(g);
    let lb = srgb_channel_to_linear(b);

    let l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
    let m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
    let s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

    let l_ = l.cbrt();
    let m_ = m.cbrt();
    let s_ = s.cbrt();

    let ok_l = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
    let ok_a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
    let ok_b = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

    let c = (ok_a * ok_a + ok_b * ok_b).sqrt();
    let mut h = ok_b.atan2(ok_a).to_degrees();
    if h < 0.0 {
        h += 360.0;
    }
    if c < 1e-5 {
        h = 0.0;
    }
    (ok_l.clamp(0.0, 1.0), c, h)
}

/// Converts OKLCH `(L, C, H_deg)` back into sRGB `#RRGGBB`.
pub fn oklch_to_hex(ok_l: f64, c: f64, h_deg: f64) -> String {
    let rad = h_deg.to_radians();
    let ok_a = c * rad.cos();
    let ok_b = c * rad.sin();

    let l_ = ok_l + 0.3963377774 * ok_a + 0.2158037573 * ok_b;
    let m_ = ok_l - 0.1055613458 * ok_a - 0.0638541728 * ok_b;
    let s_ = ok_l - 0.0894841775 * ok_a - 1.2914855480 * ok_b;

    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;

    let lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

    let r = linear_to_srgb_channel(lr);
    let g = linear_to_srgb_channel(lg);
    let b = linear_to_srgb_channel(lb);
    format!("#{r:02X}{g:02X}{b:02X}")
}

pub fn format_oklch(hex: &str) -> String {
    let Some((r, g, b)) = parse_hex(hex) else {
        return "oklch(0.500 0.000 0.0)".to_string();
    };
    let (l, c, h) = rgb_to_oklch(r, g, b);
    format!("oklch({l:.3} {c:.3} {h:.1})")
}

pub fn relative_luminance(hex: &str) -> f64 {
    let Some((r, g, b)) = parse_hex(hex) else {
        return 0.0;
    };
    0.2126 * srgb_channel_to_linear(r)
        + 0.7152 * srgb_channel_to_linear(g)
        + 0.0722 * srgb_channel_to_linear(b)
}

/// Computes WCAG 2.1 contrast ratio (`1.0 ..= 21.0`).
pub fn wcag_contrast_ratio(hex_a: &str, hex_b: &str) -> f64 {
    let la = relative_luminance(hex_a);
    let lb = relative_luminance(hex_b);
    let (hi, lo) = if la >= lb { (la, lb) } else { (lb, la) };
    let ratio = (hi + 0.05) / (lo + 0.05);
    (ratio * 100.0).round() / 100.0
}

fn ensure_contrast(bg_hex: &str, start_l: f64, c: f64, h: f64, min_ratio: f64, darken: bool) -> String {
    let mut l = start_l;
    for _ in 0..40 {
        let candidate = oklch_to_hex(l, c, h);
        if wcag_contrast_ratio(bg_hex, &candidate) >= min_ratio {
            return candidate;
        }
        if darken {
            l = (l - 0.025).max(0.0);
        } else {
            l = (l + 0.025).min(1.0);
        }
    }
    if darken {
        "#0A0A0C".to_string()
    } else {
        "#FFFFFF".to_string()
    }
}

/// Derives a balanced 16-role OKLCH palette from `seed_hex` for Light or Dark mode,
/// strictly guaranteeing >= 7.0 primary text contrast and >= 4.5 secondary text contrast.
pub fn derive_oklch_palette(
    seed_hex: &str,
    mode: TokenMode,
) -> Result<BTreeMap<String, String>, String> {
    let (r, g, b) = parse_hex(seed_hex)
        .ok_or_else(|| format!("Invalid hex color `{seed_hex}` (expected #RRGGBB)"))?;
    let (seed_l, seed_c, hue) = rgb_to_oklch(r, g, b);
    let neutral_c = (seed_c * 0.04).clamp(0.002, 0.010);
    let accent_c = seed_c.clamp(0.08, 0.22);

    let mut out = BTreeMap::new();
    match mode {
        TokenMode::Light => {
            let bg = oklch_to_hex(0.996, neutral_c * 0.5, hue);
            let s1 = oklch_to_hex(0.978, neutral_c, hue);
            let s2 = oklch_to_hex(0.962, neutral_c, hue);
            let inset = oklch_to_hex(0.950, neutral_c * 1.1, hue);
            let overlay = oklch_to_hex(0.985, neutral_c * 0.8, hue);
            let text_pri = ensure_contrast(&bg, 0.20, neutral_c, hue, 7.2, true);
            let text_sec = ensure_contrast(&bg, 0.48, neutral_c * 1.2, hue, 4.7, true);
            let text_mut = ensure_contrast(&bg, 0.52, neutral_c, hue, 4.5, true);
            let border_sub = oklch_to_hex(0.915, neutral_c * 1.2, hue);
            let border_str = oklch_to_hex(0.620, neutral_c * 1.4, hue);
            let ctrl_bg = "#FFFFFF".to_string();
            let ctrl_border = border_sub.clone();
            let act_bg = ensure_contrast(&bg, 0.20, neutral_c * 1.2, hue, 7.2, true);
            let act_txt = ensure_contrast(&act_bg, 0.99, 0.002, hue, 7.0, false);
            let accent_l = seed_l.clamp(0.45, 0.58);
            let accent = oklch_to_hex(accent_l, accent_c, hue);
            let accent_txt = if wcag_contrast_ratio(&accent, "#FFFFFF") >= 4.5 {
                "#FFFFFF".to_string()
            } else {
                ensure_contrast(&accent, 0.18, 0.005, hue, 4.6, true)
            };

            out.insert("bg".into(), bg);
            out.insert("surface-1".into(), s1);
            out.insert("surface-2".into(), s2);
            out.insert("surface-inset".into(), inset);
            out.insert("surface-overlay".into(), overlay);
            out.insert("text-primary".into(), text_pri);
            out.insert("text-secondary".into(), text_sec);
            out.insert("text-muted".into(), text_mut);
            out.insert("border-subtle".into(), border_sub);
            out.insert("border-strong".into(), border_str);
            out.insert("control-bg".into(), ctrl_bg);
            out.insert("control-border".into(), ctrl_border);
            out.insert("action-primary-bg".into(), act_bg);
            out.insert("action-primary-text".into(), act_txt);
            out.insert("accent".into(), accent);
            out.insert("accent-text".into(), accent_txt);
        }
        TokenMode::Dark => {
            let bg = oklch_to_hex(0.145, neutral_c * 0.8, hue);
            let s1 = oklch_to_hex(0.195, neutral_c, hue);
            let s2 = oklch_to_hex(0.235, neutral_c, hue);
            let inset = oklch_to_hex(0.170, neutral_c, hue);
            let overlay = oklch_to_hex(0.255, neutral_c * 1.1, hue);
            let text_pri = ensure_contrast(&bg, 0.96, neutral_c * 0.5, hue, 7.2, false);
            let text_sec = ensure_contrast(&bg, 0.78, neutral_c * 0.8, hue, 4.8, false);
            let text_mut = ensure_contrast(&bg, 0.70, neutral_c * 0.8, hue, 4.5, false);
            let border_sub = oklch_to_hex(0.275, neutral_c * 1.2, hue);
            let border_str = oklch_to_hex(0.550, neutral_c * 1.2, hue);
            let ctrl_bg = oklch_to_hex(0.240, neutral_c, hue);
            let ctrl_border = oklch_to_hex(0.320, neutral_c * 1.1, hue);
            let act_bg = ensure_contrast(&bg, 0.95, neutral_c * 0.4, hue, 7.2, false);
            let act_txt = ensure_contrast(&act_bg, 0.18, 0.004, hue, 7.0, true);
            let accent_l = seed_l.clamp(0.64, 0.76);
            let accent = oklch_to_hex(accent_l, accent_c.min(0.18), hue);
            let accent_txt = if wcag_contrast_ratio(&accent, "#0E172A") >= 4.5 {
                "#0E172A".to_string()
            } else {
                ensure_contrast(&accent, 0.98, 0.002, hue, 4.6, false)
            };

            out.insert("bg".into(), bg);
            out.insert("surface-1".into(), s1);
            out.insert("surface-2".into(), s2);
            out.insert("surface-inset".into(), inset);
            out.insert("surface-overlay".into(), overlay);
            out.insert("text-primary".into(), text_pri);
            out.insert("text-secondary".into(), text_sec);
            out.insert("text-muted".into(), text_mut);
            out.insert("border-subtle".into(), border_sub);
            out.insert("border-strong".into(), border_str);
            out.insert("control-bg".into(), ctrl_bg);
            out.insert("control-border".into(), ctrl_border);
            out.insert("action-primary-bg".into(), act_bg);
            out.insert("action-primary-text".into(), act_txt);
            out.insert("accent".into(), accent);
            out.insert("accent-text".into(), accent_txt);
        }
    }
    Ok(out)
}

fn default_map(mode: TokenMode) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for spec in ROLE_SPECS {
        let hex = match mode {
            TokenMode::Light => spec.default_light,
            TokenMode::Dark => spec.default_dark,
        };
        map.insert(spec.key.to_string(), hex.to_string());
    }
    map
}

fn parse_css_declarations(block: &str, out: &mut BTreeMap<String, String>) {
    for raw_line in block.split(';') {
        let line = raw_line.trim();
        if !line.starts_with("--color-") {
            continue;
        }
        let Some((name, rest)) = line.split_once(':') else {
            continue;
        };
        let key = name.trim().trim_start_matches("--color-").to_string();
        let val = rest.split(';').next().unwrap_or("").trim();
        if let Some(hex) = normalize_hex(val) {
            out.insert(key, hex);
        }
    }
}

fn parse_tokens_css(css: &str) -> (BTreeMap<String, String>, BTreeMap<String, String>) {
    let mut light = default_map(TokenMode::Light);
    let mut dark = default_map(TokenMode::Dark);

    let mut rest = css;
    while let Some(open_idx) = rest.find('{') {
        let selector = rest[..open_idx].trim();
        let after_open = &rest[open_idx + 1..];
        let Some(close_idx) = after_open.find('}') else {
            break;
        };
        let body = &after_open[..close_idx];
        let is_dark = selector.contains("data-theme=\"dark\"")
            || selector.contains("data-theme='dark'")
            || selector.contains(".theme-dark")
            || selector.contains(".dark");
        let is_light = selector.contains(":root")
            || selector.contains("data-theme=\"light\"")
            || selector.contains("data-theme='light'")
            || selector.contains(".theme-light");
        if is_dark && !selector.contains(":not(html[data-theme=\"dark\"]") {
            parse_css_declarations(body, &mut dark);
        } else if is_light {
            parse_css_declarations(body, &mut light);
        }
        rest = &after_open[close_idx + 1..];
    }

    (light, dark)
}

fn is_managed_token_prop(name: &str, light: &Tokens, dark: &Tokens) -> bool {
    let trimmed = name.trim();
    let Some(stripped) = trimmed.strip_prefix("--") else {
        return false;
    };
    if light.contains_key(stripped) || dark.contains_key(stripped) {
        return true;
    }
    if CRAFT_TOKENS.iter().any(|(craft_name, _)| *craft_name == stripped) {
        return true;
    }
    if let Some(role) = stripped.strip_prefix("color-") {
        if ROLE_SPECS.iter().any(|spec| spec.key == role) {
            return true;
        }
    }
    false
}

/// Rescues custom `@import` rules and non-managed custom properties (e.g. `--font-*`,
/// `--container-*`, `--key-*`) that a user or agent placed inside `PALETTE_START..PALETTE_END`
/// so recompiling the managed palette block never destroys typography or custom tokens.
fn rescue_custom_from_managed_block(managed_inner: &str, light: &Tokens, dark: &Tokens) -> String {
    let mut imports = Vec::new();
    for line in managed_inner.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("@import ") {
            imports.push(trimmed.to_string());
        }
    }

    let mut light_decls = Vec::new();
    let mut dark_decls = Vec::new();
    let mut rest = managed_inner;
    while let Some(open_idx) = rest.find('{') {
        let selector = rest[..open_idx].trim();
        let after_open = &rest[open_idx + 1..];
        // Skip nested `@media` wrapper header so we inspect the inner selector block.
        if selector.starts_with("@media") {
            rest = after_open;
            continue;
        }
        let Some(close_idx) = after_open.find('}') else {
            break;
        };
        let body = &after_open[..close_idx];
        let is_dark = selector.contains("data-theme=\"dark\"")
            || selector.contains("data-theme='dark'")
            || selector.contains(".theme-dark")
            || selector.contains(".dark");
        let is_light = selector.contains(":root")
            || selector.contains("data-theme=\"light\"")
            || selector.contains("data-theme='light'")
            || selector.contains(".theme-light");
        let target = if is_dark && !selector.contains(":not([data-theme]") && !selector.contains(":not(html[data-theme=\"dark\"]") {
            Some(&mut dark_decls)
        } else if is_light && !selector.contains(":not([data-theme]") {
            Some(&mut light_decls)
        } else {
            None
        };
        if let Some(bucket) = target {
            for raw_decl in body.split(';') {
                // Strip any CSS block comments before checking the property name.
                let mut decl = raw_decl.trim();
                while let Some(comment_start) = decl.find("/*") {
                    if let Some(comment_end) = decl[comment_start + 2..].find("*/") {
                        let before = &decl[..comment_start];
                        let after = &decl[comment_start + 2 + comment_end + 2..];
                        if before.trim().is_empty() {
                            decl = after.trim();
                            continue;
                        }
                    }
                    break;
                }
                if !decl.starts_with("--") {
                    continue;
                }
                let Some((prop, val)) = decl.split_once(':') else {
                    continue;
                };
                if is_managed_token_prop(prop, light, dark) {
                    continue;
                }
                let formatted = format!("  {}: {};", prop.trim(), val.trim());
                if !bucket.contains(&formatted) {
                    bucket.push(formatted);
                }
            }
        }
        rest = &after_open[close_idx + 1..];
    }

    let mut sections = Vec::new();
    if !imports.is_empty() {
        sections.push(imports.join("\n"));
    }
    if !light_decls.is_empty() {
        sections.push(format!(":root {{\n{}\n}}", light_decls.join("\n")));
    }
    if !dark_decls.is_empty() {
        sections.push(format!(
            "html[data-theme=\"dark\"], .dark, .theme-dark {{\n{}\n}}",
            dark_decls.join("\n")
        ));
    }
    sections.join("\n\n")
}

fn compile_tokens(light: &Tokens, dark: &Tokens, existing_css: &str) -> String {
    let declarations = |tokens: &Tokens| tokens.iter()
        .map(|(name, value)| format!("  --{name}: {value};"))
        .collect::<Vec<_>>().join("\n");
    let craft = CRAFT_TOKENS
        .iter()
        .filter(|(name, _)| !light.contains_key(*name))
        .map(|(name, value)| format!("  --{name}: {value};"))
        .collect::<Vec<_>>()
        .join("\n");
    let craft_block = if craft.is_empty() {
        String::new()
    } else {
        format!(":root {{\n{craft}\n}}\n\n")
    };
    let managed = format!(
        "{PALETTE_START}\n{craft_block}:root, html[data-theme=\"light\"], .theme-light {{\n{}\n}}\n\n@media (prefers-color-scheme: dark) {{\n  :root:where(:not([data-theme], .theme-light, .theme-dark, .dark)) {{\n{}\n  }}\n}}\n\nhtml[data-theme=\"dark\"], .dark, .theme-dark {{\n{}\n}}\n{PALETTE_END}",
        declarations(light), declarations(dark), declarations(dark),
    );
    let custom = match existing_css.split_once(PALETTE_START) {
        Some((before, managed_and_after)) => match managed_and_after.split_once(PALETTE_END) {
            Some((old_managed, after)) => {
                let rescued = rescue_custom_from_managed_block(old_managed, light, dark);
                let outside = format!("{before}{after}");
                match (rescued.is_empty(), outside.trim().is_empty()) {
                    (true, _) => outside,
                    (false, true) => rescued,
                    (false, false) => format!("{rescued}\n\n{}", outside.trim()),
                }
            }
            None => existing_css.to_owned(),
        },
        None => existing_css.to_owned(),
    };
    if custom.trim().is_empty() {
        format!("{managed}\n")
    } else {
        format!("{}\n\n{managed}\n", custom.trim())
    }
}

fn build_snapshot(
    slug: &str,
    tokens_path: &Path,
    exists: bool,
    light: &BTreeMap<String, String>,
    dark: &BTreeMap<String, String>,
) -> StudioTokensSnapshot {
    let mut roles = Vec::with_capacity(ROLE_SPECS.len());
    for spec in ROLE_SPECS {
        let lhex = light
            .get(spec.key)
            .cloned()
            .unwrap_or_else(|| spec.default_light.to_string());
        let dhex = dark
            .get(spec.key)
            .cloned()
            .unwrap_or_else(|| spec.default_dark.to_string());
        roles.push(ColorRoleToken {
            key: spec.key.to_string(),
            css_var: format!("--color-{}", spec.key),
            group: spec.group.to_string(),
            label: spec.label.to_string(),
            light_oklch: format_oklch(&lhex),
            dark_oklch: format_oklch(&dhex),
            light_hex: lhex,
            dark_hex: dhex,
        });
    }

    let l_bg = light.get("bg").map(|s| s.as_str()).unwrap_or("#FFFFFF");
    let l_pri = light.get("text-primary").map(|s| s.as_str()).unwrap_or("#131315");
    let l_sec = light.get("text-secondary").map(|s| s.as_str()).unwrap_or("#6B6B6B");

    let d_bg = dark.get("bg").map(|s| s.as_str()).unwrap_or("#0C0C0C");
    let d_pri = dark.get("text-primary").map(|s| s.as_str()).unwrap_or("#FFFFFF");
    let d_sec = dark.get("text-secondary").map(|s| s.as_str()).unwrap_or("#B6B6BB");

    StudioTokensSnapshot {
        slug: slug.to_string(),
        tokens_path: tokens_path.to_string_lossy().into_owned(),
        exists,
        primary_contrast_light: wcag_contrast_ratio(l_bg, l_pri),
        secondary_contrast_light: wcag_contrast_ratio(l_bg, l_sec),
        primary_contrast_dark: wcag_contrast_ratio(d_bg, d_pri),
        secondary_contrast_dark: wcag_contrast_ratio(d_bg, d_sec),
        roles,
    }
}

fn optional_text(dir: &Path, path: &str) -> Result<Option<String>, String> {
    match fs::read_to_string(safe_path(dir, Path::new(path))?) {
        Ok(raw) => Ok(Some(raw)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Read {path}: {err}")),
    }
}

pub fn token_document(dir: &Path) -> Result<Value, String> {
    if let Some(raw) = optional_text(dir, TOKENS_JSON)? {
        return serde_json::from_str(&raw).map_err(|e| format!("Invalid {TOKENS_JSON}: {e}"));
    }
    let (light, dark) = parse_tokens_css(&optional_text(dir, TOKENS_CSS)?.unwrap_or_default());
    let group = |roles: Tokens| roles.into_iter().map(|(key, hex)| (key, dtcg::srgb(&hex)))
        .collect::<serde_json::Map<_, _>>();
    Ok(json!({"light": group(light), "dark": group(dark)}))
}

pub fn resolve_tokens_from_dir(dir: &Path, slug: &str) -> Result<StudioTokensSnapshot, String> {
    let resolved = dtcg::resolve_tokens(&token_document(dir)?)?;
    let path = dir.join(TOKENS_JSON);
    let exists = path.is_file() || dir.join(TOKENS_CSS).is_file();
    Ok(build_snapshot(slug, &path, exists, &resolved.light_colors, &resolved.dark_colors))
}

fn css_for_tokens(dir: &Path, resolved: &ResolvedTokens) -> Result<String, String> {
    let with_defaults = |mode, tokens: &Tokens| {
        let mut styles: Tokens = default_map(mode).into_iter().map(|(key, hex)| (format!("color-{key}"), hex)).collect();
        styles.extend(tokens.clone());
        styles
    };
    let light = with_defaults(TokenMode::Light, &resolved.light);
    let dark = with_defaults(TokenMode::Dark, &resolved.dark);
    Ok(compile_tokens(&light, &dark, &optional_text(dir, TOKENS_CSS)?.unwrap_or_default()))
}

pub fn compiled_project_css(dir: &Path) -> Result<String, String> {
    css_for_tokens(dir, &dtcg::resolve_tokens(&token_document(dir)?)?)
}

pub fn token_changes(dir: &Path, doc: &Value, changes: &mut FileChanges) -> Result<ResolvedTokens, String> {
    let resolved = dtcg::resolve_tokens(doc)?;
    let css = css_for_tokens(dir, &resolved)?;
    let raw = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    text_change(changes, TOKENS_JSON, format!("{raw}\n"));
    text_change(changes, TOKENS_CSS, css);
    Ok(resolved)
}

#[allow(dead_code)]
fn write_mode_tokens(dir: &Path, slug: &str, mode: TokenMode, updates: Tokens) -> Result<StudioTokensSnapshot, String> {
    let mut doc = token_document(dir)?;
    let theme = match mode { TokenMode::Light => "light", TokenMode::Dark => "dark" };
    for (key, hex) in updates {
        dtcg::set_theme_color(&mut doc, theme, &key, &hex)?;
    }
    let mut changes = FileChanges::new();
    let resolved = token_changes(dir, &doc, &mut changes)?;
    replace_files(dir, changes)?;
    Ok(build_snapshot(slug, &dir.join(TOKENS_JSON), true, &resolved.light_colors, &resolved.dark_colors))
}

#[allow(dead_code)]
pub fn apply_token_in_dir(
    proj_dir: &Path,
    slug: &str,
    mode: TokenMode,
    key: &str,
    hex: &str,
) -> Result<StudioTokensSnapshot, String> {
    if !ROLE_SPECS.iter().any(|s| s.key == key) {
        return Err(format!("Unknown semantic color role `{key}`"));
    }
    let normalized = normalize_hex(hex)
        .ok_or_else(|| format!("Invalid hex color `{hex}` (expected #RRGGBB)"))?;
    write_mode_tokens(proj_dir, slug, mode, Tokens::from([(key.to_owned(), normalized)]))
}

/// Ensures both `_system/tokens.json` and `_system/tokens.css` exist without clobbering
/// an existing hand-authored `tokens.css` (e.g. custom `--font-*` / layout tokens) or resetting
/// existing palette colors to defaults.
pub fn ensure_tokens_in_dir(
    proj_dir: &Path,
    slug: &str,
) -> Result<StudioTokensSnapshot, String> {
    let has_json = proj_dir.join(TOKENS_JSON).is_file();
    let has_css = proj_dir.join(TOKENS_CSS).is_file();
    if has_json && has_css {
        return resolve_tokens_from_dir(proj_dir, slug);
    }
    if has_css && !has_json {
        // Seed `_system/tokens.json` from the existing `_system/tokens.css` without touching `tokens.css`.
        let doc = token_document(proj_dir)?;
        let resolved = dtcg::resolve_tokens(&doc)?;
        let raw = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        let mut changes = FileChanges::new();
        text_change(&mut changes, TOKENS_JSON, format!("{raw}\n"));
        replace_files(proj_dir, changes)?;
        return Ok(build_snapshot(
            slug,
            &proj_dir.join(TOKENS_JSON),
            true,
            &resolved.light_colors,
            &resolved.dark_colors,
        ));
    }
    if has_json && !has_css {
        // Compile `_system/tokens.css` from the existing `_system/tokens.json` without overwriting colors.
        let doc = token_document(proj_dir)?;
        let mut changes = FileChanges::new();
        let resolved = token_changes(proj_dir, &doc, &mut changes)?;
        replace_files(proj_dir, changes)?;
        return Ok(build_snapshot(
            slug,
            &proj_dir.join(TOKENS_JSON),
            true,
            &resolved.light_colors,
            &resolved.dark_colors,
        ));
    }
    init_default_palette_in_dir(proj_dir, slug)
}

pub fn init_default_palette_in_dir(
    proj_dir: &Path,
    slug: &str,
) -> Result<StudioTokensSnapshot, String> {
    let mut doc = token_document(proj_dir)?;
    for (key, hex) in default_map(TokenMode::Light) {
        dtcg::set_theme_color(&mut doc, "light", &key, &hex)?;
    }
    for (key, hex) in default_map(TokenMode::Dark) {
        dtcg::set_theme_color(&mut doc, "dark", &key, &hex)?;
    }
    let mut changes = FileChanges::new();
    let resolved = token_changes(proj_dir, &doc, &mut changes)?;
    replace_files(proj_dir, changes)?;
    Ok(build_snapshot(
        slug,
        &proj_dir.join(TOKENS_JSON),
        true,
        &resolved.light_colors,
        &resolved.dark_colors,
    ))
}

#[allow(dead_code)]
pub fn derive_palette_in_dir(
    proj_dir: &Path,
    slug: &str,
    seed_hex: &str,
    mode: TokenMode,
) -> Result<StudioTokensSnapshot, String> {
    write_mode_tokens(proj_dir, slug, mode, derive_oklch_palette(seed_hex, mode)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lane-studio-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn oklch_roundtrip_is_accurate() {
        for hex in ["#2563EB", "#FFFFFF", "#131315", "#16A34A"] {
            let (r, g, b) = parse_hex(hex).unwrap();
            let (l, c, h) = rgb_to_oklch(r, g, b);
            let back = oklch_to_hex(l, c, h);
            let (r2, g2, b2) = parse_hex(&back).unwrap();
            assert!((r as i16 - r2 as i16).abs() <= 2, "{hex} -> {back}");
            assert!((g as i16 - g2 as i16).abs() <= 2, "{hex} -> {back}");
            assert!((b as i16 - b2 as i16).abs() <= 2, "{hex} -> {back}");
        }
    }

    #[test]
    fn default_palette_uses_curated_neutral_surfaces_and_blue_accent() {
        let dir = temp_dir("default-theme");
        let snap = init_default_palette_in_dir(&dir, "default-theme").unwrap();
        let light = |key: &str| {
            snap.roles
                .iter()
                .find(|r| r.key == key)
                .map(|r| r.light_hex.as_str())
                .unwrap()
        };
        assert_eq!(light("bg"), "#FFFFFF");
        assert_eq!(light("surface-1"), "#F9F9F9");
        assert_eq!(light("surface-2"), "#F2F2F4");
        assert_eq!(light("surface-inset"), "#F4F4F4");
        assert_eq!(light("text-primary"), "#131315");
        assert_eq!(light("text-secondary"), "#6B6B6B");
        assert_eq!(light("border-subtle"), "#F2F2F2");
        assert_eq!(light("action-primary-bg"), "#131315");
        assert_eq!(light("accent"), "#2563EB");
        assert_eq!(light("accent-text"), "#F7F7F7");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wcag_contrast_black_white_is_21() {
        assert!((wcag_contrast_ratio("#FFFFFF", "#000000") - 21.0).abs() < 0.05);
    }

    #[test]
    fn derive_palette_guarantees_wcag_contrast_both_modes() {
        for mode in [TokenMode::Light, TokenMode::Dark] {
            let pal = derive_oklch_palette("#2563EB", mode).unwrap();
            assert_eq!(pal.len(), 16);
            let pri = wcag_contrast_ratio(&pal["bg"], &pal["text-primary"]);
            let sec = wcag_contrast_ratio(&pal["bg"], &pal["text-secondary"]);
            assert!(pri >= 7.0, "{mode:?} primary contrast {pri} < 7.0");
            assert!(sec >= 4.5, "{mode:?} secondary contrast {sec} < 4.5");
        }
    }

    #[test]
    fn dtcg_aliases_compile_deterministically_and_survive_studio_edits() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let doc = json!({
            "brand": {"$type": "color", "accent": {"$value": {
                "colorSpace": "oklch", "components": [0.63, 0.2, 260]
            }}},
            "light": {"color": {"$type": "color", "accent": {"$root": {"$value": "{brand.accent}"}}}},
            "dark": {"accent": {"$ref": "#/brand/accent"}},
            "spacing": {"$type": "dimension", "small": {"$value": {"value": 4, "unit": "px"}}}
        });
        let mut changes = FileChanges::new();
        token_changes(dir, &doc, &mut changes).unwrap();
        replace_files(dir, changes.clone()).unwrap();
        let original_css = fs::read_to_string(dir.join(TOKENS_CSS)).unwrap();
        assert!(original_css.contains("--color-accent: oklch(0.63 0.2 260);"));
        assert!(original_css.contains("--spacing-small: 4px;"));
        assert_eq!(token_document(dir).unwrap(), doc);
        let mut recompiled = FileChanges::new();
        token_changes(dir, &token_document(dir).unwrap(), &mut recompiled).unwrap();
        assert_eq!(changes, recompiled);

        apply_token_in_dir(dir, "sample", TokenMode::Light, "accent", "#2080E0").unwrap();
        let edited = token_document(dir).unwrap();
        assert_eq!(edited["brand"], doc["brand"]);
        assert_eq!(edited["dark"], doc["dark"]);
        let sheet = fs::read_to_string(dir.join(TOKENS_CSS)).unwrap();
        assert!(sheet.contains("--color-accent: #2080E0;"));
        assert!(sheet.contains("--color-accent: oklch(0.63 0.2 260);"));
    }

    #[test]
    fn tokens_css_roundtrip_preserves_custom_css() {
        let dir = temp_dir("roundtrip");
        let sys_dir = dir.join("_system");
        fs::create_dir_all(&sys_dir).unwrap();
        fs::write(
            sys_dir.join("tokens.css"),
            "/* custom header */\n.brand-custom { opacity: 0.9; }\n",
        )
        .unwrap();

        let snap = apply_token_in_dir(&dir, "demo", TokenMode::Light, "accent", "#0EA5E9").unwrap();
        assert!(snap.exists);
        let accent = snap.roles.iter().find(|r| r.key == "accent").unwrap();
        assert_eq!(accent.light_hex, "#0EA5E9");

        let raw = fs::read_to_string(sys_dir.join("tokens.css")).unwrap();
        assert!(raw.contains(".brand-custom { opacity: 0.9; }"));
        assert!(raw.contains("--color-accent: #0EA5E9;"));

        let reread = resolve_tokens_from_dir(&dir, "demo").unwrap();
        assert_eq!(
            reread.roles.iter().find(|r| r.key == "accent").unwrap().light_hex,
            "#0EA5E9"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn compiled_tokens_css_includes_motion_type_and_radius_craft_tokens() {
        let dir = temp_dir("craft-tokens");
        let _ = init_default_palette_in_dir(&dir, "craft-tokens").unwrap();
        let css = fs::read_to_string(dir.join(TOKENS_CSS)).unwrap();
        for expected in [
            "--ease-continuity: cubic-bezier(0.32, 0.72, 0, 1);",
            "--ease-out-enter: cubic-bezier(0.22, 1, 0.36, 1);",
            "--ease-spring-snappy: linear(",
            "--ease-spring-spatial: linear(",
            "--ease-spring-playful: linear(",
            "--dur-press: 90ms;",
            "--dur-fast: 180ms;",
            "--dur-base: 280ms;",
            "--dur-sheet: 420ms;",
            "--stagger: 45ms;",
            "--tracking-display: -0.032em;",
            "--leading-display: 1.1;",
            "--radius-card: 24px;",
            "--radius-pill: 9999px;",
            "--radius-sheet: 36px;",
        ] {
            assert!(css.contains(expected), "missing craft token `{expected}` in:\n{css}");
        }

        // DTCG radius override replaces default --radius-card cleanly without duplicate in :root.
        let doc = json!({
            "light": {"bg": {"$type": "color", "$value": "#FAF8F5"}},
            "dark": {"bg": {"$type": "color", "$value": "#121110"}},
            "radius": {"card": {"$type": "dimension", "$value": {"value": 16, "unit": "px"}}}
        });
        let mut changes = FileChanges::new();
        token_changes(&dir, &doc, &mut changes).unwrap();
        replace_files(&dir, changes).unwrap();
        let overridden = fs::read_to_string(dir.join(TOKENS_CSS)).unwrap();
        assert!(overridden.contains("--radius-card: 16px;"));
        assert!(!overridden.contains("--radius-card: 24px;"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ensure_tokens_in_dir_preserves_hand_authored_tokens_css_and_fonts() {
        let dir = temp_dir("ensure-tokens-css-only");
        let sys_dir = dir.join("_system");
        fs::create_dir_all(&sys_dir).unwrap();
        let custom_css = "/* Lane palette: start */\n:root {\n  --font-display: \"Geist\", sans-serif;\n  --font-sans: \"Inter\", sans-serif;\n  --container-max-width: 1200px;\n}\n:root, html[data-theme=\"light\"] {\n  --color-bg: #FFFFFF;\n  --color-accent: #0066FF;\n  --key-primary-bg-top: #23262B;\n}\nhtml[data-theme=\"dark\"] {\n  --color-bg: #131211;\n  --color-accent: #3B82F6;\n  --key-primary-bg-top: #FFFFFF;\n}\n/* Lane palette: end */\n";
        fs::write(sys_dir.join("tokens.css"), custom_css).unwrap();

        let snap = ensure_tokens_in_dir(&dir, "landing").unwrap();
        assert!(dir.join(TOKENS_JSON).is_file());
        // Must NOT overwrite or strip existing tokens.css
        assert_eq!(fs::read_to_string(sys_dir.join("tokens.css")).unwrap(), custom_css);
        // Must seed tokens.json with parsed custom colors, not generic defaults
        let accent = snap.roles.iter().find(|r| r.key == "accent").unwrap();
        assert_eq!(accent.light_hex, "#0066FF");
        assert_eq!(accent.dark_hex, "#3B82F6");

        // Even a subsequent token edit must rescue --font-display / --key-primary-bg-top out of the managed block!
        let edited = apply_token_in_dir(&dir, "landing", TokenMode::Light, "accent", "#1D4ED8").unwrap();
        assert_eq!(
            edited.roles.iter().find(|r| r.key == "accent").unwrap().light_hex,
            "#1D4ED8"
        );
        let recompiled = fs::read_to_string(sys_dir.join("tokens.css")).unwrap();
        assert!(recompiled.contains("--font-display: \"Geist\", sans-serif;"), "lost --font-display:\n{recompiled}");
        assert!(recompiled.contains("--font-sans: \"Inter\", sans-serif;"), "lost --font-sans:\n{recompiled}");
        assert!(recompiled.contains("--container-max-width: 1200px;"), "lost --container-max-width:\n{recompiled}");
        assert!(recompiled.contains("--key-primary-bg-top: #23262B;"), "lost light --key-primary-bg-top:\n{recompiled}");
        assert!(recompiled.contains("--key-primary-bg-top: #FFFFFF;"), "lost dark --key-primary-bg-top:\n{recompiled}");
        assert!(recompiled.contains("--color-accent: #1D4ED8;"));
        let _ = fs::remove_dir_all(&dir);
    }
}
