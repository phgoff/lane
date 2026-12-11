import type { DesignDevice, DesignFrame } from "../types";

export const DEVICE_GROUPS = [
  "Phone",
  "Tablet",
  "Desktop",
  "Presentation",
  "Smartwatch",
  "Paper",
  "Social media",
] as const;

export type DeviceGroup = (typeof DEVICE_GROUPS)[number];

export interface DevicePresetSpec {
  id: string;
  label: string;
  group: DeviceGroup;
  device: DesignDevice;
  width: number;
  height: number;
  approximate?: boolean;
  hardwareKind: "handheld" | "window" | "none";
  form?: "phone" | "tablet" | "watch" | "foldable";
  cameraKind?: "pill" | "circle" | "notch" | "sensor-bar" | "none";
  safeTop: number;
  safeBottom: number;
  screenRadius: number;
  bezelPadX: number;
  bezelPadY: number;
  hasHomeIndicator: boolean;
}

export const DEVICE_PROFILES: readonly DevicePresetSpec[] = [
  {
    id: "iphone-18-pro",
    label: "iPhone 18 Pro",
    group: "Phone",
    device: "ios",
    width: 402,
    height: 874,
    hardwareKind: "handheld",
    form: "phone",
    cameraKind: "pill",
    safeTop: 58,
    safeBottom: 24,
    screenRadius: 48,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: true,
  },
  {
    id: "iphone-18-pro-max",
    label: "iPhone 18 Pro Max",
    group: "Phone",
    device: "ios",
    width: 440,
    height: 956,
    hardwareKind: "handheld",
    form: "phone",
    cameraKind: "pill",
    safeTop: 58,
    safeBottom: 24,
    screenRadius: 50,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: true,
  },
  {
    id: "iphone-duo",
    label: "iPhone Duo",
    group: "Phone",
    device: "ios",
    width: 466,
    height: 678,
    hardwareKind: "handheld",
    form: "foldable",
    cameraKind: "circle",
    safeTop: 52,
    safeBottom: 16,
    screenRadius: 40,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: false,
  },
  {
    id: "iphone-duo-open",
    label: "iPhone Duo unfolded",
    group: "Phone",
    device: "ios",
    width: 951,
    height: 669,
    approximate: true,
    hardwareKind: "handheld",
    form: "foldable",
    cameraKind: "none",
    safeTop: 24,
    safeBottom: 16,
    screenRadius: 40,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: false,
  },
  {
    id: "iphone-17",
    label: "iPhone 17",
    group: "Phone",
    device: "ios",
    width: 402,
    height: 874,
    hardwareKind: "handheld",
    form: "phone",
    cameraKind: "pill",
    safeTop: 56,
    safeBottom: 24,
    screenRadius: 46,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: true,
  },
  {
    id: "iphone-air",
    label: "iPhone Air",
    group: "Phone",
    device: "ios",
    width: 420,
    height: 912,
    hardwareKind: "handheld",
    form: "phone",
    cameraKind: "pill",
    safeTop: 56,
    safeBottom: 24,
    screenRadius: 48,
    bezelPadX: 11,
    bezelPadY: 11,
    hasHomeIndicator: true,
  },
  {
    id: "iphone-15",
    label: "iPhone 15",
    group: "Phone",
    device: "ios",
    width: 393,
    height: 852,
    hardwareKind: "handheld",
    form: "phone",
    cameraKind: "pill",
    safeTop: 54,
    safeBottom: 24,
    screenRadius: 44,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: true,
  },
  {
    id: "iphone-13",
    label: "iPhone 13",
    group: "Phone",
    device: "ios",
    width: 390,
    height: 844,
    hardwareKind: "handheld",
    form: "phone",
    cameraKind: "sensor-bar",
    safeTop: 46,
    safeBottom: 24,
    screenRadius: 38,
    bezelPadX: 12,
    bezelPadY: 12,
    hasHomeIndicator: true,
  },
  {
    id: "ipad-pro-11",
    label: "iPad Pro 11-inch",
    group: "Tablet",
    device: "ios",
    width: 834,
    height: 1210,
    hardwareKind: "handheld",
    form: "tablet",
    cameraKind: "circle",
    safeTop: 24,
    safeBottom: 20,
    screenRadius: 24,
    bezelPadX: 16,
    bezelPadY: 16,
    hasHomeIndicator: true,
  },
  {
    id: "ipad-pro-13",
    label: "iPad Pro 13-inch",
    group: "Tablet",
    device: "ios",
    width: 1032,
    height: 1376,
    hardwareKind: "handheld",
    form: "tablet",
    cameraKind: "circle",
    safeTop: 24,
    safeBottom: 20,
    screenRadius: 24,
    bezelPadX: 16,
    bezelPadY: 16,
    hasHomeIndicator: true,
  },
  {
    id: "macbook-pro-14",
    label: "MacBook Pro 14-inch · M6",
    group: "Desktop",
    device: "desktop",
    width: 1512,
    height: 982,
    hardwareKind: "window",
    cameraKind: "notch",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "macbook-pro-16",
    label: "MacBook Pro 16-inch · PROLED XDR",
    group: "Desktop",
    device: "desktop",
    width: 1736,
    height: 1133,
    hardwareKind: "window",
    cameraKind: "pill",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "macbook-neo-13",
    label: "MacBook Neo 13-inch",
    group: "Desktop",
    device: "desktop",
    width: 1204,
    height: 753,
    hardwareKind: "window",
    cameraKind: "circle",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "studio-display",
    label: "Studio Display",
    group: "Desktop",
    device: "desktop",
    width: 2560,
    height: 1440,
    hardwareKind: "window",
    cameraKind: "none",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "studio-display-xdr",
    label: "Studio Display XDR",
    group: "Desktop",
    device: "desktop",
    width: 2560,
    height: 1440,
    hardwareKind: "window",
    cameraKind: "none",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "mac-window",
    label: "Desktop window",
    group: "Desktop",
    device: "desktop",
    width: 1440,
    height: 900,
    hardwareKind: "window",
    cameraKind: "none",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "web",
    label: "Browser",
    group: "Desktop",
    device: "web",
    width: 1280,
    height: 832,
    hardwareKind: "window",
    cameraKind: "none",
    safeTop: 32,
    safeBottom: 0,
    screenRadius: 10,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "presentation-16-9",
    label: "Slide · 16:9",
    group: "Presentation",
    device: "web",
    width: 1920,
    height: 1080,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "presentation-4-3",
    label: "Slide · 4:3",
    group: "Presentation",
    device: "web",
    width: 1024,
    height: 768,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "watch-46",
    label: "Apple Watch Series 12 · 46 mm",
    group: "Smartwatch",
    device: "ios",
    width: 208,
    height: 248,
    hardwareKind: "handheld",
    form: "watch",
    cameraKind: "none",
    safeTop: 14,
    safeBottom: 14,
    screenRadius: 40,
    bezelPadX: 12,
    bezelPadY: 14,
    hasHomeIndicator: false,
  },
  {
    id: "watch-42",
    label: "Apple Watch Series 12 · 42 mm",
    group: "Smartwatch",
    device: "ios",
    width: 187,
    height: 223,
    hardwareKind: "handheld",
    form: "watch",
    cameraKind: "none",
    safeTop: 14,
    safeBottom: 14,
    screenRadius: 36,
    bezelPadX: 11,
    bezelPadY: 13,
    hasHomeIndicator: false,
  },
  {
    id: "paper-a4",
    label: "A4",
    group: "Paper",
    device: "web",
    width: 595,
    height: 842,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "paper-a3",
    label: "A3",
    group: "Paper",
    device: "web",
    width: 842,
    height: 1191,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "paper-letter",
    label: "US Letter",
    group: "Paper",
    device: "web",
    width: 612,
    height: 792,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "social-square",
    label: "Square post",
    group: "Social media",
    device: "web",
    width: 1080,
    height: 1080,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "social-story",
    label: "Story",
    group: "Social media",
    device: "web",
    width: 1080,
    height: 1920,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
  {
    id: "social-landscape",
    label: "Landscape post",
    group: "Social media",
    device: "web",
    width: 1200,
    height: 630,
    hardwareKind: "none",
    safeTop: 0,
    safeBottom: 0,
    screenRadius: 2,
    bezelPadX: 0,
    bezelPadY: 0,
    hasHomeIndicator: false,
  },
];

export const TRAFFIC_LIGHT_COLORS = ["#FF5F57", "#FEBC2E", "#28C840"] as const;
export const CHROME_BEZEL_RIM = "#6E7077";
export const CHROME_BUTTON_FILL = "#8E9097";
export const CHROME_CAMERA_FILL = "#0B0B0D";
export const CHROME_BAR_TEXT_LIGHT = "#141416";
export const CHROME_BAR_TEXT_DARK = "#F4F4F6";
export const DEFAULT_PICKER_HEX = "#111827";

export const COLOR_PICKER_SWATCHES: ReadonlyArray<{ label: string; hex: string }> = [
  { label: "Ink", hex: "#111827" },
  { label: "Slate", hex: "#64748b" },
  { label: "Stone", hex: "#b6b0a7" },
  { label: "Canvas", hex: "#f4f4f5" },
  { label: "White", hex: "#ffffff" },
  { label: "Blue", hex: "#2463eb" },
  { label: "Amber", hex: "#9e6f29" },
  { label: "Emerald", hex: "#10b981" },
  { label: "Rose", hex: "#f43f5e" },
];

export const BEAM_ACCENT_HEX = "#2463eb";
export const BEAM_WARM_HEX = "#f59e0b";
export const BEAM_COOL_HEX = "#6366f1";
export const BEAM_IDLE_HEX = "#94a3b8";

const DEVICE_PROFILE_MAP = new Map<string, DevicePresetSpec>(
  DEVICE_PROFILES.map((profile) => [profile.id, profile]),
);
function requireBuiltInProfile(id: string): DevicePresetSpec {
  const profile = DEVICE_PROFILE_MAP.get(id);
  if (!profile) throw new Error(`Missing built-in device profile: ${id}`);
  return profile;
}
const DEFAULT_MAC_WINDOW_PROFILE = requireBuiltInProfile("mac-window");
const DEFAULT_WEB_PROFILE = requireBuiltInProfile("web");
const DEFAULT_IOS_PROFILE = requireBuiltInProfile("iphone-15");

export function profilesForGroup(group: DeviceGroup): DevicePresetSpec[] {
  return DEVICE_PROFILES.filter((p) => p.group === group);
}

export function getDeviceProfile(profileId: string | undefined, device: DesignDevice): DevicePresetSpec {
  const byId = profileId ? DEVICE_PROFILE_MAP.get(profileId) : undefined;
  if (byId) return byId;
  if (device === "desktop") return DEFAULT_MAC_WINDOW_PROFILE;
  if (device === "web") return DEFAULT_WEB_PROFILE;
  return DEFAULT_IOS_PROFILE;
}

export function chromeOffsets(frame: DesignFrame, chromeEnabled: boolean): {
  kind: "handheld" | "window" | "none";
  padTop: number;
  padRight: number;
  padBottom: number;
  padLeft: number;
  outerRadius: number;
  innerRadius: number;
  spec: DevicePresetSpec;
} {
  const spec = getDeviceProfile(frame.profile, frame.device);
  if (!chromeEnabled || spec.hardwareKind === "none") {
    const r = frame.borderRadius ?? 2;
    return {
      kind: "none",
      padTop: 0,
      padRight: 0,
      padBottom: 0,
      padLeft: 0,
      outerRadius: r,
      innerRadius: Math.max(1, r - 1),
      spec,
    };
  }
  if (spec.hardwareKind === "window") {
    return {
      kind: "window",
      padTop: 32,
      padRight: 0,
      padBottom: 0,
      padLeft: 0,
      outerRadius: 10,
      innerRadius: 0,
      spec,
    };
  }
  return {
    kind: "handheld",
    padTop: spec.bezelPadY,
    padRight: spec.bezelPadX,
    padBottom: spec.bezelPadY,
    padLeft: spec.bezelPadX,
    outerRadius: spec.screenRadius + spec.bezelPadX,
    innerRadius: spec.screenRadius,
    spec,
  };
}

export interface FrameMeasureGuide {
  id: string;
  kind: "distance" | "align";
  axis: "x" | "y";
  x1: number;
  y1: number;
  length: number;
  label?: string;
  dots?: Array<{ x: number; y: number }>;
}

export interface FrameRect {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function snapFrameCoordinates(
  dragged: Pick<FrameRect, "width" | "height">,
  candidateX: number,
  candidateY: number,
  others: readonly Pick<FrameRect, "x" | "y" | "width" | "height">[],
): { x: number; y: number } {
  const SNAP_THRESHOLD = 6;
  const SPACING = 80;
  let snappedX = candidateX;
  let snappedY = candidateY;
  let bestAbsX = SNAP_THRESHOLD + 1;
  let bestAbsY = SNAP_THRESHOLD + 1;
  const draggedRight = candidateX + dragged.width;
  const draggedBottom = candidateY + dragged.height;
  const draggedCenterX = candidateX + dragged.width / 2;
  const draggedCenterY = candidateY + dragged.height / 2;

  const checkX = (diff: number, target: number) => {
    const abs = Math.abs(diff);
    if (abs <= SNAP_THRESHOLD && abs < bestAbsX) {
      bestAbsX = abs;
      snappedX = target;
    }
  };
  const checkY = (diff: number, target: number) => {
    const abs = Math.abs(diff);
    if (abs <= SNAP_THRESHOLD && abs < bestAbsY) {
      bestAbsY = abs;
      snappedY = target;
    }
  };

  for (let i = 0; i < others.length; i++) {
    const other = others[i];
    const oRight = other.x + other.width;
    const oBottom = other.y + other.height;
    const oCenterX = other.x + other.width / 2;
    const oCenterY = other.y + other.height / 2;

    const spaceRight = oRight + SPACING;
    checkX(spaceRight - candidateX, spaceRight);
    const spaceLeft = other.x - dragged.width - SPACING;
    checkX(spaceLeft - candidateX, spaceLeft);

    checkX(other.x - candidateX, other.x);
    checkX(oRight - candidateX, oRight);
    checkX(other.x - draggedRight, other.x - dragged.width);
    checkX(oRight - draggedRight, oRight - dragged.width);
    checkX(oCenterX - draggedCenterX, Math.round(oCenterX - dragged.width / 2));

    checkY(other.y - candidateY, other.y);
    checkY(oBottom - candidateY, oBottom);
    checkY(other.y - draggedBottom, other.y - dragged.height);
    checkY(oBottom - draggedBottom, oBottom - dragged.height);
    checkY(oCenterY - draggedCenterY, Math.round(oCenterY - dragged.height / 2));
  }

  const rx = Math.round(snappedX);
  const ry = Math.round(snappedY);
  return { x: rx === 0 ? 0 : rx, y: ry === 0 ? 0 : ry };
}

interface ActiveFrameBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  cx: number;
  cy: number;
}

const ALIGN_TOLERANCE = 2;

function buildHorizontalAlignGuide(
  key: string,
  yVal: number,
  matched: ReadonlyArray<Pick<FrameRect, "x" | "width">>,
): FrameMeasureGuide | null {
  if (matched.length < 2) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const m of matched) {
    if (m.x < minX) minX = m.x;
    if (m.x + m.width > maxX) maxX = m.x + m.width;
  }
  const dots: Array<{ x: number; y: number }> = [];
  const maxDotBoxes = Math.min(matched.length, 6);
  for (let i = 0; i < maxDotBoxes; i += 1) {
    const m = matched[i];
    dots.push({ x: Math.round(m.x), y: Math.round(yVal) });
    dots.push({ x: Math.round(m.x + m.width), y: Math.round(yVal) });
  }
  return {
    id: `align-h-${key}`,
    kind: "align",
    axis: "x",
    x1: minX,
    y1: Math.round(yVal),
    length: Math.max(1, maxX - minX),
    dots,
  };
}

