import { signal } from "nsh";
import {
  nativeCommentsAdd,
  nativeCommentsAddPinned,
  nativeCommentsAddReply,
  nativeCommentsDelete,
  nativeCommentsDeleteReply,
  nativeCommentsEdit,
  nativeCommentsEditReply,
  nativeCommentsList,
  nativeCommentsToggleResolved,
  nativeReferencesList,
  nativeReferencesSave,
  nativeReferencesImportFile,
  nativeReferencesImportImage,
} from "../bridge/core";
import type { CanvasReference, DesignComment, McpSearchCard } from "../types";
import { assertNever } from "../ui/activity-classifier";
import { basenamePath } from "../ui/platform";
import {
  activeTurnIdForProject,
  isAgentBusy,
  onAcpTurnTerminal,
  submitAcpChatMessage,
} from "./agent";
import { currentFrameServerOrigin, projectBySlug, updateFrame } from "./projects";
import {
  activeFrameId,
  activePageId,
  bumpPreviewRevision,
  currentPreviewRevision,
  openChatDrawer,
  queueComposerInsert,
  setSaveStatus,
  showToast,
} from "./ui";

const sampleComments = signal<Record<string, DesignComment[]>>({});

const sampleReferences = signal<Record<string, CanvasReference[]>>({});

const diskComments = signal<Record<string, DesignComment[]>>({});
const diskReferences = signal<Record<string, CanvasReference[]>>({});
const isDiskProject = (slug: string) => projectBySlug(slug)?.source === "rust";
const commentsByProject = (slug: string) => isDiskProject(slug) ? diskComments : sampleComments;
const referencesByProject = (slug: string) => isDiskProject(slug) ? diskReferences : sampleReferences;

export const commentsForProject = (slug: string) =>
  commentsByProject(slug)()[slug] ?? [];

const fixingCommentIds = signal<Record<string, string[]>>({});

export function isCommentBeingFixed(slug: string, commentId: string): boolean {
  return (fixingCommentIds()[slug] ?? []).includes(commentId);
}

export function askAgentAboutComment(slug: string, comment: DesignComment): void {
  const project = projectBySlug(slug)?.project;
  const frame = project?.frames.find((item) => item.id === comment.frameId);
  const page = project?.pages.find((item) => `page:${item.id}` === comment.frameId);
  let target = comment.frameId;
  if (frame) target = `@frame:${frame.id} (${frame.title})`;
  else if (page) target = `Canvas page ${page.title}`;
  queueComposerInsert(`Review this feedback on ${target}:\n${comment.body}`);
}

function formatCommentFixLine(slug: string, comment: DesignComment): string {
  const project = projectBySlug(slug)?.project;
  const frame = project?.frames.find((item) => item.id === comment.frameId);
  const target = frame ? `@frame:${frame.id} (${frame.title})` : comment.frameId;
  const loc =
    frame && typeof comment.x === "number" && typeof comment.y === "number"
      ? ` near (${Math.round(comment.x * 100)}%, ${Math.round(comment.y * 100)}%)`
      : "";
  const replies = (comment.replies ?? [])
    .map((r) => `  - ${r.author}: ${r.body}`)
    .join("\n");
  return replies
    ? `- ${target}${loc}: ${comment.body}\n${replies}`
    : `- ${target}${loc}: ${comment.body}`;
}

