import {
  DesignCore,
  type DesignImportResult,
  type ExportPreviewResult,
  type FigmaFrameOption,
  type FigmaPreviewResult,
  type ImportedFrameSummary,
  type MultiExportResult,
} from "lane/core";

export type {
  DesignImportResult,
  ExportPreviewResult,
  FigmaFrameOption,
  FigmaPreviewResult,
  ImportedFrameSummary,
  MultiExportResult,
};

export type ExportFormat =
  | "html"
  | "figma-svg"
  | "react-tailwind"
  | "swiftui"
  | "tokens"
  | "png";

export type TokenExportFormat =
  | "css"
  | "tailwind"
  | "dtcg"
  | "swiftui"
  | "figma-variables";

export type ImportMarkupKind =
  | "auto"
  | "svg"
  | "html"
  | "figma-json"
  | "tokens-json"
  | "tokens-css";

export function nativeSetFigmaToken(token: string): boolean {
  return DesignCore.setFigmaToken(token);
}

export function nativeGetFigmaToken(): string {
  try {
    return DesignCore.getSettings().figmaToken ?? "";
  } catch {
    return "";
  }
}

export function nativeFigmaPreviewUrl(
  urlOrKey: string,
  token?: string | null,
): Promise<FigmaPreviewResult> {
  return DesignCore.figmaPreviewUrl(urlOrKey, token ?? null);
}

export function nativeFigmaImportUrl(
  slug: string,
  pageId: string,
  urlOrKey: string,
  token: string | null,
  nodeIds: string[],
  syncTokens: boolean,
): Promise<DesignImportResult> {
  return DesignCore.figmaImportUrl(slug, pageId, urlOrKey, token, nodeIds, syncTokens);
}

export function nativeFigmaPreviewJson(jsonStr: string): FigmaPreviewResult {
  return DesignCore.figmaPreviewJson(jsonStr);
}

export function nativeFigmaImportJson(
  slug: string,
  pageId: string,
  jsonStr: string,
  nodeIds: string[],
  syncTokens: boolean,
): DesignImportResult {
  return DesignCore.figmaImportJson(slug, pageId, jsonStr, nodeIds, syncTokens);
}

export function nativeImportFiles(
  slug: string,
  pageId: string,
  paths: string[],
): DesignImportResult {
  return DesignCore.importFiles(slug, pageId, paths);
}

export function nativeImportMarkup(
  slug: string,
  pageId: string,
  title: string,
  kind: string,
  content: string,
): DesignImportResult {
  return DesignCore.importMarkup(slug, pageId, title, kind, content);
}

export function nativeExportFrameCode(
  slug: string,
  frameId: string,
  format: string,
  theme: string,
): ExportPreviewResult {
  return DesignCore.exportFrameCode(slug, frameId, format, theme);
}

export function nativeExportTokensCode(slug: string, format: string): ExportPreviewResult {
  return DesignCore.exportTokensCode(slug, format);
}

export function nativeExportWriteText(destPath: string, content: string): string {
  return DesignCore.exportWriteText(destPath, content);
}

export function nativeExportFramesBatch(
  slug: string,
  frameIds: string[],
  format: string,
  theme: string,
  destDir: string,
): MultiExportResult {
  return DesignCore.exportFramesBatch(slug, frameIds, format, theme, destDir);
}
