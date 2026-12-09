import { Clipboard, signal } from "nsh";
import { nativePickOpenFiles } from "../bridge/core";
import {
  type DesignImportResult,
  type ExportFormat,
  type ExportPreviewResult,
  type FigmaFrameOption,
  type FigmaPreviewResult,
  type ImportedFrameSummary,
  type ImportMarkupKind,
  type MultiExportResult,
  type TokenExportFormat,
  nativeExportFrameCode,
  nativeExportFramesBatch,
  nativeExportTokensCode,
  nativeExportWriteText,
  nativeFigmaImportJson,
  nativeFigmaImportUrl,
  nativeFigmaPreviewJson,
  nativeFigmaPreviewUrl,
  nativeGetFigmaToken,
  nativeImportFiles,
  nativeImportMarkup,
  nativeSetFigmaToken,
} from "../bridge/io";
import { invalidateProjectCaches } from "./projects";
import {
  bumpPreviewRevision,
  setActiveFrameId,
  setActivePageId,
  setSaveStatus,
  setSelectedFrameIds,
  showToast,
} from "./ui";

export type {
  DesignImportResult,
  ExportFormat,
  ExportPreviewResult,
  FigmaFrameOption,
  FigmaPreviewResult,
  ImportedFrameSummary,
  ImportMarkupKind,
  MultiExportResult,
  TokenExportFormat,
};

export type FigmaPreviewOutcome =
  | { ok: true; data: FigmaPreviewResult }
  | { ok: false; error: string };

export type DesignImportOutcome =
  | { ok: true; data: DesignImportResult }
  | { ok: false; error: string };

export type ExportPreviewOutcome =
  | { ok: true; data: ExportPreviewResult }
  | { ok: false; error: string };

export type SaveCodeOutcome =
  | { ok: true; path: string }
  | { ok: false; error: string };

export type BatchExportOutcome =
  | { ok: true; data: MultiExportResult }
  | { ok: false; error: string };

export type CopyCodeOutcome =
  | { ok: true }
  | { ok: false; error: string };

const figmaTokenRevision = signal(0);
let fallbackFigmaToken = "";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatImportSummary(result: DesignImportResult, sourceSuffix: string): string {
  const frameCount = result.frames.length;
  const suffix = sourceSuffix ? ` ${sourceSuffix}` : "";
  if (frameCount > 0 && result.tokensUpdated && result.tokenCount > 0) {
    return `Imported ${pluralize(frameCount, "frame", "frames")} and ${pluralize(result.tokenCount, "token", "tokens")}${suffix}`;
  }
  if (frameCount === 1 && result.frames[0]?.title) {
    return `Imported "${result.frames[0].title}"${suffix}`;
  }
  if (frameCount > 0) {
    return `Imported ${pluralize(frameCount, "frame", "frames")}${suffix}`;
  }
  if (result.tokensUpdated) {
    return result.tokenCount > 0
      ? `Imported ${pluralize(result.tokenCount, "design token", "design tokens")}${suffix}`
      : `Updated design tokens${suffix}`;
  }
  return "Import complete";
}

function finalizeImport(
  slug: string,
  pageId: string,
  result: DesignImportResult,
  sourceSuffix: string,
): void {
  invalidateProjectCaches(slug);
  bumpPreviewRevision();

  const ids = result.frames.map((frame) => frame.id).filter((id) => id.length > 0);
  if (ids.length > 0 && pageId.trim().length > 0) {
    setActivePageId(pageId);
  }
  if (ids.length === 1 && ids[0]) {
    setActiveFrameId(ids[0]);
  } else if (ids.length > 1) {
    setSelectedFrameIds(ids);
  }

  const summary = formatImportSummary(result, sourceSuffix);
  const tone = result.warnings.length > 0 ? "info" : "success";
  setSaveStatus(summary, tone);
}

export function savedFigmaToken(): string {
  void figmaTokenRevision();
  return nativeGetFigmaToken() || fallbackFigmaToken;
}

export function saveFigmaToken(token: string, silent = false): boolean {
  const trimmed = token.trim();
  try {
    const saved = nativeSetFigmaToken(trimmed);
    fallbackFigmaToken = trimmed;
    figmaTokenRevision.update((n) => n + 1);
    if (!silent && saved) {
      showToast(trimmed ? "Figma token saved" : "Figma token cleared", "success");
    }
    return saved;
  } catch (err) {
    if (!silent) {
      showToast(`Could not save Figma token: ${errMsg(err)}`, "error");
    }
    return false;
  }
}

