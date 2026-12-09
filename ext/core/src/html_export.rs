use crate::checkpoints::{safe_path, TOKENS_CSS};
use crate::frame_server::{content_type_for, expand_design_components, load_frame_html_in_dir};
use crate::schema::DesignFrame;
use base64::{engine::general_purpose::STANDARD, Engine};
use html5ever::{local_name, namespace_url, ns, QualName};
use kuchiki::{traits::TendrilSink, NodeRef};
use nsh_core::prelude::*;
use percent_encoding::percent_decode_str;
use regex::{Captures, Regex};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const OFFLINE_POLICY: &str = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data:; script-src 'unsafe-inline' data:; font-src data:; media-src data: blob:; frame-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const PROTOTYPE_SIGNAL: &str = r#"
const escAttr = value => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
document.addEventListener("click", event => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const link = target.closest("[data-prototype-destination]");
  if (link) {
    event.preventDefault();
    const raw = link.dataset.prototypeDestination || "";
    const transition = link.dataset.prototypeTransition || (raw === "back" ? "pop" : "push");
    parent.postMessage({
      laneDestination: raw === "back" ? "back" : Number(raw),
      laneTransition: transition,
    }, "*");
    return;
  }
  const toggleEl = target.closest("[data-toggle-state]");
  if (toggleEl) {
    event.preventDefault();
    const val = (toggleEl.getAttribute("data-toggle-state") || "").trim();
    const bodyStates = (document.body?.dataset?.states || "").split(/[\s,]+/).filter(Boolean);
    if (val && bodyStates.includes(val)) {
      document.body.dataset.state = val;
    } else {
      const next = toggleEl.getAttribute("data-active") !== "true";
      toggleEl.setAttribute("data-active", String(next));
      toggleEl.setAttribute(toggleEl.getAttribute("role") === "switch" ? "aria-checked" : "aria-pressed", String(next));
      toggleEl.classList.toggle("is-active", next);
      if (val && val !== "true" && val !== "1") toggleEl.classList.toggle(val, next);
    }
    return;
  }
  const tabEl = target.closest("[data-tab-target]");
  if (tabEl) {
    event.preventDefault();
    const destId = (tabEl.getAttribute("data-tab-target") || "").trim();
    const group = (tabEl.getAttribute("data-tab-group") || tabEl.closest("[data-tab-group]")?.getAttribute("data-tab-group") || "").trim();
    const tabs = group
      ? document.querySelectorAll(`[data-tab-target][data-tab-group="${escAttr(group)}"],[data-tab-group="${escAttr(group)}"] [data-tab-target]`)
      : (tabEl.parentElement ? tabEl.parentElement.querySelectorAll("[data-tab-target]") : [tabEl]);
    const targets = new Set();
    tabs.forEach(t => {
      const on = t === tabEl;
      const tid = (t.getAttribute("data-tab-target") || "").trim();
      if (tid) targets.add(tid);
      t.setAttribute("aria-selected", String(on));
      t.setAttribute("data-active", String(on));
      t.classList.toggle("is-active", on);
      t.classList.toggle("active", on);
    });
    const panels = group
      ? document.querySelectorAll(`[data-tab-panel][data-tab-group="${escAttr(group)}"],[data-tab-group="${escAttr(group)}"] [data-tab-panel]`)
      : document.querySelectorAll("[data-tab-panel]");
    let matched = false;
    panels.forEach(p => {
      const pid = (p.getAttribute("data-tab-panel") || p.id || "").trim();
      if (!group && !targets.has(pid)) return;
      const show = pid === destId;
      p.hidden = !show;
      p.setAttribute("data-active", String(show));
      if (show) matched = true;
    });
    if (!matched && destId) {
      targets.forEach(tid => {
        const panel = document.getElementById(tid);
        if (panel) panel.hidden = tid !== destId;
      });
    }
    return;
  }
  const openEl = target.closest("[data-sheet-open]");
  if (openEl) {
    event.preventDefault();
    const sid = (openEl.getAttribute("data-sheet-open") || "").trim();
    const sheet = (sid && (document.querySelector(`[data-sheet="${escAttr(sid)}"]`) || document.getElementById(sid))) || document.querySelector("[data-sheet]");
    if (sheet instanceof HTMLElement) {
      sheet.hidden = false;
      sheet.setAttribute("data-open", "true");
      sheet.setAttribute("aria-hidden", "false");
      sheet.classList.add("is-open");
    }
    return;
  }
  const closeEl = target.closest("[data-sheet-close]");
  if (closeEl) {
    event.preventDefault();
    const sid = (closeEl.getAttribute("data-sheet-close") || "").trim();
    const sheet = (sid && (document.querySelector(`[data-sheet="${escAttr(sid)}"]`) || document.getElementById(sid))) || closeEl.closest("[data-sheet]") || document.querySelector('[data-sheet][data-open="true"]');
    if (sheet instanceof HTMLElement) {
      sheet.setAttribute("data-open", "false");
      sheet.setAttribute("aria-hidden", "true");
      sheet.classList.remove("is-open");
      sheet.hidden = true;
    }
  }
}, true);
window.addEventListener("message", event => {
  if (event.source !== parent || !event.data || typeof event.data.laneTheme !== "string") return;
  const theme = event.data.laneTheme === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.classList.toggle("dark", theme === "dark");
  if (document.body) {
    document.body.setAttribute("data-theme", theme);
    document.body.classList.toggle("dark", theme === "dark");
  }
});
"#;
const PROTOTYPE_NAVIGATION: &str = r#"
const stage = document.querySelector(".lane-stage");
const scrim = document.querySelector(".lane-scrim");
const frames = Array.from(document.querySelectorAll("iframe"));
const reviewBar = document.querySelector(".lane-review-bar");
const reviewSelect = document.querySelector("[data-review-select]");
const themeBtn = document.querySelector("[data-review-theme]");
const toggleBtn = document.querySelector("[data-review-toggle]");
const historyStack = [];
const EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
let active = -1;
let startIndex = 0;
let transitionTimer = 0;
let reviewTheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

