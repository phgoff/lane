import {
  AnimatedValue, Canvas, cleanup as onCleanup, colorScheme, computed, effect,
  lifecycle, Path2D, reduceMotion, signal, Text, token, untracked, View,
} from "nsh";
import { customHarnessBadge, harnessIconId, type AgentCanvasPhase, type AgentElementTarget } from "../store/agent";
import type { LayerNode } from "../types";
import { CONTINUOUS_CURVE, HarnessBadgeIcon } from "../ui";
import { tintRgba } from "../ui/thinking-orbs-engine";

export interface AgentCursorTrack {
  key: string;
  label: string;
  color?: string;
  harness?: string;
  targets: AgentElementTarget[];
}

export interface CursorWaypoint {
  x: number;
  y: number;
  targetIndex: number;
}

const CURSOR_ARROW_PATH = "M 1.25 1.25 L 12.2 6.8 L 7.6 8.2 L 5.8 12.8 Z";
const TRANSIENT_SESSION_ACTION_RE =
  /\b(connect|connecting|warm|reuse|reusing|session|boot|booting|start|starting|init|initializing|auth|authenticating|spawn|spawning|update_steps|preparing|loading|agent)\b/i;

const PHASE_FALLBACK_STATUS: Record<AgentCanvasPhase, string> = {
  thinking: "Thinking",
  research: "Exploring",
  writing: "Editing",
  reviewing: "Inspecting",
};

const CANONICAL_STATUS: Record<string, string> = {
  construct: "Designing",
  asset: "Assets",
};

const SINGLE_TARGET_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0.34, 0.34],
  [0.64, 0.42],
  [0.46, 0.66],
  [0.26, 0.54],
];

const MULTI_TARGET_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0.54, 0.40],
  [0.38, 0.46],
  [0.62, 0.44],
  [0.44, 0.56],
];

const FRAME_PATROL_PATTERNS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [0.30, 0.24],
    [0.66, 0.36],
    [0.40, 0.58],
    [0.62, 0.72],
  ],
  [
    [0.68, 0.22],
    [0.32, 0.44],
    [0.64, 0.64],
    [0.28, 0.32],
  ],
  [
    [0.46, 0.18],
    [0.24, 0.52],
    [0.70, 0.46],
    [0.38, 0.74],
  ],
  [
    [0.26, 0.38],
    [0.58, 0.20],
    [0.72, 0.60],
    [0.34, 0.68],
  ],
];

const LANDMARK_HIT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0.36, 0.46],
  [0.62, 0.42],
  [0.44, 0.58],
  [0.56, 0.48],
];

export function hashCursorSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rotateArray<T>(items: ReadonlyArray<T>, offset: number): T[] {
  if (items.length <= 1) return [...items];
  const shift = ((offset % items.length) + items.length) % items.length;
  return shift === 0 ? [...items] : [...items.slice(shift), ...items.slice(0, shift)];
}

const SMALL_ORBIT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-0.55, -0.35],
  [0.65, -0.20],
  [0.45, 0.60],
  [-0.45, 0.45],
];

export function isTransientCursorAction(action?: string): boolean {
  const trimmed = (action ?? "").trim();
  return trimmed.length > 0 && TRANSIENT_SESSION_ACTION_RE.test(trimmed);
}

export function formatCursorStatus(
  action?: string,
  phase?: AgentCanvasPhase,
  targetState?: AgentElementTarget["state"],
): string {
  if (targetState === "updated") return "Live";
  const trimmed = (action ?? "").trim();
  const isCleanSingleWord =
    trimmed.length > 0 &&
    trimmed.length <= 14 &&
    !/[\s_/\\]/.test(trimmed) &&
    !isTransientCursorAction(trimmed);
  if (isCleanSingleWord) {
    return CANONICAL_STATUS[trimmed.toLowerCase()] ?? trimmed;
  }
  return phase ? PHASE_FALLBACK_STATUS[phase] : "Thinking";
}

