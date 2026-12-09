//! The stateless Streamable HTTP endpoint for Lane's project tools.
use crate::assets_ops::{
    self, CompileAssetPromptRequest, CropAssetRequest, GenerateAssetRequest,
};
use crate::checkpoints::{
    replace_files, safe_path, text_change, FileChanges, ProjectSnapshot, DESIGN_MD, TOKENS_CSS,
};
use crate::schema::{self, DesignDevice, DesignFrame, DesignProject, FrameStatus, WriteLockState};
use crate::{audit, comments, dtcg, frame_server, paths, snapshots, state, studio};
use base64::{engine::general_purpose::STANDARD, Engine};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write as _;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::MutexGuard;
use tiny_http::{Header, Method, Request, Response};

const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_BODY_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct ContextArgs {
    project: Option<String>,
    frames: Vec<String>,
    include_tokens: bool,
    known_revision: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FrameUpdate {
    frame_id: String,
    title: Option<String>,
    width: Option<i32>,
    height: Option<i32>,
    html: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct ApplyArgs {
    project: Option<String>,
    expected_revision: Option<String>,
    files: Vec<FrameUpdate>,
    tokens_patch: Option<Value>,
    design_md: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DesignSpecArgs {
    project: Option<String>,
    frame_id: String,
    target_framework: Option<Framework>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Framework {
    Swiftui,
    ReactTailwind,
    Nsh,
    HtmlCss,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct DesignTokensArgs {
    project: Option<String>,
    format: TokenFormat,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum TokenFormat {
    #[default]
    Css,
    Tailwind,
    Swiftui,
    Dtcg,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DesignScreenshotArgs {
    project: Option<String>,
    frame_id: String,
    #[serde(default)]
    theme: ScreenshotTheme,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ScreenshotTheme {
    #[default]
    Light,
    Dark,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListProjectsArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReferencePaletteArgs {
    source_path: String,
}

pub fn session_url(origin: &str, root: &Path, dir: &Path) -> Option<String> {
    let relative = dir.strip_prefix(root).ok()?;
    let encoded: Vec<_> = relative
        .iter()
        .map(|part| {
            let part = part.to_str()?;
            Some(utf8_percent_encode(part, NON_ALPHANUMERIC).to_string())
        })
        .collect::<Option<_>>()?;
    match encoded.len() {
        1 | 4 => Some(format!("{origin}/mcp/{}", encoded.join("/"))),
        _ => None,
    }
}

struct ProjectTarget {
    slug: String,
    dir: PathBuf,
    scope: Scope,
}

#[derive(PartialEq)]
enum Scope {
    Direct,
    Session,
    Candidate,
}

fn project_target(
    root: &Path,
    route: &[String],
    requested: Option<String>,
) -> Result<ProjectTarget, String> {
    let (slug, scope) = if let Some(slug) = route.first() {
        if requested
            .as_ref()
            .is_some_and(|requested| requested != slug)
        {
            return Err("The MCP endpoint is scoped to a different project".into());
        }
        (
            slug.clone(),
            if route.len() == 1 {
                Scope::Session
            } else {
                Scope::Candidate
            },
        )
    } else {
        let slug = match requested {
            Some(slug) => slug,
            None => {
                let mut projects = fs::read_dir(root)
                    .map_err(|e| format!("List projects: {e}"))?
                    .filter_map(Result::ok)
                    .filter(|entry| entry.path().join("manifest.json").is_file())
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .filter(|slug| paths::project_dir_for_slug(root, slug).is_ok());
                let first = projects.next().ok_or("No projects found")?;
                if projects.next().is_some() {
                    return Err("Pass a project slug when multiple projects exist".into());
                }
                first
            }
        };
        (slug, Scope::Direct)
    };
    let project = paths::project_dir_for_slug(root, &slug)?;
    if fs::symlink_metadata(&project).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err("MCP project directory cannot be a symlink".into());
    }
    let dir = if scope == Scope::Candidate {
        frame_server::resolve_race_preview_path(root, &slug, &route[2], &route[3], "manifest.json")?
            .0
    } else {
        project
    };
    Ok(ProjectTarget { slug, dir, scope })
}

fn tools() -> Value {
    json!([
        {
            "name": "get_context",
            "description": "Read project revision, brief, frame summaries, and requested frame HTML or tokens.",
            "inputSchema": {"type":"object","additionalProperties":false,"properties":{
                "project":{"type":"string"},
                "frames":{"type":"array","items":{"type":"string"},"description":"Existing frame IDs to return HTML for (missing IDs are returned in missingFrames)."},
                "includeTokens":{"type":"boolean"},
                "knownRevision":{"type":"string","description":"Omit designMd if unchanged."}
            }}
        },
        {
            "name": "apply_changes",
            "description": "Atomically create/update frames, DTCG tokensPatch, and designMd. Returns revision, changedFrames, and warnings (if any).",
            "inputSchema":{"type":"object","additionalProperties":false,"properties":{
                "project":{"type":"string"},
                "expectedRevision":{"type":"string"},
                "files":{"type":"array","items":{"type":"object","additionalProperties":false,
                    "required":["frameId","html"],"properties":{
                        "frameId":{"type":"string"},"title":{"type":"string"},"html":{"type":"string"},
                        "width":{"type":"integer","minimum":1},"height":{"type":"integer","minimum":1}
                    }
                }},
                "tokensPatch":{"type":"object","description":"JSON Merge Patch for _system/tokens.json under light.<role> and dark.<role> (e.g. {\"light\":{\"bg\":{\"$type\":\"color\",\"$value\":\"#FAF6F1\"}},\"dark\":{\"bg\":{\"$type\":\"color\",\"$value\":\"#120D0B\"}}})."},
                "designMd":{"type":"string"}
            }}
        },
        {
            "name": "list_projects",
            "description": "List Lane projects and frames.",
            "inputSchema":{"type":"object","additionalProperties":false,"properties":{}}
        },
        {
            "name": "get_design_spec",
            "description": "Get expanded frame HTML, CSS, tokens, brief, and comments.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["frameId"],"properties":{
                "project":{"type":"string"},
                "frameId":{"type":"string"},
                "targetFramework":{"type":"string","enum":["swiftui","react-tailwind","nsh","html-css"]}
            }}
        },
        {
            "name": "get_design_tokens",
            "description": "Export Light/Dark tokens as css, tailwind, swiftui, or dtcg.",
            "inputSchema":{"type":"object","additionalProperties":false,"properties":{
                "project":{"type":"string"},
                "format":{"type":"string","enum":["css","tailwind","swiftui","dtcg"],"default":"css"}
            }}
        },
        {
            "name": "get_design_screenshot",
            "description": "Get cached/rendered frame PNG for light or dark theme.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["frameId"],"properties":{
                "project":{"type":"string"},
                "frameId":{"type":"string"},
                "theme":{"type":"string","enum":["light","dark"],"default":"light"}
            }}
        },
        {
            "name": "crop_reference_asset",
            "description": "Crop references/ or assets/ image into assets/ PNG with optional cutout/trim.",
            "inputSchema":{"type":"object","additionalProperties":false,
                "required":["source_path","out_name","x","y","width","height"],"properties":{
                "project":{"type":"string"},
                "source_path":{"type":"string","description":"Path inside references/ or assets/."},
                "out_name":{"type":"string","pattern":"^[A-Za-z0-9_-]+(\\.png)?$"},
                "x":{"type":"number","description":"0-1 normalized if all 4 in 0..1, else px."},
                "y":{"type":"number"},
                "width":{"type":"number","exclusiveMinimum":0},
                "height":{"type":"number","exclusiveMinimum":0},
                "cutout":{"type":"boolean","default":false},
                "tolerance":{"type":"number","default":28,"minimum":4,"maximum":120},
                "trim":{"type":"boolean","default":false},
                "pad":{"type":"integer","default":4,"minimum":0,"maximum":64},
                "upscale":{"type":"integer","enum":[1,2,4],"description":"Optional Metal Real-ESRGAN upscale factor (auto 2x on cutouts <=1200px)."}
            }}
        },
        {
            "name": "extract_reference_palette",
            "description": "Extract canvas, surface, text, accent colors and theme from a reference image.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["source_path"],"properties":{
                "project":{"type":"string"},
                "source_path":{"type":"string","description":"Path inside references/ or assets/."}
            }}
        },
        {
            "name": "compile_asset_prompt",
            "description": "Compile a brand-aligned image prompt from project tokens/brief (offline).",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["subject"],"properties":{
                "project":{"type":"string"},
                "subject":{"type":"string"},
                "style":{"type":"string","enum":["product-photo","ui-illustration","editorial","3d-icon","avatar","minimal-render"],"default":"ui-illustration"},
                "aspect_ratio":{"type":"string","enum":["1:1","4:3","3:4","16:9","9:16"],"default":"1:1"},
                "background":{"type":"string","enum":["transparent","surface","match-theme"],"default":"surface"},
                "theme":{"type":"string","enum":["light","dark"],"default":"light"},
                "source_path":{"type":"string"},
                "notes":{"type":"string"}
            }}
        },
        {
            "name": "generate_asset",
            "description": "Generate or edit an image via configured xAI Grok Imagine, fal, or Gemini provider into assets/ PNG.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["prompt","out_name"],"properties":{
                "project":{"type":"string"},
                "prompt":{"type":"string"},
                "out_name":{"type":"string","pattern":"^[A-Za-z0-9_-]+(\\.png)?$"},
                "negative_prompt":{"type":"string"},
                "aspect_ratio":{"type":"string","enum":["1:1","4:3","3:4","16:9","9:16"],"default":"1:1"},
                "provider":{"type":"string","enum":["xai","fal","gemini"]},
                "source_image":{"type":"string","description":"Optional project-relative image path for image-to-image editing (supported by xAI Grok Imagine)."},
                "cutout":{"type":"boolean","default":false},
                "tolerance":{"type":"number","default":28,"minimum":4,"maximum":120},
                "trim":{"type":"boolean","default":false},
                "pad":{"type":"integer","default":4,"minimum":0,"maximum":64},
                "upscale":{"type":"integer","enum":[1,2,4],"description":"Optional Metal Real-ESRGAN upscale factor (auto 2x on cutouts <=1200px)."}
            }}
        }
    ])
}

