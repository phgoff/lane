use crate::paths;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

pub const MAX_SKILL_BODY_BYTES: usize = 24 * 1024;
const HEADER_READ_LIMIT: usize = 8 * 1024;
const PROJECT_CACHE_TTL: Duration = Duration::from_secs(10);
const PERSONAL_CACHE_TTL: Duration = Duration::from_secs(60);
const MIN_MISS_REFRESH_INTERVAL: Duration = Duration::from_secs(5);
const MAX_SCAN_DEPTH: usize = 2;
const MAX_DESCRIPTION_CHARS: usize = 280;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    pub name: String,
    pub description: String,
    pub scope: String,
    pub source: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillDocument {
    pub name: String,
    pub description: String,
    pub scope: String,
    pub source: String,
    pub path: String,
    pub body: String,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct SkillRoot {
    pub dir: PathBuf,
    pub scope: &'static str,
    pub source: &'static str,
}

struct CacheEntry {
    cached_at: Instant,
    skills: Vec<SkillSummary>,
}

struct PersonalCacheEntry {
    home: PathBuf,
    cached_at: Instant,
    skills: Vec<SkillSummary>,
}

struct ParsedSummaryEntry {
    modified: Option<SystemTime>,
    len: u64,
    summary: SkillSummary,
}

fn skills_cache() -> &'static Mutex<HashMap<String, CacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn personal_skills_cache() -> &'static Mutex<Option<PersonalCacheEntry>> {
    static CACHE: OnceLock<Mutex<Option<PersonalCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn parsed_summary_cache() -> &'static Mutex<HashMap<PathBuf, ParsedSummaryEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, ParsedSummaryEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn default_skill_roots(project_dir: Option<&Path>, home: &Path) -> Vec<SkillRoot> {
    let mut roots = Vec::with_capacity(7);
    if let Some(dir) = project_dir {
        roots.push(SkillRoot {
            dir: dir.join(".agents").join("skills"),
            scope: "project",
            source: "project",
        });
    }
    roots.push(SkillRoot {
        dir: home.join(".agents").join("skills"),
        scope: "personal",
        source: "agents",
    });
    roots.push(SkillRoot {
        dir: home.join(".claude").join("skills"),
        scope: "personal",
        source: "claude",
    });
    roots.push(SkillRoot {
        dir: home.join(".codex").join("skills"),
        scope: "personal",
        source: "codex",
    });
    roots.push(SkillRoot {
        dir: home.join(".grok").join("skills"),
        scope: "personal",
        source: "grok",
    });
    roots.push(SkillRoot {
        dir: home.join(".config").join("opencode").join("skills"),
        scope: "personal",
        source: "opencode",
    });
    roots.push(SkillRoot {
        dir: home.join(".config").join("lane").join("skills"),
        scope: "personal",
        source: "lane",
    });
    roots
}

fn resolve_project_dir_opt(project_slug: &str) -> Option<PathBuf> {
    let slug = project_slug.trim();
    if slug.is_empty() {
        return None;
    }
    let root = paths::resolve_design_root();
    paths::project_dir_for_slug(&root, slug).ok()
}

pub fn list_skills_for_project(project_slug: &str) -> Vec<SkillSummary> {
    list_skills_for_project_with_cache(project_slug, true)
}

fn discover_personal_skills_cached(home: &Path, use_cache: bool) -> Vec<SkillSummary> {
    if use_cache {
        if let Ok(guard) = personal_skills_cache().lock() {
            if let Some(entry) = guard.as_ref() {
                if entry.home == home && entry.cached_at.elapsed() < PERSONAL_CACHE_TTL {
                    return entry.skills.clone();
                }
            }
        }
    }
    let personal_roots = default_skill_roots(None, home);
    let skills = discover_skills_in_roots(&personal_roots);
    if let Ok(mut guard) = personal_skills_cache().lock() {
        *guard = Some(PersonalCacheEntry {
            home: home.to_path_buf(),
            cached_at: Instant::now(),
            skills: skills.clone(),
        });
    }
    skills
}

fn merge_project_and_personal_skills(
    project_skills: Vec<SkillSummary>,
    personal_skills: Vec<SkillSummary>,
) -> Vec<SkillSummary> {
    let mut seen_names: HashSet<String> = HashSet::with_capacity(project_skills.len() + personal_skills.len());
    let mut merged = Vec::with_capacity(project_skills.len() + personal_skills.len());
    for skill in project_skills.into_iter().chain(personal_skills) {
        if seen_names.insert(skill.name.to_ascii_lowercase()) {
            merged.push(skill);
        }
    }
    merged.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    merged
}

fn list_skills_for_project_with_cache(project_slug: &str, use_cache: bool) -> Vec<SkillSummary> {
    let cache_key = project_slug.trim().to_string();
    if use_cache {
        if let Ok(guard) = skills_cache().lock() {
            if let Some(entry) = guard.get(&cache_key) {
                if entry.cached_at.elapsed() < PROJECT_CACHE_TTL {
                    return entry.skills.clone();
                }
            }
        }
    }

    let project_dir = resolve_project_dir_opt(&cache_key);
    let home = paths::user_home();
    let project_skills = match project_dir {
        Some(dir) => discover_skills_in_roots(&[SkillRoot {
            dir: dir.join(".agents").join("skills"),
            scope: "project",
            source: "project",
        }]),
        None => Vec::new(),
    };
    let personal_skills = discover_personal_skills_cached(&home, use_cache);
    let skills = merge_project_and_personal_skills(project_skills, personal_skills);

    if let Ok(mut guard) = skills_cache().lock() {
        guard.insert(
            cache_key,
            CacheEntry {
                cached_at: Instant::now(),
                skills: skills.clone(),
            },
        );
    }
    skills
}

pub fn discover_skills_in_roots(roots: &[SkillRoot]) -> Vec<SkillSummary> {
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut results: Vec<SkillSummary> = Vec::new();

    for root in roots {
        if !root.dir.metadata().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let mut visited_dirs: HashSet<PathBuf> = HashSet::new();
        if let Ok(canon) = fs::canonicalize(&root.dir) {
            visited_dirs.insert(canon);
        }
        scan_root_dir(
            &root.dir,
            1,
            root.scope,
            root.source,
            &mut visited_dirs,
            &mut seen_names,
            &mut results,
        );
    }

    results.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    results
}

fn scan_root_dir(
    dir: &Path,
    depth: usize,
    scope: &str,
    source: &str,
    visited_dirs: &mut HashSet<PathBuf>,
    seen_names: &mut HashSet<String>,
    results: &mut Vec<SkillSummary>,
) {
    if depth > MAX_SCAN_DEPTH {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(String, PathBuf)> = read_dir
        .flatten()
        .filter_map(|entry| {
            let file_name = entry.file_name().to_str()?.to_string();
            if file_name.starts_with('.') {
                return None;
            }
            Some((file_name, entry.path()))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    for (folder_name, path) in entries {
        let Ok(sym_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let is_symlink = sym_meta.file_type().is_symlink();
        let meta = if is_symlink {
            let Ok(m) = fs::metadata(&path) else {
                continue;
            };
            m
        } else {
            sym_meta
        };
        if !meta.is_dir() {
            continue;
        }
        let visit_key = if is_symlink {
            fs::canonicalize(&path).unwrap_or_else(|_| path.clone())
        } else {
            path.clone()
        };
        if !visited_dirs.insert(visit_key) {
            continue;
        }

        let skill_md = path.join("SKILL.md");
        if let Ok(md_meta) = skill_md.metadata() {
            if md_meta.is_file() {
                if let Some(summary) =
                    parse_skill_summary(&skill_md, &md_meta, is_symlink, &folder_name, scope, source)
                {
                    let key = summary.name.to_ascii_lowercase();
                    if seen_names.insert(key) {
                        results.push(summary);
                    }
                }
                // Do not descend into subdirs of a skill directory (scripts/, references/, etc.).
                continue;
            }
        }

        if depth < MAX_SCAN_DEPTH {
            scan_root_dir(
                &path,
                depth + 1,
                scope,
                source,
                visited_dirs,
                seen_names,
                results,
            );
        }
    }
}

fn read_prefix_utf8(path: &Path, limit: usize) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(limit.min(8192));
    let mut chunk = file.by_ref().take(limit as u64);
    chunk.read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn parse_skill_summary(
    skill_md: &Path,
    md_meta: &fs::Metadata,
    dir_is_symlink: bool,
    folder_name: &str,
    scope: &str,
    source: &str,
) -> Option<SkillSummary> {
    let modified = md_meta.modified().ok();
    let len = md_meta.len();
    if let Ok(guard) = parsed_summary_cache().lock() {
        if let Some(cached) = guard.get(skill_md) {
            if cached.modified == modified
                && cached.len == len
                && cached.summary.scope == scope
                && cached.summary.source == source
            {
                return Some(cached.summary.clone());
            }
        }
    }

    let raw = read_prefix_utf8(skill_md, HEADER_READ_LIMIT)?;
    let (fm_name, fm_desc, body) = parse_frontmatter_and_body(&raw);
    let name = fm_name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| folder_name.to_string());
    let description = fm_desc
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| extract_fallback_description(body));
    let md_is_symlink = dir_is_symlink
        || fs::symlink_metadata(skill_md).is_ok_and(|m| m.file_type().is_symlink());
    let abs_path = if md_is_symlink {
        fs::canonicalize(skill_md).unwrap_or_else(|_| skill_md.to_path_buf())
    } else {
        skill_md.to_path_buf()
    }
    .to_string_lossy()
    .into_owned();

    let summary = SkillSummary {
        name: name.trim().to_string(),
        description: truncate_chars(&collapse_whitespace(&description), MAX_DESCRIPTION_CHARS),
        scope: scope.to_string(),
        source: source.to_string(),
        path: abs_path,
    };
    if let Ok(mut guard) = parsed_summary_cache().lock() {
        guard.insert(
            skill_md.to_path_buf(),
            ParsedSummaryEntry {
                modified,
                len,
                summary: summary.clone(),
            },
        );
    }
    Some(summary)
}

#[cfg(test)]
pub fn read_skill_from_roots(
    path_or_name: &str,
    roots: &[SkillRoot],
) -> Result<SkillDocument, String> {
    let skills = discover_skills_in_roots(roots);
    read_skill_from_catalog(path_or_name, &skills)
}

pub fn read_skill_for_project(
    path_or_name: &str,
    project_slug: &str,
) -> Result<SkillDocument, String> {
    let skills = list_skills_for_project_with_cache(project_slug, true);
    if let Ok(doc) = read_skill_from_catalog(path_or_name, &skills) {
        return Ok(doc);
    }
    // Avoid full personal-root recrawls on unknown `$tokens` if we just scanned within 5s.
    let cache_key = project_slug.trim();
    let cache_is_fresh = skills_cache().lock().is_ok_and(|guard| {
        guard
            .get(cache_key)
            .is_some_and(|entry| entry.cached_at.elapsed() < MIN_MISS_REFRESH_INTERVAL)
    });
    if cache_is_fresh {
        return read_skill_from_catalog(path_or_name, &skills);
    }
    let fresh = list_skills_for_project_with_cache(project_slug, false);
    read_skill_from_catalog(path_or_name, &fresh)
}

fn normalize_skill_lookup_name(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('$') {
        return rest.trim();
    }
    if let Some(rest) = trimmed.strip_prefix("/skill:") {
        return rest.trim();
    }
    if let Some(rest) = trimmed.strip_prefix('/') {
        // Only strip leading slash when it does not look like an absolute filesystem path.
        if !rest.contains('/') && !rest.contains('\\') {
            return rest.trim();
        }
    }
    trimmed
}

fn read_skill_from_catalog(
    path_or_name: &str,
    catalog: &[SkillSummary],
) -> Result<SkillDocument, String> {
    let query = path_or_name.trim();
    if query.is_empty() {
        return Err("Skill name or path cannot be empty.".into());
    }

    let normalized = normalize_skill_lookup_name(query);
    let matched = catalog
        .iter()
        .find(|skill| skill.name.eq_ignore_ascii_case(normalized))
        .or_else(|| {
            // Safe path match: only allow reading a file that canonicalizes to a discovered SKILL.md.
            let query_canon = fs::canonicalize(Path::new(query)).ok()?;
            catalog.iter().find(|skill| {
                fs::canonicalize(Path::new(&skill.path))
                    .ok()
                    .is_some_and(|canon| canon == query_canon)
            })
        })
        .ok_or_else(|| format!("Skill not found: {query}"))?;

    let raw = fs::read_to_string(&matched.path)
        .map_err(|err| format!("Could not read skill {}: {err}", matched.name))?;
    let (_, _, body_slice) = parse_frontmatter_and_body(&raw);
    let trimmed_body = body_slice.trim();

    let (body, truncated) = if trimmed_body.len() > MAX_SKILL_BODY_BYTES {
        let cut = truncate_utf8_bytes(trimmed_body, MAX_SKILL_BODY_BYTES);
        (
            format!(
                "{cut}\n\n[Skill body truncated at 24 KB; full instructions at {}]",
                matched.path
            ),
            true,
        )
    } else {
        (trimmed_body.to_string(), false)
    };

    Ok(SkillDocument {
        name: matched.name.clone(),
        description: matched.description.clone(),
        scope: matched.scope.clone(),
        source: matched.source.clone(),
        path: matched.path.clone(),
        body,
        truncated,
    })
}

/// Parses optional YAML frontmatter (`name:` and `description:`) and returns `(name, description, body)`.
pub fn parse_frontmatter_and_body(raw: &str) -> (Option<String>, Option<String>, &str) {
    let content = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let Some(after_open) = strip_frontmatter_open(content) else {
        return (None, None, content);
    };

    let Some((fm_block, body)) = split_frontmatter_close(after_open) else {
        return (None, None, content);
    };

    let (name, description) = parse_frontmatter_fields(fm_block);
    (name, description, body)
}

fn strip_frontmatter_open(content: &str) -> Option<&str> {
    let rest = content.strip_prefix("---")?;
    let first_nl = rest.find('\n')?;
    if !rest[..first_nl].trim().is_empty() {
        return None;
    }
    Some(&rest[first_nl + 1..])
}

fn split_frontmatter_close(after_open: &str) -> Option<(&str, &str)> {
    let mut offset = 0;
    for line in after_open.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            let fm = &after_open[..offset];
            let body = &after_open[offset + line.len()..];
            return Some((fm, body));
        }
        offset += line.len();
    }
    None
}

fn parse_frontmatter_fields(fm: &str) -> (Option<String>, Option<String>) {
    let lines: Vec<&str> = fm.lines().collect();
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        let trimmed_start = line.trim_start();
        if trimmed_start.is_empty() || trimmed_start.starts_with('#') {
            i += 1;
            continue;
        }
        // Only inspect top-level keys (no leading whitespace).
        if line.starts_with(' ') || line.starts_with('\t') {
            i += 1;
            continue;
        }
        let Some((raw_key, raw_val)) = line.split_once(':') else {
            i += 1;
            continue;
        };
        let key = raw_key.trim().to_ascii_lowercase();
        let val = raw_val.trim();

        if key != "name" && key != "description" {
            i += 1;
            continue;
        }

        let (parsed, next_idx) = if matches!(val, "|" | "|-" | "|+" | ">" | ">-" | ">+") {
            let folded = val.starts_with('>');
            collect_block_scalar(&lines, i + 1, folded)
        } else if val.is_empty() {
            // Indented multi-line value on following lines.
            collect_indented_plain(&lines, i + 1, "")
        } else if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            (unquote_yaml_scalar(val), i + 1)
        } else {
            collect_indented_plain(&lines, i + 1, val)
        };

        if key == "name" && name.is_none() {
            name = Some(parsed);
        } else if key == "description" && description.is_none() {
            description = Some(parsed);
        }
        i = next_idx;
    }

    (name, description)
}