export function groupCursorTracks(
  targets: ReadonlyArray<AgentElementTarget>,
  active: boolean,
  defaultLabel: string,
  defaultColor?: string,
  defaultKey?: string,
  defaultHarness?: string,
): AgentCursorTrack[] {
  const cleanDefault = defaultLabel.trim() || "Agent";
  const fallbackKey = (defaultKey ?? cleanDefault).trim().toLowerCase() || "agent";
  const byKey = new Map<string, AgentCursorTrack>();

  for (const target of targets) {
    const label = (target.agentLabel ?? cleanDefault).trim() || cleanDefault;
    const key = (target.agentId ?? (target.agentLabel ? target.agentLabel.trim().toLowerCase() : fallbackKey)).toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      existing.targets.push(target);
      if (!existing.harness && target.agentHarness) existing.harness = target.agentHarness;
    } else {
      byKey.set(key, {
        key,
        label,
        color: target.agentColor ?? defaultColor,
        harness: target.agentHarness ?? defaultHarness,
        targets: [target],
      });
    }
  }

  if (byKey.size === 0 && active) {
    byKey.set(fallbackKey, {
      key: fallbackKey,
      label: cleanDefault,
      color: defaultColor,
      harness: defaultHarness,
      targets: [],
    });
  }

  return Array.from(byKey.values());
}

function clampPoint(x: number, y: number, outerW: number, outerH: number): { x: number; y: number } {
  const w = Math.max(40, outerW);
  const h = Math.max(40, outerH);
  const padX = Math.min(20, w * 0.1);
  const padY = Math.min(20, h * 0.1);
  return {
    x: Math.max(padX, Math.min(w - padX, x)),
    y: Math.max(padY, Math.min(h - padY, y)),
  };
}

function buildSingleTargetWaypoints(
  target: AgentElementTarget,
  outerW: number,
  outerH: number,
  offsetX: number,
  offsetY: number,
  seedHash: number | null,
): CursorWaypoint[] {
  const rect = target.rect;
  const shift = seedHash === null ? 0 : seedHash % 4;
  if (rect.width >= 140 && rect.height >= 96) {
    return rotateArray(SINGLE_TARGET_OFFSETS, shift).map(([rx, ry]) => ({
      ...clampPoint(offsetX + rect.x + rect.width * rx, offsetY + rect.y + rect.height * ry, outerW, outerH),
      targetIndex: 0,
    }));
  }
  const cx = offsetX + rect.x + rect.width * 0.5;
  const cy = offsetY + rect.y + rect.height * 0.5;
  const rx = Math.min(48, Math.max(22, rect.width * 0.6));
  const ry = Math.min(28, Math.max(16, rect.height * 0.75));
  return rotateArray(SMALL_ORBIT_OFFSETS, shift).map(([dx, dy]) => ({
    ...clampPoint(cx + dx * rx, cy + dy * ry, outerW, outerH),
    targetIndex: 0,
  }));
}

function buildLandmarkWaypoints(
  layers: ReadonlyArray<LayerNode>,
  outerW: number,
  outerH: number,
  offsetX: number,
  offsetY: number,
  patrolH: number,
  seedHash: number,
): CursorWaypoint[] {
  const candidates: Array<{ x: number; y: number; area: number }> = [];
  for (const node of layers) {
    const r = node.rect;
    if (!r || r.width < 44 || r.height < 20) continue;
    if (r.width > outerW * 0.94 && r.height > outerH * 0.6) continue;
    const cy = offsetY + r.y + r.height * 0.5;
    if (cy < 28 || cy > patrolH) continue;
    const [rx, ry] = LANDMARK_HIT_OFFSETS[(candidates.length + seedHash) % LANDMARK_HIT_OFFSETS.length] ?? [0.45, 0.5];
    const pt = clampPoint(offsetX + r.x + r.width * rx, offsetY + r.y + r.height * ry, outerW, outerH);
    candidates.push({ x: pt.x, y: pt.y, area: r.width * r.height });
  }
  if (candidates.length < 2) return [];

  const minSpacing = Math.max(56, Math.min(110, outerW * 0.22));
  const rotated = rotateArray(candidates, seedHash % candidates.length);
  const picked: CursorWaypoint[] = [];
  for (const c of rotated) {
    if (picked.some((p) => Math.hypot(p.x - c.x, p.y - c.y) < minSpacing)) continue;
    picked.push({ x: c.x, y: c.y, targetIndex: -1 });
    if (picked.length >= 4) break;
  }
  return picked.length >= 2 ? picked : [];
}

