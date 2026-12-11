import type { ViewRef } from "nsh";
import {
  type CanvasReference,
  type CustomAcpHarness as NativeCustomAcpHarness,
  DesignCore,
  type LaneSettings as NativeLaneSettings,
  type DesignProject,
  type FrameHtmlChange,
  type PersistedComment,
  type WriteLockState,
} from "lane/core";
import type { DesignProjectSummary, SkillDocument, SkillSummary } from "../types";

export type { CanvasReference };
export type { McpServerConfig, McpTransport } from "lane/core";

export interface CustomAcpHarness extends NativeCustomAcpHarness {
  enabled: boolean;
  icon?: string | null;
  modelPrefix?: string | null;
}

export interface LaneSettings extends NativeLaneSettings {
  lastChatHarness: string;
  lastChatModel: string;
  lastChatReasoningEffort: string;
  lastModelsByHarness: Record<string, string>;
  autoCompact: boolean;
  disabledHarnesses: string[];
  customHarnesses: CustomAcpHarness[];
  aiAssetProvider: string;
  xaiApiKey: string;
  xaiModel: string;
  falApiKey: string;
  falModel: string;
  geminiApiKey: string;
  geminiModel: string;
  autoCheckUpdates: boolean;
  autoInstallUpdates: boolean;
  updateChannel: string;
  skippedUpdateVersion: string;
}

export function nativeConfigFilePaths() {
  return DesignCore.configFilePaths();
}

export function nativeCommandKeyHeld(): boolean {
  return DesignCore.commandKeyHeld();
}

export function nativeShiftKeyHeld(): boolean {
  return typeof DesignCore.shiftKeyHeld === "function" ? DesignCore.shiftKeyHeld() : false;
}

export function nativeRendererMode(): string {
  return DesignCore.rendererMode();
}

export function nativeFocusWebViewNode(ref: ViewRef | undefined): void {
  if (!ref) return;
  try {
    if (typeof DesignCore.focusWebviewNode === "function") {
      DesignCore.focusWebviewNode(ref);
    }
  } catch {
  }
}

export function nativeResolveAssetRoot(): string {
  return DesignCore.resolveAssetRoot();
}

export function nativeResolveCacheRoot(): string {
  return DesignCore.resolveCacheRoot();
}

export function nativeResolveDesignRoot(): string {
  return DesignCore.resolveDesignRoot();
}

export function nativeStartFrameServer(): string {
  return DesignCore.startFrameServer();
}

export function nativeFrameServerOrigin(): string | null {
  return DesignCore.frameServerOrigin();
}

export function nativeRestartFrameServer(): string {
  return DesignCore.restartFrameServer();
}

export function nativeShutdownCore(): void {
  try {
    if (typeof DesignCore.shutdown === "function") {
      DesignCore.shutdown();
    }
  } catch {
  }
}

export function nativeAcpResetChatSession(slug: string, chatId: string): void {
  try {
    if (typeof DesignCore.acpResetChatSession === "function") {
      DesignCore.acpResetChatSession(slug, chatId);
    }
  } catch {
  }
}

function diskProject(entry: ReturnType<typeof DesignCore.createProjectOnDisk>): DesignProjectSummary {
  if (!entry?.slug || !entry.project) throw new Error("No project returned by native storage.");
  return { slug: entry.slug, project: entry.project, source: "rust", projectDir: entry.projectDir };
}

export function nativeListProjects(): DesignProjectSummary[] {
  return DesignCore.listProjects().map(diskProject);
}

export function nativeCreateProjectOnDisk(name: string): DesignProjectSummary {
  return diskProject(DesignCore.createProjectOnDisk(name));
}

export function nativeDuplicateProjectOnDisk(slug: string): DesignProjectSummary {
  return diskProject(DesignCore.duplicateProjectOnDisk(slug));
}

export function nativeProjectRevision(slug: string): string {
  return DesignCore.projectRevision(slug);
}