function syncFrameTheme(frame) {
  try {
    const doc = frame.contentDocument;
    if (doc) {
      doc.documentElement.setAttribute("data-theme", reviewTheme);
      doc.documentElement.classList.toggle("dark", reviewTheme === "dark");
      if (doc.body) {
        doc.body.setAttribute("data-theme", reviewTheme);
        doc.body.classList.toggle("dark", reviewTheme === "dark");
      }
    }
  } catch {}
  if (frame.contentWindow) frame.contentWindow.postMessage({ laneTheme: reviewTheme }, "*");
}

function applyTheme(next) {
  reviewTheme = next === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", reviewTheme);
  document.documentElement.style.colorScheme = reviewTheme;
  if (themeBtn) themeBtn.textContent = reviewTheme === "dark" ? "Light" : "Dark";
  frames.forEach(syncFrameTheme);
}

function toggleReviewBar() {
  if (!reviewBar) return;
  const collapsed = reviewBar.classList.toggle("is-collapsed");
  if (toggleBtn) {
    toggleBtn.textContent = collapsed ? "Review" : "Hide";
    toggleBtn.setAttribute("aria-expanded", String(!collapsed));
  }
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function clearFrameStyles(frame) {
  frame.style.transition = "";
  frame.style.transform = "";
  frame.style.opacity = "";
  frame.style.zIndex = "";
  frame.style.pointerEvents = "";
}

function fit() {
  const frame = frames[active];
  if (!frame || !stage) return;
  const w = Number(frame.width) || 393;
  const h = Number(frame.height) || 852;
  stage.style.width = w + "px";
  stage.style.height = h + "px";
  stage.style.transform = "scale(" + Math.min(1, innerWidth / w, innerHeight / h) + ")";
}

function settle(index) {
  if (transitionTimer) {
    clearTimeout(transitionTimer);
    transitionTimer = 0;
  }
  active = index;
  frames.forEach((frame, i) => {
    clearFrameStyles(frame);
    frame.hidden = i !== active;
    if (i === active) frame.style.zIndex = "1";
  });
  if (scrim) {
    scrim.style.transition = "";
    scrim.style.opacity = "0";
  }
  if (reviewSelect && active >= 0) reviewSelect.value = String(active);
  fit();
}

function show(index, transition, fromHistory) {
  if (index === "back") {
    if (historyStack.length === 0) return;
    const previous = historyStack.pop();
    show(previous, transition || "pop", true);
    return;
  }
  if (!Number.isInteger(index) || !frames[index]) return;
  if (active === index) {
    settle(index);
    return;
  }
  const prevIndex = active;
  if (prevIndex >= 0 && !fromHistory) {
    historyStack.push(prevIndex);
    if (historyStack.length > 32) historyStack.shift();
  }
  if (prevIndex < 0 || !transition || prefersReducedMotion()) {
    settle(index);
    return;
  }

  if (transitionTimer) {
    clearTimeout(transitionTimer);
    transitionTimer = 0;
  }
  const kind = ["push", "pop", "sheet", "fade", "zoom"].includes(transition) ? transition : "push";
  const prev = frames[prevIndex];
  const next = frames[index];
  const duration = kind === "fade" ? 260 : 360;
  active = index;
  if (reviewSelect) reviewSelect.value = String(index);
  fit();

  frames.forEach((frame, i) => {
    clearFrameStyles(frame);
    frame.hidden = i !== prevIndex && i !== index;
  });
  prev.style.pointerEvents = "none";
  next.style.pointerEvents = "none";

  if (scrim) {
    scrim.style.transition = "";
    scrim.style.opacity = kind === "pop" ? "1" : "0";
  }

  if (kind === "push") {
    prev.style.zIndex = "1";
    next.style.zIndex = "3";
    prev.style.transform = "translate3d(0,0,0) scale(1)";
    next.style.transform = "translate3d(100%,0,0)";
  } else if (kind === "pop") {
    next.style.zIndex = "1";
    prev.style.zIndex = "3";
    next.style.transform = "translate3d(-24%,0,0) scale(0.95)";
    prev.style.transform = "translate3d(0,0,0)";
  } else if (kind === "sheet") {
    prev.style.zIndex = "1";
    next.style.zIndex = "3";
    prev.style.transform = "scale(1)";
    next.style.transform = "translate3d(0,100%,0)";
  } else if (kind === "zoom") {
    prev.style.zIndex = "1";
    next.style.zIndex = "3";
    prev.style.transform = "scale(1)";
    next.style.transform = "translate3d(0,18px,0) scale(0.92)";
    next.style.opacity = "0";
  } else {
    prev.style.zIndex = "1";
    next.style.zIndex = "3";
    next.style.opacity = "0";
  }

  void next.offsetWidth;

  const trans = `transform ${duration}ms ${EASING}, opacity ${duration}ms ${EASING}`;
  prev.style.transition = trans;
  next.style.transition = trans;
  if (scrim) scrim.style.transition = `opacity ${duration}ms ${EASING}`;

  if (kind === "push") {
    prev.style.transform = "translate3d(-24%,0,0) scale(0.95)";
    next.style.transform = "translate3d(0,0,0)";
    if (scrim) scrim.style.opacity = "1";
  } else if (kind === "pop") {
    prev.style.transform = "translate3d(100%,0,0)";
    next.style.transform = "translate3d(0,0,0) scale(1)";
    if (scrim) scrim.style.opacity = "0";
  } else if (kind === "sheet") {
    prev.style.transform = "scale(0.94)";
    next.style.transform = "translate3d(0,0,0)";
    if (scrim) scrim.style.opacity = "1";
  } else if (kind === "zoom") {
    prev.style.transform = "scale(1.04)";
    next.style.transform = "translate3d(0,0,0) scale(1)";
    next.style.opacity = "1";
    if (scrim) scrim.style.opacity = "0.7";
  } else {
    next.style.opacity = "1";
  }

  transitionTimer = setTimeout(() => {
    transitionTimer = 0;
    settle(index);
  }, duration + 30);
}

addEventListener("message", event => {
  if (event.source === frames[active].contentWindow) show(event.data?.laneDestination, event.data?.laneTransition);
});
addEventListener("resize", fit);
frames.forEach(frame => frame.addEventListener("load", () => syncFrameTheme(frame)));
document.querySelector("[data-review-prev]")?.addEventListener("click", () => {
  if (frames.length > 1) show((active - 1 + frames.length) % frames.length, "pop");
});
document.querySelector("[data-review-next]")?.addEventListener("click", () => {
  if (frames.length > 1) show((active + 1) % frames.length, "push");
});
reviewSelect?.addEventListener("change", () => show(Number(reviewSelect.value), "fade"));
themeBtn?.addEventListener("click", () => applyTheme(reviewTheme === "dark" ? "light" : "dark"));
document.querySelector("[data-review-reset]")?.addEventListener("click", () => {
  historyStack.length = 0;
  show(startIndex, "fade", true);
});
toggleBtn?.addEventListener("click", toggleReviewBar);
addEventListener("keydown", event => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const tag = event.target instanceof Element ? event.target.tagName : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (event.key.toLowerCase() === "r") toggleReviewBar();
});
"#;

