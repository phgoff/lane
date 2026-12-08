import { canvasClipboard } from "./clipboard";
import { handleAgentFrameLayersUpdated } from "./agent";
import type { LayerKind, LayerNode, PickedElement } from "../types";
import { deletePickedElement, projectBySlug, resolveFlowTarget, saveFrameHtmlCoalesced } from "./projects";
import {
  activeFrameId, activeProjectSlug, canvasSelectionRevision, currentCanvasTool,
  goBackInPreview, normalizePreviewTransition, pushPreviewHistory, selectPreviewFrame,
  setActiveFrameId, setDomInlineEditing, setFrameLayers, setInspectorTab, setPickedElement,
  setPickedElements, setPreviewFrameStates, setSaveStatus, setSpaceHeld, type PreviewTransition,
} from "./ui";

export type WebViewMessage = { selectionRevision?: number } & (
  | { type: "design:layers"; layers: LayerNode[] }
  | { type: "design:picked"; elements: PickedElement[] }
  | { type: "design:element-copy"; html: string }
  | { type: "design:delete-element"; selector: string; selectors?: string[] }
  | { type: "design:delete-frame" }
  | { type: "design:navigate"; target: string; transition?: string }
  | { type: "design:preview-states"; states: string[]; activeState: string }
  | { type: "design:element-edit"; html: string; prop?: string; element?: PickedElement; elements?: PickedElement[] }
  | { type: "design:space"; held: boolean }
  | { type: "design:inline-edit"; active: boolean }
  | { type: "design:undo" }
  | { type: "design:redo" }
  | { type: "design:duplicate" }
  | {
      type: "design:wheel"; deltaX: number; deltaY: number; deltaMode: "lines" | "points";
      ctrlKey: boolean; metaKey: boolean; altKey: boolean; clientX: number; clientY: number;
    }
  | { type: "design:pinch"; ratio: number; clientX: number; clientY: number }
);

export type BridgeSource =
  | { kind: "preview" }
  | { kind: "preview-meta" }
  | {
      kind: "canvas";
      deleteElement: (id: string, selector: string, selectors?: string[]) => void;
      deleteFrame?: (id: string) => void;
      didSaveEdit: (revision: string) => void;
      onUndo?: () => void;
      onRedo?: () => void;
      onDuplicate?: () => void;
      onInlineEditEnd?: () => void;
    };

export type BridgeTarget = BridgeSource & { slug: string; frameId: string };

type RawObj = Record<string, unknown>;
type Rect = { x: number; y: number; width: number; height: number };

const isObj = (v: unknown): v is RawObj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOr = (v: unknown) => (isNum(v) ? v : 0);
const isArr = <T>(v: unknown, fn: (item: unknown) => item is T): v is T[] => Array.isArray(v) && v.every(fn);
const isOpt = <T>(v: unknown, fn: (item: unknown) => item is T): v is T | undefined => v === undefined || fn(v);
const isRect = (v: unknown): v is Rect => isObj(v) && isNum(v.x) && isNum(v.y) && isNum(v.width) && isNum(v.height);

const isPicked = (v: unknown): v is PickedElement =>
  isObj(v) && isStr(v.tagName) && isStr(v.selector) && isStr(v.text) &&
  isRect(v.rect) && isObj(v.styles) && Object.values(v.styles).every(isStr);

const LAYER_KINDS = new Set<unknown>(["container", "text", "image", "button", "input", "svg", "heading"] satisfies LayerKind[]);
const isLayer = (v: unknown): v is LayerNode =>
  isObj(v) && isStr(v.selector) && isStr(v.tag) && isStr(v.label) && isNum(v.depth) && isNum(v.childCount) &&
  (v.parentSelector === null || isOpt(v.parentSelector, isStr)) &&
  (v.kind === undefined || LAYER_KINDS.has(v.kind)) &&
  isOpt(v.hasChildren, (x): x is boolean => typeof x === "boolean") && isOpt(v.rect, isRect);

