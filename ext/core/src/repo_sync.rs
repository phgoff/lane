use crate::checkpoints::{safe_path, text_change, FileChanges, DESIGN_MD};
use crate::export_ops::{export_frames_batch_in_dir, export_tokens_code_in_dir};
use crate::figma::DesignImportResult;
use crate::import_ops::build_import_markup_changes;
use crate::paths::{expand_home, user_home};
use crate::schema::DesignFrame;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const MAX_TOKEN_CANDIDATES: usize = 8;

const COMPONENT_DIR_CANDIDATES: &[&str] = &[
    "src/components/lane",
    "src/components",
    "components",
    "Sources/Components",
    "lane-export",
];

const TOKEN_FILE_CANDIDATES: &[&str] = &[
    "tokens.json",
    "design-tokens.json",
    "src/styles/tokens.css",
    "styles/tokens.css",
    "tokens.css",
    "src/app/globals.css",
    "app/globals.css",
    "src/styles/globals.css",
    "styles/globals.css",
    "src/index.css",
    "src/theme.css",
    "theme.css",
    "theme.json",
    "src/styles/tokens.json",
    "design/tokens.json",
    "ui/tokens.css",
];

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct RepoProfile {
    pub repo_path: String,
    pub framework: String,
    pub styling: String,
    pub components_dir: String,
    pub tokens_file: Option<String>,
    pub token_candidates: Vec<String>,
    pub is_git: bool,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
pub struct RepoSyncResult {
    pub written_paths: Vec<String>,
    pub tokens_imported: u32,
    pub warnings: Vec<String>,
}

fn resolve_repo_root(raw_path: &str) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Repository path cannot be empty.".into());
    }
    let path = expand_home(trimmed, &user_home());
    if !path.is_dir() {
        return Err(format!("Repository directory does not exist: {}", path.display()));
    }
    Ok(path)
}

fn pkg_version<'a>(pkg: &'a Value, dep: &str) -> Option<&'a str> {
    for section in ["dependencies", "devDependencies", "peerDependencies"] {
        if let Some(ver) = pkg.get(section).and_then(|s| s.get(dep)).and_then(Value::as_str) {
            return Some(ver);
        }
    }
    None
}

fn has_xcode_project(root: &Path) -> bool {
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        s.ends_with(".xcodeproj") || s.ends_with(".xcworkspace")
    })
}

fn detect_framework(root: &Path, pkg: Option<&Value>) -> &'static str {
    if let Some(pkg) = pkg {
        if pkg_version(pkg, "next").is_some() {
            return "next-react";
        }
    }
    if root.join("nsh.json").is_file() {
        return "nsh";
    }
    if let Some(pkg) = pkg {
        if pkg_version(pkg, "react").is_some() || pkg_version(pkg, "react-dom").is_some() {
            return "react";
        }
    }
    if root.join("Package.swift").is_file() || has_xcode_project(root) {
        return "swiftui";
    }
    "html"
}

fn has_tailwind_config(root: &Path) -> bool {
    [
        "tailwind.config.js",
        "tailwind.config.ts",
        "tailwind.config.mjs",
        "tailwind.config.cjs",
    ]
    .iter()
    .any(|name| root.join(name).is_file())
}

fn is_v4_semver(ver: &str) -> bool {
    let stripped = ver.trim().trim_start_matches(['^', '~', '>', '=', '<', 'v']);
    stripped.starts_with("4.") || stripped == "4"
}

fn css_mentions_tailwind_v4(root: &Path, candidates: &[String]) -> bool {
    candidates.iter().filter(|p| p.ends_with(".css")).take(3).any(|rel| {
        fs::read_to_string(root.join(rel))
            .ok()
            .is_some_and(|css| {
                css.contains("@import \"tailwindcss\"") || css.contains("@import 'tailwindcss'")
            })
    })
}

fn detect_styling(root: &Path, framework: &str, pkg: Option<&Value>, candidates: &[String]) -> &'static str {
    if framework == "swiftui" {
        return "swiftui";
    }
    if root.join("components.json").is_file() {
        return "shadcn-tailwind";
    }
    let tw_ver = pkg.and_then(|p| pkg_version(p, "tailwindcss"));
    let has_tw_v4_pkg = pkg.is_some_and(|p| {
        pkg_version(p, "@tailwindcss/vite").is_some()
            || pkg_version(p, "@tailwindcss/postcss").is_some()
            || pkg_version(p, "@tailwindcss/cli").is_some()
    });
    if has_tw_v4_pkg || tw_ver.is_some_and(is_v4_semver) || css_mentions_tailwind_v4(root, candidates) {
        return "tailwind-v4";
    }
    if tw_ver.is_some() || has_tailwind_config(root) {
        return "tailwind";
    }
    "css"
}