fn normalize_transition(raw: Option<&str>, fallback: &'static str) -> &'static str {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("push") => "push",
        Some("pop") => "pop",
        Some("sheet") => "sheet",
        Some("fade") => "fade",
        Some("zoom") => "zoom",
        _ => fallback,
    }
}

#[derive(Debug, Clone, JsObject)]
pub struct HtmlExportResult {
    pub path: String,
    pub warnings: Vec<String>,
}

pub struct ExportDocument {
    pub html: String,
    pub warnings: Vec<String>,
}

struct PrototypeFlow<'a> {
    canvas: &'a [DesignFrame],
    exported: &'a [DesignFrame],
    current: &'a DesignFrame,
}

struct ExportBuilder<'a> {
    dir: &'a Path,
    warnings: BTreeSet<String>,
}

fn element(name: html5ever::LocalName, text: &str) -> NodeRef {
    let node = NodeRef::new_element(QualName::new(None, ns!(html), name), []);
    if !text.is_empty() {
        node.append(NodeRef::new_text(text));
    }
    node
}

fn insert_style(target: &NodeRef, css: &str, key: Option<&str>, media: Option<&str>) -> NodeRef {
    // The HTML parser treats closing style tags as markup even inside CSS strings.
    static CLOSE_STYLE: OnceLock<Regex> = OnceLock::new();
    let css = CLOSE_STYLE
        .get_or_init(|| Regex::new("(?i)</style").expect("valid CSS tag pattern"))
        .replace_all(css, r"\3c /style");
    let style = element(local_name!("style"), &css);
    if let Some(el) = style.as_element() {
        let mut attrs = el.attributes.borrow_mut();
        if let Some(key) = key {
            attrs.insert("data-lane-inlined", key.into());
        }
        if let Some(media) = media {
            attrs.insert("media", media.into());
        }
    }
    target.insert_before(style.clone());
    style
}

fn embedded(url: &str) -> bool {
    url.split_once(':')
        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("data"))
}

impl<'a> ExportBuilder<'a> {
    fn local_asset(&mut self, from: &Path, url: &str) -> Option<(PathBuf, String)> {
        let url = url.trim();
        let (path, fragment) = url.split_once('#').unwrap_or((url, ""));
        let path = path.split('?').next().unwrap_or_default();
        let decoded = percent_decode_str(path).decode_utf8().ok();
        let candidate = decoded.as_deref().and_then(|path| {
            if path.is_empty() || path.starts_with("//") || path.contains([':', '\\']) {
                return None;
            }
            let mut relative = if path.starts_with('/') {
                PathBuf::new()
            } else {
                from.parent()?.to_owned()
            };
            for part in path.trim_start_matches('/').split('/') {
                match part {
                    "" | "." => {}
                    ".." => {
                        if !relative.pop() {
                            return None;
                        }
                    }
                    part => relative.push(part),
                }
            }
            let file = safe_path(self.dir, &relative).ok()?;
            file.is_file().then_some(relative)
        });
        match candidate {
            Some(path) => Some((
                path,
                if fragment.is_empty() {
                    String::new()
                } else {
                    format!("#{fragment}")
                },
            )),
            None => {
                self.warnings.insert(format!(
                    "Could not embed URL `{url}` referenced by {}",
                    from.display()
                ));
                None
            }
        }
    }