function buildSeededFramePatrol(
  outerW: number,
  outerH: number,
  patrolH: number,
  seedHash: number | null,
): CursorWaypoint[] {
  if (seedHash === null) {
    const pattern = FRAME_PATROL_PATTERNS[0] ?? [];
    return pattern.map(([rx, ry]) => ({
      ...clampPoint(outerW * rx, patrolH * ry, outerW, outerH),
      targetIndex: -1,
    }));
  }
  const pattern = FRAME_PATROL_PATTERNS[seedHash % FRAME_PATROL_PATTERNS.length] ?? FRAME_PATROL_PATTERNS[0] ?? [];
  const rotated = rotateArray(pattern, (seedHash >>> 3) % pattern.length);
  return rotated.map(([rx, ry], idx) => {
    const jx = ((((seedHash >>> (idx * 4)) & 7) - 3.5) / 3.5) * 0.04;
    const jy = ((((seedHash >>> (idx * 4 + 2)) & 7) - 3.5) / 3.5) * 0.04;
    return {
      ...clampPoint(outerW * (rx + jx), patrolH * (ry + jy), outerW, outerH),
      targetIndex: -1,
    };
  });
}

export function buildCursorWaypoints(
  targets: ReadonlyArray<AgentElementTarget>,
  outerW: number,
  outerH: number,
  offsetX = 0,
  offsetY = 0,
  seed?: string,
  layers?: ReadonlyArray<LayerNode>,
): CursorWaypoint[] {
  const w = Math.max(80, outerW);
  const h = Math.max(80, outerH);
  const seedHash = seed ? hashCursorSeed(seed) : null;

  if (targets.length > 1) {
    return targets.map((target, idx) => {
      const [rx, ry] = MULTI_TARGET_OFFSETS[idx % MULTI_TARGET_OFFSETS.length] ?? [0.5, 0.45];
      const localX = Math.min(target.rect.width - 4, Math.max(6, target.rect.width * rx));
      const localY = Math.min(target.rect.height - 4, Math.max(6, target.rect.height * ry));
      return {
        ...clampPoint(offsetX + target.rect.x + localX, offsetY + target.rect.y + localY, w, h),
        targetIndex: idx,
      };
    });
  }

  if (targets.length === 1 && targets[0]) {
    return buildSingleTargetWaypoints(targets[0], w, h, offsetX, offsetY, seedHash);
  }

  const patrolH = Math.min(h, Math.max(w * 1.15, 720));
  if (layers && layers.length > 0 && seedHash !== null) {
    const landmarkPts = buildLandmarkWaypoints(layers, w, h, offsetX, offsetY, patrolH, seedHash);
    if (landmarkPts.length >= 2) return landmarkPts;
  }

  return buildSeededFramePatrol(w, h, patrolH, seedHash);
}

export function nextWaypointIndex(
  currentIdx: number,
  count: number,
  direction: 1 | -1,
  pingPong: boolean,
): { index: number; direction: 1 | -1 } {
  if (count <= 1) return { index: 0, direction: 1 };
  if (!pingPong) return { index: (currentIdx + 1) % count, direction: 1 };
  const candidate = currentIdx + direction;
  if (candidate >= count) return { index: Math.max(0, count - 2), direction: -1 };
  if (candidate < 0) return { index: Math.min(1, count - 1), direction: 1 };
  return { index: candidate, direction };
}

export function glideDurationMs(dist: number): number {
  return Math.round(Math.max(460, Math.min(980, 360 + dist * 0.52)));
}