const PARSERS: Record<string, (v: RawObj) => WebViewMessage | null> = {
  "design:layers": (v) => (isArr(v.layers, isLayer) ? { type: "design:layers", layers: v.layers } : null),
  "design:picked": (v) => (isArr(v.elements, isPicked) ? { type: "design:picked", elements: v.elements } : null),
  "design:element-copy": (v) => (isStr(v.html) && v.html.trim().length > 0 ? { type: "design:element-copy", html: v.html } : null),
  "design:delete-element": (v) => (isStr(v.selector) && isOpt(v.selectors, (x): x is string[] => isArr(x, isStr))
    ? { type: "design:delete-element", selector: v.selector, selectors: v.selectors } : null),
  "design:delete-frame": () => ({ type: "design:delete-frame" }),
  "design:navigate": (v) => (isStr(v.target) && isOpt(v.transition, isStr)
    ? { type: "design:navigate", target: v.target, transition: v.transition } : null),
  "design:preview-states": (v) => (isArr(v.states, isStr) && isStr(v.activeState)
    ? { type: "design:preview-states", states: v.states, activeState: v.activeState } : null),
  "design:element-edit": (v) => (isStr(v.html) && isOpt(v.prop, isStr) && isOpt(v.element, isPicked) &&
    isOpt(v.elements, (x): x is PickedElement[] => isArr(x, isPicked))
    ? { type: "design:element-edit", html: v.html, prop: v.prop, element: v.element, elements: v.elements } : null),
  "design:space": (v) => (typeof v.held === "boolean" ? { type: "design:space", held: v.held } : null),
  "design:space-down": () => ({ type: "design:space", held: true }),
  "design:space-up": () => ({ type: "design:space", held: false }),
  "design:inline-edit": (v) => (typeof v.active === "boolean" ? { type: "design:inline-edit", active: v.active } : null),
  "design:undo": () => ({ type: "design:undo" }),
  "design:redo": () => ({ type: "design:redo" }),
  "design:duplicate": () => ({ type: "design:duplicate" }),
  "design:wheel": (v) => ({
    type: "design:wheel", deltaX: numOr(v.deltaX), deltaY: numOr(v.deltaY),
    deltaMode: v.deltaMode === "lines" ? "lines" : "points",
    ctrlKey: Boolean(v.ctrlKey), metaKey: Boolean(v.metaKey), altKey: Boolean(v.altKey),
    clientX: numOr(v.clientX), clientY: numOr(v.clientY),
  }),
  "design:pinch": (v) => (isNum(v.ratio) ? { type: "design:pinch", ratio: v.ratio, clientX: numOr(v.clientX), clientY: numOr(v.clientY) } : null),
};

export function parseWebViewMessage(raw: string): WebViewMessage | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!isObj(parsed) || !isStr(parsed.type)) return null;
  const rev = parsed.selectionRevision;
  if (rev !== undefined && (!isNum(rev) || !Number.isSafeInteger(rev) || rev < 0)) return null;
  const msg = PARSERS[parsed.type]?.(parsed) ?? null;
  return msg && rev !== undefined ? { ...msg, selectionRevision: rev } : msg;
}

type Ctx = { slug: string; frameId: string | undefined; targetId: string | null; source: BridgeSource | undefined; matches: boolean };
const assertNever = (v: never): never => { throw new Error(`Unhandled WebViewMessage: ${JSON.stringify(v)}`); };
const allows = (source: BridgeSource | undefined, type: WebViewMessage["type"]): boolean =>
  source?.kind === "preview-meta" ? type === "design:preview-states"
    : source?.kind !== "preview" || type === "design:navigate" || type === "design:preview-states";

function onNavigate(ctx: Ctx, raw: string, rawTransition?: string): void {
  const project = projectBySlug(ctx.slug)?.project;
  if (!project) return;
  const name = raw.trim();
  if (name.toLowerCase() === "back") { goBackInPreview(project.frames, normalizePreviewTransition(rawTransition, "pop")); return; }
  const current = project.frames.find((f) => f.id === ctx.targetId) ?? project.frames[0];
  const target = current ? resolveFlowTarget(project.frames, current, name) : null;
  if (!current || !target) return;
  const fallback: PreviewTransition = name.toLowerCase() === "prev" ? "pop" : "push";
  if (currentCanvasTool() === "play") pushPreviewHistory(current.id);
  selectPreviewFrame(target, normalizePreviewTransition(rawTransition, fallback));
}

function onElementEdit(ctx: Ctx, msg: Extract<WebViewMessage, { type: "design:element-edit" }>): void {
  if (!ctx.targetId) return;
  const didSave = ctx.source?.kind === "canvas" ? ctx.source.didSaveEdit : undefined;
  if (!saveFrameHtmlCoalesced(ctx.slug, ctx.targetId, msg.html, msg.prop ?? msg.type, didSave) || !ctx.matches) return;
  if (msg.prop === "delete") setPickedElement(null);
  else if (msg.elements) setPickedElements(msg.elements);
  else if (msg.element) setPickedElement(msg.element);
}