export async function previewFigmaUrl(
  urlOrKey: string,
  token?: string | null,
): Promise<FigmaPreviewOutcome> {
  const trimmed = urlOrKey.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a Figma URL or file key." };
  }
  const effectiveToken = token !== undefined ? (token?.trim() || null) : (savedFigmaToken().trim() || null);
  try {
    const data = await nativeFigmaPreviewUrl(trimmed, effectiveToken);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

export async function importFromFigmaUrl(
  slug: string,
  pageId: string,
  urlOrKey: string,
  token: string | null,
  nodeIds: string[],
  syncTokens: boolean,
): Promise<DesignImportOutcome> {
  const trimmed = urlOrKey.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a Figma URL or file key." };
  }
  const effectiveToken = token?.trim() || savedFigmaToken().trim() || null;
  try {
    const data = await nativeFigmaImportUrl(slug, pageId, trimmed, effectiveToken, nodeIds, syncTokens);
    finalizeImport(slug, pageId, data, "from Figma");
    return { ok: true, data };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`Figma import failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export function previewFigmaJson(jsonStr: string): FigmaPreviewOutcome {
  const trimmed = jsonStr.trim();
  if (!trimmed) {
    return { ok: false, error: "Paste Figma JSON to inspect frames." };
  }
  try {
    const data = nativeFigmaPreviewJson(trimmed);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

export function importFromFigmaJson(
  slug: string,
  pageId: string,
  jsonStr: string,
  nodeIds: string[],
  syncTokens: boolean,
): DesignImportOutcome {
  const trimmed = jsonStr.trim();
  if (!trimmed) {
    return { ok: false, error: "Paste Figma JSON to import." };
  }
  try {
    const data = nativeFigmaImportJson(slug, pageId, trimmed, nodeIds, syncTokens);
    finalizeImport(slug, pageId, data, "from Figma JSON");
    return { ok: true, data };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`Figma JSON import failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export function importLocalFiles(
  slug: string,
  pageId: string,
  paths: string[],
): DesignImportOutcome {
  const cleanPaths = paths.map((path) => path.trim()).filter((path) => path.length > 0);
  if (cleanPaths.length === 0) {
    return { ok: false, error: "Choose at least one file to import." };
  }
  try {
    const data = nativeImportFiles(slug, pageId, cleanPaths);
    finalizeImport(slug, pageId, data, "");
    return { ok: true, data };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`File import failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export function importPastedMarkup(
  slug: string,
  pageId: string,
  title: string,
  kind: ImportMarkupKind,
  content: string,
): DesignImportOutcome {
  if (!content.trim()) {
    return { ok: false, error: "Paste SVG, HTML, Figma JSON, or tokens to import." };
  }
  try {
    const data = nativeImportMarkup(slug, pageId, title.trim(), kind, content);
    finalizeImport(slug, pageId, data, "");
    return { ok: true, data };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`Import failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export function buildFrameCodeExport(
  slug: string,
  frameId: string,
  format: string,
  theme: "light" | "dark",
): ExportPreviewOutcome {
  try {
    const data = nativeExportFrameCode(slug, frameId, format, theme);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

export function buildTokensCodeExport(
  slug: string,
  format: TokenExportFormat,
): ExportPreviewOutcome {
  try {
    const data = nativeExportTokensCode(slug, format);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

export async function copyExportedCode(code: string, label: string): Promise<CopyCodeOutcome> {
  if (!code) {
    return { ok: false, error: "Nothing to copy." };
  }
  try {
    const status = await Clipboard.writeText(code);
    if (status === "failed") {
      showToast("Clipboard write failed", "error");
      return { ok: false, error: "Clipboard write failed" };
    }
    showToast(label, "success");
    return { ok: true };
  } catch (err) {
    const error = errMsg(err);
    showToast(`Copy failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export function saveExportedCode(
  destPath: string,
  content: string,
  label: string,
): SaveCodeOutcome {
  const trimmed = destPath.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a destination path." };
  }
  try {
    const path = nativeExportWriteText(trimmed, content);
    setSaveStatus(`Saved ${label} to ${path}`, "success");
    return { ok: true, path };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`Export failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export function exportBatchFrames(
  slug: string,
  frameIds: string[],
  format: string,
  theme: "light" | "dark",
  destDir: string,
): BatchExportOutcome {
  const trimmed = destDir.trim();
  if (frameIds.length === 0 || !trimmed) {
    return { ok: false, error: "Select frames and a destination folder." };
  }
  try {
    const data = nativeExportFramesBatch(slug, frameIds, format, theme, trimmed);
    const count = data.paths.length || frameIds.length;
    const message = data.warnings.length > 0
      ? `Exported ${pluralize(count, "file", "files")} · ${pluralize(data.warnings.length, "warning", "warnings")}`
      : `Exported ${pluralize(count, "file", "files")} to ${trimmed}`;
    setSaveStatus(message, data.warnings.length > 0 ? "info" : "success");
    return { ok: true, data };
  } catch (err) {
    const error = errMsg(err);
    setSaveStatus(`Batch export failed: ${error}`, "error");
    return { ok: false, error };
  }
}

export async function pickImportFiles(): Promise<string[]> {
  try {
    return await nativePickOpenFiles("Import");
  } catch {
    return [];
  }
}

export async function readClipboardText(): Promise<string> {
  try {
    return await Clipboard.readText();
  } catch {
    return "";
  }
}