export function evalCursorGlidePoint(
  from: { x: number; y: number },
  to: { x: number; y: number },
  rawT: number,
  arcSign: 1 | -1 = 1,
): { x: number; y: number } {
  const u = Math.max(0, Math.min(1, rawT));
  const t = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return { x: to.x, y: to.y };
  const bow = Math.min(34, dist * 0.14) * arcSign;
  const cx = (from.x + to.x) * 0.5 + (-dy / dist) * bow;
  const cy = (from.y + to.y) * 0.5 + (dx / dist) * bow;
  const inv = 1 - t;
  return {
    x: inv * inv * from.x + 2 * inv * t * cx + t * t * to.x,
    y: inv * inv * from.y + 2 * inv * t * cy + t * t * to.y,
  };
}

function waypointSignature(points: ReadonlyArray<CursorWaypoint>): string {
  return points.map((p) => `${Math.round(p.x)},${Math.round(p.y)},${p.targetIndex}`).join("|");
}

function ActiveTargetOutline(props: {
  target: () => AgentElementTarget;
  offsetX: () => number;
  offsetY: () => number;
  ink: () => string;
  invZoomAnim: AnimatedValue;
  testID: string;
}) {
  const stroke = () => {
    void colorScheme();
    const alpha = props.target().state === "updated" ? 0.52 : 0.40;
    return tintRgba(props.ink(), alpha, token("accent")) ?? token("accent");
  };

  return (
    <View
      testID={props.testID}
      class="absolute pointer-events-none"
      style={{
        left: props.offsetX() + props.target().rect.x,
        top: props.offsetY() + props.target().rect.y,
        width: props.target().rect.width,
        height: props.target().rect.height,
        zIndex: 35,
      }}
    >
      <View
        class="absolute left-0 right-0 top-0 h-px origin-center pointer-events-none"
        style={{ backgroundColor: stroke(), transform: [{ scaleY: props.invZoomAnim }] }}
      />
      <View
        class="absolute left-0 right-0 bottom-0 h-px origin-center pointer-events-none"
        style={{ backgroundColor: stroke(), transform: [{ scaleY: props.invZoomAnim }] }}
      />
      <View
        class="absolute left-0 top-0 bottom-0 w-px origin-center pointer-events-none"
        style={{ backgroundColor: stroke(), transform: [{ scaleX: props.invZoomAnim }] }}
      />
      <View
        class="absolute right-0 top-0 bottom-0 w-px origin-center pointer-events-none"
        style={{ backgroundColor: stroke(), transform: [{ scaleX: props.invZoomAnim }] }}
      />
    </View>
  );
}

interface CursorMotionState {
  curX: number;
  curY: number;
  hasMounted: boolean;
  arcSign: 1 | -1;
}

function resolveDwellMs(
  shouldLoop: boolean,
  targetCount: number,
  motionSeed: number,
  step: number,
  initialDelay?: number,
): number {
  if (initialDelay !== undefined) return initialDelay;
  if (!shouldLoop) return 560;
  const base = targetCount >= 2 ? 720 : 820;
  const jitter = (((motionSeed + step * 37) % 7) - 3) * 55;
  return Math.max(420, base + jitter);
}

