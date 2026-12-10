// Authentic Hugeicons Free (@hugeicons/core-free-icons@4.4.0) 24x24 vector renderer
import { Canvas, type CanvasRenderingContext2D, colorScheme, Path2D, Text, token, View } from "nsh";
import { BRAND_MARKS, type BrandMaskedGradientSpec } from "./brand-icons-data";
import {
  HUGEICONS_DATA,
  type HugeIconPrimitive,
  type IconName,
} from "./hugeicons-data";

export type { IconName };

export type IconTone =
  | "icon"
  | "icon-muted"
  | "foreground"
  | "muted-foreground"
  | "primary-foreground"
  | "accent"
  | "accent-foreground"
  | "live"
  | "destructive"
  | "brand-claude"
  | "brand-codex"
  | "brand-gemini";

function attrNum(attrs: HugeIconPrimitive[1], key: "cx" | "cy" | "r" | "x1" | "y1" | "x2" | "y2" | "x" | "y" | "width" | "height"): number {
  return Number(attrs[key] ?? 0);
}

function drawHugeIconPrimitive(
  cx: CanvasRenderingContext2D,
  [tag, attrs]: HugeIconPrimitive,
): void {
  const isFilled =
    typeof attrs.fill === "string" &&
    attrs.fill.length > 0 &&
    attrs.fill !== "none";

  if (tag === "path" && attrs.d) {
    const p = new Path2D(attrs.d);
    if (isFilled) cx.fill(p);
    else cx.stroke(p);
    return;
  }
  if (tag === "circle") {
    cx.beginPath();
    cx.arc(attrNum(attrs, "cx"), attrNum(attrs, "cy"), attrNum(attrs, "r"), 0, Math.PI * 2);
    if (isFilled) cx.fill();
    else cx.stroke();
    return;
  }
  if (tag === "line") {
    cx.beginPath();
    cx.moveTo(attrNum(attrs, "x1"), attrNum(attrs, "y1"));
    cx.lineTo(attrNum(attrs, "x2"), attrNum(attrs, "y2"));
    cx.stroke();
    return;
  }
  if (tag === "rect") {
    const x = attrNum(attrs, "x");
    const y = attrNum(attrs, "y");
    const w = attrNum(attrs, "width");
    const h = attrNum(attrs, "height");
    if (isFilled) cx.fillRect(x, y, w, h);
    else cx.strokeRect(x, y, w, h);
  }
}

export function UiIcon(props: {
  name: IconName;
  size?: number;
  tone?: IconTone;
  strokeWidth?: number;
}) {
  const sz = () => props.size ?? 14;
  return (
    <Canvas
      style={{ width: sz(), height: sz() }}
      draw={(cx, size) => {
        // Subscribe to colorScheme so icons redraw immediately on Light/Dark toggle.
        void colorScheme();
        const color = token(props.tone ?? "icon");
        const scale = Math.min(size.width, size.height) / 24;
        cx.scale(scale, scale);
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = props.strokeWidth ?? 1.45;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        const primitives: readonly HugeIconPrimitive[] | undefined =
          HUGEICONS_DATA[props.name];
        if (!primitives) return;

        for (const primitive of primitives) {
          drawHugeIconPrimitive(cx, primitive);
        }
      }}
    />
  );
}

const STAR_PATH =
  "M12 2.75l2.82 5.72 6.31.92-4.56 4.45 1.08 6.28L12 17.15l-5.65 2.97 1.08-6.28-4.56-4.45 6.31-.92L12 2.75z";

export function StarIcon(props: {
  size?: number;
  filled?: boolean;
  tone?: IconTone;
  strokeWidth?: number;
}) {
  const sz = () => props.size ?? 12;
  return (
    <Canvas
      style={{ width: sz(), height: sz() }}
      draw={(cx, size) => {
        void colorScheme();
        const color = token(props.tone ?? "icon");
        const scale = Math.min(size.width, size.height) / 24;
        cx.scale(scale, scale);
        cx.strokeStyle = color;
        cx.fillStyle = color;
        cx.lineWidth = props.strokeWidth ?? 1.6;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        const p = new Path2D(STAR_PATH);
        if (props.filled) {
          cx.fill(p);
          cx.stroke(p);
        } else {
          cx.stroke(p);
        }
      }}
    />
  );
}

