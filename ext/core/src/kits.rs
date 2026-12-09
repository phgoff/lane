
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct DesignKitSummary {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub version: String,
    pub description: String,
    pub component_count: u32,
    pub installed: bool,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct KitInstallResult {
    pub kit_id: String,
    pub system_css_path: String,
    pub updated: bool,
    pub message: String,
}

#[derive(JsObject, Clone, Debug, Serialize, Deserialize)]
pub struct SystemBoardStatus {
    pub slug: String,
    pub has_system_css: bool,
    pub has_tokens_css: bool,
    pub has_guidelines: bool,
    pub installed_kits: Vec<String>,
    pub summary: String,
}

struct BuiltinKit {
    id: &'static str,
    name: &'static str,
    platform: &'static str,
    version: &'static str,
    description: &'static str,
    component_count: u32,
    css: &'static str,
}

const IOS_27_GLASS_CSS: &str = r#".ios-safe-top {
  padding-top: max(12px, env(safe-area-inset-top));
}
.ios-safe-bottom {
  padding-bottom: max(16px, env(safe-area-inset-bottom));
}
.ios-glass-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  background: color-mix(in srgb, var(--color-surface-overlay, #F9F9F9) 76%, transparent);
  -webkit-backdrop-filter: blur(20px) saturate(180%);
  backdrop-filter: blur(20px) saturate(180%);
  border: 1px solid var(--color-border-subtle, #F2F2F2);
  border-radius: var(--radius-pill, 9999px);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
}
.ios-glass-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: var(--radius-pill, 9999px);
  background: color-mix(in srgb, var(--color-control-bg, #FFFFFF) 82%, transparent);
  -webkit-backdrop-filter: blur(18px) saturate(170%);
  backdrop-filter: blur(18px) saturate(170%);
  border: 1px solid var(--color-control-border, #F2F2F2);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
  color: var(--color-text-primary, #131315);
  font-size: 13px;
  font-weight: 500;
  transition: transform var(--dur-press, 90ms) var(--ease-spring-snappy, ease-out);
}
.ios-glass-pill:active,
.ios-glass-bar .tactile:active {
  transform: scale(0.96);
}
.ios-glass-card {
  background: var(--color-surface-1, #F9F9F9);
  border: 1px solid var(--color-border-subtle, #F2F2F2);
  border-radius: var(--radius-card, 24px);
  padding: 16px;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
}
.ios-nav-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
  padding: 0 16px;
  color: var(--color-text-primary, #131315);
}
.ios-tab-bar {
  display: flex;
  align-items: center;
  justify-content: space-around;
  padding: 8px 14px max(12px, env(safe-area-inset-bottom));
  background: color-mix(in srgb, var(--color-surface-overlay, #F9F9F9) 82%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(180%);
  backdrop-filter: blur(24px) saturate(180%);
  border-top: 1px solid var(--color-border-subtle, #F2F2F2);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
}
.ios-grouped-list {
  display: flex;
  flex-direction: column;
  background: var(--color-surface-1, #F9F9F9);
  border-radius: 16px;
  overflow: hidden;
}
.ios-sheet {
  background: var(--color-surface-overlay, #F9F9F9);
  border-radius: var(--radius-sheet, 36px) var(--radius-sheet, 36px) 0 0;
  padding: 20px 16px max(24px, env(safe-area-inset-bottom));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
}"#;

const MOTION_CRAFT_CSS: &str = r#".tactile {
  cursor: pointer;
  transition:
    transform var(--dur-press, 90ms) var(--ease-spring-snappy, ease-out),
    opacity var(--dur-press, 90ms) ease;
}
.tactile:active {
  transform: scale(0.96);
}
@keyframes lane-blur-in {
  from { opacity: 0; filter: blur(10px); transform: translateY(6px); }
  to { opacity: 1; filter: blur(0); transform: translateY(0); }
}
@keyframes lane-blur-out {
  from { opacity: 1; filter: blur(0); transform: translateY(0); }
  to { opacity: 0; filter: blur(10px); transform: translateY(-4px); }
}
.lane-blur-in {
  animation: lane-blur-in var(--dur-base, 280ms) var(--ease-out-enter, ease-out) both;
}
.lane-blur-out {
  animation: lane-blur-out var(--dur-fast, 180ms) var(--ease-continuity, ease-in) both;
}
@keyframes lane-enter-up {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}
.enter-stagger > * {
  animation: lane-enter-up var(--dur-base, 280ms) var(--ease-out-enter, ease-out) both;
}
.enter-stagger > :nth-child(2) { animation-delay: calc(1 * var(--stagger, 45ms)); }
.enter-stagger > :nth-child(3) { animation-delay: calc(2 * var(--stagger, 45ms)); }
.enter-stagger > :nth-child(4) { animation-delay: calc(3 * var(--stagger, 45ms)); }
.enter-stagger > :nth-child(5) { animation-delay: calc(4 * var(--stagger, 45ms)); }
.enter-stagger > :nth-child(6) { animation-delay: calc(5 * var(--stagger, 45ms)); }
@keyframes lane-ambient-float {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-4px); }
}
.ambient-float {
  animation: lane-ambient-float 3.6s ease-in-out infinite;
}
.tabular-num {
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
}
.sheet-shell {
  background: var(--color-surface-overlay, #F9F9F9);
  border-radius: var(--radius-sheet, 36px);
  padding: 16px;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 16px 36px rgba(0, 0, 0, 0.12);
}
@media (prefers-reduced-motion: reduce) {
  .tactile,
  .lane-blur-in,
  .lane-blur-out,
  .enter-stagger > *,
  .ambient-float {
    animation: none !important;
    transition: none !important;
    transform: none !important;
    filter: none !important;
  }
}"#;

const IOS_CONSUMER_CSS: &str = r#".ios-hero-stage {
  min-height: 46vh;
  padding: var(--safe-top, 54px) 20px 24px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 10px;
}
.ios-odometer {
  font-size: 44px;
  font-weight: 700;
  letter-spacing: var(--tracking-display, -0.032em);
  line-height: var(--leading-display, 1.1);
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  color: var(--color-text-primary, #131315);
}
.ios-tonal-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--radius-pill, 9999px);
  background: var(--color-surface-2, #F2F2F4);
  color: var(--color-text-primary, #131315);
  font-size: 14px;
  font-weight: 600;
  transition: transform var(--dur-press, 90ms) var(--ease-spring-snappy, ease-out);
}
.ios-tonal-pill:active {
  transform: scale(0.96);
}
.ios-inset-group {
  background: var(--color-surface-1, #F9F9F9);
  border-radius: var(--radius-card, 24px);
  overflow: hidden;
}
.ios-inset-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  position: relative;
}
.ios-inset-row + .ios-inset-row::before {
  content: "";
  position: absolute;
  top: 0;
  left: 16px;
  right: 0;
  height: 1px;
  background: var(--color-border-subtle, #F2F2F2);
}
.ios-floating-tabs {
  position: fixed;
  left: 50%;
  bottom: var(--safe-bottom, 16px);
  transform: translateX(-50%);
  display: grid;
  grid-template-columns: repeat(3, minmax(76px, 1fr));
  gap: 4px;
  padding: 5px;
  border-radius: var(--radius-pill, 9999px);
  background: color-mix(in srgb, var(--color-surface-overlay, #F9F9F9) 86%, transparent);
  -webkit-backdrop-filter: blur(22px) saturate(180%);
  backdrop-filter: blur(22px) saturate(180%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), 0 10px 28px rgba(0, 0, 0, 0.12);
}
.ios-floating-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 40px;
  border: 0;
  border-radius: var(--radius-pill, 9999px);
  background: transparent;
  color: var(--color-text-secondary, #6B6B6B);
  font-size: 13px;
  font-weight: 600;
}
.ios-floating-tab[aria-current="page"],
.ios-floating-tab.is-active {
  background: var(--color-control-bg, #FFFFFF);
  color: var(--color-text-primary, #131315);
}"#;

const WEB_EDITORIAL_CSS: &str = r#".editorial-hero {
  min-height: 54vh;
  padding: clamp(48px, 8vw, 96px) clamp(24px, 5vw, 64px);
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 16px;
}
.editorial-eyebrow {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--color-text-muted, #66666C);
}
.editorial-display {
  margin: 0;
  font-size: clamp(36px, 5vw, 64px);
  font-weight: 600;
  letter-spacing: var(--tracking-display, -0.032em);
  line-height: var(--leading-display, 1.1);
  text-wrap: balance;
  color: var(--color-text-primary, #131315);
}
.editorial-lead {
  margin: 0;
  max-width: 52ch;
  font-size: 17px;
  line-height: 1.5;
  color: var(--color-text-secondary, #6B6B6B);
}
.editorial-surface {
  background: var(--color-surface-1, #F9F9F9);
  border-radius: var(--radius-card, 24px);
  padding: clamp(20px, 3vw, 32px);
}
.editorial-hairline {
  border-top: 1px solid var(--color-border-subtle, #F2F2F2);
}
.editorial-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: clamp(20px, 3vw, 40px);
  align-items: start;
}
.editorial-cta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 44px;
  padding: 0 20px;
  border: 0;
  border-radius: var(--radius-pill, 9999px);
  background: var(--color-action-primary-bg, #131315);
  color: var(--color-action-primary-text, #FFFFFF);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  transition: transform var(--dur-press, 90ms) var(--ease-spring-snappy, ease-out), opacity var(--dur-fast, 180ms) ease;
}
.editorial-cta:hover {
  opacity: 0.9;
}
.editorial-cta:active {
  transform: scale(0.96);
}"#;

pub const MOTION_CRAFT_KIT_ID: &str = "motion-craft";

const BUILTIN_KITS: &[BuiltinKit] = &[
    BuiltinKit {
        id: "ios-27-glass",
        name: "iOS 27 Liquid Glass",
        platform: "ios",
        version: "1.1.0",
        description: "Lean Liquid Glass preview bars, specular pills, grouped lists, sheets, and safe-area helpers.",
        component_count: 8,
        css: IOS_27_GLASS_CSS,
    },
    BuiltinKit {
        id: MOTION_CRAFT_KIT_ID,
        name: "Motion Craft",
        platform: "all",
        version: "1.0.0",
        description: "Tactile press feedback, optical blur swaps, GPU stagger, ambient float, tabular numerals, and floating sheet shell.",
        component_count: 7,
        css: MOTION_CRAFT_CSS,
    },
    BuiltinKit {
        id: "ios-consumer",
        name: "iOS Consumer",
        platform: "ios",
        version: "1.0.0",
        description: "Consumer mobile layout patterns: focal hero stage, odometer numerals, tonal pills, hairline inset groups, and 3-tab capsule.",
        component_count: 6,
        css: IOS_CONSUMER_CSS,
    },
    BuiltinKit {
        id: "web-editorial",
        name: "Web Editorial",
        platform: "web",
        version: "1.0.0",
        description: "Full-bleed hero framing, tight display typography, hairline card layering, and asymmetric grids.",
        component_count: 7,
        css: WEB_EDITORIAL_CSS,
    },
];

pub fn starter_system_css() -> String {
    format!(
        "/* Shared component styles */\n\n{}\n{}\n{}\n",
        kit_marker_start(MOTION_CRAFT_KIT_ID),
        MOTION_CRAFT_CSS,
        kit_marker_end(MOTION_CRAFT_KIT_ID),
    )
}

fn kit_marker_start(kit_id: &str) -> String {
    format!("/* Lane kit: {kit_id} */")
}

fn kit_marker_end(kit_id: &str) -> String {
    format!("/* End Lane kit: {kit_id} */")
}

pub fn installed_kit_ids(proj_dir: &Path) -> Vec<String> {
    let sys_css = proj_dir.join("_system").join("system.css");
    let Ok(raw) = fs::read_to_string(&sys_css) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("/* Lane kit: ") {
            if let Some(id) = rest.strip_suffix(" */") {
                let id_str = id.trim().to_string();
                if !id_str.is_empty() && !found.contains(&id_str) {
                    found.push(id_str);
                }
            }
        }
    }
    found
}

pub fn list_kits_for_dir(proj_dir: &Path) -> Vec<DesignKitSummary> {
    let installed = installed_kit_ids(proj_dir);
    BUILTIN_KITS
        .iter()
        .map(|kit| DesignKitSummary {
            id: kit.id.to_string(),
            name: kit.name.to_string(),
            platform: kit.platform.to_string(),
            version: kit.version.to_string(),
            description: kit.description.to_string(),
            component_count: kit.component_count,
            installed: installed.iter().any(|k| k == kit.id),
        })
        .collect()
}

pub fn install_kit_in_dir(proj_dir: &Path, kit_id: &str) -> Result<KitInstallResult, String> {
    let kit = BUILTIN_KITS
        .iter()
        .find(|k| k.id == kit_id)
        .ok_or_else(|| format!("Unknown UI kit `{kit_id}`"))?;

    let sys_dir = proj_dir.join("_system");
    fs::create_dir_all(&sys_dir).map_err(|e| format!("Failed creating _system: {e}"))?;
    let sys_css_path = sys_dir.join("system.css");
    let existing = fs::read_to_string(&sys_css_path).unwrap_or_default();

    let start_marker = kit_marker_start(kit.id);
    let end_marker = kit_marker_end(kit.id);
    let managed = format!("{start_marker}\n{}\n{end_marker}", kit.css);

    let (next_css, updated) = if let (Some(start), Some(end)) =
        (existing.find(&start_marker), existing.find(&end_marker))
    {
        let after = end + end_marker.len();
        (format!("{}{managed}{}", &existing[..start], &existing[after..]), true)
    } else if existing.trim().is_empty() {
        (format!("{managed}\n"), false)
    } else {
        (format!("{}\n\n{managed}\n", existing.trim_end()), false)
    };

    crate::atomic_write_file(&sys_css_path, &next_css, "system.css")?;

    Ok(KitInstallResult {
        kit_id: kit.id.to_string(),
        system_css_path: sys_css_path.to_string_lossy().into_owned(),
        updated,
        message: if updated {
            format!("Refreshed {} in _system/system.css", kit.name)
        } else {
            format!("Installed {} into _system/system.css", kit.name)
        },
    })
}

pub fn read_system_board_status(proj_dir: &Path, slug: &str) -> SystemBoardStatus {
    let has_tokens_css = proj_dir.join("_system").join("tokens.css").is_file();
    let has_system_css = proj_dir.join("_system").join("system.css").is_file();
    let has_guidelines = crate::schema::read_design_md(proj_dir).is_ok_and(|brief| brief.is_some());
    let installed_kits = installed_kit_ids(proj_dir);

    let kit_count = installed_kits.len();
    let kit_word = if kit_count == 1 { "kit" } else { "kits" };
    let summary = format!("Shared system active · {kit_count} {kit_word} installed");

    SystemBoardStatus {
        slug: slug.to_string(),
        has_system_css,
        has_tokens_css,
        has_guidelines,
        installed_kits,
        summary,
    }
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
        let dir = std::env::temp_dir().join(format!("lane-kits-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn install_kit_is_idempotent_and_preserves_custom_css() {
        let dir = temp_dir("idempotent");
        let sys_dir = dir.join("_system");
        fs::create_dir_all(&sys_dir).unwrap();
        fs::write(sys_dir.join("system.css"), ".custom-rule { gap: 8px; }\n").unwrap();

        let first = install_kit_in_dir(&dir, "ios-27-glass").unwrap();
        assert!(!first.updated);
        let second = install_kit_in_dir(&dir, "ios-27-glass").unwrap();
        assert!(second.updated);

        let css = fs::read_to_string(sys_dir.join("system.css")).unwrap();
        assert!(css.contains(".custom-rule { gap: 8px; }"));
        assert_eq!(css.matches("/* Lane kit: ios-27-glass */").count(), 1);

        let kits = list_kits_for_dir(&dir);
        assert!(kits.iter().any(|k| k.id == "ios-27-glass" && k.installed));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn kit_install_preserves_unrelated_file_at_legacy_temp_path() {
        let project = tempfile::tempdir().unwrap();
        let system = project.path().join("_system");
        fs::create_dir(&system).unwrap();
        let unrelated = system.join("system.css.tmp");
        fs::write(&unrelated, "another writer's CSS").unwrap();

        install_kit_in_dir(project.path(), "ios-27-glass").unwrap();

        assert_eq!(fs::read_to_string(unrelated).unwrap(), "another writer's CSS");
        assert_eq!(installed_kit_ids(project.path()), ["ios-27-glass"]);
    }

    #[test]
    fn system_board_status_reflects_installed_kits_without_modifying_manifest() {
        let dir = temp_dir("status");
        let manifest_path = dir.join("manifest.json");
        let sentinel = "{\"name\":\"Demo\",\"frames\":[{\"status\":\"draft\"}]}\n";
        fs::write(&manifest_path, sentinel).unwrap();

        let _ = install_kit_in_dir(&dir, "ios-27-glass").unwrap();
        let status = read_system_board_status(&dir, "demo");
        assert!(status.has_system_css);
        assert_eq!(status.installed_kits, vec!["ios-27-glass".to_string()]);
        assert_eq!(status.summary, "Shared system active · 1 kit installed");

        let manifest_after = fs::read_to_string(&manifest_path).unwrap();
        assert_eq!(manifest_after, sentinel);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn exposes_four_lean_composable_kits_and_seeds_motion_craft() {
        let dir = temp_dir("craft-kits");
        let kits = list_kits_for_dir(&dir);
        let summary: Vec<(&str, &str)> = kits
            .iter()
            .map(|k| (k.id.as_str(), k.platform.as_str()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("ios-27-glass", "ios"),
                ("motion-craft", "all"),
                ("ios-consumer", "ios"),
                ("web-editorial", "web"),
            ]
        );
        for kit in BUILTIN_KITS {
            let line_count = kit.css.lines().count();
            assert!(
                (45..=110).contains(&line_count),
                "kit `{}` should stay lean (45..=110 lines), got {line_count}",
                kit.id
            );
        }
        assert!(IOS_27_GLASS_CSS.contains("inset 0 1px 0 rgba(255, 255, 255, 0.22)"));
        assert!(MOTION_CRAFT_CSS.contains("@keyframes lane-blur-in"));
        assert!(MOTION_CRAFT_CSS.contains("@keyframes lane-blur-out"));
        assert!(MOTION_CRAFT_CSS.contains("@media (prefers-reduced-motion: reduce)"));
        assert!(IOS_CONSUMER_CSS.contains(".ios-floating-tabs"));
        assert!(WEB_EDITORIAL_CSS.contains("var(--tracking-display"));

        // Starter CSS seeds motion-craft and refreshes idempotently.
        let sys_dir = dir.join("_system");
        fs::create_dir_all(&sys_dir).unwrap();
        fs::write(sys_dir.join("system.css"), starter_system_css()).unwrap();
        assert_eq!(installed_kit_ids(&dir), vec!["motion-craft".to_string()]);
        let refresh = install_kit_in_dir(&dir, "motion-craft").unwrap();
        assert!(refresh.updated);
        let ios = install_kit_in_dir(&dir, "ios-consumer").unwrap();
        assert!(!ios.updated);
        assert_eq!(
            installed_kit_ids(&dir),
            vec!["motion-craft".to_string(), "ios-consumer".to_string()]
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