fn get_context(root: &Path, route: &[String], args: ContextArgs) -> Result<Value, String> {
    let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
    let target = project_target(root, route, args.project)?;
    let snapshot = ProjectSnapshot::capture(&target.dir)?;
    let project = snapshot.manifest()?;
    let design = schema::read_design_md(&target.dir)?;
    let revision = snapshot.revision(design.as_deref());
    let frames = project.frames.iter().map(|frame| json!({
        "id": frame.id, "title": frame.title, "width": frame.width, "height": frame.height, "status": frame.status
    })).collect::<Vec<_>>();
    let mut response = json!({ "revision": revision, "frames": frames });
    if args.known_revision.as_deref() != Some(&revision) {
        response["designMd"] = json!(design.unwrap_or_default());
    }
    if !args.frames.is_empty() {
        let mut files = serde_json::Map::new();
        let mut missing = Vec::new();
        for id in args.frames {
            let Some(frame) = project.frames.iter().find(|frame| frame.id == id) else {
                missing.push(id);
                continue;
            };
            let bytes = snapshot
                .get(&frame.file)
                .ok_or_else(|| format!("Missing HTML for `{id}`"))?;
            files.insert(
                id,
                json!(std::str::from_utf8(bytes).map_err(|e| e.to_string())?),
            );
        }
        if !files.is_empty() {
            response["frameHtml"] = Value::Object(files);
        }
        if !missing.is_empty() {
            response["missingFrames"] = json!(missing);
        }
    }
    if args.include_tokens {
        let tokens = dtcg::resolve_tokens(&studio::token_document(&target.dir)?)?;
        response["tokens"] = json!({"light":tokens.light,"dark":tokens.dark});
    }
    Ok(response)
}

fn frame_updates(
    project: &mut DesignProject,
    updates: Vec<FrameUpdate>,
    changes: &mut FileChanges,
) -> Result<Vec<String>, String> {
    let mut ids = HashSet::new();
    let mut changed = Vec::new();
    for update in updates {
        let id = update.frame_id;
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(format!("Invalid frame ID `{id}`"));
        }
        if !ids.insert(id.clone()) {
            return Err(format!("Duplicate frame ID `{id}` in batch"));
        }
        if [update.width, update.height]
            .into_iter()
            .flatten()
            .any(|size| size <= 0)
        {
            return Err(format!("Dimensions must be positive for `{id}`"));
        }
        if update
            .title
            .as_ref()
            .is_some_and(|title| title.trim().is_empty())
        {
            return Err(format!("Title must be nonempty for `{id}`"));
        }
        let index = match project.frames.iter().position(|frame| frame.id == id) {
            Some(index) => index,
            None => {
                let file = format!("pages/{id}.html");
                if project.frames.iter().any(|frame| frame.file == file) {
                    return Err(format!("Frame path `{file}` is already in use"));
                }
                let page = project
                    .pages
                    .iter()
                    .find(|page| page.id != "system")
                    .or_else(|| project.pages.first())
                    .ok_or("Project has no canvas page")?
                    .id
                    .clone();
                let x = project
                    .frames
                    .iter()
                    .filter(|frame| frame.page == page)
                    .map(|frame| frame.x.saturating_add(frame.width).saturating_add(64))
                    .max()
                    .unwrap_or(0);
                let width = update.width.unwrap_or(393);
                let (device, profile) = if width <= 600 {
                    (DesignDevice::Ios, "iphone-15")
                } else {
                    (DesignDevice::Web, "web")
                };
                project.frames.push(DesignFrame {
                    id: id.clone(),
                    page,
                    title: id.clone(),
                    file,
                    device,
                    profile: profile.into(),
                    width,
                    height: update
                        .height
                        .unwrap_or(if width <= 600 { 852 } else { 832 }),
                    x,
                    y: 0,
                    round: 1,
                    variant: None,
                    flow: None,
                    order: None,
                    references: vec![],
                    adopted: vec![],
                    notes: None,
                    status: FrameStatus::Draft,
                    hidden: None,
                    locked: None,
                    background: None,
                    border_radius: None,
                });
                project.frames.len() - 1
            }
        };
        let frame = &mut project.frames[index];
        if !frame.file.to_ascii_lowercase().ends_with(".html") {
            return Err(format!("Frame `{id}` does not point to an HTML file"));
        }
        if changes.contains_key(Path::new(&frame.file)) {
            return Err(format!("Multiple updated frames share `{}`", frame.file));
        }
        if let Some(title) = update.title {
            frame.title = title;
        }
        if let Some(width) = update.width {
            frame.width = width;
        }
        if let Some(height) = update.height {
            frame.height = height;
        }
        text_change(changes, &frame.file, update.html);
        changed.push(id);
    }
    Ok(changed)
}