export const HARNESS_ICON_OPTIONS = [
  { id: "antigravity", label: "Antigravity" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi" },
  { id: "terminal", label: "Default" },
] as const;

function normalizeBrandIconKey(harness: string): string {
  const key = harness.trim().toLowerCase();
  if (key === "grok" || key === "grok-build" || key === "xai") return "grok";
  return harness;
}

function resolveBrandLayerColor(
  layer: (typeof BRAND_MARKS)[string]["layers"][number],
  isDark: boolean,
  inverted: boolean,
): string {
  const hex = isDark ? (layer.hexDark ?? layer.hexLight) : (layer.hexLight ?? layer.hexDark);
  if (hex) return hex;
  const tone = inverted && layer.tone === "foreground"
    ? "primary-foreground"
    : (layer.tone ?? "foreground");
  return token(tone);
}

function drawMaskedBrandGradient(
  cx: CanvasRenderingContext2D,
  vb: number,
  gradSpec: BrandMaskedGradientSpec,
): void {
  cx.save();
  if (gradSpec.offsetY) cx.translate(0, gradSpec.offsetY);
  const clip = new Path2D(gradSpec.clipPath);
  cx.clip(clip);
  cx.fillStyle = gradSpec.baseHex;
  cx.fillRect(-2, -2, vb + 4, vb + 4);
  for (const blob of gradSpec.blobs) {
    const [r, g, b] = blob.rgb;
    const a = blob.alpha ?? 1;
    const grad = cx.createRadialGradient(blob.cx, blob.cy, blob.rInner, blob.cx, blob.cy, blob.rOuter);
    grad.addColorStop(0, `rgba(${r},${g},${b},${a})`);
    grad.addColorStop(0.4, `rgba(${r},${g},${b},${(a * 0.82).toFixed(3)})`);
    grad.addColorStop(0.72, `rgba(${r},${g},${b},${(a * 0.34).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    cx.fillStyle = grad;
    cx.fillRect(blob.cx - blob.rOuter, blob.cy - blob.rOuter, blob.rOuter * 2, blob.rOuter * 2);
  }
  cx.restore();
}

export function HarnessIcon(props: {
  harness: string;
  size?: number;
  inverted?: boolean;
}) {
  const sz = () => props.size ?? 13;
  const brand = () => {
    const key = normalizeBrandIconKey(props.harness);
    return Object.hasOwn(BRAND_MARKS, key) ? BRAND_MARKS[key] : null;
  };
  return (
    <If
      when={brand()}
      else={<UiIcon name="Terminal" size={sz()} tone={props.inverted ? "primary-foreground" : "icon"} />}
    >
      {(spec) => (
        <Canvas
          style={{ width: sz(), height: sz() }}
          draw={(cx, size) => {
            const scheme = colorScheme();
            const isDark = scheme === "dark";
            const vb = spec().viewBox;
            cx.scale(size.width / vb, size.height / vb);

            const mg = spec().maskedGradient;
            if (mg) {
              drawMaskedBrandGradient(cx, vb, mg);
            }

            for (const layer of spec().layers) {
              const color = resolveBrandLayerColor(layer, isDark, Boolean(props.inverted));

              if (layer.roundRect) {
                const { x, y, w, h, r } = layer.roundRect;
                cx.beginPath();
                cx.roundRect(x, y, w, h, r);
                if (layer.mode === "stroke") {
                  cx.strokeStyle = color;
                  cx.lineWidth = layer.strokeWidth ?? 1.75;
                  cx.stroke();
                } else {
                  cx.fillStyle = color;
                  cx.fill();
                }
                continue;
              }

              if (!layer.path) continue;
              const p = new Path2D(layer.path);
              if (layer.mode === "stroke") {
                cx.strokeStyle = color;
                cx.lineWidth = layer.strokeWidth ?? 1.75;
                cx.lineCap = "round";
                cx.lineJoin = "round";
                cx.stroke(p);
              } else {
                cx.fillStyle = color;
                cx.fill(p, layer.fillRule ?? "nonzero");
              }
            }
          }}
        />
      )}
    </If>
  );
}

export function HarnessBadgeIcon(props: {
  harness: string;
  badge?: string | null;
  size?: number;
  compact?: boolean;
  badgeTestID?: string;
}) {
  const iconSize = () => props.size ?? (props.compact ? 15 : 18);
  const boxSize = () => {
    if (props.size === undefined) return props.compact ? 24 : 32;
    const s = props.size;
    if (!props.badge) return Math.ceil(s);
    if (s <= 14) return Math.max(18, Math.ceil(s + 5));
    if (s <= 16) return 24;
    return Math.ceil(s + 10);
  };
  const badgeFont = () => {
    const s = iconSize();
    if (s <= 14) return { fontSize: 7, lineHeight: 8.5 };
    if (s <= 16) return { fontSize: 8.5, lineHeight: 10 };
    return { fontSize: 9.5, lineHeight: 12 };
  };
  const badgeClass = () => {
    const s = iconSize();
    if (s <= 14) return "absolute -bottom-0.5 -right-1 rounded-full bg-card px-0.5";
    if (s <= 16) return "absolute -bottom-0.5 -right-0.5 rounded-full bg-card px-0.5";
    return "absolute bottom-0 right-0 rounded-full bg-card px-0.5";
  };

  return (
    <View
      class="relative shrink-0 items-center justify-center"
      style={{ width: boxSize(), height: boxSize() }}
    >
      <HarnessIcon harness={props.harness} size={iconSize()} />
      <If when={props.badge}>
        {(badge) => (
          <View testID={props.badgeTestID} class={badgeClass()}>
            <Text
              class={`text-muted-foreground line-clamp-1 font-[${token("weight-emphasis")}]`}
              style={badgeFont()}
            >
              {badge()}
            </Text>
          </View>
        )}
      </If>
    </View>
  );
}