function buildVerticalAlignGuide(
  key: string,
  xVal: number,
  matched: ReadonlyArray<Pick<FrameRect, "y" | "height">>,
): FrameMeasureGuide | null {
  if (matched.length < 2) return null;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const m of matched) {
    if (m.y < minY) minY = m.y;
    if (m.y + m.height > maxY) maxY = m.y + m.height;
  }
  const dots: Array<{ x: number; y: number }> = [];
  const maxDotBoxes = Math.min(matched.length, 6);
  for (let i = 0; i < maxDotBoxes; i += 1) {
    const m = matched[i];
    dots.push({ x: Math.round(xVal), y: Math.round(m.y) });
    dots.push({ x: Math.round(xVal), y: Math.round(m.y + m.height) });
  }
  return {
    id: `align-v-${key}`,
    kind: "align",
    axis: "y",
    x1: Math.round(xVal),
    y1: minY,
    length: Math.max(1, maxY - minY),
    dots,
  };
}

function collectAlignmentGuides(boxes: readonly FrameRect[], a: ActiveFrameBounds): FrameMeasureGuide[] {
  const candidates: Array<FrameMeasureGuide | null> = [
    buildHorizontalAlignGuide("top", a.top, boxes.filter((b) => Math.abs(b.y - a.top) <= ALIGN_TOLERANCE)),
    buildHorizontalAlignGuide("bottom", a.bottom, boxes.filter((b) => Math.abs(b.y + b.height - a.bottom) <= ALIGN_TOLERANCE)),
    buildHorizontalAlignGuide("cy", a.cy, boxes.filter((b) => Math.abs(b.y + b.height / 2 - a.cy) <= ALIGN_TOLERANCE)),
    buildVerticalAlignGuide("left", a.left, boxes.filter((b) => Math.abs(b.x - a.left) <= ALIGN_TOLERANCE)),
    buildVerticalAlignGuide("right", a.right, boxes.filter((b) => Math.abs(b.x + b.width - a.right) <= ALIGN_TOLERANCE)),
    buildVerticalAlignGuide("cx", a.cx, boxes.filter((b) => Math.abs(b.x + b.width / 2 - a.cx) <= ALIGN_TOLERANCE)),
  ];
  return candidates.filter((g): g is FrameMeasureGuide => g !== null);
}

