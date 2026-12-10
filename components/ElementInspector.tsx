import { cleanup, colorScheme, signal, Text, token, View } from "nsh";
import { Button, Slider, type SelectItem, type SliderValue } from "nsh/base";
import { ColorTokenPopover } from "./ColorTokenPopover";
import { SaveComponentBar } from "./ComponentLibrarySection";
import { studioTokensForProject } from "../store";
import type { PickedElement } from "../types";
import {
  formatShortcut,
  toolTooltip,
  UiButton,
  UiIcon,
  UiIconButton,
  UiInput,
  UiPillField,
  UiPropRow,
  UiSegmented,
  UiSelect,
  UiPopover,
  SQUIRCLE,
} from "../ui";

const BLUR_PRESETS: Array<{ label: string; px: number }> = [
  { label: "0", px: 0 },
  { label: "8", px: 8 },
  { label: "16", px: 16 },
  { label: "24", px: 24 },
  { label: "32", px: 32 },
];

function parseBlurPx(raw: string): number {
  const match = raw.match(/blur\(\s*([\d.]+)\s*px\s*\)/i);
  if (!match) return 0;
  const n = Number.parseFloat(match[1] ?? "0");
  return Number.isFinite(n) ? Math.max(0, Math.min(64, Math.round(n))) : 0;
}

function parseSaturatePct(raw: string): number {
  const match = raw.match(/saturate\(\s*([\d.]+)\s*(%)?\s*\)/i);
  if (!match) return 100;
  const n = Number.parseFloat(match[1] ?? "100");
  if (!Number.isFinite(n)) return 100;
  let pct: number;
  if (match[2] === "%") {
    pct = n;
  } else {
    pct = n <= 5 ? n * 100 : n;
  }
  return Math.max(0, Math.min(300, Math.round(pct)));
}

function buildFilterString(raw: string, nextBlurPx: number, nextSaturatePct?: number): string {
  const stripped = raw
    .replace(/blur\([^)]*\)/gi, "")
    .replace(nextSaturatePct !== undefined ? /saturate\([^)]*\)/gi : /$^/, "")
    .replace(/\s+/g, " ")
    .trim();
  const parts: string[] = [];
  if (nextBlurPx > 0) parts.push(`blur(${nextBlurPx}px)`);
  if (nextSaturatePct !== undefined && nextSaturatePct !== 100) {
    parts.push(`saturate(${nextSaturatePct}%)`);
  }
  if (stripped && stripped.toLowerCase() !== "none") {
    parts.push(stripped);
  }
  return parts.length > 0 ? parts.join(" ") : "none";
}

const RADIUS_PRESETS: Array<{ label: string; value: string; num: number }> = [
  { label: "0", value: "0px", num: 0 },
  { label: "8", value: "8px", num: 8 },
  { label: "12", value: "12px", num: 12 },
  { label: "16", value: "16px", num: 16 },
  { label: "Pill", value: "9999px", num: 9999 },
];

const WEIGHT_PRESETS: Array<{ value: string; label: string }> = [
  { value: "300", label: "Light" },
  { value: "400", label: "Regular" },
  { value: "500", label: "Medium" },
  { value: "600", label: "SemiBold" },
  { value: "700", label: "Bold" },
];

export const FONT_FAMILY_PRESETS: Array<{ label: string; value: string }> = [
  { label: "System Sans-Serif", value: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif" },
  { label: "Inter", value: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif" },
  { label: "Plus Jakarta Sans", value: "'Plus Jakarta Sans', -apple-system, sans-serif" },
  { label: "DM Sans", value: "'DM Sans', -apple-system, sans-serif" },
  { label: "Space Grotesk", value: "'Space Grotesk', -apple-system, sans-serif" },
  { label: "Manrope", value: "'Manrope', -apple-system, sans-serif" },
  { label: "IBM Plex Sans", value: "'IBM Plex Sans', -apple-system, sans-serif" },
  { label: "Outfit", value: "'Outfit', -apple-system, sans-serif" },
  { label: "Instrument Serif", value: "'Instrument Serif', Georgia, serif" },
  { label: "Newsreader", value: "'Newsreader', Georgia, serif" },
  { label: "Playfair Display", value: "'Playfair Display', Georgia, serif" },
  { label: "Georgia", value: "Georgia, 'Times New Roman', serif" },
  { label: "JetBrains Mono", value: "'JetBrains Mono', ui-monospace, monospace" },
  { label: "System Monospace", value: "ui-monospace, 'SF Mono', Menlo, monospace" },
];

export function primaryFontLabel(raw: string | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "System Sans-Serif";
  const first = s.split(",")[0]?.replace(/["']/g, "").trim() ?? "";
  if (!first) return "System Sans-Serif";
  const lower = first.toLowerCase();
  if (
    lower === "-apple-system" ||
    lower === "blinkmacsystemfont" ||
    lower === "system-ui" ||
    lower === "sans-serif" ||
    lower === "sf pro text" ||
    lower === "sf pro display" ||
    lower === "-webkit-standard"
  ) {
    return "System Sans-Serif";
  }
  if (lower === "ui-monospace" || lower === "monospace" || lower === "sf mono" || lower === "menlo") {
    return "System Monospace";
  }
  const matched = FONT_FAMILY_PRESETS.find((p) => p.label.toLowerCase() === lower);
  return matched ? matched.label : first;
}

function parseLetterSpacingPct(raw: string | undefined, fontSizePx: number): number {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "normal") return 0;
  const n = Number.parseFloat(trimmed);
  if (!Number.isFinite(n)) return 0;
  if (trimmed.endsWith("em")) return Math.round(n * 100);
  // Computed CSS letterSpacing is returned in px; convert to % of fontSize.
  return Math.round((n / Math.max(1, fontSizePx)) * 100);
}

const TEXT_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "span",
  "a",
  "button",
  "label",
  "li",
  "strong",
  "em",
]);

function hexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
}