fn authorize_project_write(
    target: &ProjectTarget,
) -> Result<MutexGuard<'static, crate::CoreState>, String> {
    let active_turn_for_dir = {
        let guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        guard
            .active_turns
            .get(&target.dir)
            .and_then(|turns| {
                turns
                    .iter()
                    .find(|turn| turn.auto_approve)
                    .or_else(|| turns.last())
            })
            .map(|turn| (turn.id.clone(), turn.auto_approve))
    };

    let turn_id = if target.scope == Scope::Session {
        let (id, auto_approve) =
            active_turn_for_dir.ok_or("There is no active agent turn for this project")?;
        if !auto_approve {
            crate::acp::approve_builtin_write(&id)?;
        }
        Some(id)
    } else if target.scope == Scope::Direct {
        if let Some((id, auto_approve)) = active_turn_for_dir {
            // Allow external MCP calls from an active agent turn running on this same project
            // (e.g. harnesses where MCP is loaded from the agent's own config).
            if !auto_approve {
                crate::acp::approve_builtin_write(&id)?;
            }
            Some(id)
        } else {
            None
        }
    } else {
        None
    };

    let guard = state().lock().map_err(|_| "Core state lock poisoned")?;
    let lock = guard.locks.get(&target.slug).copied().unwrap_or_default();
    let has_matching_turn = |id: &Option<String>| {
        id.as_deref().is_some_and(|tid| {
            guard
                .active_turns
                .get(&target.dir)
                .is_some_and(|turns| turns.iter().any(|turn| turn.id == tid))
        })
    };
    match target.scope {
        Scope::Direct if lock != WriteLockState::Idle => {
            let matches_active_turn =
                lock == WriteLockState::AgentTurnRunning && has_matching_turn(&turn_id);
            if !matches_active_turn {
                return Err("Project is busy".into());
            }
        }
        Scope::Session if !has_matching_turn(&turn_id) => {
            return Err("The agent turn ended before applying changes".into())
        }
        Scope::Candidate if guard.candidate_auto_approval.get(&target.dir) != Some(&true) => {
            return Err(
                "The candidate is idle or its race has auto-approved writes turned off".into(),
            )
        }
        _ => {}
    }
    Ok(guard)
}

fn apply_changes(root: &Path, route: &[String], args: ApplyArgs) -> Result<Value, String> {
    let target = project_target(root, route, args.project)?;
    let mut guard = authorize_project_write(&target)?;
    let before = ProjectSnapshot::capture(&target.dir)?;
    let design = schema::read_design_md(&target.dir)?;
    let revision = before.revision(design.as_deref());
    let concurrent_squad_frame_only = guard
        .active_turns
        .get(&target.dir)
        .is_some_and(|turns| turns.len() > 1)
        && args.tokens_patch.is_none()
        && args.design_md.is_none();
    if !concurrent_squad_frame_only
        && args
            .expected_revision
            .as_deref()
            .is_some_and(|expected| expected != revision)
    {
        return Err(format!(
            "Project revision changed. Current revision: {revision}"
        ));
    }
    let mut project = before.manifest()?;
    let mut changes = FileChanges::new();
    let changed_frames = frame_updates(&mut project, args.files, &mut changes)?;
    if !changed_frames.is_empty() && project != before.manifest()? {
        let manifest = serde_json::to_string_pretty(&project).map_err(|e| e.to_string())?;
        text_change(&mut changes, "manifest.json", format!("{manifest}\n"));
    }
    if let Some(patch) = args.tokens_patch {
        if !patch.is_object() {
            return Err("tokensPatch must be an object".into());
        }
        let mut doc = studio::token_document(&target.dir)?;
        let normalized = dtcg::normalize_tokens_patch(&doc, &patch);
        dtcg::merge_patch(&mut doc, &normalized);
        studio::token_changes(&target.dir, &doc, &mut changes)?;
    }
    if let Some(design_md) = args.design_md {
        text_change(&mut changes, DESIGN_MD, design_md);
    }
    replace_files(&target.dir, changes)?;
    let after = ProjectSnapshot::capture(&target.dir)?;
    // A session's pre-turn snapshot keeps all its tool calls in one undo step.
    if target.scope != Scope::Session && before != after {
        guard.checkpoints.record(&target.dir, before, None);
    }
    let next_design = schema::read_design_md(&target.dir)?;
    let next_revision = after.revision(next_design.as_deref());
    let audit = audit::audit_project_frames(&target.dir, &target.slug, Some(&changed_frames));
    let mut response = json!({
        "ok": true,
        "revision": next_revision,
        "changedFrames": changed_frames
    });
    if !audit.diagnostics.is_empty() {
        response["warnings"] = json!(audit.diagnostics);
    }
    Ok(response)
}

fn read_manifest(dir: &Path) -> Result<DesignProject, String> {
    let path = safe_path(dir, Path::new("manifest.json"))?;
    let bytes = fs::read(path).map_err(|error| format!("Read manifest.json: {error}"))?;
    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid project manifest: {error}"))
}

fn frame_summary(frame: &DesignFrame) -> Value {
    json!({
        "id": frame.id, "title": frame.title, "device": frame.device,
        "width": frame.width, "height": frame.height, "status": frame.status
    })
}

fn list_projects(root: &Path, route: &[String]) -> Result<Value, String> {
    let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
    let summary = |target: ProjectTarget| {
        let project = read_manifest(&target.dir)?;
        let frames: Vec<_> = project.frames.iter().map(frame_summary).collect();
        Ok::<_, String>(json!({
            "slug": target.slug, "name": project.name, "updated": project.updated,
            "frameCount": frames.len(), "frames": frames
        }))
    };
    if !route.is_empty() {
        return Ok(json!({"projects": [summary(project_target(root, route, None)?)?]}));
    }
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(json!({"projects": []})),
        Err(error) => return Err(format!("List projects: {error}")),
    };
    let mut projects: Vec<_> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|slug| summary(project_target(root, route, Some(slug)).ok()?).ok())
        .collect();
    projects.sort_by(|a, b| a["slug"].as_str().cmp(&b["slug"].as_str()));
    Ok(json!({"projects": projects}))
}

fn find_frame<'a>(project: &'a DesignProject, id: &str) -> Result<&'a DesignFrame, String> {
    project
        .frames
        .iter()
        .find(|frame| frame.id == id)
        .ok_or_else(|| format!("Unknown frame `{id}`. Use list_projects to find frame IDs."))
}

