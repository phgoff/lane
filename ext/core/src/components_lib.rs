use crate::checkpoints::{safe_path, text_change, FileChanges};
use crate::figma::sanitize_slug;
use crate::frame_server::{expand_design_components, load_frame_html_in_dir};
use kuchiki::traits::TendrilSink;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

const COMPONENTS_DIR: &str = "_components";

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct ReusableComponentSummary {
    pub id: String,
    pub name: String,
    pub file: String,
    pub bytes: u32,
}

fn display_name_from_slug(id: &str) -> String {
    let words: Vec<&str> = id
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .collect();
    if words.is_empty() {
        return "Component".to_string();
    }
    let joined = words.join(" ");
    let mut chars = joined.chars();
    match chars.next() {
        Some(first) => {
            let mut out = first.to_uppercase().to_string();
            out.push_str(chars.as_str());
            out
        }
        None => "Component".to_string(),
    }
}

fn validate_component_id(raw: &str) -> Result<String, String> {
    let trimmed = raw
        .trim()
        .strip_prefix("_components/")
        .unwrap_or(raw.trim());
    let stem = trimmed.strip_suffix(".html").unwrap_or(trimmed).trim();
    if stem.is_empty()
        || stem.contains("..")
        || stem.contains('/')
        || stem.contains('\\')
        || !stem
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("Invalid component id `{raw}`"));
    }
    Ok(stem.to_string())
}

pub fn list_components_in_dir(project_dir: &Path) -> Result<Vec<ReusableComponentSummary>, String> {
    let dir = safe_path(project_dir, Path::new(COMPONENTS_DIR))?;
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("Read {COMPONENTS_DIR}: {err}")),
    };

    let mut items = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("Read {COMPONENTS_DIR} entry: {err}"))?;
        let file_type = entry
            .file_type()
            .map_err(|err| format!("Inspect component entry: {err}"))?;
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("html"))
        {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let bytes = entry
            .metadata()
            .map(|m| u32::try_from(m.len()).unwrap_or(u32::MAX))
            .unwrap_or(0);
        items.push(ReusableComponentSummary {
            id: stem.to_string(),
            name: display_name_from_slug(stem),
            file: format!("{COMPONENTS_DIR}/{file_name}"),
            bytes,
        });
    }

    items.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(items)
}

pub fn build_save_element_component_changes(
    project_dir: &Path,
    rel_file: &str,
    selector: &str,
    name: &str,
) -> Result<(FileChanges, ReusableComponentSummary), String> {
    let clean_selector = selector.trim();
    if clean_selector.is_empty() {
        return Err("Select an element to save as a component.".into());
    }
    let raw = load_frame_html_in_dir(project_dir, rel_file)?;
    let expanded = expand_design_components(project_dir, &raw);
    let doc = kuchiki::parse_html().one(expanded);
    let selected = doc
        .select_first(clean_selector)
        .map_err(|_| "The selected element is no longer in this frame.".to_string())?;

    let tag = selected.name.local.as_ref().to_ascii_lowercase();
    if matches!(tag.as_str(), "html" | "head" | "body" | "script") {
        return Err("Choose a content element instead of html, head, or body.".into());
    }
    {
        let attrs = selected.attributes.borrow();
        if attrs.contains("data-lane-pick-ui") || attrs.contains("data-lane-bridge") {
            return Err("Editor overlay elements cannot be saved as components.".into());
        }
    }

    for stripped in ["[data-lane-pick-ui]", "[data-lane-bridge]", "script"] {
        if let Ok(matches) = selected.as_node().select(stripped) {
            let nodes: Vec<_> = matches.map(|m| m.as_node().clone()).collect();
            for node in nodes {
                node.detach();
            }
        }
    }

    let mut out_bytes = Vec::new();
    selected
        .as_node()
        .serialize(&mut out_bytes)
        .map_err(|err| format!("Serialize component HTML: {err}"))?;
    let mut html = String::from_utf8(out_bytes).map_err(|err| err.to_string())?;
    if !html.ends_with('\n') {
        html.push('\n');
    }

    let id = sanitize_slug(name, "component");
    let rel_component = format!("{COMPONENTS_DIR}/{id}.html");
    let _ = safe_path(project_dir, Path::new(&rel_component))?;
    let bytes = u32::try_from(html.len()).unwrap_or(u32::MAX);

    let mut changes = FileChanges::new();
    text_change(&mut changes, rel_component.clone(), html);

    Ok((
        changes,
        ReusableComponentSummary {
            name: display_name_from_slug(&id),
            id,
            file: rel_component,
            bytes,
        },
    ))
}