export function nativeProjectFileRevisions(slug: string): Record<string, string> {
  const raw: unknown = JSON.parse(DesignCore.projectFileRevisions(slug));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid project file revisions");
  }
  return Object.fromEntries(
    Object.entries(raw).map(([file, revision]: [string, unknown]) => {
      if (typeof revision !== "string") throw new Error("Invalid project file revision");
      return [file, revision];
    }),
  );
}

export function nativeSnapshotList(slug: string): string[] {
  try {
    const keys: unknown = JSON.parse(DesignCore.snapshotList(slug));
    if (Array.isArray(keys) && keys.every((key: unknown) => typeof key === "string")) {
      return keys;
    }
  } catch {
    return [];
  }
  return [];
}

export function nativeSnapshotListTiled(slug: string): string[] {
  try {
    const keys: unknown = JSON.parse(DesignCore.snapshotListTiled(slug));
    if (Array.isArray(keys) && keys.every((key: unknown) => typeof key === "string")) {
      return keys;
    }
  } catch {
    return [];
  }
  return [];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

export function nativeSnapshotIndex(slug: string): { keys: string[]; tiledKeys: string[] } {
  try {
    if (typeof DesignCore.snapshotIndex === "function") {
      const parsed: unknown = JSON.parse(DesignCore.snapshotIndex(slug));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const keys = Reflect.get(parsed, "keys");
        const tiledKeys = Reflect.get(parsed, "tiledKeys");
        if (isStringArray(keys) && isStringArray(tiledKeys)) {
          return { keys, tiledKeys };
        }
      }
    }
  } catch {
  }
  return { keys: nativeSnapshotList(slug), tiledKeys: nativeSnapshotListTiled(slug) };
}

export async function nativeSnapshotWaitReady(
  slug: string,
  key: string,
  timeoutMs: number,
): Promise<boolean | null> {
  if (typeof DesignCore.snapshotWaitReady !== "function") return null;
  try {
    const ready: unknown = await DesignCore.snapshotWaitReady(slug, key, timeoutMs);
    return typeof ready === "boolean" ? ready : null;
  } catch {
    return null;
  }
}

export function nativeSetCapturePaused(paused: boolean): void {
  try {
    if (typeof DesignCore.setCapturePaused === "function") {
      DesignCore.setCapturePaused(paused);
    }
  } catch {
  }
}

export function nativeCanvasInvalidateKey(key: string): void {
  try {
    if (typeof DesignCore.canvasInvalidateKey === "function") {
      DesignCore.canvasInvalidateKey(key);
    }
  } catch {
  }
}

export function nativeSnapshotSave(slug: string, key: string, pngBase64: string): string {
  try {
    return DesignCore.snapshotSave(slug, key, pngBase64);
  } catch {
    return "";
  }
}

export function nativeCursorInView(testId: string): { x: number; y: number } | null {
  try {
    const raw = DesignCore.cursorInView(testId);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "x" in parsed &&
      "y" in parsed &&
      typeof parsed.x === "number" &&
      typeof parsed.y === "number" &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y)
    ) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
  }
  return null;
}

export interface VectorStageFramePayload {
  id: string;
  url: string;
  worldX: number;
  worldY: number;
  width: number;
  height: number;
  radius: number;
  theme: string;
  selectedSelector: string | null;
  selectedSelectors?: string[];
}

export function nativePerfReportDir(): string {
  try {
    return DesignCore.perfReportDir() ?? "";
  } catch {
    return "";
  }
}

export function nativeVectorStageSync(
  stageHostTestId: string,
  originUrl: string,
  frames: readonly VectorStageFramePayload[],
): void {
  try {
    DesignCore.vectorStageSync(stageHostTestId, originUrl, JSON.stringify(frames));
  } catch {
  }
}

export function nativeVectorStageSetCamera(
  stageHostTestId: string,
  panX: number,
  panY: number,
  zoom: number,
  vpW: number,
  vpH: number,
  active: boolean,
): void {
  try {
    DesignCore.vectorStageSetCamera(stageHostTestId, panX, panY, zoom, vpW, vpH, active);
  } catch {
  }
}