function onDelete(ctx: Ctx, msg: Extract<WebViewMessage, { type: "design:delete-element" | "design:delete-frame" }>): void {
  if (!ctx.matches || !ctx.targetId || activeFrameId() !== ctx.targetId) return;
  if (msg.type === "design:delete-frame") { if (ctx.source?.kind === "canvas") ctx.source.deleteFrame?.(ctx.targetId); return; }
  if (ctx.source?.kind === "canvas") ctx.source.deleteElement(ctx.targetId, msg.selector, msg.selectors);
  else deletePickedElement(ctx.slug, ctx.targetId, msg.selector);
}

function onPicked(ctx: Ctx, elements: PickedElement[]): void {
  if (!ctx.matches) return;
  if (ctx.frameId && activeFrameId() !== ctx.frameId) setActiveFrameId(ctx.frameId);
  setPickedElements(elements, false);
  if (elements.length > 0) setInspectorTab("inspect");
}

function onCopy(ctx: Ctx, html: string): void {
  if (!ctx.targetId || !projectBySlug(ctx.slug)?.project.frames.some((f) => f.id === ctx.targetId)) return;
  canvasClipboard.set({ kind: "element", html, sourceSlug: ctx.slug });
  setSaveStatus("Element copied");
}

function buildCtx(slug: string, frameId: string | undefined, source: BridgeSource | undefined, rev?: number): Ctx {
  const targetId = frameId ?? activeFrameId();
  const revOk = rev === undefined || rev === canvasSelectionRevision();
  const matches = slug === activeProjectSlug() && (source?.kind !== "canvas" || (targetId === activeFrameId() && revOk));
  return { slug, frameId, targetId, source, matches };
}

function onInlineEdit(ctx: Ctx, active: boolean): void {
  if (!ctx.matches) return;
  setDomInlineEditing(active);
  if (active) setSpaceHeld(false);
  else if (ctx.source?.kind === "canvas") ctx.source.onInlineEditEnd?.();
}

function onCanvasShortcut(ctx: Ctx, type: "design:undo" | "design:redo" | "design:duplicate"): void {
  if (!ctx.matches || ctx.source?.kind !== "canvas") return;
  if (type === "design:undo") ctx.source.onUndo?.();
  else if (type === "design:redo") ctx.source.onRedo?.();
  else ctx.source.onDuplicate?.();
}

function onLayers(ctx: Ctx, layers: LayerNode[]): void {
  if (!ctx.targetId) return;
  setFrameLayers(ctx.slug, ctx.targetId, layers);
  handleAgentFrameLayersUpdated(ctx.slug, ctx.targetId, layers);
}

function routeMessage(slug: string, frameId: string | undefined, source: BridgeSource | undefined, msg: WebViewMessage): void {
  if (!allows(source, msg.type)) return;
  const ctx = buildCtx(slug, frameId, source, msg.selectionRevision);
  switch (msg.type) {
    case "design:layers": return onLayers(ctx, msg.layers);
    case "design:picked": return onPicked(ctx, msg.elements);
    case "design:element-copy": return onCopy(ctx, msg.html);
    case "design:delete-element":
    case "design:delete-frame": return onDelete(ctx, msg);
    case "design:space": return setSpaceHeld(msg.held);
    case "design:inline-edit": return onInlineEdit(ctx, msg.active);
    case "design:undo":
    case "design:redo":
    case "design:duplicate": return onCanvasShortcut(ctx, msg.type);
    case "design:preview-states":
      if (ctx.targetId) setPreviewFrameStates(slug, ctx.targetId, msg.states, msg.activeState);
      return;
    case "design:navigate": return onNavigate(ctx, msg.target, msg.transition);
    case "design:element-edit": return onElementEdit(ctx, msg);
    case "design:wheel":
    case "design:pinch": return;
    default: assertNever(msg);
  }
}

export const dispatchWebViewMessage = (target: BridgeTarget, message: WebViewMessage): void =>
  routeMessage(target.slug, target.frameId, target, message);

export function handleWebViewBridgeMessage(slug: string, rawData: string, frameId?: string, source?: BridgeSource): void {
  const message = parseWebViewMessage(rawData);
  if (message) routeMessage(slug, frameId, source, message);
}
