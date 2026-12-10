(() => {
  const isRacePreviewDoc =
    typeof location === "object" && location !== null &&
    typeof location.pathname === "string" && location.pathname.startsWith("/design-race/");
  let pickEnabled = !isRacePreviewDoc, canvasPaused = false, motionPaused = false;
  let hoverBox = null, selectBox = null, selectTag = null;
  let multiSelectLayer = null, guideLayer = null, measureLayer = null;
  let selectedEls = [], selectionRevision = -1, inlineEdit = null, dragState = null;

  const safe = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };
  const bridgeRaf = (cb) => (typeof window.__laneNativeRaf === "function" ? window.__laneNativeRaf(cb) : requestAnimationFrame(cb));
  const bridgeCaf = (id) => (typeof window.__laneNativeCaf === "function" ? window.__laneNativeCaf(id) : cancelAnimationFrame(id));
  const primarySelected = () => selectedEls[0] || null;
  const isPickUi = (el) => el instanceof Element && Boolean(el.closest("[data-lane-pick-ui]"));
  const isSelectable = (el) =>
    el instanceof Element && el.isConnected && el !== document.body && el !== document.documentElement && !isPickUi(el);
  const uniqueSelectable = (els) => [...new Set((els || []).filter(isSelectable))];
  const isNonNegPoint = (x, y) => typeof x === "number" && typeof y === "number" && x >= 0 && y >= 0;
  const hideEl = (el) => { if (el) el.style.display = "none"; };

  const mkUi = (css, parent, text, tag = "div") => {
    const el = document.createElement(tag);
    el.setAttribute("data-lane-pick-ui", "1");
    if (css) el.style.cssText = css;
    if (text) el.textContent = text;
    if (parent) parent.appendChild(el);
    return el;
  };
  const clearLayer = (el) => { if (el && el.style.display !== "none") { el.innerHTML = ""; el.style.display = "none"; } };
  const docOffset = () => ({
    x: window.scrollX || document.documentElement?.scrollLeft || 0,
    y: window.scrollY || document.documentElement?.scrollTop || 0,
  });
  const addRectBox = (layer, r, css) => {
    const o = docOffset();
    return mkUi(`position:absolute;left:${r.left + o.x}px;top:${r.top + o.y}px;width:${Math.max(2, r.width)}px;height:${Math.max(2, r.height)}px;pointer-events:none;box-sizing:border-box;${css}`, layer);
  };

  const unionRect = (els) => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const el of els) {
      if (!el?.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      left = Math.min(left, r.left); top = Math.min(top, r.top);
      right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
    }
    return Number.isFinite(left) ? { left, top, right, bottom, width: right - left, height: bottom - top } : null;
  };

  const postToHost = (payload) => {
    const message = { selectionRevision: Math.max(0, selectionRevision), ...payload };
    const serialized = JSON.stringify(message);
    const posted = safe(() => {
      if (typeof window.nsh?.postMessage === "function") { window.nsh.postMessage(serialized); return true; }
      if (window.webkit?.messageHandlers?.nsh) { window.webkit.messageHandlers.nsh.postMessage(serialized); return true; }
      return false;
    }, false);
    if (!posted) safe(() => { if (window.parent && window.parent !== window) window.parent.postMessage(message, "*"); });
  };

  // Built-in <lane-icon> Phosphor Icons Web Component (served locally via /__lane/phosphor/)
  safe(() => {
    if (typeof customElements === "undefined" || customElements.get("lane-icon")) return;
    const cache = new Map(), WEIGHTS = new Set(["thin", "light", "regular", "bold", "fill", "duotone"]);
    const fetchSvg = (w, n) => {
      const k = `${w}/${n}`;
      if (!cache.has(k)) {
        cache.set(k, fetch(`/__lane/phosphor/${encodeURIComponent(w)}/${encodeURIComponent(n)}.svg`).then((r) => (r.ok ? r.text() : null)).catch(() => null));
      }
      return cache.get(k);
    };
    class LaneIconElement extends HTMLElement {
      static get observedAttributes() { return ["name", "weight", "size"]; }
      connectedCallback() { this.renderIcon(); }
      attributeChangedCallback() { this.renderIcon(); }
      renderIcon() {
        const name = (this.getAttribute("name") || "").trim().toLowerCase();
        if (!name) { this.innerHTML = ""; return; }
        const rawW = (this.getAttribute("weight") || "regular").trim().toLowerCase();
        const weight = WEIGHTS.has(rawW) ? rawW : "regular";
        const rawS = (this.getAttribute("size") || "18").trim();
        const size = /^\d+(\.\d+)?$/.test(rawS) ? `${rawS}px` : rawS;
        Object.assign(this.style, { display: "inline-flex", alignItems: "center", justifyContent: "center", width: size, height: size, flexShrink: "0", lineHeight: "0" });
        const key = `${weight}/${name}`;
        this._renderKey = key;
        fetchSvg(weight, name).then((svg) => {
          if (this._renderKey !== key || !svg) return;
          this.innerHTML = svg;
          const svgEl = this.querySelector("svg");
          if (svgEl) { Object.assign(svgEl.style, { width: "100%", height: "100%", display: "block" }); svgEl.setAttribute("aria-hidden", "true"); }
        });
      }
    }
    customElements.define("lane-icon", LaneIconElement);
  });

  const acceptSelectionRevision = (rev) => {
    if (!Number.isSafeInteger(rev) || rev < selectionRevision) return false;
    selectionRevision = rev;
    return true;
  };
  const escapeId = (id) =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  const escapeAttr = (val) => String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const VALID_TRANSITIONS = new Set(["push", "pop", "sheet", "fade", "zoom"]);

  const replayRafs = new WeakMap();
  let replayStyleEl = null, resizeQuietStyleEl = null, resizeQuietRaf = 0;
  const replayMotion = (scopeEl) => {
    const target = scopeEl instanceof Element ? scopeEl : document.documentElement;
    if (!target) return;
    if (!replayStyleEl?.isConnected) {
      replayStyleEl = mkUi("", document.head || document.documentElement, ".lane-replay-reset,.lane-replay-reset *{animation:none!important;transition:none!important;}", "style");
    }
    const prev = replayRafs.get(target);
    if (prev) bridgeCaf(prev);
    target.classList.add("lane-replay-reset");
    void target.getBoundingClientRect();
    replayRafs.set(target, bridgeRaf(() => { replayRafs.delete(target); target.classList.remove("lane-replay-reset"); }));
  };

  // Prevent WKWebView LargeImageAsyncDecoding from painting blank gray placeholders when images resize.
  const syncImageDecoding = () => {
    const imgs = document.images;
    if (!imgs || typeof imgs.length !== "number") return;
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (!img) continue;
      if (typeof img.hasAttribute === "function" && !img.hasAttribute("decoding")) {
        img.decoding = "sync";
        if (typeof img.setAttribute === "function") img.setAttribute("data-lane-auto-decoding", "1");
      }
      if (img.complete && img.naturalWidth > 0 && typeof img.decode === "function") {
        void img.decode().catch(() => {});
      }
    }
  };
  const prepareViewportResize = () => {
    syncImageDecoding();
    const root = document.documentElement;
    if (!root) return;
    if (!resizeQuietStyleEl?.isConnected) {
      resizeQuietStyleEl = mkUi("", document.head || root, ".lane-resize-quiet,.lane-resize-quiet *{transition:none!important;}", "style");
    }
    if (resizeQuietRaf) bridgeCaf(resizeQuietRaf);
    root.classList.add("lane-resize-quiet");
    resizeQuietRaf = bridgeRaf(() => {
      resizeQuietRaf = bridgeRaf(() => {
        resizeQuietRaf = 0;
        root.classList.remove("lane-resize-quiet");
      });
    });
  };

  const readPreviewStates = () => {
    const body = document.body;
    if (!body) return { states: [], activeState: "" };
    const raw = (body.dataset.states || document.documentElement?.dataset?.states || "").trim();
    const states = raw ? [...new Set(raw.split(/[\s,]+/).filter(Boolean))] : [];
    const current = (body.dataset.state || "").trim();
    if (current && states.length > 0 && !states.includes(current)) states.unshift(current);
    const activeState = current || states[0] || "";
    if (activeState && !body.dataset.state && states.length > 0) body.dataset.state = activeState;
    return { states, activeState };
  };
  const emitPreviewStates = () => postToHost({ type: "design:preview-states", ...readPreviewStates() });
  const setPreviewState = (nextState) => {
    const trimmed = typeof nextState === "string" ? nextState.trim() : "";
    if (!document.body || !trimmed) return;
    document.body.dataset.state = trimmed;
    const esc = escapeAttr(trimmed);
    const revealed = document.querySelectorAll(`[data-state-panel="${esc}"],[data-when-state="${esc}"],[data-state-view="${esc}"]`);
    if (revealed.length > 0) revealed.forEach(replayMotion);
    else replayMotion(document.body);
    emitPreviewStates();
  };

  const queryGroup = (attr, group) => {
    const g = escapeAttr(group);
    return document.querySelectorAll(`[${attr}][data-tab-group="${g}"],[data-tab-group="${g}"] [${attr}]`);
  };
  const toggleMicroState = (el) => {
    const val = (el.getAttribute("data-toggle-state") || "").trim();
    if (val && readPreviewStates().states.includes(val)) { setPreviewState(val); return; }
    const next = el.getAttribute("data-active") !== "true";
    el.setAttribute("data-active", String(next));
    el.setAttribute(el.getAttribute("role") === "switch" ? "aria-checked" : "aria-pressed", String(next));
    el.classList.toggle("is-active", next);
    if (val && val !== "true" && val !== "1") el.classList.toggle(val, next);
  };
  const switchTabTarget = (tabEl) => {
    const destId = (tabEl.getAttribute("data-tab-target") || "").trim();
    const group = (tabEl.getAttribute("data-tab-group") || tabEl.closest("[data-tab-group]")?.getAttribute("data-tab-group") || "").trim();
    let tabs;
    if (group) tabs = queryGroup("data-tab-target", group);
    else tabs = tabEl.parentElement ? tabEl.parentElement.querySelectorAll("[data-tab-target]") : [tabEl];
    const targets = new Set();
    tabs.forEach((t) => {
      const on = t === tabEl, tid = (t.getAttribute("data-tab-target") || "").trim();
      if (tid) targets.add(tid);
      t.setAttribute("aria-selected", String(on)); t.setAttribute("data-active", String(on));
      t.classList.toggle("is-active", on); t.classList.toggle("active", on);
    });
    const panels = group ? queryGroup("data-tab-panel", group) : document.querySelectorAll("[data-tab-panel]");
    let matched = false;
    panels.forEach((p) => {
      const pid = (p.getAttribute("data-tab-panel") || p.id || "").trim();
      if (!group && !targets.has(pid)) return;
      const show = pid === destId;
      p.hidden = !show; p.setAttribute("data-active", String(show));
      if (show) { matched = true; replayMotion(p); }
    });
    if (!matched && destId) {
      targets.forEach((tid) => {
        const panel = document.getElementById(tid);
        if (panel) { panel.hidden = tid !== destId; if (tid === destId) replayMotion(panel); }
      });
    }
  };
  const toggleSheet = (trigger, open) => {
    const sid = (trigger.getAttribute(open ? "data-sheet-open" : "data-sheet-close") || "").trim();
    let sheet = sid ? (document.querySelector(`[data-sheet="${escapeAttr(sid)}"]`) || document.getElementById(sid)) : null;
    if (!sheet) sheet = open ? document.querySelector("[data-sheet]") : (trigger.closest("[data-sheet]") || document.querySelector('[data-sheet][data-open="true"]'));
    if (!(sheet instanceof HTMLElement)) return;
    sheet.hidden = !open;
    sheet.setAttribute("data-open", String(open));
    sheet.setAttribute("aria-hidden", String(!open));
    sheet.classList.toggle("is-open", open);
    if (open) replayMotion(sheet);
  };
  const handlePreviewMicroState = (target) => {
    const hit = target.closest("[data-toggle-state],[data-tab-target],[data-sheet-open],[data-sheet-close]");
    if (!(hit instanceof Element)) return false;
    if (hit.hasAttribute("data-toggle-state")) toggleMicroState(hit);
    else if (hit.hasAttribute("data-tab-target")) switchTabTarget(hit);
    else toggleSheet(hit, hit.hasAttribute("data-sheet-open"));
    return true;
  };

  const ensureBoxes = () => {
    const root = document.documentElement;
    if (!hoverBox) hoverBox = mkUi("position:absolute;pointer-events:none;z-index:2147483646;box-shadow:0 0 0 1.5px rgba(77,148,251,0.9);background:transparent;display:none;box-sizing:border-box;", root);
    if (!selectBox) {
      selectBox = mkUi("position:absolute;pointer-events:none;z-index:2147483647;box-shadow:0 0 0 1.5px #2463eb;background:transparent;display:none;box-sizing:border-box;", root);
      for (const pos of ["left:-3px;top:-3px;", "right:-3px;top:-3px;", "left:-3px;bottom:-3px;", "right:-3px;bottom:-3px;"]) {
        mkUi(`position:absolute;width:6px;height:6px;background:#ffffff;border:1.5px solid #2463eb;box-sizing:border-box;border-radius:1px;${pos}`, selectBox);
      }
      selectTag = mkUi("position:absolute;left:50%;transform:translateX(-50%);bottom:-22px;padding:1px 6px;border-radius:4px;background:#2463eb;color:#ffffff;font:500 10px/15px -apple-system,system-ui,sans-serif;white-space:nowrap;font-variant-numeric:tabular-nums;", selectBox);
    }
    const layerCss = "position:absolute;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;display:none;";
    if (!multiSelectLayer) multiSelectLayer = mkUi(`${layerCss}z-index:2147483646;`, root);
    if (!guideLayer) guideLayer = mkUi(`${layerCss}z-index:2147483646;`, root);
    if (!measureLayer) measureLayer = mkUi(`${layerCss}z-index:2147483647;`, root);
  };

  const addOverlayLine = (layer, x, y, w, h, label) => {
    const o = docOffset();
    const dx = x + o.x, dy = y + o.y;
    mkUi(`position:absolute;left:${dx}px;top:${dy}px;width:${Math.max(1, w)}px;height:${Math.max(1, h)}px;background:#ef4444;pointer-events:none;`, layer);
    if (label) {
      mkUi(`position:absolute;left:${Math.round(dx + w / 2)}px;top:${Math.round(dy + h / 2)}px;transform:translate(-50%,-50%);padding:1px 4px;border-radius:3px;background:#ef4444;color:#ffffff;font:500 10px/13px -apple-system,system-ui,sans-serif;white-space:nowrap;font-variant-numeric:tabular-nums;`, layer, label);
    }
  };

  const positionBoxRect = (r, boxEl, showTag, tagText) => {
    if (!boxEl) return;
    const o = docOffset();
    const docTop = r.top + o.y;
    boxEl.style.display = "block";
    boxEl.style.left = `${r.left + o.x}px`;
    boxEl.style.top = `${docTop}px`;
    boxEl.style.width = `${Math.max(2, r.width)}px`;
    boxEl.style.height = `${Math.max(2, r.height)}px`;
    if (showTag && selectTag) {
      selectTag.textContent = tagText || `${Math.round(r.width)} × ${Math.round(r.height)}`;
      const docHeight = Math.max(window.innerHeight || 0, document.documentElement?.scrollHeight || 0);
      const nearBottom = docTop + r.height + 26 > docHeight;
      selectTag.style.top = nearBottom ? "-22px" : "auto";
      selectTag.style.bottom = nearBottom ? "auto" : "-22px";
    }
  };

  const renderSelectionBoxes = () => {
    selectedEls = selectedEls.filter(isSelectable);
    if (selectedEls.length === 0) { hideEl(selectBox); clearLayer(multiSelectLayer); return; }
    ensureBoxes();
    if (selectedEls.length === 1) { clearLayer(multiSelectLayer); positionBoxRect(selectedEls[0].getBoundingClientRect(), selectBox, true); return; }
    if (!multiSelectLayer) return;
    multiSelectLayer.innerHTML = "";
    for (const el of selectedEls) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) addRectBox(multiSelectLayer, r, "box-shadow:0 0 0 1.5px #2463eb;background:rgba(36,99,235,0.06);");
    }
    multiSelectLayer.style.display = "block";
    const u = unionRect(selectedEls);
    if (u) positionBoxRect(u, selectBox, true, `${selectedEls.length} selected · ${Math.round(Math.max(2, u.width))} × ${Math.round(Math.max(2, u.height))}`);
    else hideEl(selectBox);
  };

  // Unconditional unique nth-of-type CSS path (zero ambiguous class collisions on duplicate cards).
  const cssSelector = (el) => {
    if (!(el instanceof Element)) return "";
    if (el === document.body) return "body";
    const parts = [];
    for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
      if (cur.id) {
        const esc = `#${escapeId(cur.id)}`;
        if (safe(() => document.querySelectorAll(esc).length === 1, false)) { parts.unshift(esc); return parts.join(" > "); }
      }
      const tag = cur.tagName.toLowerCase(), parent = cur.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      let idx = 1;
      for (const sib of Array.from(parent.children)) { if (sib === cur) break; if (sib.tagName === cur.tagName) idx++; }
      parts.unshift(`${tag}:nth-of-type(${idx})`);
    }
    parts.unshift("body");
    return parts.join(" > ");
  };

  const normalizePickTarget = (x, y) => {
    const stack = typeof document.elementsFromPoint === "function"
      ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)].filter(Boolean);
    for (const raw of stack) {
      if (raw instanceof Element && !isPickUi(raw) && raw !== document.documentElement && raw !== document.body) {
        return raw.closest("svg") || raw;
      }
    }
    return null;
  };

  const KIND_BY_TAG = { img: "image", picture: "image", video: "image", svg: "svg", button: "button", a: "button", input: "input", textarea: "input", select: "input" };
  const classifyKind = (el) => {
    const tag = el.tagName.toLowerCase();
    if (KIND_BY_TAG[tag]) return KIND_BY_TAG[tag];
    if (/^h[1-6]$/.test(tag)) return "heading";
    return el.children.length === 0 && (el.textContent || "").trim().length > 0 ? "text" : "container";
  };

  const shortLabel = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id) return `${tag} · #${el.id}`;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean)[0] : "";
    if (cls) return `${tag} · ${cls}`;
    let raw = el.children.length === 0 ? (el.textContent || "") : "";
    if (el.children.length > 0) {
      for (let n = el.firstChild; n && raw.length < 64; n = n.nextSibling) if (n.nodeType === 3 && n.nodeValue) raw += n.nodeValue;
      if (!raw.trim() && el.children.length <= 4) raw = (el.textContent || "").slice(0, 96);
    }
    const txt = raw.replace(/\s+/g, " ").trim().slice(0, 24);
    return txt ? `${tag} · "${txt}"` : tag;
  };

  const STYLE_KEYS = [
    "color", "backgroundColor", "backgroundImage", "filter", "fontSize", "fontWeight", "fontFamily",
    "lineHeight", "letterSpacing", "textAlign", "padding", "margin", "borderRadius", "border",
    "borderWidth", "borderColor", "borderStyle", "boxShadow", "opacity", "display", "gap",
  ];
  const summarize = (el) => {
    const rect = el.getBoundingClientRect(), cs = getComputedStyle(el);
    const styles = { backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || "none" };
    for (const k of STYLE_KEYS) styles[k] = cs[k];
    if (!styles.borderRadius && cs.borderTopLeftRadius) styles.borderRadius = cs.borderTopLeftRadius;
    return {
      tagName: el.tagName.toLowerCase(), selector: cssSelector(el),
      text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140),
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      styles,
    };
  };

  const SKIP_LAYER_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "BR", "WBR"]);
  const countChildren = (el) => Array.from(el.children).filter((c) => !SKIP_LAYER_TAGS.has(c.tagName) && !c.hasAttribute("data-lane-pick-ui")).length;
  let emittedLayerSelectors = new Set();

  const emitLayers = () => {
    if (!document.body) return;
    const out = [], nextSelectors = new Set(), MAX_LAYERS = 4000, MAX_DEPTH = 24, idCounts = new Map();
    for (const node of document.querySelectorAll("[id]")) if (node.id) idCounts.set(node.id, (idCounts.get(node.id) || 0) + 1);
    const walk = (node, depth, parentSel) => {
      if (out.length >= MAX_LAYERS || depth > MAX_DEPTH) return;
      const parentPath = parentSel || "body", tagCounts = Object.create(null);
      for (let i = 0; i < node.children.length && out.length < MAX_LAYERS; i++) {
        const child = node.children[i], rawTag = child.tagName;
        const nth = (tagCounts[rawTag] || 0) + 1;
        tagCounts[rawTag] = nth;
        if (SKIP_LAYER_TAGS.has(rawTag) || child.hasAttribute("data-lane-pick-ui")) continue;
        const r = child.getBoundingClientRect(), tag = rawTag.toLowerCase();
        const sel = child.id && idCounts.get(child.id) === 1 ? `#${escapeId(child.id)}` : `${parentPath} > ${tag}:nth-of-type(${nth})`;
        const childCount = tag === "svg" ? 0 : countChildren(child);
        const hasChildren = childCount > 0 && depth < MAX_DEPTH;
        nextSelectors.add(sel);
        out.push({
          selector: sel, parentSelector: parentSel, tag, kind: classifyKind(child), label: shortLabel(child),
          depth, childCount, hasChildren,
          rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        });
        if (hasChildren) walk(child, depth + 1, sel);
      }
    };
    walk(document.body, 0, null);
    emittedLayerSelectors = nextSelectors;
    postToHost({ type: "design:layers", framePath: location.pathname, layers: out });
  };

  const snapshotCleanHtml = () => {
    const clone = document.documentElement.cloneNode(true);
    clone.querySelectorAll("style[data-lane-inlined-href]").forEach((s) => {
      const href = s.getAttribute("data-lane-inlined-href");
      if (!href) return;
      const link = document.createElement("link");
      link.setAttribute("rel", "stylesheet"); link.setAttribute("href", href);
      s.replaceWith(link);
    });
    clone.querySelectorAll("[data-lane-bridge],[data-lane-pick-ui],[data-lane-theme],[data-lane-safe-area],[data-lane-scrollbars],[data-lane-live-tokens],[data-lane-motion-pause]").forEach((n) => n.remove());
    for (const v of patchedTokenVars) clone.style.removeProperty(v);
    if (!clone.getAttribute("style")?.trim()) clone.removeAttribute("style");
    let keptColorScheme = false;
    clone.querySelectorAll('meta[name="color-scheme"]').forEach((m) => {
      if (keptColorScheme) m.remove();
      else keptColorScheme = true;
    });
    clone.querySelectorAll("[contenteditable]").forEach((n) => n.removeAttribute("contenteditable"));
    clone.classList.remove("lane-replay-reset", "lane-resize-quiet");
    clone.querySelectorAll(".lane-replay-reset,.lane-resize-quiet").forEach((n) => n.classList.remove("lane-replay-reset", "lane-resize-quiet"));
    clone.querySelectorAll("img[data-lane-auto-decoding]").forEach((img) => {
      img.removeAttribute("decoding");
      img.removeAttribute("data-lane-auto-decoding");
    });
    return "<!doctype html>\n" + clone.outerHTML;
  };

  const commitDomEdit = (prop, els, refreshLayers = false, rev) => {
    const live = els.filter((el) => el?.isConnected);
    if (refreshLayers) emitLayers();
    postToHost({
      type: "design:element-edit", ...(rev !== undefined ? { selectionRevision: rev } : {}),
      prop, elements: live.map(summarize), html: snapshotCleanHtml(),
    });
  };

  let hoverRaf = 0, pendingHoverX = 0, pendingHoverY = 0;
  const flushHoverMove = () => {
    hoverRaf = 0;
    if (!pickEnabled || canvasPaused) return;
    const el = normalizePickTarget(pendingHoverX, pendingHoverY);
    if (!el) { hideEl(hoverBox); return; }
    ensureBoxes();
    positionBoxRect(el.getBoundingClientRect(), hoverBox, false);
  };
  document.addEventListener("mousemove", (e) => {
    if (!pickEnabled || canvasPaused) return;
    pendingHoverX = e.clientX; pendingHoverY = e.clientY;
    if (!hoverRaf) hoverRaf = bridgeRaf(flushHoverMove);
  }, true);
  document.addEventListener("mouseleave", () => { if (hoverRaf) { bridgeCaf(hoverRaf); hoverRaf = 0; } hideEl(hoverBox); });

  const showPickedElements = (els, emit = true) => {
    selectedEls = uniqueSelectable(els);
    if (selectedEls.length === 0) { dragState = null; clearLayer(guideLayer); clearLayer(measureLayer); }
    renderSelectionBoxes();
    if (emit) {
      const summaries = selectedEls.map(summarize);
      if (summaries.some((s) => s.selector && !emittedLayerSelectors.has(s.selector))) emitLayers();
      postToHost({ type: "design:picked", framePath: location.pathname, elements: summaries });
    }
  };
  const togglePickedElement = (el) => {
    if (!isSelectable(el)) return;
    const existing = selectedEls.filter(isSelectable), idx = existing.indexOf(el);
    if (idx >= 0) existing.splice(idx, 1); else existing.push(el);
    showPickedElements(existing);
  };
  const applyPick = (target, additive) => {
    if (additive) { if (target) togglePickedElement(target); }
    else showPickedElements(target ? [target] : []);
  };
  const isInsideInlineEdit = (node) =>
    Boolean(inlineEdit && (node === inlineEdit.el || (node instanceof Node && inlineEdit.el.contains(node))));

  const handlePlayClick = (target, e) => {
    const gotoEl = target.closest("[data-goto]");
    const dest = gotoEl instanceof Element ? (gotoEl.getAttribute("data-goto") || "").trim() : "";
    if (dest) {
      e.preventDefault();
      const raw = (gotoEl.getAttribute("data-transition") || "").trim().toLowerCase();
      const fallback = dest.toLowerCase() === "back" || dest.toLowerCase() === "prev" ? "pop" : "push";
      postToHost({ type: "design:navigate", target: dest, transition: VALID_TRANSITIONS.has(raw) ? raw : fallback });
      return;
    }
    if (handlePreviewMicroState(target)) e.preventDefault();
  };

  let skipNextClickAfterInlineExit = false;
  document.addEventListener("mousedown", (e) => {
    if (!inlineEdit || isInsideInlineEdit(e.target)) return;
    skipNextClickAfterInlineExit = true;
    setTimeout(() => { skipNextClickAfterInlineExit = false; }, 400);
    inlineEdit.finish(true);
    if (pickEnabled) showPickedElements([]);
  }, true);

  document.addEventListener("click", (e) => {
    if (skipNextClickAfterInlineExit) {
      skipNextClickAfterInlineExit = false;
      if (pickEnabled) { e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (isInsideInlineEdit(e.target)) return;
    inlineEdit?.finish(true);
    const target = normalizePickTarget(e.clientX, e.clientY);
    if (!pickEnabled) { if (target) handlePlayClick(target, e); return; }
    e.preventDefault(); e.stopPropagation();
    applyPick(target, e.shiftKey);
  }, true);

  const isTransparentColor = (color) => {
    const norm = (color || "").trim().toLowerCase();
    return !norm || norm === "transparent" || /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/.test(norm);
  };
  const NON_TEXT_TAGS = new Set(["IMG", "SVG", "VIDEO", "CANVAS", "INPUT", "TEXTAREA", "SELECT", "HR", "BR"]);
  const INLINE_PHRASING_TAGS = new Set(["SPAN", "EM", "STRONG", "B", "I", "U", "S", "SMALL", "MARK", "CODE", "BR", "SUB", "SUP", "A", "KBD", "ABBR", "TIME"]);
  const TEXT_CONTAINER_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "SPAN", "LABEL", "LI", "BLOCKQUOTE", "FIGCAPTION", "TD", "TH", "DT", "DD", "BUTTON", "A", "EM", "STRONG"]);

  const isEditableTextTarget = (target) => {
    if (!(target instanceof HTMLElement) || isPickUi(target) || NON_TEXT_TAGS.has(target.tagName)) return false;
    const hasText = (target.textContent || "").trim().length > 0;
    if (target.children.length === 0) return hasText || TEXT_CONTAINER_TAGS.has(target.tagName);
    const desc = target.querySelectorAll("*");
    return desc.length <= 24 && hasText && Array.from(desc).every((n) => INLINE_PHRASING_TAGS.has(n.tagName));
  };

  const focusInlineTarget = (target) => {
    safe(() => window.focus());
    if (!safe(() => { if (document.activeElement !== target) target.focus({ preventScroll: true }); return true; }, false)) safe(() => target.focus());
  };

  const caretRangeInTarget = (target, x, y) => {
    if (!target?.isConnected || !isNonNegPoint(x, y)) return null;
    const fromPoint = (px, py) => safe(() => {
      if (typeof document.caretRangeFromPoint === "function") return document.caretRangeFromPoint(px, py);
      if (typeof document.caretPositionFromPoint === "function") {
        const pos = document.caretPositionFromPoint(px, py);
        if (!pos?.offsetNode) return null;
        const r = document.createRange();
        r.setStart(pos.offsetNode, pos.offset); r.collapse(true);
        return r;
      }
      return null;
    }, null);
    const inside = (r) => Boolean(r && (r.startContainer === target || target.contains(r.startContainer)));
    const direct = fromPoint(x, y);
    if (inside(direct)) return direct;
    const b = target.getBoundingClientRect();
    if (b.width < 1 || b.height < 1) return null;
    const cx = Math.max(b.left + 1, Math.min(b.right - 1, x));
    const cy = Math.max(b.top + 1, Math.min(b.bottom - 1, y));
    const clamped = fromPoint(cx, cy);
    return inside(clamped) ? clamped : null;
  };

  const placeCaretAtEnd = (target) => {
    if (inlineEdit?.el !== target || !target.isConnected) return;
    focusInlineTarget(target);
    safe(() => {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(target); range.collapse(false);
      sel.removeAllRanges(); sel.addRange(range);
    });
  };

  const placeCaretAtPoint = (target, x, y, clicks = 1) => {
    if (inlineEdit?.el !== target || !target.isConnected) return false;
    focusInlineTarget(target);
    const sel = window.getSelection();
    if (!sel) return false;
    if (clicks >= 3) {
      const range = document.createRange();
      range.selectNodeContents(target);
      sel.removeAllRanges(); sel.addRange(range);
      inlineEdit.anchor = null;
      return true;
    }
    const range = caretRangeInTarget(target, x, y);
    if (!range) return false;
    sel.removeAllRanges(); sel.addRange(range);
    if (clicks === 2 && typeof sel.modify === "function") {
      safe(() => {
        sel.modify("move", "backward", "word");
        sel.modify("extend", "forward", "word");
      });
      if (!target.contains(sel.anchorNode) || !target.contains(sel.focusNode)) {
        sel.removeAllRanges(); sel.addRange(range);
      }
      inlineEdit.anchor = null;
      return true;
    }
    inlineEdit.anchor = { node: range.startContainer, offset: range.startOffset };
    return true;
  };

  const applyInlineEditStyles = (target) => {
    const props = ["caret-color", "outline", "user-select", "-webkit-user-select", "cursor"];
    const hadAttr = target.hasAttribute("style");
    const saved = props.map((p) => [p, target.style.getPropertyValue(p), target.style.getPropertyPriority(p)]);
    const cs = getComputedStyle(target);
    if (isTransparentColor(cs.caretColor)) {
      target.style.setProperty("caret-color", isTransparentColor(cs.color) ? "#2463eb" : "currentColor", "important");
    }
    for (const [p, v] of [["outline", "none"], ["user-select", "text"], ["-webkit-user-select", "text"], ["cursor", "text"]]) {
      target.style.setProperty(p, v, "important");
    }
    return () => {
      for (const [p, v, pri] of saved) { if (v) target.style.setProperty(p, v, pri); else target.style.removeProperty(p); }
      if (!hadAttr && target.style.length === 0) target.removeAttribute("style");
    };
  };

  const startInlineEdit = (target, clickX, clickY) => {
    if (!isEditableTextTarget(target)) return false;
    if (inlineEdit && inlineEdit.el !== target) safe(() => inlineEdit.finish(true));
    if (inlineEdit?.el === target) {
      if (!placeCaretAtPoint(target, clickX, clickY, 1)) inlineEdit.focus();
      return true;
    }
    const originalHtml = target.innerHTML, editRevision = Math.max(0, selectionRevision);
    const restoreStyles = applyInlineEditStyles(target);
    const initRect = target.getBoundingClientRect();
    let lastRectW = Math.round(initRect.width), lastRectH = Math.round(initRect.height);
    selectedEls = [target];
    hideEl(hoverBox); renderSelectionBoxes();
    postToHost({ type: "design:picked", elements: [summarize(target)] });
    target.setAttribute("contenteditable", "true");

    const ensureCaret = () => {
      if (inlineEdit?.el !== target || !target.isConnected) return;
      focusInlineTarget(target);
      const sel = window.getSelection();
      const ok = sel?.rangeCount > 0 && (sel.anchorNode === target || target.contains(sel.anchorNode));
      if (!ok) placeCaretAtEnd(target);
    };

    let done = false, caretRaf = 0;
    const onBlur = () => finish(true);
    const onInput = () => {
      if (inlineEdit?.el !== target) return;
      renderSelectionBoxes();
      const r = target.getBoundingClientRect();
      const w = Math.round(r.width), h = Math.round(r.height);
      if (w !== lastRectW || h !== lastRectH) {
        lastRectW = w; lastRectH = h;
        postToHost({ type: "design:picked", framePath: location.pathname, elements: [summarize(target)] });
      }
    };
    const onKeyDown = (ke) => {
      if (ke.key === "Escape") { ke.preventDefault(); ke.stopPropagation(); finish(false); return; }
      if (ke.key === "Enter" && !ke.shiftKey) { ke.preventDefault(); ke.stopPropagation(); finish(true); return; }
      ke.stopPropagation();
    };
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (caretRaf) { bridgeCaf(caretRaf); caretRaf = 0; }
      target.removeEventListener("blur", onBlur); target.removeEventListener("keydown", onKeyDown, true); target.removeEventListener("input", onInput);
      const changed = target.innerHTML !== originalHtml;
      if (!commit) target.innerHTML = originalHtml;
      target.removeAttribute("contenteditable");
      restoreStyles();
      if (inlineEdit?.el === target) inlineEdit = null;
      postToHost({ type: "design:inline-edit", active: false, selectionRevision: editRevision });
      if (Math.max(0, selectionRevision) === editRevision) renderSelectionBoxes();
      if (commit && changed) commitDomEdit("text", [target], true, editRevision);
    };

    inlineEdit = { el: target, finish, focus: ensureCaret, anchor: null };
    if (!placeCaretAtPoint(target, clickX, clickY, 1)) placeCaretAtEnd(target);
    queueMicrotask(ensureCaret);
    caretRaf = bridgeRaf(() => { caretRaf = 0; ensureCaret(); });
    postToHost({ type: "design:inline-edit", active: true });
    target.addEventListener("blur", onBlur); target.addEventListener("keydown", onKeyDown, true); target.addEventListener("input", onInput);
    return true;
  };

  document.addEventListener("dblclick", (e) => {
    if (!pickEnabled || isInsideInlineEdit(e.target)) return;
    const raw = normalizePickTarget(e.clientX, e.clientY) || e.target;
    if (!(raw instanceof HTMLElement) || !isEditableTextTarget(raw)) return;
    e.preventDefault(); e.stopPropagation();
    startInlineEdit(raw, e.clientX, e.clientY);
  }, true);

  const isEditingNode = (el) =>
    el instanceof HTMLElement && (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");

  window.addEventListener("keydown", (e) => {
    if (e.repeat || inlineEdit || isEditingNode(document.activeElement)) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const key = (e.key || "").toLowerCase();
      if (key === "z") {
        e.preventDefault(); e.stopPropagation();
        postToHost({ type: e.shiftKey ? "design:redo" : "design:undo" });
        return;
      }
      if (key === "d" && !e.shiftKey) {
        e.preventDefault(); e.stopPropagation();
        postToHost({ type: "design:duplicate" });
        return;
      }
    }
    if (e.code === "Space") { e.preventDefault(); postToHost({ type: "design:space-down" }); return; }
    if (!pickEnabled || (e.key !== "Backspace" && e.key !== "Delete")) return;
    e.preventDefault(); e.stopPropagation();
    const selectors = selectedEls.filter((el) => el?.isConnected).map(cssSelector).filter(Boolean);
    if (selectors.length > 0) postToHost({ type: "design:delete-element", selector: selectors[0], selectors });
    else postToHost({ type: "design:delete-frame" });
  }, true);
  window.addEventListener("keyup", (e) => { if (e.code === "Space") postToHost({ type: "design:space-up" }); }, true);

  // Forward wheel & trackpad pinch synchronously so ProMotion hosts can drive 120Hz transforms.
  window.__laneAllowScroll = false;
  const SCROLL_OVERFLOW = new Set(["auto", "scroll", "overlay"]);
  const canScrollAxis = (d, size, client, pos) =>
    Math.abs(d) > 0.1 && size > client + 1 && ((d > 0 && pos + client < size - 1) || (d < 0 && pos > 1));
  const canScrollBox = (el, dx, dy) =>
    canScrollAxis(dy, el.scrollHeight, el.clientHeight, el.scrollTop) || canScrollAxis(dx, el.scrollWidth, el.clientWidth, el.scrollLeft);
  const canScrollInDirection = (startNode, dx, dy) => {
    for (let node = startNode instanceof Element ? startNode : null; node && node !== document.documentElement && node !== document.body; node = node.parentElement) {
      const cs = getComputedStyle(node);
      if ((SCROLL_OVERFLOW.has(cs.overflowY) || SCROLL_OVERFLOW.has(cs.overflowX)) && canScrollBox(node, dx, dy)) return true;
    }
    const root = document.scrollingElement || document.documentElement;
    return Boolean(root && canScrollBox(root, dx, dy));
  };

  let lastPointerX = 0, lastPointerY = 0, hasPointer = false;
  const recordPointer = (e) => {
    if (typeof e.clientX === "number" && typeof e.clientY === "number") { lastPointerX = e.clientX; lastPointerY = e.clientY; hasPointer = true; }
  };
  window.addEventListener("pointermove", recordPointer, { passive: true });
  window.addEventListener("mousemove", recordPointer, { passive: true });

  window.addEventListener("wheel", (e) => {
    recordPointer(e);
    const isZoom = Boolean(e.ctrlKey || e.metaKey || e.altKey);
    if (window.__laneAllowScroll && !isZoom && canScrollInDirection(e.target, e.deltaX || 0, e.deltaY || 0)) return;
    e.preventDefault();
    postToHost({
      type: "design:wheel", deltaX: e.deltaX || 0, deltaY: e.deltaY || 0,
      deltaMode: e.deltaMode === 1 ? "lines" : "points",
      ctrlKey: Boolean(e.ctrlKey), metaKey: Boolean(e.metaKey), altKey: Boolean(e.altKey),
      clientX: e.clientX || 0, clientY: e.clientY || 0,
    });
  }, { passive: false });

  let lastGestureScale = 1;
  window.addEventListener("gesturestart", (e) => { e.preventDefault(); lastGestureScale = 1; }, { passive: false });
  window.addEventListener("gesturechange", (e) => {
    e.preventDefault();
    const s = Number(e.scale) || 1, ratio = s / (lastGestureScale || 1);
    lastGestureScale = s;
    if (ratio <= 0 || !Number.isFinite(ratio)) return;
    const hasPt = typeof e.clientX === "number" && typeof e.clientY === "number" && (e.clientX !== 0 || e.clientY !== 0);
    const fbX = hasPointer ? lastPointerX : 0, fbY = hasPointer ? lastPointerY : 0;
    postToHost({ type: "design:pinch", ratio, clientX: hasPt ? e.clientX : fbX, clientY: hasPt ? e.clientY : fbY });
  }, { passive: false });

  window.__laneSetPick = (enabled) => {
    pickEnabled = Boolean(enabled);
    if (!pickEnabled) { hideEl(hoverBox); hideEl(selectBox); clearLayer(multiSelectLayer); emitPreviewStates(); }
  };
  window.__laneReplayMotion = replayMotion;
  window.__laneSetState = setPreviewState;
  window.__laneEmitPreviewStates = emitPreviewStates;
  window.__laneBridge = { replayMotion, setState: setPreviewState, emitPreviewStates, getStates: readPreviewStates };

  window.__laneHoverAt = (x, y) => safe(() => {
    const el = pickEnabled && isNonNegPoint(x, y) ? normalizePickTarget(x, y) : null;
    if (!el) { hideEl(hoverBox); return; }
    ensureBoxes(); positionBoxRect(el.getBoundingClientRect(), hoverBox, false);
  });

  const topLevelOnly = (els) => {
    const valid = uniqueSelectable(els);
    return valid.filter((el) => !valid.some((other) => other !== el && other.contains(el)));
  };
  const resolveSelectors = (selectorOrList) => {
    if (Array.isArray(selectorOrList)) {
      return selectorOrList.map((s) => (typeof s === "string" && s ? safe(() => document.querySelector(s), null) : null)).filter(Boolean);
    }
    if (typeof selectorOrList === "string" && selectorOrList) {
      const el = safe(() => document.querySelector(selectorOrList), null);
      return el ? [el] : [];
    }
    return selectedEls.filter(isSelectable);
  };

  window.__laneFocusInlineEdit = () => safe(() => (inlineEdit ? (inlineEdit.focus(), true) : false), false);
  window.__laneFinishInlineEdit = (commit = true) => safe(() => (inlineEdit ? (inlineEdit.finish(commit !== false), true) : false), false);
  window.__laneInlinePointerDown = (x, y, clicks = 1) => safe(() => {
    if (!inlineEdit?.el?.isConnected) return false;
    return placeCaretAtPoint(inlineEdit.el, x, y, clicks) || (inlineEdit.focus(), true);
  }, false);
  window.__laneInlinePointerMove = (x, y) => safe(() => {
    if (!inlineEdit?.el?.isConnected || !inlineEdit.anchor?.node?.isConnected) return false;
    const range = caretRangeInTarget(inlineEdit.el, x, y);
    const sel = window.getSelection();
    if (!range || !sel) return false;
    sel.setBaseAndExtent(inlineEdit.anchor.node, inlineEdit.anchor.offset, range.startContainer, range.startOffset);
    return true;
  }, false);

  window.__lanePickAt = (x, y, revision, additive = false) => safe(() => {
    if (!pickEnabled || !isNonNegPoint(x, y)) return;
    inlineEdit?.finish(true);
    if (revision !== undefined && !acceptSelectionRevision(revision)) return;
    applyPick(normalizePickTarget(x, y), additive);
  });
  window.__laneDblClickAt = (x, y, revision) => safe(() => {
    if (!pickEnabled || !isNonNegPoint(x, y)) return;
    if (revision !== undefined && !acceptSelectionRevision(revision)) return;
    const el = normalizePickTarget(x, y);
    if (!startInlineEdit(el, x, y)) showPickedElements(el ? [el] : []);
  });
  const select = (selectors, revision, additive = false) => safe(() => {
    const resolved = resolveSelectors(selectors);
    if (revision === -1) { showPickedElements(resolved, false); return; }
    inlineEdit?.finish(true);
    if (revision !== undefined && !acceptSelectionRevision(revision)) return;
    if (additive) applyPick(resolved[0], true);
    else showPickedElements(resolved, true);
  });
  window.__laneSelectPath = (selector, rev, additive = false) => select(selector ? [selector] : [], rev, additive);
  window.__laneSelectPaths = (selectors, rev) => select(Array.isArray(selectors) ? selectors : [], rev, false);

  const ATOMIC_MARQUEE_TAGS = new Set(["SVG", "IMG", "VIDEO", "CANVAS", "BUTTON", "A", "INPUT", "TEXTAREA", "SELECT", "IFRAME", "PICTURE", "AUDIO", "HR"]);
  const SKIP_MARQUEE_TAGS = new Set([...SKIP_LAYER_TAGS, "TEMPLATE"]);
  const hasVisibleBox = (cs) =>
    !isTransparentColor(cs.backgroundColor) || Boolean(cs.backgroundImage && cs.backgroundImage !== "none") || Boolean(cs.boxShadow && cs.boxShadow !== "none") ||
    [[cs.borderTopWidth, cs.borderTopColor], [cs.borderRightWidth, cs.borderRightColor], [cs.borderBottomWidth, cs.borderBottomColor], [cs.borderLeftWidth, cs.borderLeftColor]]
      .some(([w, c]) => (parseFloat(w) || 0) > 0 && !isTransparentColor(c));
  const hasDirectText = (el) => Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.nodeValue?.trim().length > 0);
  const isLeafOrStyled = (el, cs) => el.children.length === 0 || hasDirectText(el) || hasVisibleBox(cs);
  const isVisibleMarquee = (r, cs) => (r.width > 0.5 || r.height > 0.5) && cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) !== 0;
  const canOverflowRecurse = (el, cs) => cs.overflow === "visible" && cs.overflowX === "visible" && cs.overflowY === "visible" && el.children.length > 0 && !ATOMIC_MARQUEE_TAGS.has(el.tagName);
  const isAtomicMarquee = (el) => ATOMIC_MARQUEE_TAGS.has(el.tagName) || (el instanceof HTMLElement && isEditableTextTarget(el));
  const rectHits = (r, m) => r.right > m.l && r.left < m.r && r.bottom > m.t && r.top < m.b;
  const rectEncloses = (r, m) => r.left <= m.l && r.top <= m.t && r.right >= m.r && r.bottom >= m.b;
  const rectInside = (r, m) => r.left >= m.l - 1 && r.top >= m.t - 1 && r.right <= m.r + 1 && r.bottom <= m.b + 1;

  const marqueeHitsInSubtree = (parent, m, out) => {
    for (let i = 0; i < parent.children.length && out.length < 120; i++) {
      const el = parent.children[i];
      if (!(el instanceof Element) || SKIP_MARQUEE_TAGS.has(el.tagName) || isPickUi(el)) continue;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (!isVisibleMarquee(r, cs)) continue;
      if (!rectHits(r, m)) { if (canOverflowRecurse(el, cs)) marqueeHitsInSubtree(el, m, out); continue; }
      const encloses = rectEncloses(r, m);
      if (isAtomicMarquee(el)) { if (!encloses || el.children.length === 0) out.push(el); continue; }
      if (rectInside(r, m) && isLeafOrStyled(el, cs)) { out.push(el); continue; }
      const before = out.length;
      if (el.children.length > 0) marqueeHitsInSubtree(el, m, out);
      if (out.length === before && !encloses && isLeafOrStyled(el, cs)) out.push(el);
    }
  };

  window.__laneMarqueePick = (rx, ry, rw, rh, baseSelectors, revision) => safe(() => {
    if (!pickEnabled || !document.body) return;
    inlineEdit?.finish(true);
    if (revision !== undefined && !acceptSelectionRevision(revision)) return;
    const m = { l: Math.min(rx, rx + rw), t: Math.min(ry, ry + rh), r: Math.max(rx, rx + rw), b: Math.max(ry, ry + rh) };
    const hits = [];
    if (m.r - m.l >= 2 || m.b - m.t >= 2) marqueeHitsInSubtree(document.body, m, hits);
    const base = Array.isArray(baseSelectors) ? resolveSelectors(baseSelectors) : [];
    hideEl(hoverBox); showPickedElements([...base, ...hits], true);
  });

  window.__laneClearSelection = (revision) => {
    if (revision !== -1) {
      if (revision !== undefined && (revision <= selectionRevision || !acceptSelectionRevision(revision))) return;
      safe(() => inlineEdit?.finish(true));
    }
    selectedEls = []; dragState = null;
    hideEl(selectBox); hideEl(hoverBox);
    clearLayer(multiSelectLayer); clearLayer(guideLayer); clearLayer(measureLayer);
  };

  window.__laneDeletePaths = (selectors) => safe(() => {
    inlineEdit?.finish(false);
    const targets = topLevelOnly(resolveSelectors(selectors));
    if (targets.length === 0) return false;
    for (const el of targets) el.remove();
    window.__laneClearSelection();
    commitDomEdit("delete", [], true);
    return true;
  }, false);

  window.__laneRemoveSavedElement = (selector, currentURL, nextURL) => {
    if (location.href !== currentURL) return false;
    const el = document.querySelector(selector);
    if (!el || el.matches("html, head, body, [data-lane-pick-ui]")) return false;
    history.replaceState(history.state, "", nextURL);
    window.__laneClearSelection();
    el.remove(); emitLayers();
    return true;
  };

  const pointInRect = (x, y, r, pad) => x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  window.__laneDragStartAt = (x, y) => safe(() => {
    const targets = topLevelOnly(selectedEls).filter((el) => el instanceof HTMLElement);
    if (!pickEnabled || targets.length === 0) { dragState = null; return false; }
    const u = unionRect(targets), hit = normalizePickTarget(x, y);
    const hitAny = targets.some((el) => pointInRect(x, y, el.getBoundingClientRect(), 4)) ||
      (targets.length > 1 && u && pointInRect(x, y, u, 4)) || Boolean(hit && targets.some((el) => hit === el || el.contains(hit)));
    if (!hitAny) { dragState = null; return false; }
    dragState = {
      el: targets[0], startX: x, startY: y, moved: false,
      items: targets.map((el) => ({ el, origLeft: Number.parseFloat(el.style.left || "0") || 0, origTop: Number.parseFloat(el.style.top || "0") || 0, wasStatic: getComputedStyle(el).position === "static" })),
    };
    hideEl(hoverBox); clearLayer(measureLayer);
    return true;
  }, false);

  const drawDragGuides = (rect, primaryEl, draggedSet) => {
    if (!guideLayer) return;
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    let drew = false;
    if (Math.abs(cx - window.innerWidth / 2) <= 6) { addOverlayLine(guideLayer, Math.round(window.innerWidth / 2), 0, 1, window.innerHeight, ""); drew = true; }
    if (Math.abs(cy - window.innerHeight / 2) <= 6) { addOverlayLine(guideLayer, 0, Math.round(window.innerHeight / 2), window.innerWidth, 1, ""); drew = true; }
    let nearest = null, nearestDist = Infinity;
    for (const sib of Array.from(primaryEl.parentElement?.children || [])) {
      if (draggedSet.has(sib) || isPickUi(sib)) continue;
      const sr = sib.getBoundingClientRect();
      if (sr.width === 0 && sr.height === 0) continue;
      const scx = sr.left + sr.width / 2, scy = sr.top + sr.height / 2, dist = Math.hypot(cx - scx, cy - scy);
      if (dist < nearestDist) { nearestDist = dist; nearest = sr; }
      if (Math.abs(cx - scx) <= 6) { addOverlayLine(guideLayer, Math.round(scx), Math.round(Math.min(rect.top, sr.top)), 1, Math.max(1, Math.max(rect.bottom, sr.bottom) - Math.min(rect.top, sr.top)), ""); drew = true; }
      if (Math.abs(cy - scy) <= 6) { addOverlayLine(guideLayer, Math.round(Math.min(rect.left, sr.left)), Math.round(scy), Math.max(1, Math.max(rect.right, sr.right) - Math.min(rect.left, sr.left)), 1, ""); drew = true; }
    }
    if (nearest) { addRectBox(guideLayer, nearest, "box-shadow:0 0 0 1px rgba(239,68,68,0.65);"); drew = true; }
    if (drew) guideLayer.style.display = "block";
  };

  window.__laneDragMoveAt = (x, y) => safe(() => {
    if (!dragState || dragState.items.length === 0) return;
    const dx = Math.round(x - dragState.startX), dy = Math.round(y - dragState.startY);
    dragState.moved = true;
    for (const item of dragState.items) {
      if (!item.el.isConnected) continue;
      if (item.wasStatic && !item.el.style.position) item.el.style.position = "relative";
      item.el.style.left = `${item.origLeft + dx}px`; item.el.style.top = `${item.origTop + dy}px`;
    }
    renderSelectionBoxes(); clearLayer(guideLayer);
    if (!dragState.el.isConnected) return;
    const draggedEls = dragState.items.map((i) => i.el), rect = unionRect(draggedEls);
    if (rect) drawDragGuides(rect, dragState.el, new Set(draggedEls));
  });

  window.__laneDragEnd = () => safe(() => {
    clearLayer(guideLayer);
    if (!dragState) return;
    const finished = dragState; dragState = null;
    if (!finished.items.some((i) => i.el.isConnected)) return;
    renderSelectionBoxes();
    if (finished.moved) commitDomEdit("position", selectedEls);
  });

  const axisMid = (a0, a1, b0, b1) => {
    const lo = Math.max(a0, b0), hi = Math.min(a1, b1);
    return Math.round(hi > lo ? (lo + hi) / 2 : (a0 + a1) / 2);
  };
  const measureAxis = (a0, a1, b0, b1, cross, horiz) => {
    let start, len;
    if (b0 >= a1) { start = a1; len = b0 - a1; }
    else if (a0 >= b1) { start = b1; len = a0 - b1; }
    else { start = Math.min(a0, b0); len = Math.abs(a0 - b0); }
    const dist = Math.round(len);
    if (dist <= 0) return;
    if (horiz) addOverlayLine(measureLayer, start, cross, dist, 1, `${dist}px`);
    else addOverlayLine(measureLayer, cross, start, 1, dist, `${dist}px`);
  };

  window.__laneAltMeasureAt = (x, y) => safe(() => {
    clearLayer(measureLayer);
    if (!pickEnabled || selectedEls.length === 0 || !isNonNegPoint(x, y)) return;
    ensureBoxes();
    const target = normalizePickTarget(x, y);
    if (!target || selectedEls.includes(target) || !measureLayer) return;
    const a = unionRect(selectedEls), b = target.getBoundingClientRect();
    if (!a || (b.width === 0 && b.height === 0)) return;
    addRectBox(measureLayer, b, "box-shadow:0 0 0 1px #ef4444;");
    measureAxis(a.left, a.right, b.left, b.right, axisMid(a.top, a.bottom, b.top, b.bottom), true);
    measureAxis(a.top, a.bottom, b.top, b.bottom, axisMid(a.left, a.right, b.left, b.right), false);
    measureLayer.style.display = "block";
  });

  const collectThemeColors = () => {
    const map = new Map(), rootStyles = getComputedStyle(document.documentElement), probe = document.createElement("span");
    probe.style.display = "none"; document.body.appendChild(probe);
    for (const prop of rootStyles) {
      if (!prop.startsWith("--") || !CSS.supports("color", rootStyles.getPropertyValue(prop).trim())) continue;
      probe.style.color = `var(${prop})`;
      const color = getComputedStyle(probe).color;
      if (!map.has(color)) map.set(color, prop);
    }
    probe.remove();
    return map;
  };
  const resourceUrl = (value) => {
    const url = new URL(value, document.baseURI);
    return url.origin === location.origin ? url.pathname + url.search + url.hash : url.href;
  };
  const cloneWithInlineStyles = (source, themeColors) => {
    const clone = source.cloneNode(true);
    const originals = [source, ...source.querySelectorAll("*")], copies = [clone, ...clone.querySelectorAll("*")];
    originals.forEach((el, idx) => {
      const copy = copies[idx], cs = getComputedStyle(el);
      for (const prop of cs) {
        if (prop.startsWith("--")) continue;
        const val = cs.getPropertyValue(prop).split(location.origin).join("");
        const tok = (prop === "color" || prop.endsWith("-color") || prop === "fill" || prop === "stroke") ? themeColors.get(val) : null;
        copy.style.setProperty(prop, tok ? `var(${tok}, ${val})` : val);
      }
      copy.removeAttribute("contenteditable");
      for (const attr of ["src", "href", "poster"]) { const val = el.getAttribute(attr); if (val && !val.startsWith("#")) copy.setAttribute(attr, resourceUrl(val)); }
      if (el instanceof HTMLImageElement && el.currentSrc) { copy.setAttribute("src", resourceUrl(el.currentSrc)); copy.removeAttribute("srcset"); }
    });
    clone.querySelectorAll("script,[data-lane-pick-ui]").forEach((n) => n.remove());
    return clone.outerHTML;
  };

  let lastCopiedEls = [];
  let lastPastedEls = [];
  const NON_CONTAINER_PASTE_SELECTOR =
    "p,h1,h2,h3,h4,h5,h6,span,a,button,label,li,dt,dd,td,th,small,strong,em,b,i,u,code,pre,blockquote,img,svg,input,textarea,select,option,video,audio,canvas,iframe,br,hr,area,embed,link,meta,source,track,wbr";

  window.__laneCopyPath = (selectorOrList, cut = false) => safe(() => {
    const sources = topLevelOnly(resolveSelectors(selectorOrList));
    if (sources.length === 0) return;
    lastCopiedEls = sources;
    const themeColors = collectThemeColors(), selectors = sources.map(cssSelector);
    postToHost({ type: "design:element-copy", html: sources.map((s) => cloneWithInlineStyles(s, themeColors)).join("\n") });
    if (cut) postToHost({ type: "design:delete-element", selector: selectors[0], selectors });
  });

  const remapPastedIds = (elements) => {
    const ids = new Map(), used = new Set();
    for (const el of elements) {
      if (!el.id) continue;
      let suffix = 1, nextId = `${el.id}-copy`;
      while (document.getElementById(nextId) || used.has(nextId)) nextId = `${el.id}-copy-${++suffix}`;
      ids.set(el.id, nextId); used.add(nextId); el.id = nextId;
    }
    for (const el of elements) {
      for (const attr of ["for", "aria-labelledby", "aria-describedby", "aria-controls", "headers"]) {
        const val = el.getAttribute(attr);
        if (val) el.setAttribute(attr, val.split(/\s+/).map((id) => ids.get(id) || id).join(" "));
      }
      const href = el.getAttribute("href");
      if (href?.startsWith("#") && ids.has(href.slice(1))) el.setAttribute("href", `#${ids.get(href.slice(1))}`);
    }
  };

  const shouldPasteAsSibling = (target) => {
    if (!target || target === document.body || target === document.documentElement || target.tagName === "MAIN") return false;
    if (!target.parentElement || target.parentElement === document.documentElement) return false;
    return target.matches(NON_CONTAINER_PASTE_SELECTOR) || lastCopiedEls.includes(target) || lastPastedEls.includes(target);
  };

  const insertPastedClones = (topClones, selector) => {
    const raw = selector ? document.querySelector(selector) : null;
    const target = raw && !isPickUi(raw) ? raw : null;
    if (target && shouldPasteAsSibling(target)) {
      let after = target;
      for (const clone of topClones) {
        target.parentElement.insertBefore(clone, after.nextSibling);
        after = clone;
      }
      return;
    }
    const container = target && !target.matches(NON_CONTAINER_PASTE_SELECTOR)
      ? target : (document.querySelector("main") || document.body);
    for (const clone of topClones) container.appendChild(clone);
  };

  window.__lanePasteElement = (html, selector) => safe(() => {
    const template = document.createElement("template");
    template.innerHTML = html;
    const topClones = Array.from(template.content.children);
    if (topClones.length === 0) return;
    remapPastedIds(topClones.flatMap((c) => [c, ...c.querySelectorAll("*")]));
    insertPastedClones(topClones, selector);
    lastPastedEls = topClones;
    selectedEls = topClones;
    renderSelectionBoxes(); commitDomEdit("paste", topClones, true);
  });

  window.__laneDuplicatePath = (selectorOrList) => safe(() => {
    const clones = [];
    for (const el of topLevelOnly(resolveSelectors(selectorOrList))) {
      if (!el.parentNode) continue;
      const clone = el.cloneNode(true);
      if (clone instanceof Element) { if (clone.id) clone.removeAttribute("id"); el.parentNode.insertBefore(clone, el.nextSibling); clones.push(clone); }
    }
    if (clones.length === 0) return;
    selectedEls = clones;
    renderSelectionBoxes(); commitDomEdit("duplicate", clones, true);
  });

  const GOOGLE_FONT_SPECS = {
    inter: "Inter:wght@300;400;500;600;700", "plus jakarta sans": "Plus+Jakarta+Sans:wght@300;400;500;600;700",
    "dm sans": "DM+Sans:wght@300;400;500;600;700", "space grotesk": "Space+Grotesk:wght@300;400;500;600;700",
    "instrument serif": "Instrument+Serif:ital@0;1", newsreader: "Newsreader:ital,wght@0,400;0,500;0,600;1,400",
    "playfair display": "Playfair+Display:wght@400;500;600;700", "jetbrains mono": "JetBrains+Mono:wght@400;500;600;700",
    "ibm plex sans": "IBM+Plex+Sans:wght@300;400;500;600;700", manrope: "Manrope:wght@300;400;500;600;700", outfit: "Outfit:wght@300;400;500;600;700",
  };
  const ensureGoogleFontLoaded = (fontFamilyValue) => safe(() => {
    const primary = String(fontFamilyValue || "").split(",")[0].replace(/["']/g, "").trim().toLowerCase();
    const spec = GOOGLE_FONT_SPECS[primary];
    if (!spec || !document.head || document.head.querySelector(`link[data-lane-font="${primary}"]`)) return;
    const link = document.createElement("link");
    link.rel = "stylesheet"; link.href = `https://fonts.googleapis.com/css2?family=${spec}&display=swap`;
    link.setAttribute("data-lane-font", primary); document.head.appendChild(link);
  });

  const patchStyles = (selectorOrList, stylesObj, commit = true) => safe(() => {
    const entries = Object.entries(stylesObj || {}), targets = resolveSelectors(selectorOrList).filter((el) => el instanceof HTMLElement);
    if (entries.length === 0 || targets.length === 0) return;
    if (selectedEls.length === 0) selectedEls = targets;
    for (const [prop, val] of entries) {
      if (prop === "fontFamily" || prop === "font-family") ensureGoogleFontLoaded(val);
      for (const el of targets) { if (prop.includes("-")) el.style.setProperty(prop, String(val)); else el.style[prop] = String(val); }
    }
    renderSelectionBoxes();
    if (commit) commitDomEdit(entries[0][0], selectedEls.length > 0 ? selectedEls : targets);
  });
  window.__lanePatchStyles = patchStyles;
  window.__lanePatchStyle = (sel, prop, val) => patchStyles(sel, { [prop]: val }, true);

  const QUICK_ADD_SPECS = {
    text: { tag: "p", text: "New text", css: "font-size:14px;margin:8px 0;" },
    button: { tag: "button", text: "Action", attrs: { type: "button" }, css: "padding:8px 14px;border-radius:8px;border:1px solid var(--border-subtle, #e5e5e7);background-color:var(--color-action-primary-bg, #18181a);color:var(--color-action-primary-text, #ffffff);font-size:13px;" },
    card: { tag: "div", text: "Card", css: "padding:16px;border-radius:12px;border:1px solid var(--border-subtle, #e5e5e7);background-color:var(--color-surface-1, #ffffff);" },
    image: { tag: "div", text: "Image", attrs: { "data-media-slot": "1" }, css: "height:120px;border-radius:8px;background-color:var(--color-surface-inset, #ececec);display:flex;align-items:center;justify-content:center;font-size:12px;" },
  };
  window.__laneQuickAdd = (selector, kind) => safe(() => {
    const spec = QUICK_ADD_SPECS[kind];
    if (!spec) return;
    const base = (selector ? document.querySelector(selector) : null) || primarySelected() || document.body;
    const host = base instanceof HTMLElement && !NON_TEXT_TAGS.has(base.tagName) ? base : base?.parentElement || document.body;
    if (!host) return;
    const created = document.createElement(spec.tag);
    created.textContent = spec.text; created.style.cssText = spec.css;
    for (const [k, v] of Object.entries(spec.attrs || {})) created.setAttribute(k, v);
    host.appendChild(created);
    selectedEls = [created];
    renderSelectionBoxes(); commitDomEdit("quickAdd", [created], true);
  });

  window.__laneRefreshPicked = () => {
    const connected = selectedEls.filter(isSelectable);
    if (connected.length === 0) return;
    selectedEls = connected; renderSelectionBoxes();
    postToHost({ type: "design:picked", framePath: location.pathname, elements: connected.map(summarize) });
  };

  // Pause continuous CSS/Web animations & early-shim timers during pan/zoom, vector stage cover,
  // modal cover, or static canvas editing without disabling pointer hover boxes when only motion is paused.
  const pausedWebAnims = new Set();
  let effectiveMotionPaused = false, motionPauseStyleEl = null;
  const pauseRunningAnimations = () => safe(() => {
    if (typeof document.getAnimations !== "function") return;
    const hasTrans = typeof CSSTransition === "function";
    for (const anim of document.getAnimations()) {
      if (!anim || anim.playState !== "running" || (hasTrans && anim instanceof CSSTransition)) continue;
      anim.pause(); pausedWebAnims.add(anim);
    }
  });
  const syncMotionPaused = () => {
    const next = Boolean(canvasPaused || motionPaused);
    if (next === effectiveMotionPaused) return;
    effectiveMotionPaused = next;
    safe(() => { if (typeof window.__lanePauseTimers === "function") window.__lanePauseTimers(next); });
    if (next) {
      if (!motionPauseStyleEl?.isConnected) {
        motionPauseStyleEl = mkUi("", document.head || document.documentElement, "*,*::before,*::after{animation-play-state:paused!important;}", "style");
        motionPauseStyleEl.setAttribute("data-lane-motion-pause", "1");
      }
      pauseRunningAnimations();
    } else {
      if (motionPauseStyleEl?.isConnected) motionPauseStyleEl.remove();
      for (const anim of pausedWebAnims) safe(() => anim.play());
      pausedWebAnims.clear();
    }
  };
  window.__laneSetCanvasPaused = (paused) => {
    const next = Boolean(paused);
    if (next === canvasPaused) return;
    canvasPaused = next;
    syncMotionPaused();
  };
  window.__laneSetMotionPaused = (paused) => {
    const next = Boolean(paused);
    if (next === motionPaused) return;
    motionPaused = next;
    syncMotionPaused();
  };

  const patchedTokenVars = new Set();
  window.__lanePatchTokenVar = (cssVar, hex) => safe(() => {
    if (typeof cssVar !== "string" || !cssVar.startsWith("--")) return;
    patchedTokenVars.add(cssVar);
    document.documentElement.style.setProperty(cssVar, String(hex));
    window.__laneRefreshPicked?.();
  });

  const findSystemStyleNodes = () => {
    const out = [];
    for (const node of Array.from(document.querySelectorAll("style[data-lane-inlined-href], link[rel='stylesheet'][href]"))) {
      const href = node.getAttribute("data-lane-inlined-href") || node.getAttribute("href") || "";
      const clean = href.split("?")[0] || "";
      if (clean.endsWith("tokens.css")) out.push({ node, file: "tokens.css" });
      else if (clean.endsWith("system.css")) out.push({ node, file: "system.css" });
    }
    return out;
  };

  const applyFetchedSystemStyle = (node, file, css) => {
    if (node.tagName === "STYLE") { node.textContent = css; return; }
    let live = document.head?.querySelector(`style[data-lane-live-tokens="${file}"]`);
    if (!live) {
      live = document.createElement("style");
      live.setAttribute("data-lane-live-tokens", file);
      node.insertAdjacentElement("afterend", live);
    }
    live.textContent = css;
  };

  let styleSyncSeq = 0;
  window.__laneSyncSystemStylesheets = async (nextURL) => {
    const seq = ++styleSyncSeq;
    try {
      const next = new URL(nextURL, location.href);
      const match = /^(\/design-files\/[^/]+\/)/.exec(next.pathname);
      if (!match) return false;
      const base = `${next.origin}${match[1]}_system/`;
      const rev = next.searchParams.get("v") || String(Date.now());
      const targets = findSystemStyleNodes();
      const files = Array.from(new Set(targets.map((t) => t.file)));
      const fetched = new Map();
      await Promise.all(files.map(async (file) => {
        const res = await fetch(`${base}${file}?v=${encodeURIComponent(rev)}`, { cache: "no-store" });
        if (res.ok) fetched.set(file, await res.text());
      }));
      if (seq !== styleSyncSeq) return true;
      for (const v of patchedTokenVars) document.documentElement.style.removeProperty(v);
      patchedTokenVars.clear();
      for (const { node, file } of targets) {
        if (fetched.has(file)) applyFetchedSystemStyle(node, file, fetched.get(file));
      }
      history.replaceState(history.state, "", next.href);
      if (primarySelected()?.isConnected) bridgeRaf(() => window.__laneRefreshPicked?.());
      return true;
    } catch {
      return false;
    }
  };

  window.__laneSetTheme = (mode) => {
    const m = mode === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = m;
    document.documentElement.classList.toggle("dark", m === "dark");
    document.documentElement.classList.toggle("light", m === "light");
    document.documentElement.classList.toggle("theme-dark", m === "dark");
    document.documentElement.classList.toggle("theme-light", m === "light");
    document.documentElement.style.colorScheme = m;
    if (primarySelected()?.isConnected) bridgeRaf(() => window.__laneRefreshPicked?.());
  };

  const syncSelectedBox = () => { if (selectedEls.length > 0 && selectBox?.style.display === "block") renderSelectionBoxes(); };
  let emitLayersTimer = null, initialLayersEmitted = false;
  const scheduleEmitLayers = (delayMs = 120) => {
    if (emitLayersTimer) clearTimeout(emitLayersTimer);
    emitLayersTimer = setTimeout(() => { emitLayersTimer = null; initialLayersEmitted = true; emitLayers(); }, delayMs);
  };
  window.__lanePrepareViewportResize = prepareViewportResize;

  window.addEventListener("scroll", syncSelectedBox, true);
  window.addEventListener("resize", () => { syncImageDecoding(); syncSelectedBox(); if (initialLayersEmitted) scheduleEmitLayers(180); });

  // Prevent WebView2 / WebKitGTK from navigating away when OS files are dragged onto a frame.
  const isFileDrag = (e) => {
    const types = e?.dataTransfer?.types;
    return Boolean(types && (typeof types.includes === "function" ? types.includes("Files") : Array.from(types).includes("Files")));
  };
  window.addEventListener("dragover", (e) => { if (isFileDrag(e)) e.preventDefault(); }, false);
  window.addEventListener("drop", (e) => { if (isFileDrag(e)) e.preventDefault(); }, false);

  const onDomReady = () => {
    syncImageDecoding();
    emitPreviewStates();
    if (document.readyState === "complete") scheduleEmitLayers(120);
    else { window.addEventListener("load", () => { syncImageDecoding(); scheduleEmitLayers(120); }, { once: true }); scheduleEmitLayers(400); }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", onDomReady, { once: true });
  else onDomReady();
})();