export function nativeVectorStageEval(
  stageHostTestId: string,
  frameId: string,
  script: string,
): void {
  try {
    DesignCore.vectorStageEval(stageHostTestId, frameId, script);
  } catch {
  }
}

export function nativeVectorStageDestroy(stageHostTestId: string): void {
  try {
    DesignCore.vectorStageDestroy(stageHostTestId);
  } catch {
  }
}

export function nativeMetalCanvasSetMarquee(
  active: boolean,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  try {
    DesignCore.metalCanvasSetMarquee(active, x, y, w, h);
  } catch {
  }
}

export function nativeSnapshotCaptureFrame(
  slug: string,
  frameId: string,
  revision: string,
  theme: string,
): string {
  try {
    return DesignCore.snapshotCaptureFrame(slug, frameId, revision, theme);
  } catch {
    return "";
  }
}

export function nativeSnapshotCaptureRaceCandidate(
  slug: string,
  raceId: string,
  candidateId: string,
  file: string,
  theme: string,
  width: number,
  height: number,
  revision = 0,
): string {
  try {
    return DesignCore.snapshotCaptureRaceCandidate(
      slug,
      raceId,
      candidateId,
      file,
      theme,
      Math.round(width),
      Math.round(height),
      Math.max(0, Math.floor(revision)),
    );
  } catch {
    return "";
  }
}

export function nativeSnapshotCloneFrame(
  sourceSlug: string,
  sourceFrameId: string,
  sourceRevision: string,
  targetSlug: string,
  targetFrameId: string,
  targetRevision: string,
  width: number,
  height: number,
): string[] {
  try {
    const keys: unknown = JSON.parse(
      DesignCore.snapshotCloneFrame(
        sourceSlug,
        sourceFrameId,
        sourceRevision,
        targetSlug,
        targetFrameId,
        targetRevision,
        Math.round(width),
        Math.round(height),
      ),
    );
    if (Array.isArray(keys) && keys.every((key: unknown) => typeof key === "string")) {
      return keys;
    }
  } catch {
    return [];
  }
  return [];
}

const OPLOG_ACTORS = ["user", "agent", "system"] as const;
const OPLOG_KINDS = ["manifest", "frame_html", "tokens", "comment", "race_promote", "undo"] as const;

export interface OperationLogEntry {
  seq: number;
  id: string;
  projectRevision: string;
  actor: (typeof OPLOG_ACTORS)[number];
  kind: (typeof OPLOG_KINDS)[number];
  summary: string;
  timestamp: string;
}

function isOperationLogEntry(entry: unknown): entry is OperationLogEntry {
  return typeof entry === "object" && entry !== null
    && "seq" in entry && typeof entry.seq === "number" && Number.isSafeInteger(entry.seq) && entry.seq > 0
    && "id" in entry && typeof entry.id === "string"
    && "projectRevision" in entry && typeof entry.projectRevision === "string"
    && "actor" in entry && OPLOG_ACTORS.some((actor) => actor === entry.actor)
    && "kind" in entry && OPLOG_KINDS.some((kind) => kind === entry.kind)
    && "summary" in entry && typeof entry.summary === "string"
    && "timestamp" in entry && typeof entry.timestamp === "string";
}

export function nativeOplogTail(slug: string, limit: number): OperationLogEntry[] {
  try {
    const entries: unknown = JSON.parse(DesignCore.oplogTail(slug, limit));
    return Array.isArray(entries) && entries.every(isOperationLogEntry) ? entries : [];
  } catch {
    return [];
  }
}

export function nativeSaveFrameHtml(
  slug: string,
  relFile: string,
  html: string,
  recordCheckpoint: boolean,
): string {
  return DesignCore.saveFrameHtml(slug, relFile, html, recordCheckpoint);
}

export function nativeDeleteFrameElement(
  slug: string,
  relFile: string,
  selector: string,
  expectedRevision?: string,
): string {
  return DesignCore.deleteFrameElement(slug, relFile, selector, expectedRevision ?? null);
}

export function nativeLoadFrameHtml(slug: string, relFile: string): string {
  return DesignCore.loadFrameHtml(slug, relFile);
}