    fn embed_url(&mut self, from: &Path, url: &str) -> Option<String> {
        let url = url.trim();
        if url.starts_with('#') || embedded(url) {
            return Some(url.into());
        }
        if url.is_empty() {
            return None;
        }
        let (path, fragment) = self.local_asset(from, url)?;
        let bytes = match fs::read(self.dir.join(&path)) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.warnings
                    .insert(format!("Read {}: {error}", path.display()));
                return None;
            }
        };
        Some(format!(
            "data:{};base64,{}{fragment}",
            content_type_for(&path)
                .split(';')
                .next()
                .unwrap_or_default(),
            STANDARD.encode(bytes)
        ))
    }

    fn rewrite_css(&mut self, path: &Path, css: &str, imports: &mut Vec<PathBuf>) -> String {
        static TOKENS: OnceLock<Regex> = OnceLock::new();
        let re = TOKENS.get_or_init(|| Regex::new(r#"(?is)/\*.*?\*/|@import\s+(?:"([^"]*)"|'([^']*)'|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\))\s*([^;]*);|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'"#).expect("valid CSS URL pattern"));
        re.replace_all(css, |m: &Captures| {
            let first_match = |range: std::ops::RangeInclusive<usize>| {
                range
                    .filter_map(|index| m.get(index))
                    .next()
                    .map(|value| value.as_str().trim())
            };
            if let Some(url) = first_match(1..=5) {
                let Some((import, _)) = self.local_asset(path, url) else {
                    return String::new();
                };
                let options = m.get(6).map_or("", |part| part.as_str()).trim();
                if imports.len() >= 32 || imports.contains(&import) {
                    self.warnings.insert(format!(
                        "Cyclic or excessively deep CSS import: {}",
                        import.display()
                    ));
                    return String::new();
                }
                let imported = self.stylesheet(&import, imports);
                if imported.is_empty() {
                    return String::new();
                }
                // Keep the import at its original position and preserve its conditions.
                format!(
                    "@import url(\"data:text/css;base64,{}\") {options};",
                    STANDARD.encode(imported)
                )
            } else if let Some(url) = first_match(7..=9) {
                let url = self.embed_url(path, url).unwrap_or_default();
                format!(
                    "url(\"{}\")",
                    url.replace('\\', "\\\\").replace('"', "\\\"")
                )
            } else {
                m[0].to_string()
            }
        })
        .into_owned()
    }

    fn stylesheet(&mut self, path: &Path, imports: &mut Vec<PathBuf>) -> String {
        let disk = || fs::read_to_string(self.dir.join(path)).map_err(|error| error.to_string());
        let css = if path == Path::new(TOKENS_CSS)
            && (self.dir.join(crate::checkpoints::TOKENS_JSON).is_file()
                || !self.dir.join(path).is_file())
        {
            crate::studio::compiled_project_css(self.dir).or_else(|error| {
                self.warnings
                    .insert(format!("Compile {TOKENS_CSS}: {error}"));
                disk()
            })
        } else {
            disk()
        };
        match css {
            Ok(css) => {
                imports.push(path.to_owned());
                let css = self.rewrite_css(path, &css, imports);
                imports.pop();
                css
            }
            Err(error) => {
                self.warnings
                    .insert(format!("Read {}: {error}", path.display()));
                String::new()
            }
        }
    }

    fn rewrite_srcset(&mut self, path: &Path, mut set: &str) -> String {
        // URL tokens can contain commas, notably in already-embedded data URLs.
        let mut candidates = Vec::new();
        loop {
            set = set.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == ',');
            if set.is_empty() {
                break;
            }
            let end = set
                .find(|c: char| c.is_ascii_whitespace())
                .unwrap_or(set.len());
            let (raw_url, rest) = set.split_at(end);
            let (url, descriptor);
            if let Some(separated) = raw_url.strip_suffix(',') {
                url = separated;
                descriptor = "";
                set = rest;
            } else if let Some((head, tail)) = rest.split_once(',') {
                url = raw_url;
                descriptor = head.trim();
                set = tail;
            } else {
                url = raw_url;
                descriptor = rest.trim();
                set = "";
            }
            if let Some(url) = self.embed_url(path, url) {
                candidates.push(if descriptor.is_empty() {
                    url
                } else {
                    format!("{url} {descriptor}")
                });
            }
        }
        candidates.join(", ")
    }

    fn should_strip_node(name: &str, attrs: &kuchiki::Attributes) -> bool {
        attrs.contains("data-lane-bridge")
            || attrs.contains("data-lane-pick-ui")
            || name == "base"
            || (name == "meta"
                && attrs
                    .get("http-equiv")
                    .is_some_and(|v| v.eq_ignore_ascii_case("refresh")))
    }

    fn is_stylesheet_link(name: &str, attrs: &kuchiki::Attributes) -> bool {
        name == "link"
            && attrs.get("rel").is_some_and(|v| {
                v.split_ascii_whitespace()
                    .any(|r| r.eq_ignore_ascii_case("stylesheet"))
            })
    }

    fn inline_stylesheet_link(
        &mut self,
        node: &kuchiki::NodeDataRef<kuchiki::ElementData>,
        attrs: &kuchiki::Attributes,
        path: &Path,
        shared: &mut BTreeSet<&'static str>,
    ) -> bool {
        let Some(href) = attrs.get("href") else {
            node.as_node().detach();
            return true;
        };
        if embedded(href) {
            return true;
        }
        let css = self.local_asset(path, href).map(|(asset, _)| {
            let key = match asset.to_str() {
                Some(TOKENS_CSS) => Some("tokens"),
                Some("_system/system.css") => Some("system"),
                _ => None,
            };
            if let Some(key) = key {
                shared.insert(key);
            }
            (self.stylesheet(&asset, &mut Vec::new()), key)
        });
        if let Some((css, key)) = css {
            insert_style(node.as_node(), &css, key, attrs.get("media"));
        }
        node.as_node().detach();
        true
    }

    fn rewrite_prototype_goto(
        &mut self,
        attrs: &mut kuchiki::Attributes,
        rel: &str,
        flow: &PrototypeFlow<'_>,
    ) {
        let Some(goto) = attrs.get("data-goto").map(str::to_string) else {
            return;
        };
        let raw_transition = attrs.get("data-transition").map(str::to_string);
        if goto.trim().eq_ignore_ascii_case("back") {
            attrs.insert("data-prototype-destination", "back".into());
            let transition = normalize_transition(raw_transition.as_deref(), "pop");
            attrs.insert("data-prototype-transition", transition.into());
            return;
        }
        let index = flow_destination(flow.canvas, flow.current, &goto).and_then(|idx| {
            flow.exported
                .iter()
                .position(|frame| frame.id == flow.canvas[idx].id)
        });
        if let Some(index) = index {
            attrs.insert("data-prototype-destination", index.to_string());
            let default_transition = if goto.trim().eq_ignore_ascii_case("prev") {
                "pop"
            } else {
                "push"
            };
            let transition = normalize_transition(raw_transition.as_deref(), default_transition);
            attrs.insert("data-prototype-transition", transition.into());
        } else {
            self.warnings
                .insert(format!("Unresolved navigation `{goto}` in {rel}"));
        }
    }

    fn sanitize_anchor_attrs(&mut self, attrs: &mut kuchiki::Attributes, rel: &str) {
        attrs.remove("ping");
        if let Some(href) = attrs.get("href") {
            let omit = !href.trim().starts_with('#')
                && !embedded(href)
                && !href.trim().is_empty()
                && !attrs.contains("data-prototype-destination");
            if omit {
                self.warnings
                    .insert(format!("Offline export omitted link `{href}` in {rel}"));
                attrs.remove("href");
            }
        }
        if attrs.contains("data-prototype-destination") {
            attrs.insert("href", "#".into());
        }
    }

    fn rewrite_element_urls(
        &mut self,
        name: &str,
        attrs: &mut kuchiki::Attributes,
        path: &Path,
    ) {
        for (key, attr) in &mut attrs.map {
            let attr_name = key.local.as_ref();
            if attr_name == "srcset" || attr_name == "imagesrcset" {
                attr.value = self.rewrite_srcset(path, &attr.value);
            } else if matches!(attr_name, "src" | "poster" | "background")
                || (name == "object" && attr_name == "data")
                || (attr_name == "href" && !matches!(name, "a" | "area"))
            {
                attr.value = self.embed_url(path, &attr.value).unwrap_or_default();
            }
        }
        attrs.map.retain(|key, attr| {
            !matches!(
                key.local.as_ref(),
                "src" | "href" | "poster" | "background" | "srcset" | "imagesrcset"
            ) || !attr.value.is_empty()
        });
    }

    fn finalize_frame_document(
        &mut self,
        doc: &NodeRef,
        head: &kuchiki::NodeDataRef<kuchiki::ElementData>,
        shared: &BTreeSet<&'static str>,
        has_flow: bool,
    ) {
        if !has_flow {
            let meta = element(local_name!("meta"), "");
            if let Some(el) = meta.as_element() {
                let mut attrs = el.attributes.borrow_mut();
                attrs.insert("http-equiv", "Content-Security-Policy".into());
                attrs.insert("content", OFFLINE_POLICY.into());
            }
            head.as_node().prepend(meta);
        }
        // A stable insertion anchor keeps missing shared sheets before author overrides.
        let anchor = NodeRef::new_comment("shared styles insertion point");
        if let Some(first_style) = doc
            .select("head style")
            .ok()
            .and_then(|mut nodes| nodes.next())
        {
            first_style.as_node().insert_before(anchor.clone());
        } else {
            head.as_node().append(anchor.clone());
        }
        for (file, key) in [(TOKENS_CSS, "tokens"), ("_system/system.css", "system")] {
            if !shared.contains(key) && (key == "tokens" || self.dir.join(file).is_file()) {
                let css = self.stylesheet(Path::new(file), &mut Vec::new());
                insert_style(&anchor, &css, Some(key), None);
            }
        }
        anchor.detach();
        if has_flow {
            // A srcdoc document inherits the parent's offline CSP and has an opaque origin.
            if let Ok(body) = doc.select_first("body") {
                body.as_node()
                    .append(element(local_name!("script"), PROTOTYPE_SIGNAL));
            }
        }
    }

    fn build_frame(
        &mut self,
        rel: &str,
        flow: Option<PrototypeFlow<'_>>,
    ) -> Result<String, String> {
        let raw = load_frame_html_in_dir(self.dir, rel)?;
        let doc = kuchiki::parse_html().one(expand_design_components(self.dir, &raw));
        let path = Path::new(rel);
        let head = doc
            .select_first("head")
            .map_err(|_| "Exported HTML has no head")?;
        let mut shared = BTreeSet::new();

        for node in doc
            .select("*")
            .map_err(|_| "Could not traverse exported frame")?
            .collect::<Vec<_>>()
        {
            let name = node.name.local.as_ref();
            let mut attrs = node.attributes.borrow_mut();
            if Self::should_strip_node(name, &attrs) {
                node.as_node().detach();
                continue;
            }
            attrs.remove("data-component-expanded");
            if Self::is_stylesheet_link(name, &attrs)
                && self.inline_stylesheet_link(&node, &attrs, path, &mut shared)
            {
                continue;
            }
            if name == "style" {
                let css = self.rewrite_css(path, &node.text_contents(), &mut Vec::new());
                for child in node.as_node().children().collect::<Vec<_>>() {
                    child.detach();
                }
                let css = css.replace("</style", "\\3c /style");
                node.as_node().append(NodeRef::new_text(css));
            }
            if let Some(style) = attrs.get("style") {
                let rewritten = self.rewrite_css(path, style, &mut Vec::new());
                attrs.insert("style", rewritten);
            }
            if let Some(flow) = &flow {
                self.rewrite_prototype_goto(&mut attrs, rel, flow);
            }
            if matches!(name, "a" | "area") {
                self.sanitize_anchor_attrs(&mut attrs, rel);
            }
            self.rewrite_element_urls(name, &mut attrs, path);
        }

        self.finalize_frame_document(&doc, &head, &shared, flow.is_some());
        serialize(&doc)
    }
}