function collectHorizontalDistanceGuides(
  a: ActiveFrameBounds,
  draggedHeight: number,
  others: readonly FrameRect[],
): FrameMeasureGuide[] {
  const hPool = others.filter(
    (b) =>
      Math.min(a.bottom, b.y + b.height) > Math.max(a.top, b.y) ||
      Math.abs(b.y + b.height / 2 - a.cy) <= Math.max(b.height, draggedHeight) / 2,
  );
  let bestRight: FrameMeasureGuide | null = null;
  let bestLeft: FrameMeasureGuide | null = null;
  for (const b of hPool) {
    const bRight = b.x + b.width;
    const overlapTop = Math.max(a.top, b.y);
    const overlapBottom = Math.min(a.bottom, b.y + b.height);
    const y = overlapBottom > overlapTop
      ? Math.round((overlapTop + overlapBottom) / 2)
      : Math.round(a.cy);
    if (b.x >= a.right) {
      const gap = Math.round(b.x - a.right);
      if (gap > 0 && (!bestRight || gap < bestRight.length)) {
        bestRight = {
          id: `hx-r-${b.id}`,
          kind: "distance",
          axis: "x",
          x1: a.right,
          y1: y,
          length: gap,
          label: `${gap}`,
          dots: [{ x: Math.round(a.right), y }, { x: Math.round(b.x), y }],
        };
      }
    } else if (a.left >= bRight) {
      const gap = Math.round(a.left - bRight);
      if (gap > 0 && (!bestLeft || gap < bestLeft.length)) {
        bestLeft = {
          id: `hx-l-${b.id}`,
          kind: "distance",
          axis: "x",
          x1: bRight,
          y1: y,
          length: gap,
          label: `${gap}`,
          dots: [{ x: Math.round(bRight), y }, { x: Math.round(a.left), y }],
        };
      }
    }
  }
  const guides: FrameMeasureGuide[] = [];
  if (bestRight) guides.push(bestRight);
  if (bestLeft) guides.push(bestLeft);
  return guides;
}