fn collect_block_scalar(lines: &[&str], start: usize, folded: bool) -> (String, usize) {
    let mut i = start;
    let mut indent: Option<usize> = None;
    let mut collected: Vec<&str> = Vec::new();

    while i < lines.len() {
        let line = lines[i];
        if line.trim().is_empty() {
            collected.push("");
            i += 1;
            continue;
        }
        let leading = line.bytes().take_while(|b| *b == b' ' || *b == b'\t').count();
        if leading == 0 {
            break;
        }
        let min_indent = *indent.get_or_insert(leading);
        if leading < min_indent {
            break;
        }
        collected.push(line[min_indent..].trim_end());
        i += 1;
    }

    while collected.last().is_some_and(|s| s.is_empty()) {
        collected.pop();
    }

    let joined = if folded {
        collected
            .into_iter()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        collected.join("\n")
    };
    (joined, i)
}

fn collect_indented_plain(lines: &[&str], start: usize, first_line: &str) -> (String, usize) {
    let mut parts: Vec<String> = Vec::new();
    if !first_line.is_empty() {
        parts.push(unquote_yaml_scalar(first_line));
    }
    let mut i = start;
    while i < lines.len() {
        let line = lines[i];
        if line.trim().is_empty() {
            break;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') {
            break;
        }
        parts.push(line.trim().to_string());
        i += 1;
    }
    (parts.join(" "), i)
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('n') => out.push(' '),
                    Some('t') => out.push(' '),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        return out;
    }
    if let Some(inner) = trimmed
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
    {
        return inner.replace("''", "'");
    }
    trimmed.to_string()
}

