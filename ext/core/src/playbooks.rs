//! Craft checks for the design task at hand.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DesignPlaybookMode {
    Clone,
    Edit,
    Explore,
    Polish,
    Reskin,
    States,
}

pub fn detect_mode(
    prompt: &str,
    has_selected_elements: bool,
    has_reference_image: bool,
) -> DesignPlaybookMode {
    use DesignPlaybookMode::*;

    let words = prompt
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let normalized = format!(" {words} ");
    let asks_for = |phrases: &[&str]| {
        phrases
            .iter()
            .any(|phrase| normalized.contains(&format!(" {phrase} ")))
    };
    let clone = asks_for(&[
        "clone",
        "reconstruct",
        "replicate",
        "recreate",
        "match ref",
        "match the ref",
        "match this ref",
        "match reference",
        "match the reference",
        "match this reference",
        "match the screenshot",
    ]);
    let full_screen = asks_for(&[
        "full screen",
        "fullscreen",
        "whole screen",
        "entire screen",
        "full page",
        "whole page",
        "entire page",
        "whole reference",
        "entire reference",
        "clone this screen",
        "clone the screen",
        "reconstruct this screen",
        "reconstruct the screen",
        "recreate this screen",
        "recreate the screen",
        "replicate this screen",
        "replicate the screen",
    ]);
    let reskin = asks_for(&[
        "dark mode",
        "light mode",
        "retheme",
        "reskin",
        "palette swap",
        "swap the palette",
        "change the palette",
    ]);
    let states = asks_for(&[
        "empty state",
        "empty states",
        "loading state",
        "loading states",
        "error state",
        "error states",
        "interactive state",
        "interactive states",
        "hover state",
        "focus state",
        "pressed state",
        "disabled state",
        "skeleton state",
    ]);

    if has_selected_elements && !(clone && full_screen) {
        return if reskin {
            Reskin
        } else if states {
            States
        } else {
            Edit
        };
    }

    if has_reference_image || clone {
        Clone
    } else if reskin {
        Reskin
    } else if states {
        States
    } else if asks_for(&["polish", "tighten", "critique", "fix spacing", "anti slop"]) {
        Polish
    } else if asks_for(&[
        "explore",
        "variation",
        "variations",
        "redesign",
        "new screen",
        "create",
        "landing page",
        "from scratch",
        "hero",
    ]) {
        Explore
    } else {
        Edit
    }
}

pub fn playbook_for_mode(mode: DesignPlaybookMode) -> &'static str {
    match mode {
        DesignPlaybookMode::Clone => {
            "### Clone\n- Match reference geometry, hierarchy, and copy in one pass; batch missing crops with crop_reference_asset (cutout/trim for isolated subjects) and extract_reference_palette before apply_changes.\n- After rendering, visually compare the rendered pixels side-by-side against the reference and close any remaining proportion, typography, or contrast gaps."
        }
        DesignPlaybookMode::Edit => {
            "### Edit\n- Scope edits to the named or selected region and preserve surrounding layout, copy, and shared tokens."
        }
        DesignPlaybookMode::Explore => {
            "### Explore\n- Lock ONE cohesive art direction in design.md before writing HTML (max 2 reference anchors: 1 layout/atmosphere anchor + 1 typography/motion voice; read taste packs or kept-vs-passed boundaries from connected reference MCP plugins when available — never blend 5+ conflicting references).\n- For tall landing or marketing pages (height > 1400px), build the above-the-fold hero (1440x900) and its 1 signature interactive centerpiece FIRST, visually critique and tighten it, then compose 3-4 asymmetric acts (<45 KB clean HTML/CSS/JS total, no generic FAQ/3-col filler unless requested).\n- Real visual material only: use real product captures, bespoke art-directed media, shaders/canvas, or live interactive demos — NEVER empty \"0 frames\" app chrome, duplicated screenshots across comparison slots, gray wireframe skeletons, or fake div-drawn miniature UI widgets.\n- Run a 2-3 pass Art Director visual critique loop across Light and Dark parity (or locked polarity) against your reference anchor on 5 axes: (1) above-the-fold drama and populated focal subject, (2) singular studio cohesion, (3) real vs. fake visuals, (4) typographic scale/rhythm and restrained copy, (5) pixel defects (dark-mode contrast inversions, clipped code, broken outlines, overflow)."
        }
        DesignPlaybookMode::Polish => {
            "### Polish\n- Inspect rendered screenshots (Light and Dark parity) BEFORE editing to diagnose concrete visual defects: empty/weak hero, generic SaaS template cadence, fake mini-UI boxes, dark-mode contrast inversions, clipped code/overflow, or accumulated dead CSS.\n- Fix hierarchy, concentric radii, real media framing, tinted neutrals, borderless light fills, and tactile motion in targeted passes, then visually re-verify against the locked reference while preserving approved copy."
        }
        DesignPlaybookMode::Reskin => {
            "### Reskin\n- Express theme updates via tokensPatch on _system/tokens.json (Light and Dark parity) while preserving layout and copy."
        }
        DesignPlaybookMode::States => {
            "### States\n- Keep layout regions stable across states, reserve space to prevent shifts, and pair color with text or icon cues."
        }
    }
}

#[cfg(test)]
pub fn turn_playbook_section(
    prompt: &str,
    has_selected_elements: bool,
    has_reference_image: bool,
) -> String {
    let mode = detect_mode(prompt, has_selected_elements, has_reference_image);
    format!("## Design playbook\n\n{}\n", playbook_for_mode(mode))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_each_mode_from_design_intent() {
        use DesignPlaybookMode::*;
        for (prompt, reference, expected) in [
            ("Match the reference", false, Clone),
            ("Use this image", true, Clone),
            ("Update the headline", false, Edit),
            ("Create three variations", false, Explore),
            ("Please fix spacing.", false, Polish),
            ("Apply dark-mode styling", false, Reskin),
            ("Add empty, loading, and error states", false, States),
        ] {
            assert_eq!(detect_mode(prompt, false, reference), expected, "{prompt}");
        }
    }

    #[test]
    fn picked_elements_take_priority_except_for_explicit_modes() {
        use DesignPlaybookMode::*;
        for (prompt, reference, expected) in [
            ("Polish the card", false, Edit),
            ("Clone the reference", true, Edit),
            ("Create a variation", false, Edit),
            ("Reconstruct the full screen", true, Clone),
            ("Reskin this", true, Reskin),
            ("Add an error state", true, States),
        ] {
            assert_eq!(detect_mode(prompt, true, reference), expected, "{prompt}");
        }
    }

    #[test]
    fn formats_only_the_detected_playbook() {
        let section = turn_playbook_section("Polish the spacing", false, false);
        assert!(section.starts_with("## Design playbook\n\n### Polish\n"));
        assert!(!section.contains("### Explore"));
    }
}