function collectVerticalDistanceGuides(
  a: ActiveFrameBounds,
  draggedWidth: number,
  others: readonly FrameRect[],
): FrameMeasureGuide[] {
  const vPool = others.filter(
    (b) =>
      Math.min(a.right, b.x + b.width) > Math.max(a.left, b.x) ||
      Math.abs(b.x + b.width / 2 - a.cx) <= Math.max(b.width, draggedWidth) / 2,
  );
  let bestBottom: FrameMeasureGuide | null = null;
  let bestTop: FrameMeasureGuide | null = null;
  for (const b of vPool) {
    const bBottom = b.y + b.height;
    const overlapLeft = Math.max(a.left, b.x);
    const overlapRight = Math.min(a.right, b.x + b.width);
    const x = overlapRight > overlapLeft
      ? Math.round((overlapLeft + overlapRight) / 2)
      : Math.round(a.cx);
    if (b.y >= a.bottom) {
      const gap = Math.round(b.y - a.bottom);
      if (gap > 0 && (!bestBottom || gap < bestBottom.length)) {
        bestBottom = {
          id: `vy-b-${b.id}`,
          kind: "distance",
          axis: "y",
          x1: x,
          y1: a.bottom,
          length: gap,
          label: `${gap}`,
          dots: [{ x, y: Math.round(a.bottom) }, { x, y: Math.round(b.y) }],
        };
      }
    } else if (a.top >= bBottom) {
      const gap = Math.round(a.top - bBottom);
      if (gap > 0 && (!bestTop || gap < bestTop.length)) {
        bestTop = {
          id: `vy-t-${b.id}`,
          kind: "distance",
          axis: "y",
          x1: x,
          y1: bBottom,
          length: gap,
          label: `${gap}`,
          dots: [{ x, y: Math.round(bBottom) }, { x, y: Math.round(a.top) }],
        };
      }
    }
  }
  const guides: FrameMeasureGuide[] = [];
  if (bestBottom) guides.push(bestBottom);
  if (bestTop) guides.push(bestTop);
  return guides;
}