function startCursorPatrol(opts: {
  state: CursorMotionState;
  waypoints: ReadonlyArray<CursorWaypoint>;
  targetCount: number;
  isActive: boolean;
  motionSeed: number;
  cursorX: AnimatedValue;
  cursorY: AnimatedValue;
  setActiveTargetIndex: (index: number) => void;
}): () => void {
  const { state, waypoints, targetCount, isActive, motionSeed, cursorX, cursorY, setActiveTargetIndex } = opts;
  const first = waypoints[0];
  if (!first) return () => {};

  let cancelled = false;
  let rafId: number | undefined;
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let stepCounter = 0;
  const speedScale = 0.88 + ((motionSeed >>> 4) % 7) * 0.045;

  const stop = () => {
    cancelled = true;
    if (rafId !== undefined) { cancelAnimationFrame(rafId); rafId = undefined; }
    if (dwellTimer !== undefined) { clearTimeout(dwellTimer); dwellTimer = undefined; }
  };

  const snap = (wp: CursorWaypoint) => {
    state.curX = wp.x;
    state.curY = wp.y;
    cursorX.set(wp.x);
    cursorY.set(wp.y);
    setActiveTargetIndex(wp.targetIndex);
  };

  const glideTo = (wp: CursorWaypoint, onDone: () => void) => {
    const from = { x: state.curX, y: state.curY };
    const dist = Math.hypot(wp.x - from.x, wp.y - from.y);
    if (dist < 1.5) { snap(wp); onDone(); return; }
    const duration = Math.round(glideDurationMs(dist) * speedScale);
    const sign = state.arcSign;
    state.arcSign = sign === 1 ? -1 : 1;
    const startedAt = Date.now();
    let switched = false;

    const tick = () => {
      rafId = undefined;
      if (cancelled) return;
      const rawT = Math.min(1, (Date.now() - startedAt) / duration);
      const pt = evalCursorGlidePoint(from, wp, rawT, sign);
      state.curX = pt.x;
      state.curY = pt.y;
      cursorX.set(pt.x);
      cursorY.set(pt.y);
      if (!switched && rawT >= 0.72) {
        switched = true;
        setActiveTargetIndex(wp.targetIndex);
      }
      if (rawT >= 1) { setActiveTargetIndex(wp.targetIndex); onDone(); return; }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  };

  const pingPong = targetCount >= 2;
  const shouldLoop = isActive && waypoints.length > 1;
  const shouldRevealOnce = !isActive && targetCount > 1;

  const scheduleNext = (idx: number, dir: 1 | -1, initialDelay?: number) => {
    if (cancelled) return;
    if (!shouldLoop && !(shouldRevealOnce && idx + 1 < waypoints.length)) return;
    const dwellMs = resolveDwellMs(shouldLoop, targetCount, motionSeed, stepCounter, initialDelay);
    stepCounter += 1;
    dwellTimer = setTimeout(() => {
      dwellTimer = undefined;
      if (cancelled) return;
      const next = shouldLoop
        ? nextWaypointIndex(idx, waypoints.length, dir, pingPong)
        : { index: idx + 1, direction: 1 as const };
      const nextWp = waypoints[next.index];
      if (nextWp) glideTo(nextWp, () => scheduleNext(next.index, next.direction));
    }, dwellMs);
  };

  const mountDelay = 140 + (motionSeed % 5) * 95;
  if (!state.hasMounted) {
    state.hasMounted = true;
    snap(first);
    scheduleNext(0, 1, mountDelay);
  } else {
    const distToFirst = Math.hypot(first.x - state.curX, first.y - state.curY);
    if (distToFirst < 16 && shouldLoop && waypoints[1]) {
      setActiveTargetIndex(first.targetIndex);
      scheduleNext(0, 1, 180);
    } else {
      glideTo(first, () => scheduleNext(0, 1));
    }
  }

  return stop;
}

function AgentPresenceCursor(props: {
  track: () => AgentCursorTrack;
  index: () => number;
  active: () => boolean;
  outerW: () => number;
  outerH: () => number;
  offsetX: () => number;
  offsetY: () => number;
  frameId: () => string | undefined;
  layers: () => ReadonlyArray<LayerNode> | undefined;
  defaultColor: () => string;
  phase: () => AgentCanvasPhase | undefined;
  action: () => string | undefined;
  invZoomAnim: AnimatedValue;
}) {
  const seedKey = () => `${props.track().key}:${props.frameId() ?? ""}`;
  const motionSeed = () => hashCursorSeed(seedKey());
  const rawWaypoints = () =>
    buildCursorWaypoints(
      props.track().targets,
      props.outerW(),
      props.outerH(),
      props.offsetX(),
      props.offsetY(),
      seedKey(),
      props.layers(),
    );
  const routeKey = computed(() => waypointSignature(rawWaypoints()));

  const initPoint = rawWaypoints()[0] ?? { x: 40, y: 40, targetIndex: -1 };
  const cursorX = new AnimatedValue(initPoint.x);
  const cursorY = new AnimatedValue(initPoint.y);
  const activeTargetIndex = signal<number>(initPoint.targetIndex);
  const motionState: CursorMotionState = {
    curX: initPoint.x,
    curY: initPoint.y,
    hasMounted: false,
    arcSign: (motionSeed() & 1) === 0 ? 1 : -1,
  };

  effect(() => {
    void routeKey();
    const isActive = props.active();
    const reduced = reduceMotion();
    const backgrounded = lifecycle() === "background";
    const waypoints = untracked(rawWaypoints);
    const targetCount = untracked(() => props.track().targets.length);
    const seed = untracked(motionSeed);
    const first = waypoints[0];
    if (!first) return;

    if (reduced || backgrounded) {
      motionState.curX = first.x;
      motionState.curY = first.y;
      motionState.hasMounted = true;
      cursorX.set(first.x);
      cursorY.set(first.y);
      activeTargetIndex.set(first.targetIndex);
      return;
    }

    const stop = startCursorPatrol({
      state: motionState,
      waypoints,
      targetCount,
      isActive,
      motionSeed: seed,
      cursorX,
      cursorY,
      setActiveTargetIndex: (index) => activeTargetIndex.set(index),
    });
    onCleanup(stop);
  });

  const ink = () => {
    void colorScheme();
    return props.track().color ?? props.defaultColor();
  };

  const focusedTarget = computed<AgentElementTarget | null>(() => {
    const list = props.track().targets;
    if (list.length === 0) return null;
    const idx = activeTargetIndex();
    return idx >= 0 && idx < list.length ? (list[idx] ?? null) : (list[0] ?? null);
  });

  const agentName = () => props.track().label;
  const trackHarness = () => props.track().harness;
  const statusText = () => formatCursorStatus(props.action(), props.phase(), focusedTarget()?.state);
  const showStatus = () => statusText().toLowerCase() !== agentName().toLowerCase();

  return (
    <>
      <If when={focusedTarget()}>
        {(target) => (
          <ActiveTargetOutline
            target={target}
            offsetX={props.offsetX}
            offsetY={props.offsetY}
            ink={ink}
            invZoomAnim={props.invZoomAnim}
            testID={props.index() === 0 ? "agent-target-box" : `agent-target-box-${props.index()}`}
          />
        )}
      </If>

      <View
        testID={props.index() === 0 ? "agent-canvas-cursor" : `agent-canvas-cursor-${props.index()}`}
        class="absolute left-0 top-0 pointer-events-none origin-top-left"
        style={{
          zIndex: 40,
          transform: [{ translateX: cursorX }, { translateY: cursorY }, { scale: props.invZoomAnim }],
        }}
      >
        <Canvas
          class="w-[14px] h-[14px]"
          draw={(cx) => {
            void colorScheme();
            const path = new Path2D(CURSOR_ARROW_PATH);
            cx.save();
            cx.fillStyle = ink();
            cx.fill(path);
            cx.strokeStyle = token("switch-thumb");
            cx.lineWidth = 1.25;
            cx.lineJoin = "round";
            cx.stroke(path);
            cx.restore();
          }}
        />
        <View
          testID={props.index() === 0 ? "agent-canvas-cursor-pill" : undefined}
          class="absolute left-[10px] top-[10px] rounded-md border border-floating-border px-1.5 py-[2px] flex-row items-center gap-1 max-w-[152px]"
          style={{
            backgroundColor: colorScheme() === "dark" ? token("muted") : token("popover"),
            boxShadow: colorScheme() === "dark"
              ? "0 6px 18px rgba(0, 0, 0, 0.52)"
              : "0 4px 12px rgba(0, 0, 0, 0.16)",
          }}
        >
          <If when={trackHarness()}>
            {(harness) => (
              <View testID={props.index() === 0 ? "agent-canvas-cursor-icon" : undefined} class="shrink-0">
                <HarnessBadgeIcon harness={harnessIconId(harness())} badge={customHarnessBadge(harness())} size={11.5} />
              </View>
            )}
          </If>
          <Text class="text-[10px] leading-[13px] font-medium text-foreground line-clamp-1 shrink">
            {agentName()}
          </Text>
          <If when={showStatus()}>
            <Text class="text-[10px] leading-[13px] text-muted-foreground shrink-0">·</Text>
            <Text class="text-[10px] leading-[13px] text-muted-foreground line-clamp-1 shrink-0">
              {statusText()}
            </Text>
          </If>
        </View>
      </View>
    </>
  );
}

export function AgentCanvasCursor(props: {
  active: boolean; width: number; height: number; offsetX?: number; offsetY?: number;
  frameId?: string; layers?: ReadonlyArray<LayerNode>;
  agentKey?: string; label?: string; harness?: string; color?: string; phase?: AgentCanvasPhase; action?: string;
  targets?: ReadonlyArray<AgentElementTarget>; invZoomAnim: AnimatedValue; borderRadius?: number; ghost?: boolean;
}) {
  const ink = () => {
    void colorScheme();
    return props.color ?? token("accent");
  };

  const tracks = computed<AgentCursorTrack[]>(() =>
    groupCursorTracks(props.targets ?? [], props.active, props.label ?? "Agent", props.color, props.agentKey, props.harness),
  );

  return (
    <If when={tracks().length > 0}>
      <Each of={tracks()} key={(item) => item.key}>
        {(track, idx) => (
          <AgentPresenceCursor
            track={track}
            index={idx}
            active={() => props.active}
            outerW={() => props.width}
            outerH={() => props.height}
            offsetX={() => props.offsetX ?? 0}
            offsetY={() => props.offsetY ?? 0}
            frameId={() => props.frameId}
            layers={() => props.layers}
            defaultColor={ink}
            phase={() => props.phase}
            action={() => props.action}
            invZoomAnim={props.invZoomAnim}
          />
        )}
      </Each>
    </If>
  );
}

export function GhostBuildingArtboard(props: {
  width: number; height: number; left: number; top: number;
  label?: string; harness?: string; phase?: AgentCanvasPhase; action?: string; invZoomAnim: AnimatedValue;
}) {
  return (
    <View testID="ghost-building-artboard" class="absolute pointer-events-none" style={{ left: props.left, top: props.top, width: props.width, height: props.height }}>
      <View class="absolute inset-0 overflow-hidden px-6 pt-14 pb-8 justify-between bg-background" style={{ borderRadius: 24, borderCurve: CONTINUOUS_CURVE }}>
        <View class="gap-3">
          <View class="flex-row items-center justify-between">
            <View class="h-3 w-20 rounded-full bg-field" />
            <View class="h-3 w-12 rounded-full bg-field/60" />
          </View>
          <View class="mt-4 h-7 w-52 rounded-md bg-field" />
          <View class="h-3.5 w-64 rounded-full bg-field/60" />
        </View>
        <View class="items-center justify-center my-6">
          <View class="size-56 rounded-full items-center justify-center bg-field/60 border border-hairline">
            <View class="size-36 rounded-full bg-field border border-hairline" />
          </View>
        </View>
        <View class="gap-3">
          <View class="flex-row gap-2.5">
            <View class="flex-1 h-16 rounded-2xl bg-field/60 border border-hairline" />
            <View class="flex-1 h-16 rounded-2xl bg-field/60 border border-hairline" />
          </View>
          <View class="h-12 w-full rounded-full bg-field" />
        </View>
      </View>
      <AgentCanvasCursor
        active
        width={props.width}
        height={props.height}
        frameId="ghost-building-artboard"
        label={props.label}
        harness={props.harness}
        phase={props.phase}
        action={props.action}
        invZoomAnim={props.invZoomAnim}
      />
    </View>
  );
}