export async function nativePickSavePath(defaultName: string, defaultDir?: string): Promise<string | null> {
  return (await DesignCore.pickSavePath(defaultName, defaultDir ?? "")) || null;
}

export async function nativePickOpenFiles(prompt = "Attach", defaultDir?: string): Promise<string[]> {
  if (typeof DesignCore.pickOpenFiles !== "function") return [];
  const list = await DesignCore.pickOpenFiles(prompt, defaultDir ?? "");
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : [];
}

export function nativePrepareCanvasFileDrops(): void {
  try {
    if (typeof DesignCore.prepareCanvasFileDrops === "function") {
      DesignCore.prepareCanvasFileDrops();
    }
  } catch {
  }
}

export function nativeStyleComposerTokens(viewId: string, accentHex: string): void {
  try {
    if (typeof DesignCore.styleComposerTokens === "function") {
      DesignCore.styleComposerTokens(viewId, accentHex);
    }
  } catch {
  }
}

export function nativeStyleComposerNode(ref: ViewRef | undefined, accentHex: string): void {
  if (!ref) return;
  try {
    if (typeof DesignCore.styleComposerNode === "function") {
      DesignCore.styleComposerNode(ref, accentHex);
    }
  } catch {
  }
}

function parseDragAuditView(entry: unknown): {
  className: string;
  identifier: string;
  hidden: boolean;
  typesCount: number;
} | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const className: unknown = Reflect.get(entry, "className");
  const identifier: unknown = Reflect.get(entry, "identifier");
  const hidden: unknown = Reflect.get(entry, "hidden");
  const typesCount: unknown = Reflect.get(entry, "typesCount");
  if (typeof className !== "string") return null;
  return {
    className,
    identifier: typeof identifier === "string" ? identifier : "",
    hidden: hidden === true,
    typesCount: typeof typesCount === "number" && Number.isFinite(typesCount) ? typesCount : 0,
  };
}

export function nativeAuditCanvasDragTargets(): {
  viewportFound: boolean;
  rootHasFileDrop: boolean;
  hijackingViews: Array<{ className: string; identifier: string; hidden: boolean; typesCount: number }>;
} {
  try {
    if (typeof DesignCore.auditCanvasDragTargets === "function") {
      const parsed: unknown = JSON.parse(DesignCore.auditCanvasDragTargets());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawViews: unknown = Reflect.get(parsed, "hijackingViews");
        const hijackingViews = Array.isArray(rawViews)
          ? rawViews.map(parseDragAuditView).filter((v): v is NonNullable<typeof v> => v !== null)
          : [];
        return {
          viewportFound: Reflect.get(parsed, "viewportFound") === true,
          rootHasFileDrop: Reflect.get(parsed, "rootHasFileDrop") === true,
          hijackingViews,
        };
      }
    }
  } catch {
  }
  return { viewportFound: false, rootHasFileDrop: false, hijackingViews: [] };
}

export function nativeExportHtml(slug: string, frameIds: string[], start: string, destPath?: string) {
  return DesignCore.exportHtml(slug, frameIds, start, destPath ?? null);
}

export async function nativeExportFramePng(
  slug: string,
  relFile: string,
  width: number,
  height: number,
  destPath?: string,
): Promise<string> {
  return await DesignCore.exportFramePng(slug, relFile, destPath ?? null, width, height);
}

function readOptionalBool(obj: object, key: string, fallback: boolean): boolean {
  if (!(key in obj)) return fallback;
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "boolean" ? val : fallback;
}

function readOptionalString(obj: object, key: string, fallback: string): string {
  if (!(key in obj)) return fallback;
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "string" ? val : fallback;
}

export function nativeGetSettings(): LaneSettings {
  const raw = DesignCore.getSettings();
  const channel = readOptionalString(raw, "updateChannel", "stable");
  return {
    ...raw,
    autoCompact: readOptionalBool(raw, "autoCompact", true),
    autoCheckUpdates: readOptionalBool(raw, "autoCheckUpdates", true),
    autoInstallUpdates: readOptionalBool(raw, "autoInstallUpdates", false),
    updateChannel: channel === "nightly" ? "nightly" : "stable",
    skippedUpdateVersion: readOptionalString(raw, "skippedUpdateVersion", ""),
    figmaToken: readOptionalString(raw, "figmaToken", ""),
  };
}