fn optional_text(dir: &Path, file: &str) -> Result<Option<String>, String> {
    match fs::read_to_string(safe_path(dir, Path::new(file))?) {
        Ok(css) => Ok(Some(css)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Read {file}: {error}")),
    }
}

fn tokens_css(dir: &Path) -> Result<String, String> {
    match optional_text(dir, TOKENS_CSS)? {
        Some(css) => Ok(css),
        None => studio::compiled_project_css(dir),
    }
}

fn implementation_checklist(framework: Option<Framework>) -> [&'static str; 4] {
    let native = match framework {
        Some(Framework::Swiftui) => {
            "SwiftUI: use semantic Color roles, environment colorScheme, and safeAreaInset."
        }
        Some(Framework::ReactTailwind) => {
            "React + Tailwind v4: import the theme export and use semantic utilities."
        }
        Some(Framework::Nsh) => {
            "NSH: map roles to theme.json and adapt fixed regions to device/window insets."
        }
        Some(Framework::HtmlCss) => {
            "HTML/CSS: load tokensCss before systemCss from resolvedHtml."
        }
        None => "Map frame structure and states to the target framework's native controls.",
    };
    [
        native,
        "Use semantic color, radius, spacing, and type tokens (no hardcoded hex).",
        "Match frame viewport, safe areas, wrapping, scrolling, and hit targets.",
        "Compare Light and Dark renders via get_design_screenshot at the stated viewport.",
    ]
}

fn get_design_spec(root: &Path, route: &[String], args: DesignSpecArgs) -> Result<Value, String> {
    let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
    let target = project_target(root, route, args.project)?;
    let dir = &target.dir;
    let snapshot = ProjectSnapshot::capture(dir)?;
    let project = snapshot.manifest()?;
    let frame = find_frame(&project, &args.frame_id)?;
    let html = snapshot
        .get(&frame.file)
        .ok_or_else(|| format!("Missing HTML for `{}`", frame.id))?;
    let mut frame_spec = frame_summary(frame);
    frame_spec["profile"] = json!(frame.profile);
    frame_spec["file"] = json!(frame.file);
    let resolved_html = frame_server::expand_design_components(
        dir,
        std::str::from_utf8(html).map_err(|error| format!("Read {}: {error}", frame.file))?,
    );
    let design_md = schema::read_design_md(dir)?;
    let tokens = dtcg::resolve_tokens(&studio::token_document(dir)?)?;
    let _ = safe_path(dir, Path::new("_system/comments.json"))?;
    let comments: Vec<_> = comments::list_comments_in_dir(dir)
        .into_iter()
        .filter(|comment| comment.frame_id == frame.id)
        .collect();
    Ok(json!({
        "project": target.slug,
        "revision": snapshot.revision(design_md.as_deref()),
        "frameRevision": frame_server::frame_revision_in_dir(dir, &frame.file)?,
        "frame": frame_spec,
        "resolvedHtml": resolved_html,
        "tokensCss": tokens_css(dir)?,
        "systemCss": optional_text(dir, "_system/system.css")?.unwrap_or_default(),
        "tokens": {"light": tokens.light, "dark": tokens.dark},
        "designMd": design_md.unwrap_or_default(),
        "comments": comments,
        "implementationChecklist": implementation_checklist(args.target_framework)
    }))
}

fn tailwind_tokens(css: &str, tokens: &dtcg::ResolvedTokens) -> String {
    fn declarations(out: &mut String, tokens: &dtcg::Tokens) {
        for (name, value) in tokens {
            writeln!(out, "  --{name}: {value};").unwrap();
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

fn swiftui_tokens(tokens: &dtcg::ResolvedTokens) -> Result<String, String> {
    let mut code = String::from("import SwiftUI\n\nenum DesignTokens {\n");
    let mut used = HashSet::new();
    let names: std::collections::BTreeMap<_, _> = tokens
        .light
        .keys()
        .chain(tokens.dark.keys())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .map(|token| (token, swift_token_name(token, &mut used)))
        .collect();
    for (theme, styles, colors) in [
        ("Light", &tokens.light, &tokens.light_colors),
        ("Dark", &tokens.dark, &tokens.dark_colors),
    ] {
        writeln!(code, "    enum {theme} {{").unwrap();
        for (token, value) in styles {
            let name = &names[token];
            if let Some(role) = token.strip_prefix("color-") {
                let color = swift_color(value, colors.get(role)).ok_or_else(|| {
                    format!(
                        "{theme} token --{token} needs an sRGB fallback for SwiftUI. Export CSS or DTCG for the original color."
                    )
                })?;
                writeln!(code, "        static let {name} = {color}").unwrap();
            } else if let Some(points) = ["spacing-", "space-", "radius-"]
                .iter()
                .find(|prefix| token.starts_with(*prefix))
                .and_then(|_| swift_points(value))
            {
                writeln!(code, "        static let {name}: CGFloat = {points}").unwrap();
            }
        }
        code.push_str("    }\n");
    }
    code.push_str("}\n");
    Ok(code)
}

fn get_design_tokens(
    root: &Path,
    route: &[String],
    args: DesignTokensArgs,
) -> Result<Value, String> {
    let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
    let target = project_target(root, route, args.project)?;
    let dir = &target.dir;
    let slug = target.slug;
    if matches!(args.format, TokenFormat::Css) {
        return Ok(json!({"project": slug, "format": "css", "code": tokens_css(dir)?}));
    }
    let doc = studio::token_document(dir)?;
    if matches!(args.format, TokenFormat::Dtcg) {
        return Ok(json!({"project": slug, "format": "dtcg", "tokens": doc}));
    }
    let tokens = dtcg::resolve_tokens(&doc)?;
    let (format, code) = match args.format {
        TokenFormat::Tailwind => ("tailwind", tailwind_tokens(&tokens_css(dir)?, &tokens)),
        TokenFormat::Swiftui => ("swiftui", swiftui_tokens(&tokens)?),
        TokenFormat::Css | TokenFormat::Dtcg => unreachable!("handled before token resolution"),
    };
    Ok(json!({"project": slug, "format": format, "code": code}))
}

fn get_design_screenshot(
    root: &Path,
    route: &[String],
    cache_root: &Path,
    args: DesignScreenshotArgs,
) -> Result<Value, String> {
    let (target, frame, revision) = {
        let _guard = state().lock().map_err(|_| "Core state lock poisoned")?;
        let target = project_target(root, route, args.project)?;
        let manifest = read_manifest(&target.dir)?;
        let frame = find_frame(&manifest, &args.frame_id)?.clone();
        let revision = frame_server::frame_revision_in_dir(&target.dir, &frame.file)?;
        (target, frame, revision)
    };
    let theme = match args.theme {
        ScreenshotTheme::Light => "light",
        ScreenshotTheme::Dark => "dark",
    };
    // Candidate files can share frame keys with the project they were copied from.
    let (cache_root, cache_slug) = if target.scope == Scope::Candidate {
        (
            safe_path(cache_root, Path::new("mcp-races"))?,
            format!(
                "{:x}",
                Sha256::digest(target.dir.as_os_str().as_encoded_bytes())
            ),
        )
    } else {
        (cache_root.to_owned(), target.slug)
    };
    let key = snapshots::capture_frame_snapshot_png(
        &cache_root,
        &target.dir,
        &cache_slug,
        &frame,
        &revision,
        theme,
    )?;
    if key.is_empty() {
        return Err(
            "No current PNG is cached. Retry when the frame stops changing, or ensure Chrome/Chromium/Edge is installed or open the frame in Lane with the requested theme and try again."
                .into(),
        );
    }
    let path = snapshots::resolve_snapshot_path(&cache_root, &cache_slug, &key)?;
    let mut png = Vec::new();
    snapshots::open_snapshot(&path)
        .and_then(|mut file| file.read_to_end(&mut png))
        .map_err(|error| {
            format!("Read cached screenshot: {error}. Retry get_design_screenshot.")
        })?;
    let mut response = tool_result(json!({
        "frameId": frame.id, "theme": theme, "width": frame.width, "height": frame.height,
        "revision": revision
    }));
    response["content"]
        .as_array_mut()
        .expect("tool result content is an array")
        .push(json!({"type": "image", "data": STANDARD.encode(png), "mimeType": "image/png"}));
    Ok(response)
}

fn decode<T: serde::de::DeserializeOwned>(value: Option<&Value>) -> Result<T, String> {
    serde_json::from_value(value.cloned().unwrap_or_else(|| json!({})))
        .map_err(|error| error.to_string())
}

fn decode_asset_args<T: serde::de::DeserializeOwned>(
    value: Option<&Value>,
) -> Result<(Option<String>, T), String> {
    let mut args: serde_json::Map<String, Value> = decode(value)?;
    let project = serde_json::from_value(args.remove("project").unwrap_or(Value::Null))
        .map_err(|error| format!("Invalid project: {error}"))?;
    let asset = serde_json::from_value(Value::Object(args)).map_err(|error| error.to_string())?;
    Ok((project, asset))
}

fn rpc_error(id: Value, code: i32, message: impl AsRef<str>) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message.as_ref()}})
}

