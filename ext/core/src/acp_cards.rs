use crate::acp::{redact_secrets, truncate_chars};
use crate::acp_wire as wire;
use crate::frame_server::{
    build_plugin_asset_url, content_type_for, is_allowed_plugin_image_ext,
    relativize_plugin_asset_path_with_roots,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_INLINE_IMAGE_B64: usize = 6_000_000;
const MAX_OFFLOADED_BYTES: u64 = 2_000_000;
const MAX_CARDS: usize = 20;
const IMAGE_KEYS: &[&str] = &[
    "preview", "preview_path", "previewPath", "original_path", "originalPath", "file",
    "filePath", "file_path", "imagePath", "image_path", "thumbnailPath", "thumbnail_path", "path",
];
const MEDIA_IMAGE_KEYS: &[&str] = &["preview", "original_path", "originalPath", "path", "file"];
const MEDIA_VIDEO_KEYS: &[&str] = &["original_path", "originalPath", "path", "file", "preview"];
const VIDEO_KEYS: &[&str] = &["original_path", "originalPath", "video_path", "videoPath", "path", "file"];

/// Structured MCP search result card serialized into `AcpTurnEvent::cards_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedMcpCard {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
}

enum ExtractedBlock {
    Json(Map<String, Value>),
    Image { mime: String, data: String, file_path: Option<String> },
}

enum WorkItem { Val(Value), Text(String), Block(ExtractedBlock) }

#[derive(Default)]
struct OptStr(Option<String>);
impl<'de> Deserialize<'de> for OptStr {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Self(Option::<Value>::deserialize(d)?.and_then(|v| {
            v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
        })))
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CardCandidate {
    id: OptStr,
    #[serde(alias = "referenceId")]
    reference_id: OptStr,
    kind: OptStr,
    app: OptStr,
    site: OptStr,
    title: OptStr,
    name: OptStr,
    flow: OptStr,
    pattern: OptStr,
    patterns: Option<Value>,
    section_type: OptStr,
    summary: OptStr,
    description: OptStr,
    platform: OptStr,
    theme: OptStr,
    visual_spec: Option<Value>,
    #[serde(alias = "thumbnailUrl")]
    thumbnail_url: OptStr,
    frames: Option<Value>,
    pages: Option<Value>,
    source_screen_id: Option<Value>,
    source_flow_id: Option<Value>,
    source_section_id: Option<Value>,
    source_page_id: Option<Value>,
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn humanize_ref_id(id: &str) -> String {
    let tail = id.rsplit(':').next().unwrap_or(id).replace(['-', '_'], " ");
    let t = tail.trim();
    if t.is_empty() { id.to_string() } else { t.to_string() }
}

fn is_excluded_tool(hint: &str) -> bool {
    let lower = hint.trim().to_ascii_lowercase();
    !lower.is_empty() && [
        "get_context", "apply_changes", "get_design_screenshot", "get_design_spec",
        "get_design_tokens", "write_design_files", "crop_reference_asset", "generate_asset",
    ].iter().any(|n| lower == *n || lower.strip_suffix(n).is_some_and(|p| p.ends_with(['_', ':', '/'])))
}

fn is_reference_tool_hint(hint: &str) -> bool {
    let lower = hint.trim().to_ascii_lowercase();
    !lower.is_empty() && !is_excluded_tool(&lower)
        && ["search_reference", "get_reference", "list_reference", "find_reference"]
            .iter().any(|n| lower.contains(n))
}

fn cache_thumbnail(bytes: &[u8]) -> Option<String> {
    crate::snapshots::cache_mcp_thumbnail(&crate::paths::resolve_cache_root(), bytes)
}

fn resolve_local_image_url(raw_path: &str) -> Option<String> {
    let path = Path::new(raw_path.trim());
    if !path.is_absolute() || raw_path.contains('\0') || !is_allowed_plugin_image_ext(path) {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_OFFLOADED_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    if let Some(url) = cache_thumbnail(&bytes) { return Some(url); }
    let mime = content_type_for(path);
    let encoded = mime.starts_with("image/").then(|| STANDARD.encode(&bytes))?;
    (encoded.len() <= MAX_INLINE_IMAGE_B64).then(|| format!("data:{mime};base64,{encoded}"))
}

fn is_allowed_video_ext(path: &Path) -> bool {
    matches!(path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("mp4" | "mov" | "m4v" | "webm"))
}

fn find_path_by_ext(obj: &Map<String, Value>, keys: &[&str], pred: impl Fn(&Path) -> bool) -> Option<String> {
    keys.iter().filter_map(|k| non_empty_str(obj.get(*k))).find(|raw| pred(Path::new(raw)))
}

fn extract_image_path(obj: &Map<String, Value>) -> Option<String> {
    find_path_by_ext(obj, IMAGE_KEYS, is_allowed_plugin_image_ext)
        .or_else(|| obj.get("media").and_then(Value::as_object).and_then(|m| find_path_by_ext(m, MEDIA_IMAGE_KEYS, is_allowed_plugin_image_ext)))
}

pub(crate) fn extract_video_path_and_timestamp_from_obj(obj: &Map<String, Value>) -> Option<(String, f64)> {
    let valid_video = |p: &Path| p.is_absolute() && is_allowed_video_ext(p);
    if let Some(media) = obj.get("media").and_then(Value::as_object) {
        if let Some(raw) = find_path_by_ext(media, MEDIA_VIDEO_KEYS, valid_video) {
            let ts = media.get("local_frame_timestamps_ms").and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_f64).collect::<Vec<_>>())
                .filter(|nums| !nums.is_empty()).map(|nums| nums[nums.len() / 2])
                .or_else(|| media.get("duration_ms").and_then(Value::as_f64).filter(|&d| d > 200.0).map(|d| (d * 0.45).min(3000.0)))
                .unwrap_or(500.0);
            return Some((raw, ts));
        }
    }
    find_path_by_ext(obj, VIDEO_KEYS, valid_video).map(|raw| (raw, 500.0))
}