export function nativeSetAutoApprove(enabled: boolean): boolean {
  return DesignCore.setAutoApprove(enabled);
}

export function nativeSaveSettings(
  settings: LaneSettings,
): Promise<LaneSettings> {
  return Promise.resolve(DesignCore.saveSettings(settings)).then((saved) => {
    const channel = readOptionalString(saved, "updateChannel", settings.updateChannel || "stable");
    return {
      ...saved,
      autoCompact: readOptionalBool(saved, "autoCompact", settings.autoCompact),
      autoCheckUpdates: readOptionalBool(saved, "autoCheckUpdates", settings.autoCheckUpdates),
      autoInstallUpdates: readOptionalBool(saved, "autoInstallUpdates", settings.autoInstallUpdates),
      updateChannel: channel === "nightly" ? "nightly" : "stable",
      skippedUpdateVersion: readOptionalString(saved, "skippedUpdateVersion", settings.skippedUpdateVersion),
      figmaToken: readOptionalString(saved, "figmaToken", settings.figmaToken ?? ""),
    };
  });
}

export function nativeCommentsList(slug: string): PersistedComment[] {
  return DesignCore.commentsList(slug);
}

export function nativeCommentsAdd(
  slug: string,
  frameId: string,
  author: string,
  body: string,
): PersistedComment {
  return DesignCore.commentsAdd(slug, frameId, author, body);
}

export function nativeCommentsAddPinned(
  slug: string,
  frameId: string,
  author: string,
  body: string,
  x: number | null,
  y: number | null,
): PersistedComment {
  return DesignCore.commentsAddPinned(slug, frameId, author, body, x, y);
}

export function nativeCommentsToggleResolved(
  slug: string,
  commentId: string,
): PersistedComment[] {
  return DesignCore.commentsToggleResolved(slug, commentId);
}

export function nativeCommentsDelete(
  slug: string,
  commentId: string,
): PersistedComment[] {
  return DesignCore.commentsDelete(slug, commentId);
}

export function nativeCommentsEdit(
  slug: string,
  commentId: string,
  body: string,
): PersistedComment[] {
  return DesignCore.commentsEdit(slug, commentId, body);
}

export function nativeCommentsAddReply(
  slug: string,
  commentId: string,
  author: string,
  body: string,
): PersistedComment[] {
  return DesignCore.commentsAddReply(slug, commentId, author, body);
}

export function nativeCommentsEditReply(
  slug: string,
  commentId: string,
  replyId: string,
  body: string,
): PersistedComment[] {
  return DesignCore.commentsEditReply(slug, commentId, replyId, body);
}

export function nativeCommentsDeleteReply(
  slug: string,
  commentId: string,
  replyId: string,
): PersistedComment[] {
  return DesignCore.commentsDeleteReply(slug, commentId, replyId);
}

export function nativeReferencesList(slug: string): CanvasReference[] {
  return DesignCore.referencesList(slug);
}

export function nativeReferencesSave(
  slug: string,
  items: CanvasReference[],
): CanvasReference[] {
  return DesignCore.referencesSave(slug, items);
}

export function nativeReferencesImportFile(
  slug: string,
  sourcePath: string,
  page: string,
  x: number,
  y: number,
): CanvasReference[] {
  return DesignCore.referencesImportFile(slug, sourcePath, page, x, y);
}

export function nativeReferencesImportImage(
  slug: string,
  filename: string,
  base64: string,
  page: string,
  x: number,
  y: number,
): CanvasReference[] {
  return DesignCore.referencesImportImage(slug, filename, base64, page, x, y);
}

export function nativeWriteLockState(slug: string): WriteLockState {
  return DesignCore.writeLockState(slug);
}

export function nativeSaveManifest(
  slug: string,
  next: DesignProject,
): DesignProject {
  return DesignCore.saveManifest(slug, next);
}