fn serialize(doc: &NodeRef) -> Result<String, String> {
    let mut bytes = Vec::new();
    doc.serialize(&mut bytes).map_err(|e| e.to_string())?;
    let html = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    Ok(
        if html.to_ascii_lowercase().starts_with("<!doctype html>") {
            html
        } else {
            format!("<!doctype html>\n{html}")
        },
    )
}

pub fn delete_element(dir: &Path, rel: &str, selector: &str) -> Result<String, String> {
    let raw = load_frame_html_in_dir(dir, rel)?;
    let expanded = expand_design_components(dir, &raw);
    let preview = kuchiki::parse_html().one(expanded);
    let selected = preview
        .select_first(selector)
        .map_err(|_| "The selected element is no longer in this frame")?;
    if matches!(selected.name.local.as_ref(), "html" | "head" | "body")
        || selected
            .attributes
            .borrow()
            .contains("data-lane-bridge")
    {
        return Err("Choose a content element to delete".into());
    }
    // Keep component directives in source when the same element can be found there.
    static SELF_CLOSING_INCLUDES: OnceLock<Regex> = OnceLock::new();
    let source_html = SELF_CLOSING_INCLUDES
        .get_or_init(|| Regex::new(r#"(?i)<include(\s+[^>]*?)/>"#).expect("valid include pattern"))
        .replace_all(&raw, "<include$1></include>");
    let source = kuchiki::parse_html().one(source_html.as_ref());
    if let Ok(original) = source.select_first(selector) {
        if original.as_node().to_string() == selected.as_node().to_string() {
            original.as_node().detach();
            return serialize(&source);
        }
    }
    selected.as_node().detach();
    serialize(&preview)
}

pub fn flow_destination(
    frames: &[DesignFrame],
    current: &DesignFrame,
    target: &str,
) -> Option<usize> {
    let target = target.trim();
    if matches!(target, "next" | "prev") {
        let flow = current.flow.as_deref().unwrap_or_default().trim();
        let mut sequence: Vec<_> = frames
            .iter()
            .enumerate()
            .filter(|(_, frame)| {
                !frame.hidden.unwrap_or(false)
                    && frame.page == current.page
                    && (flow.is_empty() || frame.flow.as_deref().unwrap_or_default().trim() == flow)
            })
            .collect();
        sequence.sort_by_key(|(_, frame)| {
            let order = if flow.is_empty() {
                0
            } else {
                frame.order.map(i64::from).unwrap_or(i64::MAX)
            };
            (order, frame.x, frame.y)
        });
        let index = sequence
            .iter()
            .position(|(_, frame)| frame.id == current.id)?;
        if sequence.len() < 2 {
            return None;
        }
        let step = if target == "next" {
            1
        } else {
            sequence.len() - 1
        };
        return Some(sequence[(index + step) % sequence.len()].0);
    }
    if target.is_empty() {
        return None;
    }
    let normalized = target.strip_prefix("./").unwrap_or(target);
    let normalized = normalized.strip_prefix("../").unwrap_or(normalized);
    frames.iter().position(|frame| {
        !frame.hidden.unwrap_or(false)
            && (frame.id == target
                || frame.file == target
                || frame.file == normalized
                || frame.file.ends_with(&format!("/{normalized}")))
    })
}

pub fn build_single(dir: &Path, rel: &str) -> Result<ExportDocument, String> {
    let mut builder = ExportBuilder {
        dir,
        warnings: BTreeSet::new(),
    };
    let html = builder.build_frame(rel, None)?;
    Ok(ExportDocument {
        html,
        warnings: builder.warnings.into_iter().collect(),
    })
}

pub fn build_prototype(
    dir: &Path,
    project: &crate::schema::DesignProject,
    frames: &[DesignFrame],
    start: &str,
) -> Result<ExportDocument, String> {
    let start = frames
        .iter()
        .position(|frame| frame.id == start)
        .ok_or("Unknown starting frame")?;
    let mut builder = ExportBuilder {
        dir,
        warnings: BTreeSet::new(),
    };
    let body = frames.iter().enumerate().map(|(index, frame)| {
        let html = builder.build_frame(&frame.file, Some(PrototypeFlow { canvas: &project.frames, exported: frames, current: frame }))?;
        Ok(format!("<iframe sandbox=\"allow-scripts\" title=\"{}\" width=\"{}\" height=\"{}\" srcdoc=\"{}\"{}></iframe>",
            crate::escape_html(&frame.title), frame.width, frame.height, crate::escape_html(&html),
            if index == start { "" } else { " hidden" }))
    }).collect::<Result<Vec<_>, String>>()?.join("\n");
    let options = frames
        .iter()
        .enumerate()
        .map(|(index, frame)| {
            format!(
                "<option value=\"{index}\"{}>{}</option>",
                if index == start { " selected" } else { "" },
                crate::escape_html(&frame.title)
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let title = crate::escape_html(&project.name);
    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="{OFFLINE_POLICY}">
<title>{title}</title>
<style>
html, body {{ margin: 0; width: 100%; height: 100%; overflow: hidden; color-scheme: light dark; display: flex; align-items: center; justify-content: center; background: Canvas; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }}
.lane-stage {{ position: relative; overflow: hidden; transform-origin: center center; }}
iframe {{ position: absolute; inset: 0; display: block; border: 0; width: 100%; height: 100%; transform-origin: center center; will-change: transform, opacity; }}
iframe[hidden] {{ display: none; }}
.lane-scrim {{ position: absolute; inset: 0; pointer-events: none; background: rgba(0, 0, 0, 0.28); opacity: 0; z-index: 2; will-change: opacity; }}
.lane-review-bar {{ position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 20; display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 999px; background: rgba(24, 24, 27, 0.84); color: #f4f4f5; border: 1px solid rgba(255, 255, 255, 0.14); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22); font-size: 12px; }}
.lane-review-controls {{ display: flex; align-items: center; gap: 6px; }}
.lane-review-bar.is-collapsed .lane-review-controls {{ display: none; }}
.lane-review-bar button, .lane-review-bar select {{ appearance: none; border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.08); color: inherit; font: inherit; line-height: 1; padding: 5px 9px; border-radius: 999px; cursor: pointer; }}
.lane-review-bar select {{ max-width: 180px; padding-right: 12px; }}
.lane-review-bar button:hover, .lane-review-bar select:hover {{ background: rgba(255, 255, 255, 0.16); }}
@media (prefers-reduced-motion: reduce) {{
  iframe, .lane-scrim {{ transition: none !important; animation: none !important; }}
}}
</style>
</head>
<body>
<div class="lane-stage">
{body}
<div class="lane-scrim" aria-hidden="true"></div>
</div>
<nav class="lane-review-bar" aria-label="Prototype review controls">
<div class="lane-review-controls">
<button type="button" data-review-prev aria-label="Previous frame">Prev</button>
<select data-review-select aria-label="Frame">{options}</select>
<button type="button" data-review-next aria-label="Next frame">Next</button>
<button type="button" data-review-theme aria-label="Toggle color theme">Dark</button>
<button type="button" data-review-reset aria-label="Reset prototype">Reset</button>
</div>
<button type="button" data-review-toggle aria-expanded="true" title="Toggle review bar (R)">Hide</button>
</nav>
<script>
{PROTOTYPE_NAVIGATION}
startIndex = {start};
applyTheme(reviewTheme);
show({start});
</script>
</body>
</html>
"#
    );
    Ok(ExportDocument {
        html,
        warnings: builder.warnings.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::DesignProject;

    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        for subdir in ["pages", "_system", "_components", "assets"] {
            fs::create_dir(path.join(subdir)).unwrap();
        }
        fs::write(path.join(TOKENS_CSS), ":root { --color-bg: #fff; }").unwrap();
        fs::write(
            path.join("_system/system.css"),
            "body { background-image: url('../assets/dot.svg'); }",
        )
        .unwrap();
        fs::write(
            path.join("assets/dot.svg"),
            "<svg xmlns='http://www.w3.org/2000/svg'/>",
        )
        .unwrap();
        fs::write(
            path.join("_components/intro.html"),
            "<h1 id='welcome'>Welcome</h1>",
        )
        .unwrap();
        fs::write(
            path.join("_components/next.html"),
            "<button data-goto='next'>Continue</button>",
        )
        .unwrap();
        fs::write(path.join("pages/intro.html"), r#"<!doctype html>
<html><head><title>Intro</title><link href='../_system/tokens.css' rel='stylesheet'>
<style>@import "../_system/system.css" screen;</style></head>
<body><include src="../_components/intro.html"/><div data-component="next"></div>
<img alt="dot" src="../assets/dot.svg" srcset="../assets/dot.svg 1x, ../assets/dot.svg 2x">
<img src="https://example.org/unavailable.png"><script data-lane-bridge>editorOnly()</script></body></html>"#).unwrap();
        fs::write(
            path.join("pages/details.html"),
            r#"<!doctype html><body><h1>Details</h1>
<a data-goto="../pages/intro.html" href="./intro.html">Back</a></body>"#,
        )
        .unwrap();
        dir
    }

    #[test]
    fn standalone_html_inlines_components_styles_and_local_assets() {
        let dir = fixture();
        let out = build_single(dir.path(), "pages/intro.html").unwrap();
        assert!(out.html.contains("<h1 id=\"welcome\">Welcome</h1>"));
        assert!(out
            .html
            .contains("<button data-goto=\"next\">Continue</button>"));
        assert!(out.html.contains("data-lane-inlined=\"tokens\""));
        assert!(out.html.contains("data-lane-inlined=\"system\""));
        assert!(out.html.contains("--color-bg: #fff"));
        assert!(out
            .html
            .contains("background-image: url(\"data:image/svg+xml;base64,"));
        assert!(out.html.contains("srcset=\"data:image/svg+xml;base64,"));
        assert!(!out.html.contains("data-lane-bridge"));
        assert!(!out.html.contains("https://example.org"));
        assert_eq!(out.warnings.len(), 1);
        assert!(out.warnings[0].contains("https://example.org/unavailable.png"));
    }

    #[test]
    fn prototype_resolves_canvas_navigation_inside_sandboxed_srcdoc_frames() {
        let dir = fixture();
        let project: DesignProject = serde_json::from_value(serde_json::json!({
            "name":"Offline flow",
            "frames":[
                {"id":"intro","title":"Intro","file":"pages/intro.html","x":0,"y":0,"width":393,"height":852,"flow":"checkout","order":1},
                {"id":"details","title":"Details","file":"pages/details.html","x":500,"y":0,"width":393,"height":852,"flow":"checkout","order":2}
            ]
        })).unwrap();
        let out = build_prototype(dir.path(), &project, &project.frames, "details").unwrap();
        let wrapper = kuchiki::parse_html().one(out.html.as_str());
        let frames = wrapper.select("iframe").unwrap().collect::<Vec<_>>();
        assert_eq!(frames.len(), 2);
        for (index, frame) in frames.iter().enumerate() {
            let attrs = frame.attributes.borrow();
            assert_eq!(attrs.get("sandbox"), Some("allow-scripts"));
            assert_eq!(attrs.contains("hidden"), index == 0);
            let srcdoc = attrs.get("srcdoc").unwrap();
            assert!(srcdoc.contains(&format!("data-prototype-destination=\"{}\"", 1 - index)));
            assert!(srcdoc.contains("parent.postMessage"));
            assert!(srcdoc.contains("data-lane-inlined=\"tokens\""));
            assert!(srcdoc.contains("data-lane-inlined=\"system\""));
            assert!(!srcdoc.contains("data-lane-bridge"));
        }
        assert!(out
            .html
            .contains("event.source === frames[active].contentWindow"));
        assert!(out.html.contains("show(1);"));
    }

    #[test]
    fn prototype_supports_data_transition_back_and_reduced_motion() {
        let dir = fixture();
        fs::write(
            dir.path().join("pages/intro.html"),
            r#"<!doctype html><body><h1>Intro</h1>
<button data-goto="details" data-transition="sheet">Open Sheet</button></body>"#,
        )
        .unwrap();
        fs::write(
            dir.path().join("pages/details.html"),
            r##"<!doctype html><body><h1>Details</h1>
<a data-goto="back" href="#">Back</a>
<button data-goto="intro" data-transition="zoom">Zoom Home</button></body>"##,
        )
        .unwrap();
        let project: DesignProject = serde_json::from_value(serde_json::json!({
            "name":"Motion Prototype",
            "frames":[
                {"id":"intro","title":"Intro","file":"pages/intro.html","x":0,"y":0,"width":393,"height":852,"flow":"main","order":1},
                {"id":"details","title":"Details","file":"pages/details.html","x":500,"y":0,"width":393,"height":852,"flow":"main","order":2}
            ]
        }))
        .unwrap();
        let out = build_prototype(dir.path(), &project, &project.frames, "intro").unwrap();
        assert!(
            out.warnings.is_empty(),
            "unexpected warnings: {:?}",
            out.warnings
        );
        let wrapper = kuchiki::parse_html().one(out.html.as_str());
        let frames = wrapper.select("iframe").unwrap().collect::<Vec<_>>();
        assert_eq!(frames.len(), 2);
        let intro_doc = frames[0].attributes.borrow().get("srcdoc").unwrap().to_owned();
        let details_doc = frames[1].attributes.borrow().get("srcdoc").unwrap().to_owned();
        assert!(intro_doc.contains("data-prototype-destination=\"1\""));
        assert!(intro_doc.contains("data-prototype-transition=\"sheet\""));
        assert!(details_doc.contains("data-prototype-destination=\"back\""));
        assert!(details_doc.contains("data-prototype-transition=\"pop\""));
        assert!(details_doc.contains("data-prototype-transition=\"zoom\""));
        assert!(out.html.contains("@media (prefers-reduced-motion: reduce)"));
        assert!(out.html.contains("prefersReducedMotion"));
        assert!(out.html.contains("historyStack"));
    }

    #[test]
    fn prototype_embeds_collapsible_offline_review_bar_and_theme_sync() {
        let dir = fixture();
        let project: DesignProject = serde_json::from_value(serde_json::json!({
            "name": "Reviewable Flow",
            "frames": [
                {"id":"intro","title":"Welcome Screen","file":"pages/intro.html","x":0,"y":0,"width":393,"height":852},
                {"id":"details","title":"Order Details","file":"pages/details.html","x":500,"y":0,"width":393,"height":852}
            ]
        }))
        .unwrap();
        let out = build_prototype(dir.path(), &project, &project.frames, "intro").unwrap();
        assert!(out.html.contains(OFFLINE_POLICY));
        assert!(out.html.contains("class=\"lane-review-bar\""));
        assert!(out.html.contains("data-review-prev"));
        assert!(out.html.contains("data-review-next"));
        assert!(out.html.contains("data-review-select"));
        assert!(out.html.contains("data-review-theme"));
        assert!(out.html.contains("data-review-reset"));
        assert!(out.html.contains("data-review-toggle"));
        assert!(out.html.contains("<option value=\"0\" selected>Welcome Screen</option>"));
        assert!(out.html.contains("<option value=\"1\">Order Details</option>"));
        assert!(out.html.contains("event.key.toLowerCase() === \"r\""));
        assert!(out.html.contains("laneTheme"));

        let wrapper = kuchiki::parse_html().one(out.html.as_str());
        let first_srcdoc = wrapper
            .select_first("iframe")
            .unwrap()
            .attributes
            .borrow()
            .get("srcdoc")
            .unwrap()
            .to_owned();
        assert!(first_srcdoc.contains("event.data.laneTheme"));
        assert!(first_srcdoc.contains("setAttribute(\"data-theme\", theme)"));
    }

    #[test]
    fn delete_element_preserves_other_component_directives() {
        let dir = fixture();
        let path = dir.path().join("pages/intro.html");
        let html = delete_element(dir.path(), "pages/intro.html", "img[alt=dot]").unwrap();
        assert!(!html.contains("alt=\"dot\""));
        assert!(html.contains("<include"));
        assert!(html.contains("data-component=\"next\""));
        fs::write(path, html).unwrap();
        let html = delete_element(dir.path(), "pages/intro.html", "#welcome").unwrap();
        assert!(!html.contains("Welcome"));
        assert!(html.contains("Continue"));
        assert!(delete_element(dir.path(), "pages/intro.html", "body").is_err());
    }
}
