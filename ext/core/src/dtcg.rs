use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

pub type Tokens = BTreeMap<String, String>;

pub struct ResolvedTokens {
    pub light: Tokens,
    pub dark: Tokens,
    pub light_colors: Tokens,
    pub dark_colors: Tokens,
}

struct Token<'a> {
    kind: Option<&'a str>,
    value: &'a Value,
}

fn collect<'a>(
    node: &'a Value,
    path: &str,
    inherited: Option<&'a str>,
    tokens: &mut BTreeMap<String, Token<'a>>,
) -> Result<(), String> {
    let group = node
        .as_object()
        .ok_or_else(|| format!("Token group `{path}` must be an object"))?;
    let kind = group
        .get("$type")
        .map(|kind| {
            kind.as_str()
                .ok_or_else(|| format!("Invalid $type at `{path}`"))
        })
        .transpose()?
        .or(inherited);
    if let Some(value) = group.get("$value").or_else(|| group.get("$ref")) {
        if path.is_empty() || tokens.insert(path.into(), Token { kind, value }).is_some() {
            return Err(format!("Invalid or duplicate token `{path}`"));
        }
        return Ok(());
    }
    for (key, child) in group {
        if key == "$root" {
            collect(child, path, kind, tokens)?;
        } else if !key.starts_with('$') {
            if key.is_empty() || key.contains(['.', '{', '}']) {
                return Err(format!("Invalid token name `{key}`"));
            }
            let child_path = if path.is_empty() {
                key.clone()
            } else {
                format!("{path}.{key}")
            };
            collect(child, &child_path, kind, tokens)?;
        }
    }
    Ok(())
}

fn alias(value: &Value) -> Option<String> {
    if let Some(reference) = value.get("$ref").and_then(Value::as_str) {
        return alias(&Value::String(reference.into()));
    }
    let text = value.as_str()?;
    if let Some(pointer) = text.strip_prefix("#/") {
        return Some(
            pointer
                .trim_end_matches("/$value")
                .split('/')
                .filter(|part| *part != "$root")
                .map(|part| part.replace("~1", "/").replace("~0", "~"))
                .collect::<Vec<_>>()
                .join("."),
        );
    }
    text.strip_prefix('{')?.strip_suffix('}').map(str::to_owned)
}

fn resolve<'a>(
    path: &str,
    tokens: &BTreeMap<String, Token<'a>>,
    visiting: &mut HashSet<String>,
) -> Result<(Option<&'a str>, &'a Value), String> {
    if visiting.len() >= 128 || !visiting.insert(path.into()) {
        return Err(format!(
            "Cyclic or excessively deep token alias at `{path}`"
        ));
    }
    let token = tokens
        .get(path)
        .ok_or_else(|| format!("Unknown token alias `{path}`"))?;
    if let Some(target) = alias(token.value) {
        let (kind, value) = resolve(&target, tokens, visiting)?;
        if token.kind.zip(kind).is_some_and(|(a, b)| a != b) {
            return Err(format!("Mismatched type for token alias `{path}`"));
        }
        Ok((token.kind.or(kind), value))
    } else {
        Ok((token.kind, token.value))
    }
}

pub fn srgb(hex: &str) -> Value {
    let (r, g, b) = crate::studio::parse_hex(hex).expect("Studio colors are normalized");
    json!({
        "$type": "color",
        "$value": {
            "colorSpace": "srgb",
            "components": [f64::from(r) / 255.0, f64::from(g) / 255.0, f64::from(b) / 255.0]
        }
    })
}