export function nativeSaveManifestCoalesced(
  slug: string,
  next: DesignProject,
  recordCheckpoint: boolean,
): DesignProject {
  return DesignCore.saveManifestCoalesced(slug, next, recordCheckpoint);
}

export function nativeSaveManifestWithFrames(
  slug: string,
  next: DesignProject,
  files: FrameHtmlChange[],
): DesignProject {
  return DesignCore.saveManifestWithFrames(slug, next, files);
}

export function nativeRestoreProject(slug: string, redo: boolean, turnId?: string): DesignProject | null {
  return DesignCore.restoreProject(slug, redo, turnId ?? null) ?? null;
}

export function nativeCanUndo(slug: string): boolean {
  return DesignCore.canUndo(slug);
}

export function nativeCanRedo(slug: string): boolean {
  return DesignCore.canRedo(slug);
}

export interface HistoryTurnState {
  topUndoTurnId: string | null;
  topRedoTurnId: string | null;
  revertedTurnIds: string[];
}

const EMPTY_HISTORY_TURN_STATE: HistoryTurnState = {
  topUndoTurnId: null,
  topRedoTurnId: null,
  revertedTurnIds: [],
};

export function nativeHistoryTurnState(slug: string): HistoryTurnState {
  try {
    if (typeof DesignCore.historyTurnState !== "function") return EMPTY_HISTORY_TURN_STATE;
    const raw = DesignCore.historyTurnState(slug);
    return {
      topUndoTurnId: typeof raw?.topUndoTurnId === "string" ? raw.topUndoTurnId : null,
      topRedoTurnId: typeof raw?.topRedoTurnId === "string" ? raw.topRedoTurnId : null,
      revertedTurnIds: Array.isArray(raw?.revertedTurnIds)
        ? raw.revertedTurnIds.filter((id): id is string => typeof id === "string")
        : [],
    };
  } catch {
    return EMPTY_HISTORY_TURN_STATE;
  }
}

function isSkillSummary(item: unknown): item is SkillSummary {
  return (
    typeof item === "object" &&
    item !== null &&
    "name" in item &&
    typeof item.name === "string" &&
    "description" in item &&
    typeof item.description === "string" &&
    "scope" in item &&
    (item.scope === "project" || item.scope === "personal") &&
    "source" in item &&
    typeof item.source === "string" &&
    "path" in item &&
    typeof item.path === "string"
  );
}

function hasSkillDocumentCore(raw: unknown): raw is { name: string; path: string; body: string } {
  return (
    typeof raw === "object" &&
    raw !== null &&
    "name" in raw &&
    typeof raw.name === "string" &&
    "path" in raw &&
    typeof raw.path === "string" &&
    "body" in raw &&
    typeof raw.body === "string"
  );
}

function parseSkillDocument(raw: unknown): SkillDocument | null {
  if (!hasSkillDocumentCore(raw)) return null;
  const description = "description" in raw && typeof raw.description === "string" ? raw.description : "";
  const scope = "scope" in raw && (raw.scope === "project" || raw.scope === "personal")
    ? raw.scope
    : "project";
  const source = "source" in raw && typeof raw.source === "string" ? raw.source : "";
  const truncated = "truncated" in raw && typeof raw.truncated === "boolean" ? raw.truncated : false;
  return {
    name: raw.name,
    description,
    scope,
    source,
    path: raw.path,
    body: raw.body,
    truncated,
  };
}

export function nativeListSkills(projectSlug: string): SkillSummary[] {
  try {
    const raw: unknown = JSON.parse(DesignCore.listSkills(projectSlug));
    if (!Array.isArray(raw)) return [];
    return raw.filter(isSkillSummary);
  } catch {
    return [];
  }
}

export function nativeReadSkill(pathOrName: string, projectSlug: string): SkillDocument | null {
  try {
    const raw: unknown = JSON.parse(DesignCore.readSkill(pathOrName, projectSlug));
    return parseSkillDocument(raw);
  } catch {
    return null;
  }
}