export function fixCommentsWithAgent(slug: string, comments: DesignComment[]): boolean {
  const targets = comments.filter((c) => !c.resolved && c.body.trim().length > 0);
  const firstTarget = targets[0];
  if (!firstTarget) return false;

  const lines = targets.map((c) => formatCommentFixLine(slug, c)).join("\n");
  const prompt =
    targets.length === 1
      ? `Fix this pinned review comment directly in the frame HTML/CSS:\n${lines}`
      : `Fix these ${targets.length} pinned review comments directly in the frame HTML/CSS:\n${lines}`;
  const displayText =
    targets.length === 1
      ? `Fix comment: ${firstTarget.body}`
      : `Fix ${targets.length} open comments`;

  openChatDrawer();
  const submitted = submitAcpChatMessage(slug, {
    prompt,
    text: displayText,
    displayText,
  });
  if (!submitted) return false;

  const turnId = activeTurnIdForProject(slug);
  const ids = targets.map((c) => c.id);
  if (turnId) {
    fixingCommentIds.update((prev) => ({
      ...prev,
      [slug]: Array.from(new Set([...(prev[slug] ?? []), ...ids])),
    }));
    onAcpTurnTerminal(turnId, (status, agentLabel) => {
      fixingCommentIds.update((prev) => {
        const next = (prev[slug] ?? []).filter((id) => !ids.includes(id));
        if (next.length === 0) {
          const copy = { ...prev };
          delete copy[slug];
          return copy;
        }
        return { ...prev, [slug]: next };
      });
      if (status !== "completed") return;
      const current = commentsForProject(slug);
      let resolvedCount = 0;
      for (const id of ids) {
        const live = current.find((c) => c.id === id);
        if (!live || live.resolved) continue;
        addCommentReply(slug, id, `Resolved by ${agentLabel}`);
        toggleCommentResolved(slug, id);
        resolvedCount += 1;
      }
      if (resolvedCount > 0) {
        showToast(
          `Resolved ${resolvedCount} ${resolvedCount === 1 ? "comment" : "comments"}`,
          "success",
        );
      }
    });
  }
  return true;
}

export function addComment(
  slug: string,
  frameId: string,
  body: string,
  coords?: { x: number; y: number } | null,
): DesignComment | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  const isCanvasTarget =
    frameId === "__canvas__" ||
    frameId.startsWith("page:") ||
    frameId.startsWith("canvas:");
  const clampCoord = (n: number) =>
    isCanvasTarget
      ? Math.round(n * 10000) / 10000
      : Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;
  const x =
    coords && Number.isFinite(coords.x) ? clampCoord(coords.x) : null;
  const y =
    coords && Number.isFinite(coords.y) ? clampCoord(coords.y) : null;

  try {
    const saved =
      x !== null && y !== null
        ? nativeCommentsAddPinned(slug, frameId, "You", trimmed, x, y)
        : nativeCommentsAdd(slug, frameId, "You", trimmed);
    if (saved && saved.id) {
      commentsByProject(slug).update((prev) => ({
        ...prev,
        [slug]: [saved, ...(prev[slug] ?? [])],
      }));
      setSaveStatus("Comment saved");
      return saved;
    }
  } catch {
  }
  const comment: DesignComment = {
    id: `c-${Date.now()}`,
    frameId,
    author: "You",
    body: trimmed,
    resolved: false,
    createdAt: new Date().toISOString(),
    x: x ?? undefined,
    y: y ?? undefined,
    replies: [],
  };
  commentsByProject(slug).update((prev) => ({
    ...prev,
    [slug]: [comment, ...(prev[slug] ?? [])],
  }));
  return comment;
}

export function toggleCommentResolved(slug: string, commentId: string): void {
  try {
    const updated = nativeCommentsToggleResolved(slug, commentId);
    if (Array.isArray(updated) && updated.length > 0) {
      commentsByProject(slug).update((prev) => ({ ...prev, [slug]: updated }));
      return;
    }
  } catch {
  }
  commentsByProject(slug).update((prev) => ({
    ...prev,
    [slug]: (prev[slug] ?? []).map((c) =>
      c.id === commentId ? { ...c, resolved: !c.resolved } : c,
    ),
  }));
}

export function deleteComment(slug: string, commentId: string): void {
  try {
    const updated = nativeCommentsDelete(slug, commentId);
    if (Array.isArray(updated)) {
      commentsByProject(slug).update((prev) => ({ ...prev, [slug]: updated }));
      return;
    }
  } catch {
  }
  commentsByProject(slug).update((prev) => ({
    ...prev,
    [slug]: (prev[slug] ?? []).filter((c) => c.id !== commentId),
  }));
}

