import type { PixelSize, Point } from "nsh";
import { isAvailable as isDesktopMenuAvailable, Menu, type MenuItem } from "nsh/desktop";
import {
  copyFramesToClipboard, deleteFrames, duplicateFrames, exportFrameToHtml, exportFrameToPng,
  isChatDrawerOpen, openCompareModal, projectBySlug, queueComposerInsert, removeCanvasReference,
  selectedFrameIds, setActiveFrameId, setFramesHidden, setFramesLocked,
  toggleCanvasReferenceHidden, toggleCanvasReferenceLocked, toggleChatDrawer,
} from "../store";
import { canvasClipboard } from "../store/clipboard";
import type { CanvasReference, DesignFrame } from "../types";
import type { IconName } from "../ui";

export type CanvasActionSurface = "both" | "context" | "popover";
export type CanvasActionEntry =
  | { kind: "separator" }
  | { kind: "item"; id: string; label: string; icon: IconName; testID?: string; destructive?: boolean; disabled?: boolean; surface?: CanvasActionSurface; run: () => void };

export interface CanvasActionHost {
  slug: string;
  agentWorking: boolean;
  focusFrame: (frame: DesignFrame) => void;
  focusReference: (ref: CanvasReference) => void;
  previewReference: (ref: CanvasReference) => void;
  referenceImageSize: (ref: CanvasReference) => PixelSize | undefined;
  resizeReferenceActualSize: (ref: CanvasReference) => void;
  fitCanvas: () => void;
  pasteElementIntoFrame?: (frame: DesignFrame) => void;
}

const SEP: CanvasActionEntry = { kind: "separator" };
const act = (
  id: string, label: string, icon: IconName, run: () => void,
  extra?: Partial<Omit<Extract<CanvasActionEntry, { kind: "item" }>, "kind" | "id" | "label" | "icon" | "run">>,
): CanvasActionEntry => ({ kind: "item", id, label, icon, run, ...extra });

function resolveTargetFrames(frame: DesignFrame, slug: string): DesignFrame[] {
  const selected = selectedFrameIds();
  if (selected.length <= 1 || !selected.includes(frame.id)) return [frame];
  const all = projectBySlug(slug)?.project.frames ?? [];
  const selectedSet = new Set(selected);
  const matched = all.filter((f) => selectedSet.has(f.id));
  return matched.length > 0 ? matched : [frame];
}

export function buildFrameActions(frame: DesignFrame, host: CanvasActionHost): CanvasActionEntry[] {
  const busy = host.agentWorking;
  const targets = resolveTargetFrames(frame, host.slug);
  const targetIds = targets.map((f) => f.id);
  const multi = targets.length > 1;
  const countSuffix = multi ? ` ${targets.length} frames` : "";
  const shouldHide = targets.some((f) => !f.hidden);
  const shouldLock = targets.some((f) => !f.locked);
  const canPasteEl = !busy && canvasClipboard()?.kind === "element" && !frame.locked;
  return [
    act("focus", "Focus frame", "Frame", () => { setActiveFrameId(frame.id); host.focusFrame(frame); }),
    act("compare", "Compare reference", "SplitView", () => { setActiveFrameId(frame.id); openCompareModal(); }),
    act("paste-el", "Paste element", "Copy", () => host.pasteElementIntoFrame?.(frame), { surface: "context", disabled: !canPasteEl }),
    act("copy", `Copy${countSuffix}`, "Copy", () => copyFramesToClipboard(host.slug, targetIds), { surface: "context" }),
    act("duplicate", `Duplicate${countSuffix}`, "Copy", () => duplicateFrames(host.slug, targetIds), { disabled: busy }),
    act("export-html", "Export HTML", "Download", () => exportFrameToHtml(host.slug, frame.id)),
    act("export-png", "Export PNG", "Download", () => exportFrameToPng(host.slug, frame.id)),
    act("hide", `${shouldHide ? "Hide" : "Show"}${countSuffix}`, shouldHide ? "EyeOff" : "Eye", () => setFramesHidden(host.slug, targetIds, shouldHide), { disabled: busy }),
    act("lock", `${shouldLock ? "Lock" : "Unlock"}${countSuffix}`, shouldLock ? "Lock" : "Unlock", () => setFramesLocked(host.slug, targetIds, shouldLock), { disabled: busy }),
    SEP,
    act("delete", multi ? `Delete ${targets.length} frames` : "Delete frame", "Trash2", () => { if (!busy) { deleteFrames(host.slug, targetIds); host.fitCanvas(); } }, { destructive: true, disabled: busy }),
  ];
}

export function buildReferenceActions(ref: CanvasReference, host: CanvasActionHost): CanvasActionEntry[] {
  const busy = host.agentWorking;
  return [
    act("focus-ref", "Focus on canvas", "Frame", () => host.focusReference(ref)),
    act("preview-ref", "Preview full size", "Image", () => host.previewReference(ref)),
    act("compare-ref", "Compare reference", "SplitView", () => openCompareModal(ref.id)),
    act("actual-size", "Actual size", "Frame", () => host.resizeReferenceActualSize(ref), { disabled: busy || Boolean(ref.locked) || !host.referenceImageSize(ref) }),
    act("attach-prompt", "Attach to prompt", "Plus", () => {
      if (!isChatDrawerOpen()) toggleChatDrawer();
      queueComposerInsert(`@ref:${ref.id} (${ref.title}) `);
    }, { surface: "popover", testID: `attach-ref-prompt-${ref.id}` }),
    act("hide-ref", ref.hidden ? "Show" : "Hide", ref.hidden ? "Eye" : "EyeOff", () => toggleCanvasReferenceHidden(host.slug, ref.id), { disabled: busy }),
    act("lock-ref", ref.locked ? "Unlock" : "Lock", ref.locked ? "Unlock" : "Lock", () => toggleCanvasReferenceLocked(host.slug, ref.id), { disabled: busy }),
    SEP,
    act("remove-ref", "Remove reference", "Trash2", () => removeCanvasReference(host.slug, ref.id), { destructive: true, disabled: busy, testID: `remove-ref-${ref.id}` }),
  ];
}

export function filterActionsForSurface(entries: readonly CanvasActionEntry[], surface: "context" | "popover"): CanvasActionEntry[] {
  const out: CanvasActionEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "separator") { if (out.length > 0 && out[out.length - 1]?.kind !== "separator") out.push(entry); continue; }
    if (!entry.surface || entry.surface === "both" || entry.surface === surface) out.push(entry);
  }
  while (out.length > 0 && out[out.length - 1]?.kind === "separator") out.pop();
  return out;
}

export function toDesktopMenuItems(entries: readonly CanvasActionEntry[]): MenuItem[] {
  return filterActionsForSurface(entries, "context").map((e): MenuItem =>
    e.kind === "separator" ? { type: "separator" } : { label: e.label, disabled: e.disabled, onSelect: e.run },
  );
}

export function popupCanvasMenu(entries: readonly CanvasActionEntry[], at?: Point): void {
  if (!isDesktopMenuAvailable) return;
  try { void Menu.popup(toDesktopMenuItems(entries), at).catch((err) => console.warn("Could not open the canvas menu", err)); }
  catch (err) { console.warn("Could not open the canvas menu", err); }
}