export function computeFrameGuides(
  dragged: FrameRect,
  liveX: number,
  liveY: number,
  others: readonly FrameRect[],
): FrameMeasureGuide[] {
  if (others.length === 0) return [];
  const boxes: FrameRect[] = [
    ...others.map((b) => ({ id: b.id, x: b.x, y: b.y, width: b.width, height: b.height })),
    { id: dragged.id, x: liveX, y: liveY, width: dragged.width, height: dragged.height },
  ];
  const a: ActiveFrameBounds = {
    left: liveX,
    top: liveY,
    right: liveX + dragged.width,
    bottom: liveY + dragged.height,
    cx: liveX + dragged.width / 2,
    cy: liveY + dragged.height / 2,
  };
  return [
    ...collectAlignmentGuides(boxes, a),
    ...collectHorizontalDistanceGuides(a, dragged.height, others),
    ...collectVerticalDistanceGuides(a, dragged.width, others),
  ];
}

// Authentic Apple iOS 18 status bar right cluster geometry in native 1x pt (79 x 13 pt),
// measured from native iPhone 15/16 Pro (393x852pt & 402x874pt @3x) captures:
// Cellular 19.1pt | 7.5pt gap | Wi-Fi 16.9pt | 7.5pt gap | Battery 27.4pt (25x13 body + 1pt gap + 1.4pt nub).
export const IOS_STATUS_CLUSTER_WIDTH = 79;
export const IOS_STATUS_CLUSTER_HEIGHT = 13;