fn parse_hex_color_str(raw: &str) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    let hex_digits = trimmed.strip_prefix('#')?;
    if !hex_digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if matches!(hex_digits.len(), 3 | 6) {
        let normalized = crate::studio::normalize_hex(trimmed)?;
        return Some((normalized.clone(), Some(normalized)));
    }
    if hex_digits.len() == 8 {
        let r = u8::from_str_radix(&hex_digits[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex_digits[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex_digits[4..6], 16).ok()?;
        let a = u8::from_str_radix(&hex_digits[6..8], 16).ok()?;
        let hex = format!("#{r:02X}{g:02X}{b:02X}");
        if a == 255 {
            return Some((hex.clone(), Some(hex)));
        }
        let rf = (f64::from(r) / 255.0 * 10000.0).round() / 10000.0;
        let gf = (f64::from(g) / 255.0 * 10000.0).round() / 10000.0;
        let bf = (f64::from(b) / 255.0 * 10000.0).round() / 10000.0;
        let af = (f64::from(a) / 255.0 * 10000.0).round() / 10000.0;
        return Some((format!("color(srgb {rf} {gf} {bf} / {af})"), Some(hex)));
    }
    None
}

fn color(value: &Value) -> Result<(String, Option<String>), String> {
    if let Some(raw) = value.as_str() {
        return parse_hex_color_str(raw)
            .ok_or_else(|| format!("Invalid hex color `{raw}` (use #RRGGBB or a DTCG color object)"));
    }
    let space = value
        .get("colorSpace")
        .and_then(Value::as_str)
        .ok_or("colorSpace is required")?;
    let parts = value
        .get("components")
        .and_then(Value::as_array)
        .filter(|parts| parts.len() == 3)
        .ok_or("A color requires three components")?;
    let numbers = parts
        .iter()
        .map(|v| {
            if v.as_str() == Some("none") {
                Some(0.0)
            } else {
                v.as_f64()
            }
        })
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid color component")?;
    let css_parts = parts
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| v.to_string())
        })
        .collect::<Vec<_>>()
        .join(" ");
    let alpha = match value.get("alpha") {
        None => 1.0,
        Some(alpha) => alpha
            .as_f64()
            .filter(|a| (0.0..=1.0).contains(a))
            .ok_or("Invalid color alpha")?,
    };
    let alpha_css = if alpha == 1.0 {
        String::new()
    } else {
        format!(" / {alpha}")
    };
    let component = |i: usize| (numbers[i].clamp(0.0, 1.0) * 255.0).round() as u8;
    let hex = match space {
        "srgb" => Some(format!(
            "#{:02X}{:02X}{:02X}",
            component(0),
            component(1),
            component(2)
        )),
        "oklch" => Some(crate::studio::oklch_to_hex(
            numbers[0], numbers[1], numbers[2],
        )),
        _ => value
            .get("hex")
            .and_then(Value::as_str)
            .and_then(crate::studio::normalize_hex),
    };
    let css = match space {
        "srgb"
            if alpha == 1.0
                && parts.iter().enumerate().all(|(i, part)| {
                    part.is_number() && (numbers[i] - f64::from(component(i)) / 255.0).abs() < 1e-9
                }) =>
        {
            hex.clone().ok_or("Invalid sRGB color")?
        }
        "oklch" | "oklab" | "lab" | "lch" | "hsl" | "hwb" => {
            if matches!(space, "hsl" | "hwb") {
                let part = |i: usize| {
                    if parts[i].is_number() {
                        format!("{}%", numbers[i])
                    } else {
                        "none".into()
                    }
                };
                format!(
                    "{space}({} {} {}{alpha_css})",
                    if parts[0].is_number() {
                        parts[0].to_string()
                    } else {
                        "none".into()
                    },
                    part(1),
                    part(2)
                )
            } else {
                format!("{space}({css_parts}{alpha_css})")
            }
        }
        "srgb" | "srgb-linear" | "display-p3" | "a98-rgb" | "prophoto-rgb" | "rec2020"
        | "xyz-d50" | "xyz-d65" => format!("color({space} {css_parts}{alpha_css})"),
        _ => return Err(format!("Unsupported color space `{space}`")),
    };
    Ok((css, hex))
}

fn numeric_unit(value: &Value, units: &[&str]) -> Result<String, String> {
    let number = value
        .get("value")
        .and_then(Value::as_number)
        .ok_or("Expected a numeric value")?;
    let unit = value
        .get("unit")
        .and_then(Value::as_str)
        .filter(|unit| units.contains(unit))
        .ok_or("Invalid unit")?;
    Ok(format!("{number}{unit}"))
}

fn css_string(value: &str) -> String {
    format!(
        "\"{}\"",
        value
            .chars()
            .map(|c| match c {
                '\\' | '"' | '<' => format!("\\{:x} ", u32::from(c)),
                c if c.is_control() => format!("\\{:x} ", u32::from(c)),
                c => c.to_string(),
            })
            .collect::<String>()
    )
}

