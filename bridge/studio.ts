import {
  type AuditDiagnostic,
  type AuditReport,
  type AuditSeverity,
  type ColorRoleToken,
  DesignCore,
  type DesignKitSummary,
  type KitInstallResult,
  type StudioTokensSnapshot,
  type SystemBoardStatus,
  type TokenMode,
} from "lane/core";

export type {
  AuditDiagnostic,
  AuditReport,
  AuditSeverity,
  ColorRoleToken,
  DesignKitSummary,
  KitInstallResult,
  StudioTokensSnapshot,
  SystemBoardStatus,
  TokenMode,
};

export function nativeStudioReadTokens(slug: string): StudioTokensSnapshot {
  return DesignCore.studioReadTokens(slug);
}

export function nativeStudioApplyToken(
  slug: string,
  mode: TokenMode,
  key: string,
  hex: string,
): StudioTokensSnapshot {
  return DesignCore.studioApplyToken(slug, mode, key, hex);
}

export function nativeStudioDerivePalette(
  slug: string,
  seedHex: string,
  mode: TokenMode,
): StudioTokensSnapshot {
  return DesignCore.studioDerivePalette(slug, seedHex, mode);
}

export function nativeKitsList(slug: string): DesignKitSummary[] {
  return DesignCore.kitsList(slug);
}

export function nativeKitsInstall(
  slug: string,
  kitId: string,
): KitInstallResult {
  return DesignCore.kitsInstall(slug, kitId);
}

export function nativeSystemBoardStatus(slug: string): SystemBoardStatus {
  return DesignCore.systemBoardStatus(slug);
}

export function nativeAuditProject(slug: string): AuditReport {
  return DesignCore.auditProject(slug);
}