fn parse_embedded_json_values(text: &str) -> Vec<Value> {
    let (trimmed, mut values, mut pos) = (text.trim(), Vec::new(), 0);
    let bytes = trimmed.as_bytes();
    while pos < trimmed.len() && values.len() < 64 {
        let Some(rel) = trimmed[pos..].find(['{', '[']) else { break };
        let abs = pos + rel;
        if abs > 0 && !matches!(bytes[abs - 1], b'\n' | b'\r' | b' ' | b'\t') { pos = abs + 1; continue; }
        let mut de = serde_json::Deserializer::from_str(&trimmed[abs..]).into_iter::<Value>();
        match de.next() {
            Some(Ok(parsed)) if parsed.is_object() || parsed.is_array() => { values.push(parsed); pos = abs + de.byte_offset().max(1); }
            _ => pos = abs + 1,
        }
    }
    values
}

fn decode_file_uri_to_local_path(raw_uri: &str) -> Option<String> {
    let decoded = percent_encoding::percent_decode_str(raw_uri)
        .decode_utf8()
        .ok()?;
    let trimmed = decoded.trim();
    // On Windows, `file:///C:/path/to/img.png` leaves a leading `/C:/...` after stripping `file://`.
    let bytes = trimmed.as_bytes();
    let normalized = if bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes[3] == b'/' || bytes[3] == b'\\')
    {
        &trimmed[1..]
    } else {
        trimmed
    };
    (!normalized.is_empty()).then(|| normalized.to_string())
}

fn extract_offloaded_images(text: &str) -> Vec<ExtractedBlock> {
    text.lines()
        .filter(|l| l.contains("file://") && (l.contains("Resource offloaded to") || l.contains("offloaded to")))
        .filter_map(|line| {
            let (_, after) = line.trim().split_once("file://")?;
            let raw_uri = after.split(|c: char| matches!(c, ']' | ')' | '"' | '\'') || c.is_whitespace()).next()?.trim();
            let local_path = decode_file_uri_to_local_path(raw_uri)?;
            let url = Path::new(&local_path)
                .is_absolute()
                .then(|| resolve_local_image_url(&local_path))
                .flatten()?;
            let (mime, data) = url.strip_prefix("data:").and_then(|r| r.split_once(";base64,"))
                .map_or_else(|| (String::new(), url.clone()), |(m, d)| (m.to_string(), d.to_string()));
            Some(ExtractedBlock::Image { mime, data, file_path: Some(local_path) })
        })
        .collect()
}

