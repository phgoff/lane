import type { ViewportCamera } from "../store/snapshots";

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface IndexedBox<T> {
  id: string;
  frame: T;
  order: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

type OuterSize<T> = (frame: T) => Pick<Rect, "width" | "height">;

export interface CanvasFrameIndex<T extends Rect & { id: string }> {
  (camera: ViewportCamera, retained: ReadonlySet<string>): T[];
  update(frames: readonly T[], outerSize: OuterSize<T>): void;
}

const VIEWPORT_OVERSCAN = 0.65;
export const FRAME_HEADER_HEIGHT = 22;

function sameFrameOrder<T extends { id: string }>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && a[i].id !== b[i].id) return false;
  }
  return true;
}

function boxFor<T extends Rect & { id: string }>(
  frame: T,
  order: number,
  outerSize: OuterSize<T>,
): IndexedBox<T> {
  const size = outerSize(frame);
  return {
    id: frame.id,
    frame,
    order,
    left: frame.x,
    top: frame.y,
    right: frame.x + size.width,
    bottom: frame.y + size.height,
  };
}

/**
 * Keeps sorted spatial records alive while the camera moves. Frame edits stay
 * in a small delta set and are compacted into the base index in batches.
 */
export function createCanvasFrameIndex<T extends Rect & { id: string }>(
  initialFrames: readonly T[],
  initialOuterSize: OuterSize<T>,
): CanvasFrameIndex<T> {
  const byId = new Map<string, IndexedBox<T>>();
  const boxes: IndexedBox<T>[] = [];
  const dirtyIds = new Set<string>();
  let framesByOrder: readonly T[] = [];
  let vertical = false;
  let prefixEnds: number[] = [];
  let cached: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    zoom: number;
    retained: Set<string>;
    frames: T[];
  } | undefined;

  const axisValue = (box: IndexedBox<T>) => vertical ? box.top : box.left;
  const axisEnd = (box: IndexedBox<T>) => vertical ? box.bottom : box.right;
  const compareBoxes = (a: IndexedBox<T>, b: IndexedBox<T>) =>
    axisValue(a) - axisValue(b) || a.order - b.order;

  const refreshPrefixEnds = () => {
    let furthest = -Infinity;
    prefixEnds = boxes.map((box) => {
      furthest = Math.max(furthest, axisEnd(box));
      return furthest;
    });
  };

  const rebuild = () => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const box of byId.values()) {
      minX = Math.min(minX, box.left);
      minY = Math.min(minY, box.top);
      maxX = Math.max(maxX, box.right);
      maxY = Math.max(maxY, box.bottom);
    }
    vertical = maxY - minY > maxX - minX;
    boxes.length = 0;
    boxes.push(...byId.values());
    boxes.sort(compareBoxes);
    refreshPrefixEnds();
    dirtyIds.clear();
  };

  const update = (frames: readonly T[], outerSize: OuterSize<T>) => {
    const nextIds = new Set<string>();
    let changed = false;

    for (let order = 0; order < frames.length; order += 1) {
      const frame = frames[order];
      nextIds.add(frame.id);
      const previous = byId.get(frame.id);
      if (previous && previous.frame === frame && previous.order === order) continue;
      const next = boxFor(frame, order, outerSize);
      if (!previous) {
        byId.set(frame.id, next);
        dirtyIds.add(frame.id);
        changed = true;
        continue;
      }

      const geometryChanged = previous.left !== next.left || previous.top !== next.top ||
        previous.right !== next.right || previous.bottom !== next.bottom;
      const frameChanged = previous.frame !== frame;
      const orderChanged = previous.order !== order;
      if (!geometryChanged && !frameChanged && !orderChanged) continue;

      if (geometryChanged || orderChanged) {
        byId.set(frame.id, next);
        dirtyIds.add(frame.id);
      } else {
        previous.frame = frame;
      }
      changed = true;
    }

    for (const id of byId.keys()) {
      if (nextIds.has(id)) continue;
      byId.delete(id);
      dirtyIds.add(id);
      changed = true;
    }

    if (!changed) return;
    framesByOrder = frames.slice();
    if (dirtyIds.size > Math.max(64, byId.size / 4)) rebuild();
    cached = undefined;
  };

  const hasSameRetained = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
    if (a.size !== b.size) return false;
    for (const id of a) {
      if (!b.has(id)) return false;
    }
    return true;
  };

  const canReuseCached = (
    bounds: { left: number; top: number; right: number; bottom: number; marginX: number; marginY: number },
    zoom: number,
    retained: ReadonlySet<string>,
  ): boolean => {
    if (!cached || zoom >= cached.zoom * 2) return false;
    if (bounds.left + bounds.marginX < cached.left || bounds.right - bounds.marginX > cached.right) return false;
    if (bounds.top + bounds.marginY < cached.top || bounds.bottom - bounds.marginY > cached.bottom) return false;
    return hasSameRetained(retained, cached.retained);
  };

  const findStartIndex = (from: number): number => {
    let low = 0;
    let high = boxes.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (prefixEnds[mid] < from) low = mid + 1;
      else high = mid;
    }
    return low;
  };

  const intersectsViewport = (
    box: IndexedBox<T>,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): boolean =>
    box.left <= right && box.right >= left && box.top <= bottom && box.bottom >= top;

  const scanSortedBoxes = (
    low: number,
    to: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    orders: Set<number>,
  ): void => {
    const checkDirty = dirtyIds.size > 0;
    for (let i = low; i < boxes.length; i += 1) {
      const box = boxes[i];
      if ((vertical ? box.top : box.left) > to) break;
      if (checkDirty && dirtyIds.has(box.id)) continue;
      if (intersectsViewport(box, left, top, right, bottom)) orders.add(box.order);
    }
  };

  const queryFrames = (camera: ViewportCamera, retained: ReadonlySet<string>): T[] => {
    const orders = new Set<number>();
    for (const id of retained) {
      const box = byId.get(id);
      if (box) orders.add(box.order);
    }
    if (camera.viewportW <= 0 || camera.viewportH <= 0) {
      cached = undefined;
      return [...orders].sort((a, b) => a - b).map((order) => framesByOrder[order]);
    }
    const padX = camera.viewportW * VIEWPORT_OVERSCAN;
    const padY = camera.viewportH * VIEWPORT_OVERSCAN;
    const left = camera.worldOriginX - (camera.panX + padX) / camera.zoom;
    const top = camera.worldOriginY - (camera.panY + padY) / camera.zoom;
    const right = left + (camera.viewportW + 2 * padX) / camera.zoom;
    // A header can intersect the viewport before the artboard below it does.
    const bottom = top + (camera.viewportH + 2 * padY + FRAME_HEADER_HEIGHT) / camera.zoom;
    // Reuse mounted shells while a half-viewport of travel is still covered.
    // A twofold zoom trims the old region even with a stationary center.
    const marginX = camera.viewportW * (VIEWPORT_OVERSCAN - 0.5) / camera.zoom;
    const marginY = camera.viewportH * (VIEWPORT_OVERSCAN - 0.5) / camera.zoom;
    if (cached && canReuseCached({ left, top, right, bottom, marginX, marginY }, camera.zoom, retained)) {
      return cached.frames;
    }
    const from = vertical ? top : left;
    const to = vertical ? bottom : right;
    scanSortedBoxes(findStartIndex(from), to, left, top, right, bottom, orders);
    for (const id of dirtyIds) {
      const box = byId.get(id);
      if (box && intersectsViewport(box, left, top, right, bottom)) orders.add(box.order);
    }
    const nearby = [...orders].sort((a, b) => a - b).map((order) => framesByOrder[order]);
    const stable = cached && sameFrameOrder(cached.frames, nearby) ? cached.frames : nearby;
    cached = { left, top, right, bottom, zoom: camera.zoom, retained: new Set(retained), frames: stable };
    return stable;
  };

  const query: CanvasFrameIndex<T> = Object.assign(queryFrames, { update });
  update(initialFrames, initialOuterSize);
  return query;
}

// Kept as the one-shot entry point used by existing callers and tests.
export function indexCanvasFrames<T extends Rect & { id: string }>(
  frames: readonly T[],
  outerSize: OuterSize<T>,
) {
  return createCanvasFrameIndex(frames, outerSize);
}
