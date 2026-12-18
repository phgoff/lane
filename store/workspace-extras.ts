import {
  DesignCore,
  type DesignImportResult,
  type RepoProfile,
  type RepoSyncResult,
  type ReusableComponentSummary,
} from "lane/core";
import { signal } from "nsh";
import { invalidateProjectCaches, projectBySlug, syncHistoryFlags } from "./projects";
import { invalidateStudioCaches } from "./studio";
import { bumpPreviewRevision, showToast } from "./ui";

export type { RepoProfile, RepoSyncResult, ReusableComponentSummary };
type Outcome<T> = { ok: true; data: T } | { ok: false; error: string };

const componentsRevision = signal(0);
const componentsCache = new Map<string, { rev: number; items: ReusableComponentSummary[] }>();

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const bumpComponents = (slug: string): void => {
  componentsCache.delete(slug);
  componentsRevision.update((n) => n + 1);
};

function runAction<T>(prefix: string, fn: () => T): Outcome<T> {
  try {
    return { ok: true, data: fn() };
  } catch (err) {
    const error = errMsg(err);
    showToast(`${prefix}: ${error}`, "error");
    return { ok: false, error };
  }
}

export async function pickLocalDirectory(prompt = "Choose folder", defaultDir = ""): Promise<string> {
  try {
    const picked = await DesignCore.pickDirectory(prompt, defaultDir);
    return typeof picked === "string" ? picked.trim() : "";
  } catch {
    return "";
  }
}

export function openExportedInBrowser(path: string): boolean {
  const target = path.trim();
  if (!target) {
    showToast("No file path to open in browser", "error");
    return false;
  }
  const res = runAction("Could not open in browser", () => DesignCore.openInBrowser(target));
  if (res.ok && !res.data) showToast("Could not open file in browser", "error");
  return res.ok && res.data;
}

export function openProjectFolder(slug: string): boolean {
  const target = (projectBySlug(slug)?.projectDir ?? "").trim();
  if (!target) {
    showToast("This project has no local folder on disk.", "info");
    return false;
  }
  const res = runAction("Could not open project folder", () => DesignCore.openInBrowser(target));
  if (res.ok && !res.data) showToast("Could not open project folder", "error");
  return res.ok && res.data;
}

export function inspectLocalRepo(repoPath: string): Outcome<RepoProfile> {
  const trimmed = repoPath.trim();
  if (!trimmed) return { ok: false, error: "Choose a local folder." };
  try {
    return { ok: true, data: DesignCore.repoInspect(trimmed) };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

export function linkProjectRepo(slug: string, repoPath: string | null): Outcome<string | null> {
  const next = repoPath ? repoPath.trim() || null : null;
  return runAction("Repo link failed", () => {
    DesignCore.repoLink(slug, next);
    invalidateProjectCaches(slug);
    showToast(next ? "Linked local repository" : "Unlinked local repository", "success");
    return next;
  });
}

export function pullRepoTokens(slug: string, repoPath?: string | null): Outcome<DesignImportResult> {
  return runAction("Token pull failed", () => {
    const data = DesignCore.repoPullTokens(slug, repoPath ?? null);
    invalidateProjectCaches(slug);
    invalidateStudioCaches(slug);
    bumpPreviewRevision();
    syncHistoryFlags(slug);
    showToast(
      data.tokenCount > 0 ? `Pulled ${plural(data.tokenCount, "token", "tokens")} from repo` : "Synced tokens from repo",
      data.warnings.length > 0 ? "info" : "success",
    );
    return data;
  });
}

export function exportFramesToLinkedRepo(
  slug: string,
  frameIds: string[],
  format: string,
  theme: "light" | "dark",
  includeTokens: boolean,
  repoPath?: string | null,
): Outcome<RepoSyncResult> {
  if (frameIds.length === 0) return { ok: false, error: "Select at least one frame." };
  return runAction("Repo sync failed", () => {
    const data = DesignCore.repoExportFrames(slug, frameIds, format, theme, includeTokens, repoPath ?? null);
    showToast(
      `Synced ${plural(data.writtenPaths.length, "file", "files")} to repo`,
      data.warnings.length > 0 ? "info" : "success",
    );
    return data;
  });
}

export function componentsForProject(slug: string): ReusableComponentSummary[] {
  const rev = componentsRevision();
  const cached = componentsCache.get(slug);
  if (cached && cached.rev === rev) return cached.items;
  try {
    const items = DesignCore.componentsList(slug);
    const list = Array.isArray(items) ? items : [];
    componentsCache.set(slug, { rev, items: list });
    return list;
  } catch {
    return [];
  }
}

export function saveElementAsComponent(
  slug: string,
  relFile: string,
  selector: string,
  name: string,
): Outcome<ReusableComponentSummary> {
  const clean = name.trim();
  if (!clean) return { ok: false, error: "Enter a component name." };
  return runAction("Could not save component", () => {
    const data = DesignCore.componentsSaveFromFrame(slug, relFile, selector, clean);
    bumpComponents(slug);
    showToast(`Saved component "${data.name}"`, "success");
    return data;
  });
}

export function insertProjectComponent(slug: string, relFile: string, componentId: string): Outcome<string> {
  return runAction("Could not insert component", () => {
    const rev = DesignCore.componentsInsert(slug, relFile, componentId);
    invalidateProjectCaches(slug);
    bumpPreviewRevision();
    showToast("Inserted component into frame", "success");
    return rev;
  });
}

export function deleteProjectComponent(slug: string, componentId: string): Outcome<boolean> {
  return runAction("Could not delete component", () => {
    if (!DesignCore.componentsDelete(slug, componentId)) throw new Error("Component not found.");
    bumpComponents(slug);
    showToast("Deleted component", "success");
    return true;
  });
}