fn pick_components_dir(root: &Path) -> &'static str {
    COMPONENT_DIR_CANDIDATES
        .iter()
        .copied()
        .find(|rel| root.join(rel).is_dir())
        .unwrap_or("lane-export")
}

fn discover_token_candidates(root: &Path) -> Vec<String> {
    TOKEN_FILE_CANDIDATES
        .iter()
        .filter(|rel| root.join(rel).is_file())
        .take(MAX_TOKEN_CANDIDATES)
        .map(|rel| (*rel).to_string())
        .collect()
}

fn read_git_info(root: &Path) -> (bool, Option<String>) {
    let dot_git = root.join(".git");
    let head_path = if dot_git.is_dir() {
        dot_git.join("HEAD")
    } else if dot_git.is_file() {
        let Ok(text) = fs::read_to_string(&dot_git) else {
            return (false, None);
        };
        let Some(rel) = text.trim().strip_prefix("gitdir:").map(str::trim) else {
            return (false, None);
        };
        let git_dir = Path::new(rel);
        let resolved = if git_dir.is_absolute() {
            git_dir.to_path_buf()
        } else {
            root.join(git_dir)
        };
        resolved.join("HEAD")
    } else {
        return (false, None);
    };

    let Ok(head) = fs::read_to_string(&head_path) else {
        return (true, None);
    };
    let trimmed = head.trim();
    let branch = if let Some(sym) = trimmed.strip_prefix("ref:") {
        let r = sym.trim();
        Some(r.strip_prefix("refs/heads/").unwrap_or(r).to_string())
    } else if trimmed.len() >= 7 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(trimmed[..7].to_string())
    } else {
        None
    };
    (true, branch)
}

pub fn inspect_repo(raw_path: &str) -> Result<RepoProfile, String> {
    let root = resolve_repo_root(raw_path)?;
    let pkg: Option<Value> = fs::read_to_string(root.join("package.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let token_candidates = discover_token_candidates(&root);
    let tokens_file = token_candidates.first().cloned();
    let framework = detect_framework(&root, pkg.as_ref()).to_string();
    let styling = detect_styling(&root, &framework, pkg.as_ref(), &token_candidates).to_string();
    let components_dir = pick_components_dir(&root).to_string();
    let (is_git, branch) = read_git_info(&root);

    Ok(RepoProfile {
        repo_path: root.to_string_lossy().into_owned(),
        framework,
        styling,
        components_dir,
        tokens_file,
        token_candidates,
        is_git,
        branch,
    })
}

fn token_import_kind(rel_path: &str) -> &'static str {
    match Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("json") => "tokens-json",
        Some("css") => "tokens-css",
        _ => "auto",
    }
}