export const IOS_STATUS_CELLULAR_BARS: ReadonlyArray<{
  x: number;
  y: number;
  w: number;
  h: number;
  rx: number;
}> = [
  { x: 0, y: 8.0, w: 3.2, h: 4.6, rx: 1.2 },
  { x: 5.3, y: 5.6, w: 3.2, h: 7.0, rx: 1.2 },
  { x: 10.6, y: 3.0, w: 3.2, h: 9.6, rx: 1.2 },
  { x: 15.9, y: 0.4, w: 3.2, h: 12.2, rx: 1.2 },
];

// Official Apple SF Symbol Wi-Fi 3-arc paths (source bounds 28.16..47.81 x 0.33..14.81),
// centered into x=26.55..43.45, y=0.27..12.73 inside the 79 x 13 pt status cluster.
export const IOS_STATUS_WIFI_TRANSFORM = {
  translateX: 35.0,
  translateY: 6.5,
  scale: 0.86,
  originX: 37.987,
  originY: 7.573,
} as const;

export const IOS_STATUS_WIFI_PATHS: readonly string[] = [
  "M 37.0455 14.2303 C 37.6567 14.8121 38.3015 14.8121 38.9182 14.2303 L 40.0816 13.1129 C 40.7022 12.5104 40.8296 11.7572 40.1259 11.2403 C 39.5455 10.8309 38.8024 10.5517 37.991 10.5517 C 37.1612 10.5517 36.4254 10.8309 35.8541 11.2496 C 35.1523 11.7572 35.2891 12.5197 35.9077 13.1129 L 37.0455 14.2303 Z",
  "M 32.2717 9.4725 C 32.8278 10.0231 33.5446 9.96 34.1783 9.4429 C 35.212 8.6218 36.5878 8.0709 37.991 8.0822 C 39.3942 8.0709 40.7718 8.6312 41.8054 9.4522 C 42.4356 9.964 43.1821 9.9952 43.7196 9.4558 C 44.2535 8.909 44.3403 8.0813 43.7749 7.5642 C 42.3869 6.3154 40.294 5.4372 37.991 5.4372 C 35.6807 5.4372 33.586 6.3154 32.2088 7.5642 C 31.7173 8.0164 31.6197 8.807 32.2717 9.4725 Z",
  "M 28.7389 5.8842 C 29.2304 6.3884 29.9787 6.3047 30.5957 5.7485 C 32.6274 3.9207 35.1659 2.9675 37.991 2.9675 C 40.8069 2.9675 43.3656 3.9393 45.3882 5.7485 C 45.994 6.3047 46.7423 6.3698 47.2449 5.8751 C 47.7494 5.3578 47.8121 4.584 47.3004 4.0465 C 45.1579 1.8597 41.6434 0.3336 37.991 0.3336 C 34.3404 0.3336 30.8149 1.869 28.6835 4.0558 C 28.1626 4.584 28.2253 5.3578 28.7389 5.8842 Z",
];

// Authentic Apple iOS 18 battery: 25x13pt outer rounded stroke (1pt @ 38% alpha),
// 21x9pt inner solid charge pill (1pt clear gap inside stroke), and 1.35x4pt right terminal nub.
export const IOS_STATUS_BATTERY_OUTLINE = {
  x: 51.5,
  y: 0.5,
  w: 24.0,
  h: 12.0,
  rx: 3.8,
  strokeWidth: 1.0,
  alpha: 0.38,
} as const;

export const IOS_STATUS_BATTERY_FILL = {
  x: 53.0,
  y: 2.0,
  w: 21.0,
  h: 9.0,
  rx: 2.3,
} as const;

export const IOS_STATUS_BATTERY_TIP_ALPHA = 0.4;
export const IOS_STATUS_BATTERY_TIP_PATH =
  "M 77.0 4.5 L 77.0 8.5 C 77.82 8.15 78.35 7.38 78.35 6.5 C 78.35 5.62 77.82 4.85 77.0 4.5 Z";