pub fn build_insert_component_changes(
    project_dir: &Path,
    rel_file: &str,
    component_id: &str,
) -> Result<FileChanges, String> {
    let id = validate_component_id(component_id)?;
    let component_path = safe_path(project_dir, Path::new(&format!("{COMPONENTS_DIR}/{id}.html")))?;
    if !component_path.is_file() {
        return Err(format!("Component `{id}` does not exist."));
    }

    let raw = load_frame_html_in_dir(project_dir, rel_file)?;
    let snippet = format!("\n<div data-component=\"{id}\"></div>\n");
    let lower = raw.to_ascii_lowercase();
    let updated = match lower.rfind("</body>") {
        Some(idx) if raw.is_char_boundary(idx) => {
            format!("{}{}{}", &raw[..idx], snippet, &raw[idx..])
        }
        _ => format!("{raw}{snippet}"),
    };

    let mut changes = FileChanges::new();
    text_change(&mut changes, rel_file, updated);
    Ok(changes)
}

pub fn delete_component_in_dir(project_dir: &Path, component_id: &str) -> Result<bool, String> {
    let id = validate_component_id(component_id)?;
    let path = safe_path(project_dir, Path::new(&format!("{COMPONENTS_DIR}/{id}.html")))?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("Delete component `{id}`: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoints::replace_files;

    fn sample_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("pages")).unwrap();
        fs::write(
            dir.path().join("pages/home.html"),
            r#"<!doctype html>
<html><head><title>Home</title></head>
<body>
  <section id="cta-card" class="card">
    <h2>Upgrade</h2>
    <button class="primary">Start free</button>
    <span data-lane-pick-ui="1">overlay</span>
    <script>console.log("strip me")</script>
  </section>
</body></html>
"#,
        )
        .unwrap();
        fs::write(
            dir.path().join("pages/pricing.html"),
            "<!doctype html><html><body><h1>Pricing</h1></body></html>\n",
        )
        .unwrap();
        dir
    }

    #[test]
    fn saves_lists_inserts_expands_and_deletes_reusable_component() {
        let dir = sample_dir();
        assert!(list_components_in_dir(dir.path()).unwrap().is_empty());

        // Reject root structural elements.
        assert!(
            build_save_element_component_changes(dir.path(), "pages/home.html", "body", "Bad")
                .is_err()
        );
        assert!(
            build_save_element_component_changes(dir.path(), "pages/home.html", "html", "Bad")
                .is_err()
        );

        // Save selected element, stripping pick UI overlays and scripts.
        let (save_changes, summary) = build_save_element_component_changes(
            dir.path(),
            "pages/home.html",
            "#cta-card",
            "Primary Button Card",
        )
        .unwrap();
        assert_eq!(summary.id, "primary-button-card");
        assert_eq!(summary.name, "Primary button card");
        assert_eq!(summary.file, "_components/primary-button-card.html");
        replace_files(dir.path(), save_changes).unwrap();

        let saved_markup = fs::read_to_string(dir.path().join(&summary.file)).unwrap();
        assert!(saved_markup.contains("Start free"));
        assert!(!saved_markup.contains("data-lane-pick-ui"));
        assert!(!saved_markup.contains("<script"));

        // List components.
        let listed = list_components_in_dir(dir.path()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "primary-button-card");
        assert_eq!(listed[0].name, "Primary button card");

        // Insert into second frame.
        let insert_changes =
            build_insert_component_changes(dir.path(), "pages/pricing.html", &summary.id).unwrap();
        replace_files(dir.path(), insert_changes).unwrap();

        let pricing_raw = fs::read_to_string(dir.path().join("pages/pricing.html")).unwrap();
        assert!(pricing_raw.contains("<div data-component=\"primary-button-card\"></div>"));
        assert!(pricing_raw.find("data-component").unwrap() < pricing_raw.find("</body>").unwrap());

        // Verify frame_server::expand_design_components expands it cleanly.
        let expanded = expand_design_components(dir.path(), &pricing_raw);
        assert!(expanded.contains("data-component-expanded=\"1\""));
        assert!(expanded.contains("Start free"));

        // Reject traversal & delete cleanly.
        assert!(delete_component_in_dir(dir.path(), "../pages/home").is_err());
        assert!(delete_component_in_dir(dir.path(), &summary.id).unwrap());
        assert!(!delete_component_in_dir(dir.path(), &summary.id).unwrap());
        assert!(list_components_in_dir(dir.path()).unwrap().is_empty());
    }
}