fn extract_fallback_description(body: &str) -> String {
    let mut para: Vec<&str> = Vec::new();
    let mut in_code_fence = false;

    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.starts_with("```") {
            in_code_fence = !in_code_fence;
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if in_code_fence {
            continue;
        }
        if line.is_empty() {
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if para.is_empty()
            && (line.starts_with('#')
                || line == "---"
                || line == "***"
                || line.starts_with("<!--"))
        {
            continue;
        }
        para.push(line);
    }

    para.join(" ")
}

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let mut chars = input.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", collected.trim_end())
    } else {
        collected
    }
}

fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut idx = max_bytes;
    while idx > 0 && !input.is_char_boundary(idx) {
        idx -= 1;
    }
    &input[..idx]
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write_skill(dir: &Path, content: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("SKILL.md"), content).unwrap();
    }

    #[test]
    fn parses_single_quoted_multiline_and_fallback_frontmatter() {
        let single = "---\nname: frontend-design\ndescription: \"Craft distinctive UIs.\"\n---\n# Body\nHello";
        let (n, d, body) = parse_frontmatter_and_body(single);
        assert_eq!(n.as_deref(), Some("frontend-design"));
        assert_eq!(d.as_deref(), Some("Craft distinctive UIs."));
        assert_eq!(body.trim(), "# Body\nHello");

        let folded = "---\nname: 'apple-design'\ndescription: >-\n  Apple's approach to\n  fluid interfaces.\n---\nBody text";
        let (n, d, _) = parse_frontmatter_and_body(folded);
        assert_eq!(n.as_deref(), Some("apple-design"));
        assert_eq!(d.as_deref(), Some("Apple's approach to fluid interfaces."));

        let literal = "---\nname: motion-kit\ndescription: |\n  Line one.\n  Line two.\n---\nBody";
        let (n, d, _) = parse_frontmatter_and_body(literal);
        assert_eq!(n.as_deref(), Some("motion-kit"));
        assert_eq!(d.as_deref(), Some("Line one.\nLine two."));

        let plain_multi = "---\nname: multi-plain\ndescription: First line\n  second line\n  third line\n---\nBody";
        let (n, d, _) = parse_frontmatter_and_body(plain_multi);
        assert_eq!(n.as_deref(), Some("multi-plain"));
        assert_eq!(d.as_deref(), Some("First line second line third line"));

        let no_fm = "# Custom Skill\n\nThis is the first paragraph\nspanning two lines.\n\nSecond paragraph.";
        let (n, d, body) = parse_frontmatter_and_body(no_fm);
        assert!(n.is_none());
        assert!(d.is_none());
        assert_eq!(
            extract_fallback_description(body),
            "This is the first paragraph spanning two lines."
        );
    }

    #[test]
    fn discovers_depth2_symlinks_ignores_hidden_and_broken_links_and_deduplicates_priority() {
        let tmp = tempdir().unwrap();
        let proj_skills = tmp.path().join("project/.agents/skills");
        let agents_skills = tmp.path().join("home/.agents/skills");
        let claude_skills = tmp.path().join("home/.claude/skills");
        let external_target = tmp.path().join("external/linked-skill");

        // Project overrides personal with different casing
        write_skill(
            &proj_skills.join("frontend-design"),
            "---\nname: Frontend-Design\ndescription: Project override\n---\nProject body",
        );
        write_skill(
            &agents_skills.join("frontend-design"),
            "---\nname: frontend-design\ndescription: Personal agents version\n---\nPersonal body",
        );
        // Depth 2 nested skill
        write_skill(
            &agents_skills.join("category/nested-skill"),
            "---\nname: nested-skill\ndescription: Found at depth 2\n---\nNested body",
        );
        // Depth 3 should NOT be discovered
        write_skill(
            &agents_skills.join("a/b/too-deep"),
            "---\nname: too-deep\ndescription: Too deep\n---\nDeep body",
        );
        // Hidden directory should be ignored
        write_skill(
            &agents_skills.join(".hidden-skill"),
            "---\nname: hidden-skill\ndescription: Hidden\n---\nHidden body",
        );
        // Minimal frontmatter fallback to folder name + first paragraph
        write_skill(
            &claude_skills.join("minimal-folder"),
            "# Minimal\n\nFallback description paragraph here.\n\nMore details.",
        );
        // Symlinked skill + broken symlink
        write_skill(
            &external_target,
            "---\nname: symlinked-skill\ndescription: Via symlink\n---\nLinked body",
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&external_target, claude_skills.join("linked")).unwrap();
            std::os::unix::fs::symlink(
                tmp.path().join("does-not-exist"),
                claude_skills.join("broken-link"),
            )
            .unwrap();
        }

        let roots = vec![
            SkillRoot {
                dir: proj_skills,
                scope: "project",
                source: "project",
            },
            SkillRoot {
                dir: agents_skills,
                scope: "personal",
                source: "agents",
            },
            SkillRoot {
                dir: claude_skills,
                scope: "personal",
                source: "claude",
            },
        ];

        let discovered = discover_skills_in_roots(&roots);
        let names: Vec<&str> = discovered.iter().map(|s| s.name.as_str()).collect();

        // Alphabetical order
        let mut expected = vec!["Frontend-Design", "minimal-folder", "nested-skill"];
        #[cfg(unix)]
        expected.push("symlinked-skill");
        expected.sort_by_key(|a| a.to_ascii_lowercase());
        assert_eq!(names, expected);

        let fe = discovered
            .iter()
            .find(|s| s.name == "Frontend-Design")
            .unwrap();
        assert_eq!(fe.scope, "project");
        assert_eq!(fe.source, "project");
        assert_eq!(fe.description, "Project override");

        let minimal = discovered
            .iter()
            .find(|s| s.name == "minimal-folder")
            .unwrap();
        assert_eq!(minimal.description, "Fallback description paragraph here.");
        assert_eq!(minimal.source, "claude");
    }

    #[test]
    fn read_skill_enforces_safe_paths_and_truncates_large_bodies() {
        let tmp = tempdir().unwrap();
        let skills_root = tmp.path().join("skills");
        let secret_file = tmp.path().join("secret.txt");
        fs::write(&secret_file, "TOP SECRET").unwrap();

        let big_body = "x".repeat(MAX_SKILL_BODY_BYTES + 2048);
        write_skill(
            &skills_root.join("big-skill"),
            &format!("---\nname: big-skill\ndescription: Huge body\n---\n{big_body}"),
        );

        let roots = vec![SkillRoot {
            dir: skills_root.clone(),
            scope: "personal",
            source: "agents",
        }];

        // Reject arbitrary file path outside discovered skills
        assert!(read_skill_from_roots(secret_file.to_str().unwrap(), &roots).is_err());
        assert!(read_skill_from_roots("../secret.txt", &roots).is_err());
        assert!(read_skill_from_roots("unknown-skill", &roots).is_err());

        // Resolve by name, $name, /skill:name, and discovered path
        let by_name = read_skill_from_roots("big-skill", &roots).unwrap();
        assert!(by_name.truncated);
        assert!(by_name.body.contains("Skill body truncated at 24 KB"));
        assert!(by_name.body.len() < MAX_SKILL_BODY_BYTES + 512);

        let by_dollar = read_skill_from_roots("$big-skill", &roots).unwrap();
        assert_eq!(by_dollar.name, "big-skill");

        let by_slash = read_skill_from_roots("/skill:big-skill", &roots).unwrap();
        assert_eq!(by_slash.name, "big-skill");

        let by_path = read_skill_from_roots(&by_name.path, &roots).unwrap();
        assert_eq!(by_path.name, "big-skill");
    }

    #[test]
    fn default_skill_roots_include_personal_grok_skills() {
        let tmp = tempdir().unwrap();
        let roots = default_skill_roots(None, tmp.path());
        let grok = roots.iter().find(|r| r.source == "grok").expect("grok skill root");
        assert_eq!(grok.scope, "personal");
        assert_eq!(grok.dir, tmp.path().join(".grok").join("skills"));
    }
}