/// Single iterative DFS worklist collector replacing 4 mutually recursive JSON/text/content walkers.
fn collect_tool_blocks(update: &wire::ToolUpdate) -> Vec<ExtractedBlock> {
    let mut stack: Vec<(usize, WorkItem)> = Vec::new();
    if let Some(raw) = &update.raw_output { stack.push((0, WorkItem::Val(raw.clone()))); }
    if let Some(items) = &update.content {
        stack.extend(items.iter().rev().map(|item| (0, WorkItem::Val(item.clone()))));
    }
    let mut out = Vec::new();
    while let Some((depth, item)) = stack.pop() {
        match item {
            WorkItem::Block(block) => out.push(block),
            WorkItem::Text(text) if depth <= 7 => {
                stack.extend(extract_offloaded_images(&text).into_iter().rev().map(|b| (depth + 1, WorkItem::Block(b))));
                stack.extend(parse_embedded_json_values(&text).into_iter().rev().map(|v| (depth + 1, WorkItem::Val(v))));
            }
            WorkItem::Val(Value::String(s)) => stack.push((depth, WorkItem::Text(s))),
            WorkItem::Val(Value::Array(arr)) => {
                let limit = if depth == 0 { arr.len() } else { 32 };
                stack.extend(arr.into_iter().take(limit).rev().map(|e| (depth + 1, WorkItem::Val(e))));
            }
            WorkItem::Val(Value::Object(mut obj)) => {
                if obj.get("type").and_then(Value::as_str) == Some("content") {
                    if let Some(inner) = obj.remove("content") { stack.push((depth, WorkItem::Val(inner))); continue; }
                }
                match obj.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(Value::String(text)) = obj.remove("text") { stack.push((depth + 1, WorkItem::Text(text))); }
                    }
                    Some("image") => {
                        let data = obj.get("data").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && s.len() <= MAX_INLINE_IMAGE_B64);
                        let mime = obj.get("mimeType").or_else(|| obj.get("mime_type")).and_then(Value::as_str).map(str::trim)
                            .filter(|m| m.starts_with("image/")).unwrap_or("image/jpeg");
                        if let Some(data) = data { out.push(ExtractedBlock::Image { mime: mime.into(), data: data.into(), file_path: None }); }
                    }
                    _ => {
                        if ["references", "screen", "reference", "reference_id", "id"].iter().any(|k| obj.contains_key(*k)) {
                            out.push(ExtractedBlock::Json(obj.clone()));
                        }
                        if depth > 6 { continue; }
                        let mut children = Vec::new();
                        if let Some(Value::Array(arr)) = obj.remove("content") { children.extend(arr.into_iter().map(WorkItem::Val)); }
                        for (k, v) in obj {
                            if matches!(k.as_str(), "references" | "screen" | "reference") { continue; }
                            match v {
                                Value::Object(_) | Value::Array(_) => children.push(WorkItem::Val(v)),
                                Value::String(s) if matches!(k.as_str(), "output" | "text")
                                    || ["references", "original_path", "screen-", "Resource offloaded to"].iter().any(|n| s.contains(n)) => {
                                    children.push(WorkItem::Text(s));
                                }
                                _ => {}
                            }
                        }
                        stack.extend(children.into_iter().rev().map(|c| (depth + 1, c)));
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn card_from_obj(obj: &Map<String, Value>, origin: Option<&str>, roots: &[PathBuf], is_ref_tool: bool, from_list: bool) -> Option<ExtractedMcpCard> {
    let c: CardCandidate = serde_json::from_value(Value::Object(obj.clone())).ok()?;
    let id = c.id.0.or_else(|| c.reference_id.0.clone())?;
    let image_path = extract_image_path(obj);
    let app_or_site = c.app.0.is_some() || c.site.0.is_some();
    let ref_plat = matches!(c.platform.0.as_deref(), Some("ios" | "web" | "site"));
    let source_id = c.source_screen_id.is_some() || c.source_flow_id.is_some() || c.source_section_id.is_some() || c.source_page_id.is_some();
    let has_pat = c.patterns.is_some() || c.pattern.0.is_some();
    let any_signal = app_or_site || ref_plat || image_path.is_some() || source_id || has_pat;
    let ok = !(c.frames.is_some() && c.pages.is_some() && !from_list)
        && (matches!(c.kind.0.as_deref(), Some("screen" | "flow" | "section" | "page"))
            || if from_list { any_signal || c.title.0.is_some() }
               else if is_ref_tool { any_signal }
               else { (app_or_site || ref_plat) && (image_path.is_some() || source_id || has_pat) });
    if !ok { return None; }

    let app = c.app.0.or(c.site.0);
    let title = c.title.0.or(c.name.0).or_else(|| c.flow.0.clone()).or_else(|| app.clone()).unwrap_or_else(|| humanize_ref_id(&id));
    let pattern = c.pattern.0.or_else(|| {
        let joined = c.patterns.as_ref()?.as_array()?.iter().filter_map(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).take(2).collect::<Vec<_>>().join(" · ");
        (!joined.is_empty()).then_some(joined)
    }).or(c.flow.0).or(c.section_type.0).or(c.kind.0);
    let theme = c.theme.0.or_else(|| non_empty_str(c.visual_spec.as_ref().and_then(Value::as_object).and_then(|s| s.get("theme"))));
    let explicit_url = c.thumbnail_url.0.filter(|u| u.starts_with("http://") || u.starts_with("https://") || u.starts_with("data:image/"));
    let (thumbnail_url, file_path) = match image_path {
        Some(raw) => (
            origin.and_then(|o| relativize_plugin_asset_path_with_roots(&raw, roots).map(|r| build_plugin_asset_url(o, &r)))
                .or(explicit_url).or_else(|| resolve_local_image_url(&raw)),
            Some(raw),
        ),
        None => (explicit_url, None),
    };
    Some(ExtractedMcpCard {
        reference_id: c.reference_id.0.or_else(|| Some(id.clone())),
        id,
        title: truncate_chars(&redact_secrets(&title), 120),
        app: app.map(|a| redact_secrets(&a)),
        pattern: pattern.map(|p| redact_secrets(&p)),
        summary: c.summary.0.or(c.description.0).map(|s| truncate_chars(&redact_secrets(&s), 160)),
        thumbnail_url, platform: c.platform.0, theme, file_path,
    })
}

fn attach_image(card: &mut ExtractedMcpCard, url: String, file_path: Option<String>) {
    if card.thumbnail_url.is_none() { card.thumbnail_url = Some(url); }
    if card.file_path.is_none() && file_path.is_some() { card.file_path = file_path; }
}

struct CardAccumulator<'a> {
    origin: Option<&'a str>,
    roots: &'a [PathBuf],
    is_ref_tool: bool,
    cards: Vec<ExtractedMcpCard>,
    index_by_id: HashMap<String, usize>,
    video_fallbacks: HashMap<String, (String, f64)>,
    pending_targets: VecDeque<(Vec<String>, bool)>,
    fallback_refs: VecDeque<String>,
    parent_flow_id: Option<String>,
    saw_flow_step_screen: bool,
}

impl CardAccumulator<'_> {
    fn upsert(&mut self, card: ExtractedMcpCard) {
        if let Some(&idx) = self.index_by_id.get(&card.id) {
            let e = &mut self.cards[idx];
            macro_rules! fill { ($($f:ident),+) => { $(if e.$f.is_none() { e.$f = card.$f; })+ }; }
            fill!(thumbnail_url, file_path, app, pattern, summary, platform, theme, reference_id);
        } else {
            self.index_by_id.insert(card.id.clone(), self.cards.len());
            self.cards.push(card);
        }
    }

    fn record_card(&mut self, obj: &Map<String, Value>, card: ExtractedMcpCard, push_target: bool) {
        let cid = card.id.clone();
        if let Some(video) = extract_video_path_and_timestamp_from_obj(obj) {
            self.video_fallbacks.entry(cid.clone()).or_insert(video);
        }
        let no_thumb = card.thumbnail_url.is_none();
        self.upsert(card);
        if push_target {
            self.pending_targets.push_back((vec![cid], false));
        } else if no_thumb {
            self.fallback_refs.push_back(cid);
        }
    }

    fn ingest_json(&mut self, obj: &Map<String, Value>) {
        if let Some(refs) = obj.get("references").and_then(Value::as_array) {
            self.pending_targets.clear();
            self.fallback_refs.clear();
            for item in refs.iter().filter_map(Value::as_object) {
                if let Some(card) = card_from_obj(item, self.origin, self.roots, self.is_ref_tool, true) {
                    self.record_card(item, card, false);
                }
            }
            return;
        }
        if let Some(screen) = obj.get("screen").and_then(Value::as_object) {
            if let Some(mut card) = card_from_obj(screen, self.origin, self.roots, true, true) {
                let outer_ref = non_empty_str(obj.get("reference_id"));
                if card.reference_id.is_none() { card.reference_id.clone_from(&outer_ref); }
                let mut targets = vec![card.id.clone()];
                if let Some(r) = outer_ref.filter(|r| r != &card.id) { targets.push(r); }
                self.upsert(card);
                self.pending_targets.push_back((targets, false));
                self.saw_flow_step_screen = true;
            }
            return;
        }
        if let Some(ref_obj) = obj.get("reference").and_then(Value::as_object) {
            if let Some(card) = card_from_obj(ref_obj, self.origin, self.roots, self.is_ref_tool, true) {
                self.record_card(ref_obj, card, true);
            }
            return;
        }
        if let Some(ref_id) = non_empty_str(obj.get("reference_id")) {
            let full = obj.get("title").and_then(Value::as_str).is_some() || obj.get("kind").and_then(Value::as_str).is_some();
            if !full {
                let mut targets: Vec<String> = non_empty_str(obj.get("screen_reference_id")).into_iter().collect();
                if !targets.contains(&ref_id) { targets.push(ref_id); }
                self.fallback_refs.clear();
                self.pending_targets.push_back((targets, true));
                return;
            }
        }
        if let Some(card) = card_from_obj(obj, self.origin, self.roots, self.is_ref_tool, false) {
            if obj.get("kind").and_then(Value::as_str) == Some("flow") && obj.get("steps").and_then(Value::as_array).is_some() && card.thumbnail_url.is_none() {
                self.parent_flow_id = Some(card.id.clone());
            }
            self.record_card(obj, card, true);
        }
    }

    fn ingest_image(&mut self, mime: String, data: String, file_path: Option<String>) {
        let uri = if mime.is_empty() && (data.starts_with('/') || data.starts_with("http://") || data.starts_with("https://")) { data }
            else { STANDARD.decode(&data).ok().and_then(|b| cache_thumbnail(&b)).unwrap_or_else(|| format!("data:{mime};base64,{data}")) };
        if let Some((targets, from_marker)) = self.pending_targets.pop_front() {
            if let Some(idx) = targets.iter().find_map(|t| self.index_by_id.get(t).copied()) {
                attach_image(&mut self.cards[idx], uri, file_path);
            } else if let Some(tid) = targets.into_iter().next().filter(|_| self.is_ref_tool || from_marker) {
                self.upsert(ExtractedMcpCard {
                    title: humanize_ref_id(&tid), reference_id: Some(tid.clone()), id: tid,
                    app: None, pattern: None, summary: None, thumbnail_url: Some(uri), platform: None, theme: None, file_path,
                });
            }
        } else if let Some(idx) = self.fallback_refs.pop_front().and_then(|id| self.index_by_id.get(&id).copied()) {
            attach_image(&mut self.cards[idx], uri, file_path);
        } else if self.cards.len() == 1 && self.cards[0].thumbnail_url.is_none() {
            attach_image(&mut self.cards[0], uri, file_path);
        }
    }

    fn finish(mut self) -> Vec<ExtractedMcpCard> {
        if self.saw_flow_step_screen {
            if let Some(flow_id) = self.parent_flow_id {
                self.cards.retain(|c| !(c.id == flow_id && c.thumbnail_url.is_none()));
            }
        }
        self.cards.truncate(MAX_CARDS);
        for card in &mut self.cards {
            if card.thumbnail_url.is_none() {
                if let Some((path, ts)) = self.video_fallbacks.get(&card.id) {
                    let p = Path::new(path.trim());
                    if p.is_absolute() && !path.contains('\0') && is_allowed_video_ext(p) && p.is_file() {
                        card.thumbnail_url = crate::snapshots::extract_video_frame_jpeg(path.trim(), *ts).and_then(|j| cache_thumbnail(&j));
                    }
                }
            }
        }
        self.cards
    }
}

pub(crate) fn extract_reference_cards_from_tool_update(
    update: &wire::ToolUpdate,
    tool_hint: &str,
    frame_server_origin: Option<&str>,
    plugin_asset_roots: &[PathBuf],
) -> Vec<ExtractedMcpCard> {
    if is_excluded_tool(tool_hint) || (!update.content.as_ref().is_some_and(|c| !c.is_empty()) && update.raw_output.is_none()) {
        return Vec::new();
    }
    let blocks = collect_tool_blocks(update);
    if blocks.is_empty() { return Vec::new(); }
    let mut acc = CardAccumulator {
        origin: frame_server_origin, roots: plugin_asset_roots, is_ref_tool: is_reference_tool_hint(tool_hint),
        cards: Vec::new(), index_by_id: HashMap::new(), video_fallbacks: HashMap::new(),
        pending_targets: VecDeque::new(), fallback_refs: VecDeque::new(),
        parent_flow_id: None, saw_flow_step_screen: false,
    };
    for block in blocks {
        match block {
            ExtractedBlock::Json(obj) => acc.ingest_json(&obj),
            ExtractedBlock::Image { mime, data, file_path } => acc.ingest_image(mime, data, file_path),
        }
    }
    acc.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_reference_cards_for_list_and_single_responses_with_loopback_and_inline_fallback() {
        let asset_dir = tempfile::tempdir().unwrap();
        let asset_root = asset_dir.path().to_path_buf();
        let linear_png = asset_root.join("assets/ios/linear/inbox.png");
        fs::create_dir_all(linear_png.parent().unwrap()).unwrap();
        fs::write(&linear_png, b"png").unwrap();

        let origin = "http://127.0.0.1:43210";
        let roots = vec![asset_root];
        let search_update: wire::ToolUpdate = serde_json::from_value(json!({
            "toolCallId": "tc-search-1", "name": "mcp__refs__search_references", "title": "search_references", "status": "completed",
            "content": [
                { "type": "content", "content": { "type": "text", "text": json!({
                    "count": 2,
                    "references": [
                        { "id": "ios:linear:inbox-1", "kind": "screen", "platform": "ios", "app": "Linear", "title": "Inbox",
                          "description": "Triage incoming notifications", "patterns": ["Inbox", "List"],
                          "original_path": linear_png.to_string_lossy(), "visual_spec": { "theme": "dark" } },
                        { "id": "ios:stripe:paywall-2", "kind": "screen", "platform": "ios", "app": "Stripe", "title": "Checkout",
                          "patterns": ["Checkout"], "visual_spec": { "theme": "light" } }
                    ]
                }).to_string() } },
                { "type": "content", "content": { "type": "text", "text": json!({ "reference_id": "ios:linear:inbox-1" }).to_string() } },
                { "type": "content", "content": { "type": "image", "mimeType": "image/jpeg", "data": "SU5MSU5FMQ==" } },
                { "type": "content", "content": { "type": "text", "text": json!({ "reference_id": "ios:stripe:paywall-2" }).to_string() } },
                { "type": "content", "content": { "type": "image", "mimeType": "image/jpeg", "data": "SU5MSU5FMg==" } }
            ]
        })).unwrap();

        let search_cards = extract_reference_cards_from_tool_update(&search_update, "mcp__refs__search_references", Some(origin), &roots);
        assert_eq!(search_cards.len(), 2);
        assert_eq!(search_cards[0].id, "ios:linear:inbox-1");
        assert_eq!(search_cards[0].app.as_deref(), Some("Linear"));
        assert_eq!(search_cards[0].title, "Inbox");
        assert_eq!(search_cards[0].pattern.as_deref(), Some("Inbox · List"));
        assert_eq!(search_cards[0].platform.as_deref(), Some("ios"));
        assert_eq!(search_cards[0].theme.as_deref(), Some("dark"));
        assert_eq!(search_cards[0].reference_id.as_deref(), Some("ios:linear:inbox-1"));
        assert_eq!(search_cards[0].thumbnail_url.as_deref(), Some("http://127.0.0.1:43210/_plugin/asset?path=assets%2Fios%2Flinear%2Finbox.png"));
        assert_eq!(search_cards[1].id, "ios:stripe:paywall-2");
        assert_eq!(search_cards[1].thumbnail_url.as_deref(), Some("data:image/jpeg;base64,SU5MSU5FMg=="));

        let get_ref_update: wire::ToolUpdate = serde_json::from_value(json!({
            "toolCallId": "tc-get-1", "title": "get_reference", "status": "completed",
            "rawOutput": { "content": [
                { "type": "text", "text": json!({ "id": "web:notion:home-9", "kind": "screen", "platform": "web", "app": "Notion", "title": "Workspace Home", "description": "Recent pages and calendar", "patterns": ["Dashboard"], "visual_spec": { "theme": "light" } }).to_string() },
                { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" }
            ] }
        })).unwrap();

        let single_cards = extract_reference_cards_from_tool_update(&get_ref_update, "get_reference", Some(origin), &roots);
        assert_eq!(single_cards.len(), 1);
        assert_eq!(single_cards[0].id, "web:notion:home-9");
        assert_eq!(single_cards[0].app.as_deref(), Some("Notion"));
        assert_eq!(single_cards[0].platform.as_deref(), Some("web"));
        assert_eq!(single_cards[0].theme.as_deref(), Some("light"));
        assert_eq!(single_cards[0].thumbnail_url.as_deref(), Some("data:image/png;base64,iVBORw0KGgo="));
        assert!(extract_reference_cards_from_tool_update(&get_ref_update, "get_design_screenshot", Some(origin), &roots).is_empty());
    }

    #[test]
    fn extracts_reference_cards_when_adapter_prepends_timestamp_headers() {
        let tmp = tempfile::tempdir().unwrap();
        let img = tmp.path().join("ios/linear-mobile/_assets/screen.webp");
        fs::create_dir_all(img.parent().unwrap()).unwrap();
        fs::write(&img, b"fakewebp").unwrap();
        let canonical_root = fs::canonicalize(tmp.path()).unwrap();
        let img_str = fs::canonicalize(&img).unwrap().to_string_lossy().into_owned();
        let wrapped = format!(
            "Created At: 2026-12-04T22:43:42+07:00\nCompleted At: 2026-12-04T22:43:44+07:00\n{}",
            json!({"count": 1, "references": [{"id": "screen-agy-1", "kind": "screen", "platform": "ios", "app": "Linear Mobile", "title": "Linear Mobile: Dark Mode", "original_path": img_str}]})
        );
        let update: wire::ToolUpdate = serde_json::from_value(json!({
            "toolCallId": "tc-agy-1", "title": "MCP Tool search_references", "status": "completed",
            "content": [{"type": "content", "content": {"type": "text", "text": wrapped}}]
        })).unwrap();
        let cards = extract_reference_cards_from_tool_update(&update, "MCP Tool search_references", Some("http://127.0.0.1:4123"), &[canonical_root]);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].id, "screen-agy-1");
        assert_eq!(cards[0].app.as_deref(), Some("Linear Mobile"));
        assert!(cards[0].thumbnail_url.as_deref().unwrap_or("").starts_with("http://127.0.0.1:4123/_plugin/asset?path="));
    }

    #[test]
    fn extracts_video_section_thumbnails_from_antigravity_offloaded_media_lines() {
        let tmp = tempfile::tempdir().unwrap();
        let (m0, m1) = (tmp.path().join("media_0.jpg"), tmp.path().join("media_1.jpg"));
        fs::write(&m0, b"JPEG_ACME").unwrap();
        fs::write(&m1, b"JPEG_VERCEL").unwrap();
        let (m0_str, m1_str) = (m0.to_string_lossy().into_owned(), m1.to_string_lossy().into_owned());
        let wrapped = format!(
            "Created At: 2026-12-06T00:54:42+07:00\nCompleted At: 2026-12-06T00:54:44+07:00\n{}\n{}\n{}\n[Resource offloaded to file://{m0_str}]\n[Resource offloaded to file://{m1_str}]\n",
            json!({"count": 2, "references": [
                {"id": "web-section-acme-1", "kind": "section", "platform": "site", "site": "Acme", "title": "Acme: / video section", "media": {"kind": "video", "original_path": "/tmp/clip1.mp4"}},
                {"id": "web-section-vercel-2", "kind": "section", "platform": "site", "site": "Vercel", "title": "Vercel: / video section", "media": {"kind": "video", "original_path": "/tmp/clip2.mp4"}}
            ]}),
            json!({"reference_id": "web-section-acme-1", "local_timestamp_ms": 3400}),
            json!({"reference_id": "web-section-vercel-2", "local_timestamp_ms": 2100}),
        );
        let update: wire::ToolUpdate = serde_json::from_value(json!({
            "toolCallId": "tc-agy-sec-1", "title": "MCP Tool search_references", "status": "completed",
            "content": [{"type": "content", "content": {"type": "text", "text": wrapped}}]
        })).unwrap();
        let cards = extract_reference_cards_from_tool_update(&update, "MCP Tool search_references", Some("http://127.0.0.1:4123"), &[]);
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0].id, "web-section-acme-1");
        assert_eq!(cards[0].file_path.as_deref(), Some(m0_str.as_str()));
        assert!(cards[0].thumbnail_url.as_deref().unwrap_or("").starts_with("data:image/jpeg;base64,"));
        assert_eq!(cards[1].id, "web-section-vercel-2");
        assert_eq!(cards[1].file_path.as_deref(), Some(m1_str.as_str()));
        assert!(cards[1].thumbnail_url.as_deref().unwrap_or("").starts_with("data:image/jpeg;base64,"));
        assert_ne!(cards[0].thumbnail_url, cards[1].thumbnail_url);
    }

    #[test]
    fn extracts_video_path_and_middle_timestamp_from_video_section() {
        let clip_path = if cfg!(windows) {
            r"C:\Users\example\assets\site\acme\clip.mp4"
        } else {
            "/Users/example/assets/site/acme/clip.mp4"
        };
        let val = json!({
            "id": "web-section-acme-1", "kind": "section", "site": "Acme", "title": "Acme: / video section",
            "media": {"kind": "video", "original_path": clip_path, "duration_ms": 7617, "local_frame_timestamps_ms": [250, 3817, 7533]}
        });
        assert_eq!(
            extract_video_path_and_timestamp_from_obj(val.as_object().unwrap()),
            Some((clip_path.to_string(), 3817.0))
        );
    }

    #[test]
    fn decodes_unix_and_windows_file_uris_cleanly() {
        assert_eq!(
            decode_file_uri_to_local_path("/tmp/shot%201.png").as_deref(),
            Some("/tmp/shot 1.png")
        );
        assert_eq!(
            decode_file_uri_to_local_path("/C:/LaneTest/Fixtures/shot%201.png").as_deref(),
            Some("C:/LaneTest/Fixtures/shot 1.png")
        );
    }
}