fn append_linked_repo_note(
    project_dir: &Path,
    profile: &RepoProfile,
    tokens_rel: &str,
    changes: &mut FileChanges,
) -> Result<(), String> {
    let brief_path = safe_path(project_dir, Path::new(DESIGN_MD))?;
    let existing = match fs::read_to_string(&brief_path) {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => String::new(),
        Err(err) => return Err(format!("Read {DESIGN_MD}: {err}")),
    };
    if existing.contains("## Linked repository") {
        return Ok(());
    }
    let repo_name = Path::new(&profile.repo_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("repository");
    let section = format!(
        "## Linked repository\n\
         - Stack: `{repo_name}` (`{}` / `{}`)\n\
         - Components directory: `{}`\n\
         - Tokens file: `{tokens_rel}`\n",
        profile.framework, profile.styling, profile.components_dir
    );
    let next = if existing.trim().is_empty() {
        section
    } else {
        format!("{}\n\n{section}", existing.trim_end())
    };
    text_change(changes, DESIGN_MD, next);
    Ok(())
}

pub fn build_repo_token_pull_changes(
    project_dir: &Path,
    repo_path: &str,
) -> Result<(FileChanges, DesignImportResult), String> {
    let profile = inspect_repo(repo_path)?;
    let root = Path::new(&profile.repo_path);
    if profile.token_candidates.is_empty() {
        return Err("No token file found in repository (checked tokens.json, tokens.css, globals.css, index.css, theme.json).".into());
    }

    let mut first_err: Option<String> = None;
    for candidate in &profile.token_candidates {
        let full = root.join(candidate);
        let content = match fs::read_to_string(&full) {
            Ok(text) => text,
            Err(err) => {
                first_err.get_or_insert_with(|| format!("Read `{candidate}`: {err}"));
                continue;
            }
        };
        let kind = token_import_kind(candidate);
        match build_import_markup_changes(project_dir, "", "Repo Tokens", kind, &content) {
            Ok((mut changes, result)) => {
                append_linked_repo_note(project_dir, &profile, candidate, &mut changes)?;
                return Ok((changes, result));
            }
            Err(err) => {
                first_err.get_or_insert_with(|| format!("Parse `{candidate}`: {err}"));
            }
        }
    }

    Err(first_err.unwrap_or_else(|| "Could not import tokens from linked repository.".into()))
}

pub fn export_frames_to_repo_in_dir(
    project_dir: &Path,
    slug: &str,
    frames: &[DesignFrame],
    repo_path: &str,
    format: &str,
    theme: &str,
    include_tokens: bool,
) -> Result<RepoSyncResult, String> {
    let profile = inspect_repo(repo_path)?;
    let raw_fmt = format.trim().to_ascii_lowercase();
    let resolved_fmt = if raw_fmt.is_empty() || raw_fmt == "auto" {
        match profile.framework.as_str() {
            "swiftui" => "swiftui",
            "next-react" | "react" => "react-tailwind",
            _ => "html",
        }
    } else {
        raw_fmt.as_str()
    };

    let dest_dir = Path::new(&profile.repo_path).join(&profile.components_dir);
    let dest_str = dest_dir.to_string_lossy().into_owned();
    let batch = export_frames_batch_in_dir(project_dir, slug, frames, resolved_fmt, theme, &dest_str)?;
    let mut written_paths = batch.paths;
    let mut warnings = batch.warnings;

    if include_tokens {
        let (tok_fmt, tok_file) = if resolved_fmt == "swiftui" || profile.framework == "swiftui" {
            ("swiftui", "lane-tokens.swift")
        } else if profile.styling.contains("tailwind") || resolved_fmt == "react-tailwind" {
            ("tailwind", "lane-tokens.css")
        } else {
            ("css", "lane-tokens.css")
        };
        let exported = export_tokens_code_in_dir(project_dir, tok_fmt)?;
        let target = dest_dir.join(tok_file);
        crate::atomic_write_file(&target, &exported.code, "repo tokens")?;
        written_paths.push(target.to_string_lossy().into_owned());
        warnings.extend(exported.warnings);
    }

    Ok(RepoSyncResult {
        written_paths,
        tokens_imported: 0,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoints::{replace_files, TOKENS_JSON};
    use crate::figma::{make_imported_frame, ImportedFrameSpec};
    use crate::schema::{DesignCanvasPage, DesignProject};
    use crate::{dtcg, studio};

    fn sample_project() -> (tempfile::TempDir, DesignFrame) {
        let dir = tempfile::tempdir().unwrap();
        let frame = make_imported_frame(ImportedFrameSpec {
            id: "billing-card".into(),
            page: "page-1".into(),
            title: "Billing Card".into(),
            file: "pages/billing-card.html".into(),
            width: 393,
            height: 852,
            x: 0,
            y: 0,
            note: None,
        });
        let manifest = DesignProject {
            name: "Sync Demo".into(),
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
        fs::write(dir.path().join(DESIGN_MD), "# Sync Demo\n").unwrap();
        fs::write(
            dir.path().join(&frame.file),
            "<!doctype html><html><head><link rel=\"stylesheet\" href=\"../_system/tokens.css\"></head><body><section><h1>Billing</h1><button>Upgrade</button></section></body></html>",
        )
        .unwrap();
        studio::init_default_palette_in_dir(dir.path(), "sync-demo").unwrap();
        (dir, frame)
    }

    #[test]
    fn inspects_react_tailwind_shadcn_repo_and_git_branch() {
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        fs::create_dir_all(r.join(".git")).unwrap();
        fs::write(r.join(".git/HEAD"), "ref: refs/heads/feat/design-sync\n").unwrap();
        fs::create_dir_all(r.join("src/components")).unwrap();
        fs::create_dir_all(r.join("src/app")).unwrap();
        fs::write(
            r.join("package.json"),
            r#"{"dependencies":{"next":"15.1.0","react":"19.0.0"},"devDependencies":{"tailwindcss":"^4.0.0"}}"#,
        )
        .unwrap();
        fs::write(r.join("components.json"), r#"{"style":"new-york"}"#).unwrap();
        fs::write(r.join("src/app/globals.css"), ":root { --accent: #2563EB; }\n").unwrap();

        let profile = inspect_repo(&r.to_string_lossy()).unwrap();
        assert_eq!(profile.framework, "next-react");
        assert_eq!(profile.styling, "shadcn-tailwind");
        assert_eq!(profile.components_dir, "src/components");
        assert_eq!(profile.tokens_file.as_deref(), Some("src/app/globals.css"));
        assert!(profile.is_git);
        assert_eq!(profile.branch.as_deref(), Some("feat/design-sync"));
    }

    #[test]
    fn inspects_swiftui_repo() {
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        fs::create_dir_all(r.join("Sources/Components")).unwrap();
        fs::write(r.join("Package.swift"), "// swift-tools-version: 5.9\n").unwrap();

        let profile = inspect_repo(&r.to_string_lossy()).unwrap();
        assert_eq!(profile.framework, "swiftui");
        assert_eq!(profile.styling, "swiftui");
        assert_eq!(profile.components_dir, "Sources/Components");
        assert!(!profile.is_git);
        assert_eq!(profile.branch, None);
    }

    #[test]
    fn pulls_repo_tokens_into_project_and_updates_design_md_without_abs_paths() {
        let (proj, _) = sample_project();
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        fs::create_dir_all(r.join("src/styles")).unwrap();
        fs::write(
            r.join("package.json"),
            r#"{"dependencies":{"react":"19.0.0"},"devDependencies":{"tailwindcss":"^4.0.0"}}"#,
        )
        .unwrap();
        fs::write(
            r.join("src/styles/tokens.css"),
            ":root { --bg: #F9FAFB; --accent: #7C3AED; --radius-card: 16px; }\n.dark { --bg: #09090B; --accent: #A78BFA; }\n",
        )
        .unwrap();

        let repo_str = r.to_string_lossy().into_owned();
        let (changes, result) = build_repo_token_pull_changes(proj.path(), &repo_str).unwrap();
        assert!(result.tokens_updated);
        assert!(result.token_count >= 5);
        replace_files(proj.path(), changes).unwrap();

        assert!(proj.path().join(TOKENS_JSON).is_file());
        let resolved = dtcg::resolve_tokens(&studio::token_document(proj.path()).unwrap()).unwrap();
        assert_eq!(resolved.light_colors.get("accent").map(String::as_str), Some("#7C3AED"));
        assert_eq!(resolved.dark_colors.get("accent").map(String::as_str), Some("#A78BFA"));

        let brief = fs::read_to_string(proj.path().join(DESIGN_MD)).unwrap();
        assert!(brief.contains("## Linked repository"));
        assert!(brief.contains("src/styles/tokens.css"));
        assert!(!brief.contains(&repo_str));

        // Second pull does not duplicate the Linked repository section.
        let (changes2, _) = build_repo_token_pull_changes(proj.path(), &repo_str).unwrap();
        replace_files(proj.path(), changes2).unwrap();
        let brief2 = fs::read_to_string(proj.path().join(DESIGN_MD)).unwrap();
        assert_eq!(brief2.matches("## Linked repository").count(), 1);
    }

    #[test]
    fn exports_frames_and_tokens_into_repo_components_dir() {
        let (proj, frame) = sample_project();
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        fs::create_dir_all(r.join("src/components")).unwrap();
        fs::write(
            r.join("package.json"),
            r#"{"dependencies":{"react":"19.0.0"},"devDependencies":{"tailwindcss":"^4.0.0"}}"#,
        )
        .unwrap();

        let res = export_frames_to_repo_in_dir(
            proj.path(),
            "sync-demo",
            &[frame],
            &r.to_string_lossy(),
            "auto",
            "light",
            true,
        )
        .unwrap();
        assert_eq!(res.written_paths.len(), 2);
        let tsx = r.join("src/components/BillingCard.tsx");
        let tokens = r.join("src/components/lane-tokens.css");
        assert!(tsx.is_file(), "expected exported TSX at {}", tsx.display());
        assert!(tokens.is_file(), "expected exported tokens at {}", tokens.display());
        assert!(fs::read_to_string(&tsx).unwrap().contains("export function BillingCard"));
        assert!(fs::read_to_string(&tokens).unwrap().contains("@import \"tailwindcss\""));
    }
}