export function rgbToHex(raw: string): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower === "transparent" || lower === "none" || lower.startsWith("var(")) {
    return s;
  }
  const shortHex = /^#([0-9a-f]{3})$/i.exec(s);
  if (shortHex) {
    const [r, g, b] = shortHex[1].split("");
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  if (/^#[0-9a-f]{6}$/i.test(s)) {
    return s.toUpperCase();
  }
  if (/^#[0-9a-f]{8}$/i.test(s)) {
    const upper = s.toUpperCase();
    return upper.endsWith("FF") ? upper.slice(0, 7) : upper;
  }
  const rgbMatch =
    /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
      s,
    );
  if (rgbMatch) {
    const r = Number.parseFloat(rgbMatch[1]);
    const g = Number.parseFloat(rgbMatch[2]);
    const b = Number.parseFloat(rgbMatch[3]);
    const alphaRaw = rgbMatch[4];
    if (alphaRaw !== undefined) {
      const a = alphaRaw.endsWith("%")
        ? Number.parseFloat(alphaRaw) / 100
        : Number.parseFloat(alphaRaw);
      if (Number.isFinite(a) && a <= 0) {
        return "transparent";
      }
    }
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
    }
  }
  return s;
}

export function resolveTokenLabel(slug: string, rawColor: string): string | null {
  const s = (rawColor ?? "").trim();
  if (!s || s.toLowerCase() === "transparent" || s.toLowerCase() === "none") {
    return null;
  }
  const snap = studioTokensForProject(slug);
  const varMatch = /^var\(\s*(--[a-z0-9-]+)\s*(?:,[^)]+)?\)$/i.exec(s);
  if (varMatch) {
    const cssVar = varMatch[1];
    const found = snap.roles.find((r) => r.cssVar === cssVar);
    return found?.label ?? null;
  }
  const normalized = rgbToHex(s).toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(normalized)) return null;

  const isDark = colorScheme() === "dark";
  const exactInActiveMode = snap.roles.find((r) =>
    isDark
      ? r.darkHex.toUpperCase() === normalized
      : r.lightHex.toUpperCase() === normalized,
  );
  if (exactInActiveMode) return exactInActiveMode.label;

  const exactInOtherMode = snap.roles.find((r) =>
    isDark
      ? r.lightHex.toUpperCase() === normalized
      : r.darkHex.toUpperCase() === normalized,
  );
  return exactInOtherMode?.label ?? null;
}

function parsePx(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function parseOpacityPct(raw: string | undefined): number {
  if (!raw) return 100;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(100, Math.round(n <= 1 ? n * 100 : n)));
}

function sliderNumber(val: SliderValue): number {
  return Array.isArray(val) ? (val[0] ?? 0) : val;
}