fn css_value(kind: Option<&str>, value: &Value) -> Result<(String, Option<String>), String> {
    let css = match kind {
        Some("color") => return color(value),
        Some("dimension") => numeric_unit(value, &["px", "rem"])?,
        Some("duration") => numeric_unit(value, &["ms", "s"])?,
        Some("number") => value.as_number().ok_or("Expected a number")?.to_string(),
        Some("fontWeight") if value.is_number() => value.to_string(),
        Some("fontWeight") => match value.as_str() {
            Some("thin" | "hairline") => "100",
            Some("extra-light" | "ultra-light") => "200",
            Some("light") => "300",
            Some("normal" | "regular" | "book") => "400",
            Some("medium") => "500",
            Some("semi-bold" | "demi-bold") => "600",
            Some("bold") => "700",
            Some("extra-bold" | "ultra-bold") => "800",
            Some("black" | "heavy") => "900",
            Some("extra-black" | "ultra-black") => "950",
            _ => return Err("Invalid font weight".into()),
        }
        .into(),
        Some("fontFamily") => {
            if let Some(family) = value.as_str() {
                css_string(family)
            } else {
                value
                    .as_array()
                    .ok_or("Expected font families")?
                    .iter()
                    .map(|family| family.as_str().map(css_string).ok_or("Invalid font family"))
                    .collect::<Result<Vec<_>, _>>()?
                    .join(", ")
            }
        }
        Some("cubicBezier") => {
            let parts = value
                .as_array()
                .filter(|parts| parts.len() == 4 && parts.iter().all(Value::is_number))
                .ok_or("Expected four Bézier coordinates")?;
            format!(
                "cubic-bezier({})",
                parts
                    .iter()
                    .map(Value::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
        Some(kind) => return Err(format!("Unsupported token type `{kind}`")),
        None => return Err("Token requires a $type".into()),
    };
    Ok((css, None))
}

fn css_name(path: &str, is_color: bool) -> Result<String, String> {
    let name = path.replace('.', "-");
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!(
            "Token path `{path}` cannot form a CSS custom property"
        ));
    }
    Ok(if is_color && !name.starts_with("color-") {
        format!("color-{name}")
    } else {
        name
    })
}

pub fn resolve_tokens(doc: &Value) -> Result<ResolvedTokens, String> {
    let mut tokens = BTreeMap::new();
    collect(doc, "", None, &mut tokens)?;
    let mut result = ResolvedTokens {
        light: Tokens::new(),
        dark: Tokens::new(),
        light_colors: Tokens::new(),
        dark_colors: Tokens::new(),
    };
    // Shared tokens supply defaults. Mode tokens can override the same property.
    for mode in [None, Some("light"), Some("dark")] {
        let mut names = HashSet::new();
        for path in tokens.keys() {
            let (scope, relative) = if let Some(sub) = path.strip_prefix("light.") {
                (Some("light"), sub)
            } else if let Some(sub) = path.strip_prefix("dark.") {
                (Some("dark"), sub)
            } else {
                (None, path.as_str())
            };
            if mode != scope {
                continue;
            }
            let (kind, raw) = resolve(path, &tokens, &mut HashSet::new())?;
            let name = css_name(relative, kind == Some("color"))?;
            if !names.insert(name.clone()) {
                return Err(format!(
                    "Multiple tokens compile to `--{name}` in {}",
                    mode.unwrap_or("shared tokens")
                ));
            }
            let (css, hex) = css_value(kind, raw).map_err(|e| format!("Token `{path}`: {e}"))?;
            for (styles, colors, theme) in [
                (&mut result.light, &mut result.light_colors, "light"),
                (&mut result.dark, &mut result.dark_colors, "dark"),
            ] {
                if mode.is_none() || mode == Some(theme) {
                    if let Some(role) = name.strip_prefix("color-") {
                        match hex.as_ref() {
                            Some(hex) => {
                                colors.insert(role.into(), hex.clone());
                            }
                            None => {
                                colors.remove(role);
                            }
                        }
                    }
                    styles.insert(name.clone(), css.clone());
                }
            }
        }
    }
    Ok(result)
}

/// Updates an existing semantic token at its authored group path when present.
pub fn set_theme_color(doc: &mut Value, theme: &str, role: &str, hex: &str) -> Result<(), String> {
    let prefix = format!("{theme}.");
    let name = format!("color-{role}");
    let path = {
        let mut tokens = BTreeMap::new();
        collect(doc, "", None, &mut tokens)?;
        tokens
            .keys()
            .find(|path| {
                path.strip_prefix(&prefix)
                    .is_some_and(|relative| css_name(relative, true).is_ok_and(|css| css == name))
            })
            .cloned()
    };
    let mut node = doc;
    if let Some(path) = path {
        for key in path.split('.') {
            node = node
                .get_mut(key)
                .ok_or("Could not locate the theme token")?;
        }
        if node.get("$root").is_some() {
            node = node
                .get_mut("$root")
                .ok_or("Could not locate $root token")?;
        }
    } else {
        node = node
            .as_object_mut()
            .ok_or("Expected a token document object")?
            .entry(theme)
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("Expected a theme token group")?
            .entry(role)
            .or_insert_with(|| json!({}));
    }
    let node = node.as_object_mut().ok_or("Expected a token object")?;
    let Value::Object(replacement) = srgb(hex) else {
        unreachable!("sRGB tokens are objects")
    };
    node.remove("$ref");
    node.extend(replacement);
    Ok(())
}

fn normalize_patch_leaf(val: &Value) -> Value {
    if let Some(raw) = val.as_str() {
        if parse_hex_color_str(raw).is_some() {
            return json!({"$type": "color", "$value": raw});
        }
    }
    val.clone()
}

/// Normalizes common agent `tokensPatch` shapes (`light.color-bg`, `light.color.bg`, or bare
/// hex strings) onto the existing token group paths in `doc` before JSON Merge Patch, preventing
/// duplicate `--color-*` collisions when agents copy key names from `get_context`.
pub fn normalize_tokens_patch(doc: &Value, patch: &Value) -> Value {
    let Some(root) = patch.as_object() else {
        return patch.clone();
    };
    let mut out = serde_json::Map::with_capacity(root.len());
    for (top_key, top_val) in root {
        if !matches!(top_key.as_str(), "light" | "dark") {
            out.insert(top_key.clone(), top_val.clone());
            continue;
        }
        let Some(theme_patch) = top_val.as_object() else {
            out.insert(top_key.clone(), top_val.clone());
            continue;
        };
        let doc_theme = doc.get(top_key).and_then(Value::as_object);
        let doc_has_color_group = doc_theme
            .and_then(|t| t.get("color"))
            .is_some_and(Value::is_object);
        let mut norm_theme = serde_json::Map::new();
        for (k, v) in theme_patch {
            if k == "color" && !doc_has_color_group {
                if let Some(color_group) = v.as_object() {
                    if !color_group.contains_key("$value") && !color_group.contains_key("$ref") {
                        for (role, role_val) in color_group {
                            if !role.starts_with('$') {
                                let target_key = role.strip_prefix("color-").unwrap_or(role);
                                norm_theme.insert(target_key.to_string(), normalize_patch_leaf(role_val));
                            }
                        }
                        continue;
                    }
                }
            }
            if let Some(stripped) = k.strip_prefix("color-") {
                if doc_theme.is_some_and(|t| t.contains_key(stripped) && !t.contains_key(k)) {
                    norm_theme.insert(stripped.to_string(), normalize_patch_leaf(v));
                    continue;
                }
            }
            norm_theme.insert(k.clone(), normalize_patch_leaf(v));
        }
        out.insert(top_key.clone(), Value::Object(norm_theme));
    }
    Value::Object(out)
}

pub fn merge_patch(target: &mut Value, patch: &Value) {
    let Some(fields) = patch.as_object() else {
        *target = patch.clone();
        return;
    };
    if !target.is_object() {
        *target = json!({});
    }
    let target = target.as_object_mut().expect("initialized object");
    for (key, patch) in fields {
        if patch.is_null() {
            target.remove(key);
        } else {
            merge_patch(target.entry(key).or_insert(Value::Null), patch);
        }
    }
}