fn tool_result(out: Value) -> Value {
    json!({"content":[{"type":"text","text":out.to_string()}],"structuredContent":out})
}

fn dispatch(
    root: &Path,
    route: &[String],
    request: &Value,
    cache_root: impl FnOnce() -> PathBuf,
) -> Option<Value> {
    let request_id = request.get("id");
    let id = request_id.cloned().unwrap_or(Value::Null);
    if request["jsonrpc"] != "2.0"
        || request_id.is_some_and(|id| !id.is_string() && !id.is_number())
    {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    let Some(method) = request["method"].as_str() else {
        return Some(rpc_error(id, -32600, "Invalid Request"));
    };
    request_id?;
    let params = &request["params"];
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"].as_str()
                .filter(|version| PROTOCOL_VERSIONS.contains(version)).unwrap_or(PROTOCOL_VERSIONS[0]),
            "capabilities": {"tools": {}},
            "serverInfo": {"name":"lane","version":env!("CARGO_PKG_VERSION")}
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools()}),
        "tools/call" => {
            let args = params.get("arguments");
            let outcome = match params["name"].as_str() {
                Some("get_context") => decode(args)
                    .and_then(|args| get_context(root, route, args))
                    .map(tool_result),
                Some("apply_changes") => decode(args)
                    .and_then(|args| apply_changes(root, route, args))
                    .map(tool_result),
                Some("list_projects") => decode::<ListProjectsArgs>(args)
                    .and_then(|_| list_projects(root, route))
                    .map(tool_result),
                Some("get_design_spec") => decode(args)
                    .and_then(|args| get_design_spec(root, route, args))
                    .map(tool_result),
                Some("get_design_tokens") => decode(args)
                    .and_then(|args| get_design_tokens(root, route, args))
                    .map(tool_result),
                Some("get_design_screenshot") => decode(args)
                    .and_then(|args| get_design_screenshot(root, route, &cache_root(), args)),
                Some("crop_reference_asset") => decode_asset_args::<CropAssetRequest>(args)
                    .and_then(|(project, request)| {
                        let target = project_target(root, route, project)?;
                        {
                            let _guard = authorize_project_write(&target)?;
                        }
                        assets_ops::crop_reference_asset(&target.dir, &request)
                    })
                    .map(|result| tool_result(json!(result))),
                Some("extract_reference_palette") => {
                    decode_asset_args::<ReferencePaletteArgs>(args)
                        .and_then(|(project, request)| {
                            let target = project_target(root, route, project)?;
                            assets_ops::extract_reference_palette(&target.dir, &request.source_path)
                        })
                        .map(|result| tool_result(json!(result)))
                }
                Some("compile_asset_prompt") => {
                    decode_asset_args::<CompileAssetPromptRequest>(args)
                        .and_then(|(project, request)| {
                            let target = project_target(root, route, project)?;
                            assets_ops::compile_asset_prompt(&target.dir, &request)
                        })
                        .map(|result| tool_result(json!(result)))
                }
                Some("generate_asset") => decode_asset_args::<GenerateAssetRequest>(args)
                    .and_then(|(project, request)| {
                        let target = project_target(root, route, project)?;
                        {
                            let _guard = authorize_project_write(&target)?;
                        }
                        assets_ops::generate_asset(&target.dir, &request)
                    })
                    .map(|result| tool_result(json!(result))),
                _ => return Some(rpc_error(id, -32602, "Unknown Lane tool")),
            };
            match outcome {
                Ok(out) => out,
                Err(error) => json!({"content":[{"type":"text","text":error}],"isError":true}),
            }
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub fn handle(root: &Path, origin: &str, mut request: Request) {
    let header = |name: &str| {
        request
            .headers()
            .iter()
            .find(|entry| entry.field.as_str().as_str().eq_ignore_ascii_case(name))
            .map(|entry| entry.value.as_str())
    };
    let host = origin.trim_start_matches("http://");
    // Native MCP clients have no browser Origin. Protect both writes and local project reads.
    if header("Origin").is_some() || header("Host") != Some(host) {
        let _ = request.respond(Response::empty(403));
        return;
    }
    if header("MCP-Protocol-Version").is_some_and(|version| !PROTOCOL_VERSIONS.contains(&version)) {
        let _ = request.respond(Response::empty(400));
        return;
    }
    if request.method() != &Method::Post {
        let response = Response::empty(405)
            .with_header(Header::from_bytes("Allow", "POST").expect("valid header"));
        let _ = request.respond(response);
        return;
    }
    if !header("Content-Type").is_some_and(|ty| {
        ty.split(';')
            .next()
            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
    }) {
        let _ = request.respond(Response::empty(415));
        return;
    }
    let route = request.url().split('?').next().unwrap_or_default();
    let route = if route == "/mcp" {
        Some(vec![])
    } else {
        route.strip_prefix("/mcp/").and_then(|route| {
            route.split('/').map(|part| percent_decode_str(part).decode_utf8().ok().map(|part| part.into_owned())).collect::<Option<Vec<_>>>()
        }).filter(|route| matches!(route.as_slice(), [slug] if !slug.is_empty()) ||
            matches!(route.as_slice(), [slug, races, race, candidate] if !slug.is_empty() && races == "_races" && !race.is_empty() && !candidate.is_empty()))
    };
    let Some(route) = route else {
        let _ = request.respond(Response::empty(404));
        return;
    };
    let mut bytes = Vec::new();
    if request
        .as_reader()
        .take(MAX_BODY_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        let _ = request.respond(Response::empty(400));
        return;
    }
    if bytes.len() as u64 > MAX_BODY_BYTES {
        let _ = request.respond(Response::empty(413));
        return;
    }
    let payload = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => dispatch(root, &route, &value, paths::resolve_cache_root),
        Err(_) => Some(rpc_error(Value::Null, -32700, "Parse error")),
    };
    if let Some(payload) = payload {
        let response = Response::from_string(payload.to_string())
            .with_header(
                Header::from_bytes("Content-Type", "application/json").expect("valid header"),
            )
            .with_header(Header::from_bytes("Cache-Control", "no-store").expect("valid header"));
        let _ = request.respond(response);
    } else {
        let _ = request.respond(Response::empty(202));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoints::TOKENS_JSON;

    fn fixture() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("sample");
        fs::create_dir_all(project.join("pages")).unwrap();
        fs::write(project.join("manifest.json"), r#"{"name":"Sample"}"#).unwrap();
        fs::write(
            project.join("guidelines.md"),
            "A brief from a legacy project",
        )
        .unwrap();
        (root, project)
    }

    fn rpc(method: &str, params: Value) -> Value {
        json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
    }

    fn call(root: &Path, name: &str, args: Value) -> Value {
        dispatch(
            root,
            &[],
            &rpc("tools/call", json!({"name":name,"arguments":args})),
            || root.join("cache"),
        )
        .unwrap()["result"]
            .clone()
    }

    #[test]
    fn streamable_http_initializes_and_lists_all_ten_tools() {
        let (root, _) = fixture();
        let server = frame_server::start_loopback_server_for_test(
            root.path().to_owned(),
            root.path().join("cache"),
        )
        .unwrap();
        let url = format!("{}/mcp", server.origin);
        let post = |body: Value| {
            ureq::post(&url)
                .header("Accept", "application/json, text/event-stream")
                .send_json(body)
                .unwrap()
        };
        let init: Value = post(rpc("initialize", json!({"protocolVersion":"2025-06-18"})))
            .body_mut()
            .read_json()
            .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["name"], "lane");
        let initialized = post(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
        assert_eq!(initialized.status().as_u16(), 202);
        let list: Value = post(rpc("tools/list", json!({})))
            .body_mut()
            .read_json()
            .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(
            tools
                .iter()
                .map(|tool| tool["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "get_context",
                "apply_changes",
                "list_projects",
                "get_design_spec",
                "get_design_tokens",
                "get_design_screenshot",
                "crop_reference_asset",
                "extract_reference_palette",
                "compile_asset_prompt",
                "generate_asset",
            ]
        );
    }

    #[test]
    fn streamable_http_compiles_asset_prompt_and_gates_generate_asset() {
        let (root, project) = fixture();
        fs::create_dir_all(project.join("_system")).unwrap();
        fs::write(
            project.join("_system/tokens.css"),
            ":root { --color-bg: #FAF9F7; --color-surface-1: #FFFFFF; --color-text-primary: #141413; --color-accent: #C96442; }",
        )
        .unwrap();
        let server = frame_server::start_loopback_server_for_test(
            root.path().to_owned(),
            root.path().join("cache"),
        )
        .unwrap();
        let post = |route, name, arguments| -> Value {
            ureq::post(format!("{}/mcp{route}", server.origin))
                .header("Accept", "application/json, text/event-stream")
                .header("MCP-Protocol-Version", "2025-06-18")
                .send_json(rpc(
                    "tools/call",
                    json!({"name":name,"arguments":arguments}),
                ))
                .unwrap()
                .body_mut()
                .read_json()
                .unwrap()
        };

        let compiled = post(
            "/sample",
            "compile_asset_prompt",
            json!({
                "subject": "Minimal matte headphones",
                "style": "product-photo",
                "aspect_ratio": "4:3",
                "background": "transparent"
            }),
        );
        let out = &compiled["result"]["structuredContent"];
        assert_eq!(out["aspect_ratio"], "4:3", "{compiled}");
        assert_eq!(out["width"], 1024);
        assert_eq!(out["height"], 768);
        assert_eq!(out["suggested_out_name"], "minimal-matte-headphones");
        assert_eq!(out["palette"]["accent"], "#C96442");
        assert!(out["prompt"]
            .as_str()
            .unwrap()
            .contains("Minimal matte headphones"));
        assert!(out["prompt"].as_str().unwrap().contains("#C96442"));
        assert!(out["negative_prompt"]
            .as_str()
            .unwrap()
            .contains("watermark"));

        let denied = post(
            "/sample",
            "generate_asset",
            json!({
                "prompt": "Minimal matte headphones",
                "out_name": "headphones"
            }),
        );
        assert_eq!(denied["result"]["isError"], true, "{denied}");
    }

    #[test]
    fn streamable_http_extracts_a_palette_and_saves_a_project_asset() {
        let (root, project) = fixture();
        fs::create_dir(project.join("references")).unwrap();
        image::RgbaImage::from_fn(32, 32, |x, y| {
            if (8..24).contains(&x) && (8..24).contains(&y) {
                image::Rgba([22, 94, 230, 255])
            } else {
                image::Rgba([240, 240, 240, 255])
            }
        })
        .save(project.join("references/sample.png"))
        .unwrap();
        let server = frame_server::start_loopback_server_for_test(
            root.path().to_owned(),
            root.path().join("cache"),
        )
        .unwrap();
        let post = |route, name, arguments| -> Value {
            ureq::post(format!("{}/mcp{route}", server.origin))
                .header("Accept", "application/json, text/event-stream")
                .header("MCP-Protocol-Version", "2025-06-18")
                .send_json(rpc(
                    "tools/call",
                    json!({"name":name,"arguments":arguments}),
                ))
                .unwrap()
                .body_mut()
                .read_json()
                .unwrap()
        };

        let palette = post(
            "/sample",
            "extract_reference_palette",
            json!({"source_path":"references/sample.png"}),
        );
        let colors = &palette["result"]["structuredContent"];
        assert_eq!(colors["theme"], "light", "{palette}");
        assert_eq!(colors["canvas_bg"], "#F0F0F0");
        assert_eq!(colors["accent_candidate"], "#165EE6");
        assert_eq!(colors["width"], 32);

        let crop_args = json!({
            "project":"sample", "source_path":"references/sample.png", "out_name":"badge.png",
            "x":0, "y":0, "width":1, "height":1, "cutout":true, "trim":true, "pad":2
        });
        let denied = post("/sample", "crop_reference_asset", crop_args.clone());
        assert_eq!(denied["result"]["isError"], true, "{denied}");
        assert!(!project.join("assets").exists());

        let crop = post("", "crop_reference_asset", crop_args);
        let asset = &crop["result"]["structuredContent"];
        assert_eq!(asset["path"], "assets/badge.png", "{crop}");
        assert_eq!(asset["html_src"], "../assets/badge.png");
        assert_eq!(asset["width"], 20);
        assert_eq!(asset["height"], 20);
        assert_eq!(asset["opaque_pct"], 64.0);
        assert_eq!(asset["border_hex"], "#F0F0F0");
        let file_path = asset["path"].as_str().unwrap();
        let served = ureq::get(format!("{}/design-files/sample/{file_path}", server.origin))
            .call()
            .unwrap()
            .body_mut()
            .read_to_vec()
            .unwrap();
        assert_eq!(served, fs::read(project.join(file_path)).unwrap());
        let saved = image::load_from_memory(&served).unwrap().into_rgba8();
        assert_eq!(saved.get_pixel(0, 0)[3], 0);
        assert_eq!(saved.get_pixel(10, 10).0, [22, 94, 230, 255]);

        let mismatched = post(
            "/sample",
            "extract_reference_palette",
            json!({
                "project":"another", "source_path":"references/sample.png"
            }),
        );
        assert_eq!(mismatched["result"]["isError"], true, "{mismatched}");
        let unknown = post(
            "/sample",
            "extract_reference_palette",
            json!({
                "source_path":"references/sample.png", "unexpected": true
            }),
        );
        assert_eq!(unknown["result"]["isError"], true, "{unknown}");
    }

    fn handoff_fixture() -> (tempfile::TempDir, PathBuf) {
        let (root, project) = fixture();
        fs::create_dir(project.join("_components")).unwrap();
        fs::write(
            project.join("_components/heading.html"),
            "<h1>Frame heading</h1>",
        )
        .unwrap();
        let result = call(
            root.path(),
            "apply_changes",
            json!({
                "files": [{
                    "frameId": "home", "title": "Home", "width": 320, "height": 568,
                    "html": "<main><include src=\"../_components/heading.html\" /></main>"
                }],
                "tokensPatch": {
                    "light": {"accent": {"$type": "color", "$value": {
                        "colorSpace": "display-p3", "components": [0.5, 0.2, 0.4], "alpha": 0.8
                    }}},
                    "dark": {"accent": {"$type": "color", "$value": {
                        "colorSpace": "srgb", "components": [1, 0, 0]
                    }}},
                    "spacing": {"small": {"$type": "dimension", "$value": {"value": 4, "unit": "px"}}},
                    "radius": {"card": {"$type": "dimension", "$value": {"value": 0.5, "unit": "rem"}}}
                },
                "designMd": "Keep the primary action in reach."
            }),
        );
        assert_eq!(result["structuredContent"]["ok"], true, "{result}");
        fs::write(
            project.join("_system/system.css"),
            "main { display: grid; }",
        )
        .unwrap();
        (root, project)
    }

    #[test]
    fn lists_frame_metadata_and_honors_project_scope() {
        let (root, _) = handoff_fixture();
        let other = root.path().join("another");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("manifest.json"), r#"{"name":"Another"}"#).unwrap();
        let listed = call(root.path(), "list_projects", json!({}));
        let projects = listed["structuredContent"]["projects"].as_array().unwrap();
        assert_eq!(projects.len(), 2);
        let sample = projects
            .iter()
            .find(|project| project["slug"] == "sample")
            .unwrap();
        assert_eq!(sample["name"], "Sample");
        assert_eq!(sample["frameCount"], 1);
        assert_eq!(
            sample["frames"],
            json!([{
                "id": "home", "title": "Home", "device": "ios",
                "width": 320, "height": 568, "status": "draft"
            }])
        );
        let request = rpc("tools/call", json!({"name":"list_projects"}));
        let scoped = dispatch(root.path(), &["sample".into()], &request, || {
            root.path().join("cache")
        })
        .unwrap();
        assert_eq!(
            scoped["result"]["structuredContent"]["projects"],
            json!([sample])
        );
    }

    #[test]
    fn design_spec_expands_components_and_includes_styles_brief_and_frame_comments() {
        let (root, project) = handoff_fixture();
        let open =
            crate::comments::add_comment_in_dir(&project, "home", "Reviewer", "Open note").unwrap();
        crate::comments::toggle_comment_resolved_in_dir(&project, &open.id).unwrap();
        crate::comments::add_comment_in_dir(&project, "home", "Reviewer", "Pending note").unwrap();
        crate::comments::add_comment_in_dir(&project, "elsewhere", "Reviewer", "Other note")
            .unwrap();
        let result = call(
            root.path(),
            "get_design_spec",
            json!({
                "frameId": "home", "targetFramework": "swiftui"
            }),
        );
        let spec = &result["structuredContent"];
        assert_eq!(spec["project"], "sample", "{result}");
        assert_eq!(spec["frame"]["profile"], "iphone-15");
        assert_eq!(spec["resolvedHtml"], "<main><h1>Frame heading</h1></main>");
        assert_eq!(
            spec["tokens"]["light"]["color-accent"],
            "color(display-p3 0.5 0.2 0.4 / 0.8)"
        );
        assert_eq!(spec["tokens"]["dark"]["color-accent"], "#FF0000");
        assert!(spec["tokensCss"]
            .as_str()
            .unwrap()
            .contains("--spacing-small: 4px"));
        assert_eq!(spec["systemCss"], "main { display: grid; }");
        assert_eq!(spec["designMd"], "Keep the primary action in reach.");
        assert_eq!(spec["comments"].as_array().unwrap().len(), 2);
        assert!(spec["comments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["resolved"] == true));
        assert!(spec["comments"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["resolved"] == false));
        assert!(spec["implementationChecklist"]
            .to_string()
            .contains("SwiftUI"));
        assert!(spec["implementationChecklist"]
            .to_string()
            .contains("get_design_screenshot"));
    }

    #[test]
    fn design_tokens_exports_css_tailwind_swiftui_and_dtcg() {
        let (root, project) = handoff_fixture();
        let tokens = |args: Value| {
            let result = call(root.path(), "get_design_tokens", args);
            assert!(result.get("isError").is_none(), "{result}");
            result["structuredContent"].clone()
        };
        let css = tokens(json!({}));
        assert_eq!(css["format"], "css");
        assert_eq!(
            css["code"],
            fs::read_to_string(project.join(TOKENS_CSS)).unwrap()
        );
        let tailwind = tokens(json!({"format":"tailwind"}));
        let tailwind = tailwind["code"].as_str().unwrap();
        assert!(tailwind.contains("@theme {"));
        assert!(tailwind.contains(".dark {"));
        assert!(tailwind.contains("--color-accent: #FF0000;"));
        assert!(tailwind.contains("--spacing-small: 4px;"));
        let swiftui = tokens(json!({"format":"swiftui"}));
        let swiftui = swiftui["code"].as_str().unwrap();
        assert!(swiftui.contains("enum DesignTokens"));
        assert!(swiftui.contains("enum Light"));
        assert!(swiftui.contains("enum Dark"));
        assert!(
            swiftui.contains("Color(.displayP3, red: 0.5, green: 0.2, blue: 0.4, opacity: 0.8)")
        );
        assert!(swiftui.contains("static let spacingSmall: CGFloat = 4"));
        assert!(swiftui.contains("static let radiusCard: CGFloat = 8"));
        assert_eq!(
            tokens(json!({"format":"dtcg"}))["tokens"],
            serde_json::from_str::<Value>(&fs::read_to_string(project.join(TOKENS_JSON)).unwrap())
                .unwrap()
        );
    }

    #[test]
    fn design_screenshot_returns_metadata_and_base64_image_from_frame_cache() {
        let (root, project) = handoff_fixture();
        let manifest = read_manifest(&project).unwrap();
        let frame = &manifest.frames[0];
        let revision = frame_server::frame_revision_in_dir(&project, &frame.file).unwrap();
        let dark_key = snapshots::frame_snapshot_key(frame, &revision, "dark").unwrap();
        let light_key = snapshots::frame_snapshot_key(frame, &revision, "light").unwrap();
        let cache_root = root.path().join("cache");
        for key in [dark_key, light_key] {
            snapshots::save_base64_snapshot(&cache_root, "sample", &key, snapshots::TEST_PNG)
                .unwrap();
        }
        let screenshot = call(
            root.path(),
            "get_design_screenshot",
            json!({"frameId":"home","theme":"dark"}),
        );
        let metadata = json!({
            "frameId": "home", "theme": "dark", "width": 320, "height": 568, "revision": revision
        });
        assert_eq!(screenshot["structuredContent"], metadata, "{screenshot}");
        assert_eq!(
            screenshot["content"],
            json!([
                {"type": "text", "text": metadata.to_string()},
                {"type": "image", "data": snapshots::TEST_PNG, "mimeType": "image/png"}
            ])
        );
        let default = call(
            root.path(),
            "get_design_screenshot",
            json!({"frameId":"home"}),
        );
        assert_eq!(default["structuredContent"]["theme"], "light");
    }

    #[test]
    fn context_uses_known_revision_to_omit_the_brief() {
        let (root, _) = fixture();
        let first = call(root.path(), "get_context", json!({}));
        let context = &first["structuredContent"];
        assert_eq!(context["revision"].as_str().unwrap().len(), 64);
        assert_eq!(context["designMd"], "A brief from a legacy project");
        assert!(context.get("tokens").is_none());
        let warm = call(
            root.path(),
            "get_context",
            json!({"knownRevision":context["revision"],"includeTokens":true}),
        );
        let context = &warm["structuredContent"];
        assert!(context.get("designMd").is_none());
        assert!(context["tokens"]["light"]["color-bg"].is_string());
    }

    #[test]
    fn apply_changes_batches_files_and_tokens_with_revision_audit_and_undo() {
        let (root, project) = fixture();
        let initial_context = call(root.path(), "get_context", json!({}));
        let revision = &initial_context["structuredContent"]["revision"];
        let args = json!({
            "expectedRevision": revision,
            "files":[
                {"frameId":"intro","title":"Intro","html":"<h1>Intro</h1>"},
                {"frameId":"details","width":1024,"html":"<h1>Details</h1>"}
            ],
            "tokensPatch": {"light":{"accent":{"$type":"color","$value":{"colorSpace":"oklch","components":[0.68,0.15,255]}}}},
            "designMd":"A new brief"
        });
        let result = call(root.path(), "apply_changes", args.clone());
        let output = &result["structuredContent"];
        assert_eq!(output["ok"], true, "{result}");
        assert_ne!(output["revision"], *revision);
        assert_eq!(output["changedFrames"], json!(["intro", "details"]));
        assert!(output["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["code"] == "contract.missing-stylesheets"));
        assert_eq!(
            fs::read_to_string(project.join("pages/intro.html")).unwrap(),
            "<h1>Intro</h1>"
        );
        assert!(fs::read_to_string(project.join(TOKENS_CSS))
            .unwrap()
            .contains("--color-accent: oklch(0.68 0.15 255);"));

        // Clean frame update omits warnings completely (and ignores untouched broken `details` frame).
        let clean = call(
            root.path(),
            "apply_changes",
            json!({
                "expectedRevision": output["revision"],
                "files": [{
                    "frameId": "intro",
                    "html": "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top: var(--safe-top, 54px); background: var(--color-bg); color: var(--color-text-primary)\"><main><h1>Clean</h1></main></body>"
                }]
            }),
        );
        assert_eq!(clean["structuredContent"]["ok"], true, "{clean}");
        assert!(clean["structuredContent"].get("warnings").is_none(), "{clean}");

        let stale = call(root.path(), "apply_changes", args);
        assert_eq!(stale["isError"], true);
        assert!(stale["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("revision changed"));
        let latest = call(root.path(), "get_context", json!({"frames":["details"]}));
        assert_eq!(
            latest["structuredContent"]["frameHtml"]["details"],
            "<h1>Details</h1>"
        );
        assert_eq!(latest["structuredContent"]["designMd"], "A new brief");

        {
            let mut core = state().lock().unwrap();
            // Undo both apply_changes steps back to the initial empty project.
            assert!(core.checkpoints.restore(&project, false, None).unwrap().is_some());
            assert!(core
                .checkpoints
                .restore(&project, false, None)
                .unwrap()
                .unwrap()
                .frames
                .is_empty());
            assert!(!core.checkpoints.can_restore(&project, false));
        }
        assert!(!project.join("pages/intro.html").exists());
        assert!(!project.join("pages/details.html").exists());
        assert!(!project.join(TOKENS_JSON).exists());
        assert!(!project.join(TOKENS_CSS).exists());
        assert!(!project.join(DESIGN_MD).exists());
        assert_eq!(
            call(root.path(), "get_context", json!({}))["structuredContent"]["revision"],
            *revision
        );
    }

    #[test]
    fn invalid_token_patch_leaves_all_frame_updates_unwritten() {
        let (root, project) = fixture();
        let result = call(
            root.path(),
            "apply_changes",
            json!({
                "files":[{"frameId":"intro","html":"<h1>Intro</h1>"}],
                "tokensPatch":{"light":{"accent":{"$value":"{light.accent}"}}}
            }),
        );
        assert_eq!(result["isError"], true);
        assert!(!project.join("pages/intro.html").exists());
        assert!(ProjectSnapshot::capture(&project)
            .unwrap()
            .manifest()
            .unwrap()
            .frames
            .is_empty());
    }

    #[test]
    fn get_context_reports_missing_frames_and_apply_changes_accepts_hex_dtcg_colors() {
        let (root, project) = fixture();
        let ctx = call(
            root.path(),
            "get_context",
            json!({"frames": ["checkout-summary"], "includeTokens": true}),
        );
        assert!(ctx.get("isError").is_none(), "{ctx}");
        let sc = &ctx["structuredContent"];
        assert!(sc["revision"].as_str().is_some_and(|r| r.len() == 64), "{ctx}");
        assert_eq!(sc["missingFrames"], json!(["checkout-summary"]), "{ctx}");
        assert!(sc["tokens"]["light"]["color-bg"].is_string(), "{ctx}");

        let applied = call(
            root.path(),
            "apply_changes",
            json!({
                "expectedRevision": sc["revision"],
                "files": [{
                    "frameId": "checkout-summary",
                    "title": "Checkout Summary",
                    "width": 393,
                    "height": 852,
                    "html": "<!doctype html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body style=\"padding-top: var(--safe-top, 54px); background: var(--color-bg); color: var(--color-text-primary)\"><main><h1>Checkout</h1></main></body>"
                }],
                "tokensPatch": {
                    "light": {
                        "color-bg": {"$type": "color", "$value": "#FAF6F1"},
                        "color": {"accent": "#A45A2A"}
                    },
                    "dark": {
                        "bg": "#120D0B",
                        "color-accent": {"$type": "color", "$value": "#D98A4E"}
                    }
                }
            }),
        );
        assert_eq!(applied["structuredContent"]["ok"], true, "{applied}");
        assert!(applied["structuredContent"].get("warnings").is_none(), "{applied}");
        let css = fs::read_to_string(project.join(TOKENS_CSS)).unwrap();
        assert!(css.contains("--color-bg: #FAF6F1;"), "{css}");
        assert!(css.contains("--color-accent: #D98A4E;"), "{css}");
    }
}