export function ElementInspector(props: {
  slug: string;
  frameFile?: string;
  element: PickedElement;
  selectedCount?: number;
  disabled?: boolean;
  agentWorking?: boolean;
  onClear: () => void;
  onCopy: () => void;
  onDelete: (selector: string) => void;
  onPatchStyle: (selector: string, prop: string, value: string) => void;
  onPatchStyles?: (
    selector: string,
    styles: Record<string, string>,
    opts?: { commit?: boolean },
  ) => void;
  onQuickAdd: (
    selector: string,
    kind: "text" | "button" | "card" | "image",
  ) => void;
}) {
  const fillTokensOpen = signal(false);
  const textTokensOpen = signal(false);
  const borderTokensOpen = signal(false);
  const blurPopoverOpen = signal(false);
  const blurModeOverride = signal<"backdrop" | "layer" | null>(null);
  const quickAddOpen = signal(false);
  const saveComponentOpen = signal(false);

  const el = () => props.element;
  const styles = () => el().styles;

  const SLIDER_COMMIT_DEBOUNCE_MS = 150;
  let pendingPatch: { selector: string; styles: Record<string, string> } | null = null;
  let pendingPatchTimer: ReturnType<typeof setTimeout> | undefined;

  const commitStyleBatch = (
    selector: string,
    nextStyles: Record<string, string>,
    commit: boolean,
  ) => {
    if (props.disabled) return;
    if (props.onPatchStyles) {
      props.onPatchStyles(selector, nextStyles, { commit });
      return;
    }
    if (commit) {
      for (const [prop, value] of Object.entries(nextStyles)) {
        props.onPatchStyle(selector, prop, value);
      }
    }
  };

  const flushPendingPatch = () => {
    if (pendingPatchTimer !== undefined) {
      clearTimeout(pendingPatchTimer);
      pendingPatchTimer = undefined;
    }
    if (!pendingPatch) return;
    const { selector, styles: queued } = pendingPatch;
    pendingPatch = null;
    commitStyleBatch(selector, queued, true);
  };

  cleanup(() => {
    flushPendingPatch();
  });

  const patchStyles = (nextStyles: Record<string, string>, commit = true) => {
    if (props.disabled) return;
    const selector = el().selector;
    if (pendingPatch && pendingPatch.selector !== selector) {
      flushPendingPatch();
    }
    if (commit) {
      const merged = pendingPatch
        ? { ...pendingPatch.styles, ...nextStyles }
        : nextStyles;
      if (pendingPatchTimer !== undefined) {
        clearTimeout(pendingPatchTimer);
        pendingPatchTimer = undefined;
      }
      pendingPatch = null;
      commitStyleBatch(selector, merged, true);
      return;
    }
    pendingPatch = {
      selector,
      styles: pendingPatch ? { ...pendingPatch.styles, ...nextStyles } : { ...nextStyles },
    };
    commitStyleBatch(selector, nextStyles, false);
    if (pendingPatchTimer !== undefined) clearTimeout(pendingPatchTimer);
    pendingPatchTimer = setTimeout(flushPendingPatch, SLIDER_COMMIT_DEBOUNCE_MS);
  };

  const patch = (prop: string, value: string, commit = true) => {
    patchStyles({ [prop]: value }, commit);
  };

  const radiusNum = () => {
    const raw = parsePx(styles().borderRadius, 0);
    return Math.max(0, Math.min(64, raw));
  };
  const isPillRadius = () => parsePx(styles().borderRadius, 0) >= 999;

  const opacityPct = () => parseOpacityPct(styles().opacity);
  const borderWidthNum = () => parsePx(styles().borderWidth, 0);
  const hasBorder = () => borderWidthNum() > 0;
  const fontSizeNum = () => parsePx(styles().fontSize, 14);
  const lineHeightNum = () => {
    const raw = (styles().lineHeight ?? "").trim().toLowerCase();
    if (!raw || raw === "normal") return Math.round(fontSizeNum() * 1.35);
    return parsePx(raw, Math.round(fontSizeNum() * 1.35));
  };
  const letterSpacingPct = () => parseLetterSpacingPct(styles().letterSpacing, fontSizeNum());
  const fontWeightStr = () => {
    const raw = String(styles().fontWeight || "400").trim().toLowerCase();
    if (raw === "normal") return "400";
    if (raw === "bold") return "700";
    return raw;
  };
  const fontWeightLabel = () =>
    WEIGHT_PRESETS.find((w) => w.value === fontWeightStr())?.label ?? fontWeightStr();
  const activeFontLabel = () => primaryFontLabel(styles().fontFamily);
  const activeFontValue = () => {
    const lbl = activeFontLabel();
    const preset = FONT_FAMILY_PRESETS.find((p) => p.label === lbl);
    return preset
      ? preset.value
      : (styles().fontFamily || FONT_FAMILY_PRESETS[0]?.value || "-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif");
  };
  const fontItems = (): SelectItem[] => {
    const lbl = activeFontLabel();
    const base = FONT_FAMILY_PRESETS.map((p) => ({ value: p.value, title: p.label }));
    if (FONT_FAMILY_PRESETS.some((p) => p.label === lbl)) return base;
    return [{ value: activeFontValue(), title: lbl }, ...base];
  };
  const textAlignVal = (): "left" | "center" | "right" => {
    const raw = (styles().textAlign ?? "left").trim().toLowerCase();
    if (raw === "center") return "center";
    if (raw === "right" || raw === "end") return "right";
    return "left";
  };

  const fillHex = () => rgbToHex(styles().backgroundColor || "");
  const fillToken = () =>
    resolveTokenLabel(props.slug, styles().backgroundColor || "");
  const rawBgImage = () => {
    const v = (styles().backgroundImage || "").trim();
    return v && v.toLowerCase() !== "none" ? v : "";
  };
  const bgImageLabel = () => {
    const v = rawBgImage().toLowerCase();
    if (!v) return "";
    if (v.includes("radial-gradient")) return "Radial gradient";
    if (v.includes("linear-gradient")) return "Linear gradient";
    if (v.includes("conic-gradient")) return "Conic gradient";
    if (v.includes("url(")) return "Image fill";
    return "Background layer";
  };
  const rawBackdropBlur = () => {
    const v = (styles().backdropFilter || "").trim();
    return v && v.toLowerCase() !== "none" ? v : "";
  };
  const rawFilter = () => {
    const v = (styles().filter || "").trim();
    return v && v.toLowerCase() !== "none" ? v : "";
  };
  const activeEffectLabel = () => {
    const parts: string[] = [];
    if (rawBackdropBlur()) parts.push(rawBackdropBlur());
    if (rawFilter()) parts.push(rawFilter());
    return parts.join(" · ");
  };
  const hasBlurFx = () => Boolean(rawBackdropBlur() || rawFilter());
  const blurTargetMode = (): "backdrop" | "layer" => {
    const override = blurModeOverride();
    if (override) return override;
    if (rawBackdropBlur()) return "backdrop";
    if (rawFilter()) return "layer";
    return "backdrop";
  };
  const activeBlurRaw = () =>
    blurTargetMode() === "backdrop" ? rawBackdropBlur() : rawFilter();
  const blurPxNum = () => parseBlurPx(activeBlurRaw());
  const saturatePctNum = () => parseSaturatePct(activeBlurRaw());

  const applyEffectValue = (mode: "backdrop" | "layer", nextValue: string, commit = true) => {
    const cleaned = nextValue.trim() || "none";
    if (mode === "backdrop") {
      patchStyles({ backdropFilter: cleaned, "-webkit-backdrop-filter": cleaned }, commit);
    } else {
      patchStyles({ filter: cleaned }, commit);
    }
  };

  const enableDefaultBlur = () => {
    blurModeOverride.set("backdrop");
    applyEffectValue("backdrop", "blur(16px) saturate(160%)", true);
    blurPopoverOpen.set(true);
  };

  const clearAllBlurFx = () => {
    const next: Record<string, string> = {};
    if (rawBackdropBlur()) {
      next.backdropFilter = "none";
      next["-webkit-backdrop-filter"] = "none";
    }
    if (rawFilter()) {
      next.filter = "none";
    }
    if (Object.keys(next).length > 0) {
      patchStyles(next, true);
    }
    blurPopoverOpen.set(false);
  };

  const borderHex = () =>
    hasBorder() ? rgbToHex(styles().borderColor || "") : "";

  const textHex = () => rgbToHex(styles().color || "");
  const textToken = () => resolveTokenLabel(props.slug, styles().color || "");

  const isTextElement = () =>
    TEXT_TAGS.has(el().tagName.toLowerCase()) ||
    (el().text || "").trim().length > 0;

  const enableDefaultBorder = () => {
    const next: Record<string, string> = {
      borderWidth: "1px",
      borderStyle: "solid",
    };
    const rawBorder = (styles().borderColor ?? "").trim().toLowerCase();
    if (!rawBorder || rawBorder === "transparent" || rawBorder === "none") {
      next.borderColor = "var(--border-subtle)";
    }
    patchStyles(next, true);
  };

  const removeBorder = () => {
    patchStyles({ borderWidth: "0px", borderStyle: "none" }, true);
    borderTokensOpen.set(false);
  };

  return (
    <View testID="element-inspector">
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline px-3 py-2">
        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
          <UiIcon name="Layers" size={12} tone="icon" />
          <Text
            testID="element-inspector-title"
            class={`flex-1 text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
          >
            {props.selectedCount && props.selectedCount > 1
              ? `${props.selectedCount} elements`
              : el().tagName}
          </Text>
        </View>
        <View class="flex-row items-center gap-0.5">
          <UiPopover
            open={quickAddOpen()}
            onOpenChange={(e) => quickAddOpen.set(e.open)}
            placement="bottom"
            align="end"
            offset={4}
            closeOnEscape
            closeOnPressOutside
            popupClass={`w-36 gap-0.5 border p-1 rounded-[10px] ${SQUIRCLE} shadow-md`}
            trigger={
              <Button
                disabled={props.disabled}
                accessibilityLabel="Quick add element"
                tooltip={quickAddOpen() ? undefined : toolTooltip("Quick add element")}
                class={`size-6 items-center justify-center rounded-md ${SQUIRCLE} hover:bg-field disabled:opacity-40`}
                classList={{ "bg-selection-row": quickAddOpen() }}
              >
                <UiIcon name="Plus" size={12.5} tone={quickAddOpen() ? "foreground" : "icon"} />
              </Button>
            }
          >
            <View class="gap-0.5">
              <Button
                onPress={() => {
                  props.onQuickAdd(el().selector, "text");
                  quickAddOpen.set(false);
                }}
                class="h-7 flex-row items-center gap-2 px-2 rounded-md hover:bg-dropdown-hover/15"
              >
                <UiIcon name="Type" size={12} tone="icon" />
                <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">
                  Add text
                </Text>
              </Button>
              <Button
                onPress={() => {
                  props.onQuickAdd(el().selector, "button");
                  quickAddOpen.set(false);
                }}
                class="h-7 flex-row items-center gap-2 px-2 rounded-md hover:bg-dropdown-hover/15"
              >
                <UiIcon name="Square" size={12} tone="icon" />
                <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">
                  Add button
                </Text>
              </Button>
              <Button
                onPress={() => {
                  props.onQuickAdd(el().selector, "card");
                  quickAddOpen.set(false);
                }}
                class="h-7 flex-row items-center gap-2 px-2 rounded-md hover:bg-dropdown-hover/15"
              >
                <UiIcon name="Layers" size={12} tone="icon" />
                <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">
                  Add card
                </Text>
              </Button>
              <Button
                onPress={() => {
                  props.onQuickAdd(el().selector, "image");
                  quickAddOpen.set(false);
                }}
                class="h-7 flex-row items-center gap-2 px-2 rounded-md hover:bg-dropdown-hover/15"
              >
                <UiIcon name="Image" size={12} tone="icon" />
                <Text class="text-foreground text-(--type-control-size)/(--type-control-leading)">
                  Add image
                </Text>
              </Button>
            </View>
          </UiPopover>
          <If when={Boolean(props.frameFile)}>
            <UiIconButton
              testID="save-element-component-btn"
              icon="Component"
              size={12.5}
              active={saveComponentOpen()}
              disabled={props.disabled}
              accessibilityLabel="Save as component"
              tooltip={saveComponentOpen() ? undefined : "Save as component"}
              tooltipPlacement="top"
              onPress={() => saveComponentOpen.update((v) => !v)}
              class="size-6"
            />
          </If>
          <UiIconButton
            icon="Copy"
            size={12.5}
            accessibilityLabel="Copy element"
            tooltip={`Copy element (${formatShortcut("mod+c")})`}
            onPress={props.onCopy}
            class="size-6"
          />
          <UiIconButton
            testID="delete-element"
            icon="Trash2"
            size={12.5}
            accessibilityLabel="Delete element"
            tooltip={`Delete element (${formatShortcut("delete")})`}
            disabled={props.disabled}
            onPress={() => props.onDelete(el().selector)}
            class="size-6"
          />
          <UiButton
            label="Frame"
            size="sm"
            variant="ghost"
            onPress={props.onClear}
          />
        </View>
      </View>

      <If when={Boolean(props.frameFile) && saveComponentOpen()}>
        <SaveComponentBar
          slug={props.slug}
          frameFile={props.frameFile ?? ""}
          selector={el().selector}
          disabled={props.disabled}
          onClose={() => saveComponentOpen.set(false)}
        />
      </If>

      <If when={Boolean(props.disabled)}>
        <View class="flex-row items-center gap-1.5 border-b border-hairline px-3 py-1.5">
          <UiIcon name="Lock" size={11} tone="icon-muted" />
          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
            {props.agentWorking ? "Editing locked while agent works" : "Frame is locked. Unlock to edit."}
          </Text>
        </View>
      </If>

      <View
        testID="inspector-section-layout"
        class="gap-2 border-b border-hairline px-3 py-3"
      >
        <Text class={`text-foreground pb-0.5 text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
          Layout
        </Text>
        <UiPropRow
          label="Width"
          scrub={{
            value: el().rect.width,
            min: 1,
            max: 2560,
            disabled: props.disabled,
            onChange: (w) => patch("width", `${w}px`, false),
          }}
        >
          <UiPillField
            value={String(el().rect.width)}
            unit="px"
            disabled={props.disabled}
            accessibilityLabel="Element width"
            onChange={(val) => {
              const n = Number.parseInt(val, 10);
              if (Number.isFinite(n) && n > 0) {
                patch("width", `${Math.min(2560, n)}px`);
              }
            }}
          />
        </UiPropRow>
        <UiPropRow
          label="Height"
          scrub={{
            value: el().rect.height,
            min: 1,
            max: 2560,
            disabled: props.disabled,
            onChange: (h) => patch("height", `${h}px`, false),
          }}
        >
          <UiPillField
            value={String(el().rect.height)}
            unit="px"
            disabled={props.disabled}
            accessibilityLabel="Element height"
            onChange={(val) => {
              const n = Number.parseInt(val, 10);
              if (Number.isFinite(n) && n > 0) {
                patch("height", `${Math.min(2560, n)}px`);
              }
            }}
          />
        </UiPropRow>
      </View>

      <View
        testID="inspector-section-appearance"
        class="gap-2 border-b border-hairline px-3 py-3"
      >
        <Text class={`text-foreground pb-0.5 text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
          Appearance
        </Text>

        <UiPropRow label="Background">
          <ColorTokenPopover
            slug={props.slug}
            open={fillTokensOpen()}
            onOpenChange={(o) => fillTokensOpen.set(o)}
            value={styles().backgroundColor || ""}
            displayValue={fillHex()}
            tokenLabel={fillToken()}
            placeholder="var(--color-surface-1)"
            triggerLabel="Fill color"
            swatchToggleLabel="Toggle fill token swatches"
            disabled={props.disabled}
            onTextChange={(val) => patch("backgroundColor", val, false)}
            onPick={(val) => patch("backgroundColor", val, true)}
          />
        </UiPropRow>

        <If when={Boolean(rawBgImage())}>
          <UiPropRow label="Gradient">
            <View class="h-7 flex-1 min-w-0 flex-row items-center justify-between gap-1.5 rounded-md border border-hairline bg-field px-2">
              <Text class="flex-1 min-w-0 text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                {bgImageLabel()}
              </Text>
              <UiIconButton
                icon="X"
                size={11}
                accessibilityLabel="Clear background gradient"
                tooltip="Clear gradient or image"
                disabled={props.disabled}
                onPress={() => patch("backgroundImage", "none")}
                class="size-5 shrink-0"
              />
            </View>
          </UiPropRow>
        </If>

        <UiPropRow
          label="Blur / FX"
          trailing={
            <If
              when={!hasBlurFx()}
              else={
                <UiIconButton
                  testID="remove-blur-fx"
                  icon="Minus"
                  size={12}
                  accessibilityLabel="Remove blur and filter"
                  tooltip="Remove blur or filter"
                  disabled={props.disabled}
                  onPress={clearAllBlurFx}
                  class="size-6"
                />
              }
            >
              <UiIconButton
                testID="add-blur-fx"
                icon="Plus"
                size={12}
                accessibilityLabel="Add blur effect"
                tooltip="Add frosted backdrop blur"
                disabled={props.disabled}
                onPress={enableDefaultBlur}
                class="size-6"
              />
            </If>
          }
        >
          <If
            when={hasBlurFx()}
            else={
              <View class={`flex-1 h-7 flex-row items-center px-2.5 bg-field rounded-lg ${SQUIRCLE}`}>
                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                  None
                </Text>
              </View>
            }
          >
            <UiPopover
              open={blurPopoverOpen()}
              onOpenChange={(e) => blurPopoverOpen.set(e.open)}
              placement="bottom"
              align="end"
              offset={4}
              closeOnEscape
              closeOnPressOutside
              popupClass={`w-60 gap-2.5 border p-2.5 shadow-md rounded-xl ${SQUIRCLE}`}
              trigger={
                <Button
                  testID="blur-fx-trigger"
                  disabled={props.disabled}
                  accessibilityLabel="Edit blur and filter"
                  class={`flex-1 min-w-0 h-7 flex-row items-center justify-between gap-1.5 border bg-field px-2 hover:bg-muted rounded-md ${SQUIRCLE}`}
                  classList={{
                    "border-ring": blurPopoverOpen(),
                    "border-hairline": !blurPopoverOpen(),
                  }}
                >
                  <Text
                    testID="blur-fx-value"
                    class="flex-1 min-w-0 text-left text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1"
                  >
                    {activeEffectLabel()}
                  </Text>
                  <UiIcon name="Sliders" size={11} tone="icon-muted" />
                </Button>
              }
            >
              <View testID="blur-fx-popover" class="gap-2.5">
                <UiSegmented<"backdrop" | "layer">
                  dense
                  options={[
                    { id: "backdrop", label: "Backdrop" },
                    { id: "layer", label: "Layer" },
                  ]}
                  value={blurTargetMode()}
                  disabled={props.disabled}
                  onChange={(nextMode) => {
                    const prevMode = blurTargetMode();
                    const prevRaw = activeBlurRaw();
                    blurModeOverride.set(nextMode);
                    if (prevMode !== nextMode && prevRaw) {
                      const nextStyles: Record<string, string> =
                        nextMode === "backdrop"
                          ? { backdropFilter: prevRaw, "-webkit-backdrop-filter": prevRaw, filter: "none" }
                          : { filter: prevRaw, backdropFilter: "none", "-webkit-backdrop-filter": "none" };
                      patchStyles(nextStyles, true);
                    }
                  }}
                />

                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                      Blur
                    </Text>
                    <View class="w-16">
                      <UiPillField
                        value={String(blurPxNum())}
                        unit="px"
                        disabled={props.disabled}
                        accessibilityLabel="Blur radius"
                        onChange={(value) => {
                          const n = Number.parseInt(value, 10);
                          if (Number.isFinite(n) && n >= 0) {
                            const clamped = Math.min(64, n);
                            const mode = blurTargetMode();
                            const nextStr = buildFilterString(
                              activeBlurRaw(),
                              clamped,
                              mode === "backdrop" ? saturatePctNum() : undefined,
                            );
                            applyEffectValue(mode, nextStr);
                          }
                        }}
                      />
                    </View>
                  </View>

                  <Slider
                    value={blurPxNum()}
                    min={0}
                    max={48}
                    step={1}
                    disabled={props.disabled}
                    accessibilityLabel="Blur radius slider"
                    class="w-full"
                    trackClass="h-5 justify-center"
                    indicatorClass="h-1.5 rounded-full bg-slider-track"
                    rangeClass="rounded-full bg-slider-fill"
                    thumbClass="h-3.5 w-5 rounded-full border border-slider-thumb-border bg-switch-thumb shadow-xs"
                    onChange={(e) => {
                      const v = Math.round(sliderNumber(e.value));
                      const mode = blurTargetMode();
                      const nextStr = buildFilterString(
                        activeBlurRaw(),
                        v,
                        mode === "backdrop" ? saturatePctNum() : undefined,
                      );
                      applyEffectValue(mode, nextStr, false);
                    }}
                    onChangeEnd={(e) => {
                      const v = Math.round(sliderNumber(e.value));
                      const mode = blurTargetMode();
                      const nextStr = buildFilterString(
                        activeBlurRaw(),
                        v,
                        mode === "backdrop" ? saturatePctNum() : undefined,
                      );
                      applyEffectValue(mode, nextStr, true);
                    }}
                  />

                  <View class={`flex-row items-center gap-0.5 bg-field p-0.5 rounded-[7px] ${SQUIRCLE}`}>
                    <Each of={BLUR_PRESETS} key={(p) => p.label}>
                      {(preset) => {
                        const active = () => blurPxNum() === preset().px;
                        return (
                          <Button
                            disabled={props.disabled}
                            accessibilityLabel={`Blur ${preset().label}px`}
                            onPress={() => {
                              const mode = blurTargetMode();
                              const nextStr = buildFilterString(
                                activeBlurRaw(),
                                preset().px,
                                mode === "backdrop" ? saturatePctNum() : undefined,
                              );
                              applyEffectValue(mode, nextStr);
                            }}
                            class={`flex-1 h-6 items-center justify-center border rounded-md ${SQUIRCLE}`}
                            classList={{
                              "bg-card border-hairline shadow-[0_1px_2px_rgba(0,0,0,0.06)]": active(),
                              "bg-transparent border-transparent hover:bg-muted/60": !active(),
                            }}
                          >
                            <Text
                              class={`text-(--type-caption-size)/(--type-caption-leading) tabular-nums font-[${token(active() ? "weight-emphasis" : "weight-regular")}]`}
                              classList={{ "text-foreground": active(), "text-muted-foreground": !active() }}
                            >
                              {preset().label}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </View>

                <If when={blurTargetMode() === "backdrop"}>
                  <View class="gap-1">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                        Saturate
                      </Text>
                      <View class="w-16">
                        <UiPillField
                          value={String(saturatePctNum())}
                          unit="%"
                          disabled={props.disabled}
                          accessibilityLabel="Backdrop saturate"
                          onChange={(value) => {
                            const n = Number.parseInt(value, 10);
                            if (Number.isFinite(n) && n >= 0) {
                              const clamped = Math.min(300, n);
                              const nextStr = buildFilterString(activeBlurRaw(), blurPxNum(), clamped);
                              applyEffectValue("backdrop", nextStr);
                            }
                          }}
                        />
                      </View>
                    </View>
                    <Slider
                      value={Math.min(220, Math.max(100, saturatePctNum()))}
                      min={100}
                      max={220}
                      step={5}
                      disabled={props.disabled}
                      accessibilityLabel="Backdrop saturate slider"
                      class="w-full"
                      trackClass="h-5 justify-center"
                      indicatorClass="h-1.5 rounded-full bg-slider-track"
                      rangeClass="rounded-full bg-slider-fill"
                      thumbClass="h-3.5 w-5 rounded-full border border-slider-thumb-border bg-switch-thumb shadow-xs"
                      onChange={(e) => {
                        const v = Math.round(sliderNumber(e.value));
                        const nextStr = buildFilterString(activeBlurRaw(), blurPxNum(), v);
                        applyEffectValue("backdrop", nextStr, false);
                      }}
                      onChangeEnd={(e) => {
                        const v = Math.round(sliderNumber(e.value));
                        const nextStr = buildFilterString(activeBlurRaw(), blurPxNum(), v);
                        applyEffectValue("backdrop", nextStr, true);
                      }}
                    />
                  </View>
                </If>

                <View class="gap-1">
                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                    CSS filter
                  </Text>
                  <UiInput
                    value={activeBlurRaw()}
                    placeholder="blur(16px) saturate(160%)"
                    accessibilityLabel="Custom CSS filter"
                    onChange={(val) => applyEffectValue(blurTargetMode(), val, false)}
                  />
                </View>
              </View>
            </UiPopover>
          </If>
        </UiPropRow>

        <UiPropRow
          label="Radius"
          scrub={{
            value: radiusNum(),
            min: 0,
            max: 64,
            disabled: props.disabled,
            onChange: (v) => patch("borderRadius", `${v}px`, false),
          }}
        >
          <UiPillField
            value={isPillRadius() ? "9999" : String(radiusNum())}
            unit="px"
            disabled={props.disabled}
            accessibilityLabel="Corner radius value"
            onChange={(value) => {
              const n = Number.parseInt(value, 10);
              if (Number.isFinite(n) && n >= 0) {
                patch("borderRadius", `${Math.min(9999, n)}px`);
              }
            }}
          />
        </UiPropRow>

        <View class="px-0.5">
          <Slider
            value={radiusNum()}
            min={0}
            max={64}
            step={1}
            disabled={props.disabled}
            accessibilityLabel="Corner radius"
            class="w-full"
            trackClass="h-5 justify-center"
            indicatorClass="h-1.5 rounded-full bg-slider-track"
            rangeClass="rounded-full bg-slider-fill"
            thumbClass="h-3.5 w-5 rounded-full border border-slider-thumb-border bg-switch-thumb shadow-xs"
            onChange={(e) => {
              const v = Math.round(sliderNumber(e.value));
              patch("borderRadius", `${v}px`, false);
            }}
            onChangeEnd={(e) => {
              const v = Math.round(sliderNumber(e.value));
              patch("borderRadius", `${v}px`, true);
            }}
          />
        </View>

        <View
          class={`flex-row items-center gap-0.5 bg-field p-0.5 rounded-[7px] ${SQUIRCLE}`}
        >
          <Each of={RADIUS_PRESETS} key={(p) => p.label}>
            {(preset) => {
              const active = () =>
                preset().num === 9999
                  ? isPillRadius()
                  : !isPillRadius() && radiusNum() === preset().num;
              return (
                <Button
                  disabled={props.disabled}
                  onPress={() => patch("borderRadius", preset().value)}
                  accessibilityLabel={`Radius ${preset().label}`}
                  class={`flex-1 h-6 items-center justify-center border rounded-md ${SQUIRCLE}`}
                  classList={{
                    "bg-card border-hairline shadow-[0_1px_2px_rgba(0,0,0,0.06)]": active(),
                    "bg-transparent border-transparent hover:bg-muted/60":
                      !active(),
                  }}
                >
                  <Text
                    class={`text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums font-[${token(active() ? "weight-emphasis" : "weight-regular")}]`}
                    classList={{ "text-foreground": active(), "text-muted-foreground": !active() }}
                  >
                    {preset().label}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>

        <UiPropRow
          label="Opacity"
          scrub={{
            value: opacityPct(),
            min: 0,
            max: 100,
            disabled: props.disabled,
            onChange: (pct) =>
              patch("opacity", String(Number((pct / 100).toFixed(2))), false),
          }}
        >
          <UiPillField
            value={String(opacityPct())}
            unit="%"
            disabled={props.disabled}
            accessibilityLabel="Opacity value"
            onChange={(value) => {
              const n = Number.parseInt(value, 10);
              if (Number.isFinite(n)) {
                const pct = Math.max(0, Math.min(100, n));
                patch("opacity", String(Number((pct / 100).toFixed(2))));
              }
            }}
          />
        </UiPropRow>

        <UiPropRow
          label="Border"
          trailing={
            <If
              when={!hasBorder()}
              else={
                <UiIconButton
                  testID="remove-border"
                  icon="Minus"
                  size={12}
                  accessibilityLabel="Remove border"
                  tooltip="Remove border"
                  disabled={props.disabled}
                  onPress={removeBorder}
                  class="size-6"
                />
              }
            >
              <UiIconButton
                testID="add-border"
                icon="Plus"
                size={12}
                accessibilityLabel="Add border"
                tooltip="Add 1px border"
                disabled={props.disabled}
                onPress={enableDefaultBorder}
                class="size-6"
              />
            </If>
          }
        >
          <If
            when={hasBorder()}
            else={
              <View
                class={`flex-1 h-7 flex-row items-center px-2.5 bg-field rounded-lg ${SQUIRCLE}`}
              >
                <Text
                  class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)"
                >
                  None
                </Text>
              </View>
            }
          >
            <View class="flex-1 flex-row items-center gap-1.5">
              <ColorTokenPopover
                slug={props.slug}
                open={borderTokensOpen()}
                onOpenChange={(o) => borderTokensOpen.set(o)}
                value={styles().borderColor || ""}
                displayValue={borderHex()}
                placeholder="var(--border-subtle)"
                triggerLabel="Border color"
                swatchToggleLabel="Toggle border token swatches"
                disabled={props.disabled}
                onTextChange={(val) => patch("borderColor", val, false)}
                onPick={(val) => {
                  const next: Record<string, string> = { borderColor: val };
                  if (borderWidthNum() === 0) {
                    next.borderWidth = "1px";
                    next.borderStyle = "solid";
                  }
                  patchStyles(next, true);
                }}
              />
              <View class="w-14">
                <UiPillField
                  value={String(borderWidthNum())}
                  unit="px"
                  disabled={props.disabled}
                  accessibilityLabel="Border width"
                  onChange={(value) => {
                    const n = Number.parseInt(value, 10);
                    if (Number.isFinite(n) && n >= 0) {
                      const clamped = Math.min(20, n);
                      patch("borderWidth", `${clamped}px`);
                    }
                  }}
                />
              </View>
            </View>
          </If>
        </UiPropRow>
      </View>

      <If when={isTextElement()}>
        <View
          testID="inspector-section-typography"
          class="gap-2 px-3 py-3"
        >
          <Text class={`text-foreground pb-0.5 text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
            Text
          </Text>

          <UiSelect
            items={fontItems()}
            value={activeFontValue()}
            accessibilityLabel="Font family"
            disabled={props.disabled}
            onChange={(ev) => {
              if (ev.value) patch("fontFamily", ev.value);
            }}
            popupClass="w-56 gap-0.5 border p-1 shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
            trigger={
              <Button
                testID="inspector-font-family"
                disabled={props.disabled}
                class={`h-7 w-full flex-row items-center justify-between gap-2 rounded-lg ${SQUIRCLE} bg-field px-2.5 border border-hairline hover:bg-muted focus-visible:border-ring`}
              >
                <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                  <UiIcon name="Type" size={12} tone="icon-muted" />
                  <Text class="flex-1 text-left text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                    {activeFontLabel()}
                  </Text>
                </View>
                <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
              </Button>
            }
          />

          <UiSelect
            items={WEIGHT_PRESETS.map((w) => ({ value: w.value, title: `${w.label} (${w.value})` }))}
            value={fontWeightStr()}
            accessibilityLabel="Font weight"
            disabled={props.disabled}
            onChange={(ev) => {
              if (ev.value) patch("fontWeight", ev.value);
            }}
            popupClass="w-44 gap-0.5 border p-1 shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
            trigger={
              <Button
                testID="inspector-font-weight"
                disabled={props.disabled}
                class={`h-7 w-full flex-row items-center justify-between gap-2 rounded-lg ${SQUIRCLE} bg-field px-2.5 border border-hairline hover:bg-muted focus-visible:border-ring`}
              >
                <Text class="flex-1 text-left text-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                  {fontWeightLabel()}
                </Text>
                <UiIcon name="ChevronDown" size={11} tone="icon-muted" />
              </Button>
            }
          />

          <View class="flex-row items-center gap-1.5">
            <View class="flex-1 min-w-0">
              <UiPillField
                value={String(fontSizeNum())}
                unit="px"
                disabled={props.disabled}
                accessibilityLabel="Font size"
                onChange={(value) => {
                  const n = Number.parseInt(value, 10);
                  if (Number.isFinite(n) && n >= 8 && n <= 160) {
                    patch("fontSize", `${n}px`);
                  }
                }}
              />
            </View>
            <View class="flex-1 min-w-0">
              <UiPillField
                value={String(lineHeightNum())}
                unit="lh"
                disabled={props.disabled}
                accessibilityLabel="Line height"
                onChange={(value) => {
                  const n = Number.parseInt(value, 10);
                  if (Number.isFinite(n) && n >= 8 && n <= 240) {
                    patch("lineHeight", `${n}px`);
                  }
                }}
              />
            </View>
            <View class="flex-1 min-w-0">
              <UiPillField
                value={String(letterSpacingPct())}
                unit="%"
                disabled={props.disabled}
                accessibilityLabel="Letter spacing"
                onChange={(value) => {
                  const n = Number.parseInt(value, 10);
                  if (Number.isFinite(n) && n >= -20 && n <= 60) {
                    patch("letterSpacing", `${(n / 100).toFixed(3)}em`);
                  }
                }}
              />
            </View>
          </View>

          <UiPropRow label="Align">
            <UiSegmented<"left" | "center" | "right">
              dense
              class="flex-1"
              options={[
                { id: "left", label: "Left" },
                { id: "center", label: "Center" },
                { id: "right", label: "Right" },
              ]}
              value={textAlignVal()}
              disabled={props.disabled}
              onChange={(align) => patch("textAlign", align)}
            />
          </UiPropRow>

          <UiPropRow label="Color">
            <ColorTokenPopover
              slug={props.slug}
              open={textTokensOpen()}
              onOpenChange={(o) => textTokensOpen.set(o)}
              value={styles().color || ""}
              displayValue={textHex()}
              tokenLabel={textToken()}
              placeholder="var(--color-text-primary)"
              triggerLabel="Text color"
              swatchToggleLabel="Toggle text token swatches"
              disabled={props.disabled}
              onTextChange={(val) => patch("color", val, false)}
              onPick={(val) => patch("color", val, true)}
            />
          </UiPropRow>
        </View>
      </If>
    </View>
  );
}