export function refreshCommentsFromDisk(slug: string): void {
  if (!isDiskProject(slug)) return;
  try {
    const list = nativeCommentsList(slug);
    if (Array.isArray(list)) {
      diskComments.update((m) => ({ ...m, [slug]: list }));
    }
  } catch {
  }
}

export function editComment(
  slug: string,
  commentId: string,
  body: string,
): void {
  const trimmed = body.trim();
  if (!trimmed) return;
  try {
    const updated = nativeCommentsEdit(slug, commentId, trimmed);
    if (Array.isArray(updated)) {
      commentsByProject(slug).update((m) => ({ ...m, [slug]: updated }));
      return;
    }
  } catch {
  }
  commentsByProject(slug).update((m) => ({
    ...m,
    [slug]: (m[slug] ?? []).map((c) =>
      c.id === commentId ? { ...c, body: trimmed } : c,
    ),
  }));
}

export function addCommentReply(
  slug: string,
  commentId: string,
  body: string,
  author = "You",
): void {
  const trimmed = body.trim();
  if (!trimmed) return;
  try {
    const updated = nativeCommentsAddReply(slug, commentId, author, trimmed);
    if (Array.isArray(updated)) {
      commentsByProject(slug).update((m) => ({ ...m, [slug]: updated }));
      return;
    }
  } catch {
  }
  const reply = {
    id: `r-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    author,
    body: trimmed,
    createdAt: String(Date.now()),
  };
  commentsByProject(slug).update((m) => ({
    ...m,
    [slug]: (m[slug] ?? []).map((c) =>
      c.id === commentId ? { ...c, replies: [...(c.replies ?? []), reply] } : c,
    ),
  }));
}

export function editCommentReply(
  slug: string,
  commentId: string,
  replyId: string,
  body: string,
): void {
  const trimmed = body.trim();
  if (!trimmed) return;
  try {
    const updated = nativeCommentsEditReply(slug, commentId, replyId, trimmed);
    if (Array.isArray(updated)) {
      commentsByProject(slug).update((m) => ({ ...m, [slug]: updated }));
      return;
    }
  } catch {
  }
  commentsByProject(slug).update((m) => ({
    ...m,
    [slug]: (m[slug] ?? []).map((c) =>
      c.id === commentId
        ? {
            ...c,
            replies: (c.replies ?? []).map((r) =>
              r.id === replyId ? { ...r, body: trimmed } : r,
            ),
          }
        : c,
    ),
  }));
}

export function deleteCommentReply(
  slug: string,
  commentId: string,
  replyId: string,
): void {
  try {
    const updated = nativeCommentsDeleteReply(slug, commentId, replyId);
    if (Array.isArray(updated)) {
      commentsByProject(slug).update((m) => ({ ...m, [slug]: updated }));
      return;
    }
  } catch {
  }
  commentsByProject(slug).update((m) => ({
    ...m,
    [slug]: (m[slug] ?? []).map((c) =>
      c.id === commentId
        ? {
            ...c,
            replies: (c.replies ?? []).filter((r) => r.id !== replyId),
          }
        : c,
    ),
  }));
}

export const referencesForProject = (slug: string): CanvasReference[] =>
  referencesByProject(slug)()[slug] ?? [];

export const referencesForPage = (
  slug: string,
  pageId: string,
): CanvasReference[] =>
  referencesForProject(slug).filter((r) => r.page === pageId);

export function refreshReferencesFromDisk(slug: string): void {
  if (!isDiskProject(slug)) return;
  try {
    const list = nativeReferencesList(slug);
    if (Array.isArray(list)) {
      diskReferences.update((m) => ({ ...m, [slug]: list }));
    }
  } catch {
  }
}

function persistReferences(slug: string, next: CanvasReference[]): void {
  if (isAgentBusy(slug)) return;
  referencesByProject(slug).update((prev) => ({ ...prev, [slug]: next }));
  if (isDiskProject(slug)) {
    try {
      nativeReferencesSave(slug, next);
      setSaveStatus("Saved");
      return;
    } catch {
    }
  }
  setSaveStatus("Saved (local)");
}

export function addCanvasReference(
  slug: string,
  pageId: string,
  opts?: {
    id?: string;
    title?: string;
    src?: string;
    app?: string;
    width?: number;
    height?: number;
  },
): CanvasReference {
  const existing = referencesForProject(slug);
  const onPage = existing.filter((r) => r.page === pageId);
  const idx = existing.length + 1;
  const refItem: CanvasReference = {
    id: opts?.id?.trim() || `ref-${Date.now()}-${idx}`,
    page: pageId,
    title: opts?.title?.trim() || `Reference ${idx}`,
    src: opts?.src?.trim() ?? "",
    app: opts?.app,
    x: -440 + (onPage.length % 3) * 36,
    y: onPage.length * 36,
    width: opts?.width ?? 393,
    height: opts?.height ?? 852,
    hidden: false,
    locked: false,
  };
  persistReferences(slug, [...existing, refItem]);
  return refItem;
}

export function updateCanvasReference(
  slug: string,
  refId: string,
  patch: Partial<CanvasReference>,
): void {
  const existing = referencesForProject(slug);
  const next = existing.map((r) => (r.id === refId ? { ...r, ...patch } : r));
  persistReferences(slug, next);
}

export function toggleCanvasReferenceHidden(slug: string, refId: string): void {
  const found = referencesForProject(slug).find((r) => r.id === refId);
  if (!found) return;
  updateCanvasReference(slug, refId, { hidden: !found.hidden });
}

export function toggleCanvasReferenceLocked(slug: string, refId: string): void {
  const found = referencesForProject(slug).find((r) => r.id === refId);
  if (!found) return;
  updateCanvasReference(slug, refId, { locked: !found.locked });
}

export function removeCanvasReference(slug: string, refId: string): void {
  const next = referencesForProject(slug).filter((r) => r.id !== refId);
  persistReferences(slug, next);
}

const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|avif|svg|gif|heic|heif)$/i;
export const DEFAULT_REFERENCE_SIZE = { width: 393, height: 852 };
const REFERENCE_IMAGE_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["image/svg+xml", "svg"],
  ["image/gif", "gif"],
  ["image/heic", "heic"],
  ["image/heif", "heif"],
]);

export const isReferenceImageFile = (name: string, type: string): boolean =>
  ALLOWED_IMAGE_EXT_RE.test(name) || REFERENCE_IMAGE_EXTENSIONS.has(type);

export const REFERENCE_DROP_GAP_X = 40;
export const REFERENCE_DROP_GAP_Y = 72;
export const REFERENCE_DROP_MAX_COLS = 4;

export interface DropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MultiDropPlacer {
  nextPosition: () => { x: number; y: number };
  commitPlaced: (rect: Pick<DropRect, "x" | "y" | "width" | "height">) => void;
}

/**
 * Places multiple dropped reference files in a clean non-overlapping horizontal grid
 * using each imported reference's actual rendered dimensions, wrapping cleanly after 4 columns.
 */
export function createMultiDropPlacer(
  origin: { x: number; y: number },
  options?: { gapX?: number; gapY?: number; maxCols?: number },
): MultiDropPlacer {
  const startX = Math.round(Number.isFinite(origin.x) ? origin.x : 0);
  const startY = Math.round(Number.isFinite(origin.y) ? origin.y : 0);
  const gapX = options?.gapX ?? REFERENCE_DROP_GAP_X;
  const gapY = options?.gapY ?? REFERENCE_DROP_GAP_Y;
  const maxCols = Math.max(1, Math.floor(options?.maxCols ?? REFERENCE_DROP_MAX_COLS));

  let col = 0;
  let cursorX = startX;
  let rowY = startY;
  let rowMaxH = 0;

  return {
    nextPosition: () => ({ x: cursorX, y: rowY }),
    commitPlaced: (rect) => {
      const w = Math.max(1, Math.round(Number.isFinite(rect.width) ? rect.width : DEFAULT_REFERENCE_SIZE.width));
      const h = Math.max(1, Math.round(Number.isFinite(rect.height) ? rect.height : DEFAULT_REFERENCE_SIZE.height));
      const placedX = Math.round(Number.isFinite(rect.x) ? rect.x : cursorX);
      rowMaxH = Math.max(rowMaxH, h);
      col += 1;
      if (col >= maxCols) {
        col = 0;
        cursorX = startX;
        rowY = Math.round(rowY + rowMaxH + gapY);
        rowMaxH = 0;
      } else {
        cursorX = Math.round(placedX + w + gapX);
      }
    },
  };
}

export function canvasReferenceDropPath(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost")) return null;
    const path = decodeURIComponent(url.pathname);
    if (!ALLOWED_IMAGE_EXT_RE.test(path)) return null;
    return /^\/[a-zA-Z]:\//.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}

export function importCanvasReferenceFile(
  slug: string,
  sourcePath: string,
  pageId: string,
  x: number,
  y: number,
): CanvasReference | null {
  const cleanPath = sourcePath.trim();
  if (isAgentBusy(slug) || !cleanPath || !ALLOWED_IMAGE_EXT_RE.test(cleanPath)) return null;

  const rx = Math.round(Number.isFinite(x) ? x : -332);
  const ry = Math.round(Number.isFinite(y) ? y : 0);

  if (isDiskProject(slug)) {
    try {
      const updated = nativeReferencesImportFile(slug, cleanPath, pageId, rx, ry);
      return publishImportedReferences(slug, updated);
    } catch (err) {
      const msg = `Import failed: ${String(err)}`;
      setSaveStatus(msg, "error");
      showToast(msg, "error");
      return null;
    }
  }

  return addDroppedReference(slug, pageId, basenamePath(cleanPath) || "reference.png", cleanPath, rx, ry);
}

function resolveImportedImageName(file: File): string | null {
  if (ALLOWED_IMAGE_EXT_RE.test(file.name)) return file.name;
  const ext = REFERENCE_IMAGE_EXTENSIONS.get(file.type);
  return ext ? `${file.name || "Reference"}.${ext}` : null;
}

function imageMimeFromFormat(format: string | undefined): string {
  if (format === "svg") return "image/svg+xml";
  if (format === "jpg") return "image/jpeg";
  return `image/${format ?? "png"}`;
}

export async function importCanvasReferenceImage(
  slug: string,
  file: File,
  pageId: string,
  x: number,
  y: number,
): Promise<CanvasReference | null> {
  if (isAgentBusy(slug)) return null;
  const name = resolveImportedImageName(file);
  if (!name) return null;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isAgentBusy(slug)) return null;
    const base64 = encodeReferenceImage(bytes);
    if (isDiskProject(slug)) {
      return publishImportedReferences(slug, nativeReferencesImportImage(slug, name, base64, pageId, x, y));
    }
    const mime = imageMimeFromFormat(name.split(".").pop()?.toLowerCase());
    return addDroppedReference(slug, pageId, name, `data:${mime};base64,${base64}`, x, y);
  } catch (err) {
    const msg = `Import failed: ${String(err)}`;
    setSaveStatus(msg, "error");
    showToast(msg, "error");
    return null;
  }
}

function encodeReferenceImage(bytes: Uint8Array): string {
  const chunkSize = 3 * 4096;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))));
  }
  return chunks.join("");
}

function publishImportedReferences(slug: string, updated: CanvasReference[]): CanvasReference | null {
  const imported = updated.at(-1);
  if (!imported) return null;
  referencesByProject(slug).update((prev) => ({ ...prev, [slug]: updated }));
  bumpPreviewRevision();
  setSaveStatus("Reference imported");
  return imported;
}

function addDroppedReference(slug: string, page: string, name: string, src: string, x: number, y: number): CanvasReference {
  const title = name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || "Reference";
  const existing = referencesForProject(slug);
  const refItem: CanvasReference = {
    id: `ref-drop-${Date.now()}-${existing.length + 1}`,
    page,
    title,
    src,
    x,
    y,
    ...DEFAULT_REFERENCE_SIZE,
    hidden: false,
    locked: false,
  };
  persistReferences(slug, [...existing, refItem]);
  return refItem;
}

export type PinnedReferenceSource =
  | { readonly kind: "local-file"; readonly path: string }
  | { readonly kind: "asset-url"; readonly src: string };

export function isResolvableReferenceSrc(
  src: string | null | undefined,
  id?: string,
): src is string {
  const trimmed = src?.trim() ?? "";
  if (!trimmed) return false;
  if (id && trimmed === id.trim()) return false;
  if (trimmed.startsWith("data:")) {
    return trimmed.startsWith("data:image/") && trimmed.length <= 4096;
  }
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("/design-thumbs/") ||
    trimmed.startsWith("/_plugin/asset?") ||
    trimmed.startsWith("/design-files/") ||
    trimmed.includes("/")
  );
}

export function resolvePinReferenceSource(
  card: { id: string; filePath?: string; thumbnailUrl?: string },
  resolvedThumbUrl?: string | null,
): PinnedReferenceSource | null {
  const rawFilePath = card.filePath?.trim();
  if (rawFilePath && (rawFilePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawFilePath) || rawFilePath.startsWith("\\\\"))) {
    return { kind: "local-file", path: rawFilePath };
  }
  if (
    rawFilePath &&
    !rawFilePath.includes("..") &&
    !rawFilePath.includes("\\") &&
    !rawFilePath.startsWith("data:")
  ) {
    return { kind: "asset-url", src: `/_plugin/asset?path=${encodeURIComponent(rawFilePath)}` };
  }
  const candidate = resolvedThumbUrl?.trim() || card.thumbnailUrl?.trim() || "";
  if (isResolvableReferenceSrc(candidate, card.id)) {
    return { kind: "asset-url", src: candidate };
  }
  return null;
}

export function attachReferenceToFrame(
  slug: string,
  frameId: string,
  refId: string,
  meta?: { title?: string; src?: string; app?: string },
): void {
  if (isAgentBusy(slug)) return;
  const entry = projectBySlug(slug);
  const frame = entry?.project.frames.find((f) => f.id === frameId);
  if (frame) {
    const existingRefs = frame.references ?? [];
    if (!existingRefs.includes(refId)) {
      updateFrame(slug, frameId, { references: [...existingRefs, refId] }, true);
    }
  }
  const hasCanvasRef = referencesForProject(slug).some((r) => r.id === refId);
  if (!hasCanvasRef && meta && isResolvableReferenceSrc(meta.src, refId)) {
    addCanvasReference(slug, frame?.page ?? "page-1", {
      id: refId,
      title: meta.title ?? refId,
      src: meta.src,
      app: meta.app,
    });
  }
  setSaveStatus("Reference attached");
}

export function referenceAssetUrl(
  slug: string,
  src: string,
  origin: string | null = currentFrameServerOrigin(),
): string | null {
  const trimmed = src.trim();
  if (!isResolvableReferenceSrc(trimmed)) return null;
  const staleLoopback = trimmed.match(/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+(\/(?:design-thumbs\/|_plugin\/asset\?|design-files\/).+)$/u);
  if (staleLoopback) {
    return origin ? `${origin}${staleLoopback[1]}` : trimmed;
  }
  if (
    trimmed.startsWith("/design-thumbs/") ||
    trimmed.startsWith("/_plugin/asset?") ||
    trimmed.startsWith("/design-files/")
  ) {
    return origin ? `${origin}${trimmed}` : null;
  }
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:")
  ) {
    return trimmed;
  }
  const entry = projectBySlug(slug);
  if (!entry || entry.source !== "rust") return null;
  if (!origin) return null;
  const rel = trimmed.replace(/^\/+/, "");
  return `${origin}/design-files/${encodeURIComponent(slug)}/${rel}?rev=${currentPreviewRevision()}`;
}

export function cardThumbnailUrl(
  slug: string,
  card: Pick<McpSearchCard, "thumbnailUrl" | "filePath">,
): string | null {
  const raw = card.thumbnailUrl?.trim();
  if (raw) return referenceAssetUrl(slug, raw);
  const fp = card.filePath?.trim();
  if (fp && !fp.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(fp) && !fp.includes("..") && !fp.includes("\\")) {
    return referenceAssetUrl(slug, `/_plugin/asset?path=${encodeURIComponent(fp)}`);
  }
  return null;
}

const MISSING_PREVIEW_TOAST = "This result has no cached preview image yet. Run the search again to pin it.";

function pinAssetReferenceToCanvas(
  slug: string,
  pageId: string,
  frameId: string | null,
  card: McpSearchCard,
  src: string,
  width: number,
  height: number,
): void {
  if (!referencesForProject(slug).some((r) => r.id === card.id)) {
    addCanvasReference(slug, pageId, { id: card.id, title: card.title, src, app: card.app, width, height });
  }
  if (frameId) {
    attachReferenceToFrame(slug, frameId, card.id, { title: card.title, src, app: card.app });
  }
  showToast("Pinned reference to canvas");
}

function pinLocalFileReference(
  slug: string,
  path: string,
  pageId: string,
  frameId: string | null,
  card: McpSearchCard,
  thumbUrl: string | null,
  width: number,
  height: number,
  onPageCount: number,
): void {
  const rx = -(width + 48) + (onPageCount % 3) * 36;
  const imported = importCanvasReferenceFile(slug, path, pageId, rx, onPageCount * 36);
  if (imported) {
    updateCanvasReference(slug, imported.id, { title: card.title, ...(card.app ? { app: card.app } : {}) });
    if (frameId) attachReferenceToFrame(slug, frameId, imported.id);
    showToast("Pinned reference to canvas");
    return;
  }
  const fallback = resolvePinReferenceSource({ id: card.id, thumbnailUrl: card.thumbnailUrl }, thumbUrl);
  if (fallback?.kind === "asset-url") {
    pinAssetReferenceToCanvas(slug, pageId, frameId, card, fallback.src, width, height);
  } else {
    showToast(MISSING_PREVIEW_TOAST, "info");
  }
}

export function attachFrameReference(slug: string, card: McpSearchCard): void {
  if (isAgentBusy(slug)) {
    showToast("Wait for the current turn to finish before pinning to canvas.", "info");
    return;
  }
  const fid = activeFrameId();
  const project = projectBySlug(slug)?.project;
  const activeFrame = fid ? project?.frames.find((f) => f.id === fid) : undefined;
  const pageId = activeFrame?.page ?? activePageId() ?? project?.pages[0]?.id ?? "page-1";
  const isWebRef = (card.platform ?? "").toLowerCase().includes("web");
  const width = isWebRef ? 960 : 393;
  const height = isWebRef ? 600 : 852;
  const thumbUrl = cardThumbnailUrl(slug, card);
  const resolved = resolvePinReferenceSource(card, thumbUrl);
  if (!resolved) {
    showToast(MISSING_PREVIEW_TOAST, "info");
    return;
  }

  switch (resolved.kind) {
    case "local-file": {
      const onPageCount = referencesForProject(slug).filter((r) => r.page === pageId).length;
      pinLocalFileReference(slug, resolved.path, pageId, fid, card, thumbUrl, width, height, onPageCount);
      return;
    }
    case "asset-url":
      pinAssetReferenceToCanvas(slug, pageId, fid, card, resolved.src, width, height);
      return;
    default:
      assertNever(resolved);
  }
}
