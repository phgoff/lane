import { appInfo, openUrl, platform, signal, type AppInfo } from "nsh";
import {
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  installOnQuit,
  shellInfo,
  type AppUpdate,
  type ShellInfo,
  type UpdateCheckOptions,
  type UpdateProgress,
} from "nsh/updater";
import {
  nativeGetSettings,
  nativeSaveSettings,
  nativeShutdownCore,
  type LaneSettings,
} from "../bridge/core";
import { showToast } from "./ui";

export type { AppUpdate };

export type UpdateChannel = "stable" | "nightly";

export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up-to-date"; checkedAt: number; channel: UpdateChannel }
  | { kind: "available"; update: AppUpdate; channel: UpdateChannel }
  | { kind: "downloading"; update: AppUpdate; channel: UpdateChannel; received: number; total: number | null }
  | { kind: "ready"; update: AppUpdate; channel: UpdateChannel; installOnQuitArmed: boolean }
  | { kind: "error"; title?: string; message: string; noRelease?: boolean; channel: UpdateChannel };

export interface AppVersionInfo {
  version: string;
  build: number | null;
  nshVersion: string;
  os: string;
  isDev: boolean;
  isLocalNightly: boolean;
}

export interface UpdaterRuntimeAdapter {
  appInfo?: () => AppInfo;
  shellInfo?: () => ShellInfo;
  checkForUpdate?: (options?: UpdateCheckOptions | null) => Promise<AppUpdate | null>;
  downloadUpdate?: (
    onProgress?: ((progress: UpdateProgress) => void) | null,
    options?: { signal?: AbortSignal | null } | null,
  ) => Promise<void>;
  installAndRestart?: () => Promise<void>;
  installOnQuit?: () => Promise<void>;
  openUrl?: (url: string) => Promise<{ opened: boolean }>;
  getSettings?: () => LaneSettings;
  saveSettings?: (settings: LaneSettings) => Promise<LaneSettings>;
  shutdownCore?: () => void;
}

const LOCAL_NIGHTLY_APP_ID = "dev.lane.app.nightly";
const LANE_RELEASES_BASE_URL = "https://github.com/phgoff/lane/releases";
const MAX_PREVIEW_BULLETS = 3;
const MAX_PREVIEW_LINES = 8;
const MAX_PREVIEW_CHARS = 460;
const MAX_UPDATE_HIGHLIGHTS = 7;
const UPDATE_HIGHLIGHTS_HEADING = "## What's new\n";

export interface FormattedReleaseNotes {
  markdown: string;
  truncated: boolean;
  remainingCount: number;
}

const updateStateSignal = signal<UpdateState>({ kind: "idle" });
let inFlight = false;
let activeDownloadController: AbortController | null = null;
let testAdapter: UpdaterRuntimeAdapter | null = null;

export const updateState = (): UpdateState => updateStateSignal();

export function normalizeUpdateChannel(raw?: string | null): UpdateChannel {
  return raw === "nightly" ? "nightly" : "stable";
}

export function updateProgressPercent(received: number, total: number | null): number | null {
  if (total === null || !Number.isFinite(total) || total <= 0) return null;
  const clamped = Math.max(0, Math.min(total, received));
  return Math.round((clamped / total) * 100);
}

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  const kb = Math.max(1, Math.round(bytes / 1024));
  return `${kb} KB`;
}

export function releaseNotesPageUrl(version: string, channel: UpdateChannel): string {
  if (channel === "nightly") return `${LANE_RELEASES_BASE_URL}/tag/nightly`;
  const clean = version.trim().replace(/^v/i, "");
  return clean ? `${LANE_RELEASES_BASE_URL}/tag/v${clean}` : LANE_RELEASES_BASE_URL;
}

function normalizeReleaseNotesMarkdown(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(/^#\s+Lane\b[^\n]*\n*/i, "")
    .replace(/\n*\*\*Full Changelog\*\*:[^\n]*$/i, "")
    .trim();
}

function truncateBulletNotes(lines: string[], totalBullets: number): FormattedReleaseNotes {
  const kept: string[] = [];
  let keptBullets = 0;
  let charCount = 0;
  let skippingTail = false;

  for (const line of lines) {
    const isBullet = /^\s*[-*+]\s+/.test(line);
    if (isBullet) {
      const nextChars = charCount + line.length + 1;
      if (keptBullets >= MAX_PREVIEW_BULLETS || (keptBullets > 0 && nextChars > MAX_PREVIEW_CHARS)) {
        skippingTail = true;
        continue;
      }
      skippingTail = false;
      keptBullets += 1;
      kept.push(line);
      charCount = nextChars;
      continue;
    }
    if (skippingTail) continue;
    if (keptBullets === 0 && charCount + line.length > MAX_PREVIEW_CHARS) continue;
    kept.push(line);
    charCount += line.length + 1;
  }

  const remaining = Math.max(0, totalBullets - keptBullets);
  return {
    markdown: kept.join("\n").trim(),
    truncated: remaining > 0,
    remainingCount: remaining,
  };
}

function truncateProseNotes(normalized: string, lines: string[]): FormattedReleaseNotes {
  if (normalized.length <= MAX_PREVIEW_CHARS && lines.length <= MAX_PREVIEW_LINES) {
    return { markdown: normalized, truncated: false, remainingCount: 0 };
  }
  const sliced = lines.slice(0, MAX_PREVIEW_LINES).join("\n");
  if (sliced.length <= MAX_PREVIEW_CHARS) {
    return { markdown: `${sliced.trimEnd()}…`, truncated: true, remainingCount: 0 };
  }
  const head = sliced.slice(0, MAX_PREVIEW_CHARS);
  const boundary = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(" "));
  const clean = (boundary > MAX_PREVIEW_CHARS * 0.6 ? head.slice(0, boundary) : head).trimEnd();
  return { markdown: `${clean}…`, truncated: true, remainingCount: 0 };
}

export function formatReleaseNotesPreview(raw?: string | null): FormattedReleaseNotes | null {
  if (!raw || !raw.trim()) return null;
  const normalized = normalizeReleaseNotesMarkdown(raw) || raw.trim();
  if (normalized.startsWith(UPDATE_HIGHLIGHTS_HEADING)) {
    const highlights = normalized.slice(UPDATE_HIGHLIGHTS_HEADING.length).split("\n").filter((line) => line.trim());
    const remainingCount = Math.max(0, highlights.length - MAX_UPDATE_HIGHLIGHTS);
    return {
      markdown: highlights.slice(0, MAX_UPDATE_HIGHLIGHTS).join("\n"),
      truncated: remainingCount > 0,
      remainingCount,
    };
  }
  const lines = normalized.split("\n");
  const totalBullets = lines.filter((line) => /^\s*[-*+]\s+/.test(line)).length;
  if (totalBullets > 0) {
    if (totalBullets <= MAX_PREVIEW_BULLETS && normalized.length <= MAX_PREVIEW_CHARS && lines.length <= MAX_PREVIEW_LINES) {
      return { markdown: normalized, truncated: false, remainingCount: 0 };
    }
    return truncateBulletNotes(lines, totalBullets);
  }
  return truncateProseNotes(normalized, lines);
}

export interface FormattedUpdateError {
  title: string;
  message: string;
  noRelease: boolean;
}

function describeUpdateError(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  if (typeof err === "object" && err !== null) {
    const msg: unknown = Reflect.get(err, "message");
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return "Unexpected update error";
}

function stripUpdateUrls(raw: string): string {
  return raw
    .replace(/^https?:\/\/\S+:\s*/i, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatUpdateError(
  err: unknown,
  channel: UpdateChannel,
  fallbackTitle = "Update check failed",
): FormattedUpdateError {
  const raw = describeUpdateError(err);
  if (/\b(?:HTTP\s*)?404\b|\bnot found\b/i.test(raw)) {
    const channelLabel = channel === "nightly" ? "Nightly" : "Stable";
    return {
      title: "No updates published yet",
      message: `No ${channelLabel} release has been published yet.`,
      noRelease: true,
    };
  }
  if (/\b(?:HTTP\s*)?(?:401|403)\b|unauthorized|forbidden/i.test(raw)) {
    return {
      title: "Unable to access update feed",
      message: "The release feed is private or requires access permissions.",
      noRelease: false,
    };
  }
  if (/(?:failed to connect|dns|timed out|timeout|network|econnrefused|enotfound|unreachable|connection reset|socket)/i.test(raw)) {
    return {
      title: "Couldn't reach update server",
      message: "Check your internet connection and try again.",
      noRelease: false,
    };
  }
  const cleaned = stripUpdateUrls(raw);
  return {
    title: fallbackTitle,
    message: cleaned || "Unexpected update error.",
    noRelease: false,
  };
}

function createAbortError(): Error {
  const err = new Error("Download aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name: unknown = Reflect.get(err, "name");
  if (name === "AbortError") return true;
  const code: unknown = Reflect.get(err, "code");
  return code === "ABORT_ERR";
}

function readRawAppInfo(): AppInfo {
  try {
    return appInfo();
  } catch {
    return { id: null, name: "Lane", version: null, build: null, development: true };
  }
}

function readRawShellInfo(): ShellInfo {
  try {
    return shellInfo();
  } catch {
    return { version: null, build: null, nshVersion: "0.0.0", packages: false };
  }
}

function resolveAppInfo(): AppInfo {
  if (testAdapter?.appInfo) return testAdapter.appInfo();
  return readRawAppInfo();
}

function resolveShellInfo(): ShellInfo {
  if (testAdapter?.shellInfo) return testAdapter.shellInfo();
  return readRawShellInfo();
}

function readSettingsSafely(): LaneSettings | null {
  try {
    if (testAdapter?.getSettings) return testAdapter.getSettings();
    return nativeGetSettings();
  } catch {
    return null;
  }
}

async function persistSettings(next: LaneSettings): Promise<LaneSettings> {
  if (testAdapter?.saveSettings) return await testAdapter.saveSettings(next);
  return await nativeSaveSettings(next);
}

function callShutdownCore(): void {
  if (testAdapter?.shutdownCore) {
    testAdapter.shutdownCore();
    return;
  }
  nativeShutdownCore();
}

async function callCheckForUpdate(options?: UpdateCheckOptions): Promise<AppUpdate | null> {
  if (testAdapter?.checkForUpdate) return await testAdapter.checkForUpdate(options);
  return await checkForUpdate(options);
}

async function callDownloadUpdate(
  onProgress: (progress: UpdateProgress) => void,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw createAbortError();
  if (testAdapter?.downloadUpdate) {
    await testAdapter.downloadUpdate(onProgress, { signal });
    return;
  }
  let onAbort: (() => void) | null = null;
  try {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    await Promise.race([downloadUpdate(onProgress, { signal }), abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function callInstallAndRestart(): Promise<void> {
  if (testAdapter?.installAndRestart) {
    await testAdapter.installAndRestart();
    return;
  }
  await installAndRestart();
}

async function callInstallOnQuit(): Promise<void> {
  if (testAdapter?.installOnQuit) {
    await testAdapter.installOnQuit();
    return;
  }
  await installOnQuit();
}

async function callOpenUrl(url: string): Promise<void> {
  if (testAdapter?.openUrl) {
    await testAdapter.openUrl(url);
    return;
  }
  await openUrl(url);
}

export function isUpdaterSupported(): boolean {
  const app = resolveAppInfo();
  if (app.development) return false;
  if (app.id === LOCAL_NIGHTLY_APP_ID) return false;
  const shell = resolveShellInfo();
  return typeof shell.version === "string" && shell.version.length > 0;
}

export function currentAppVersionInfo(): AppVersionInfo {
  const app = resolveAppInfo();
  const shell = resolveShellInfo();
  return {
    version: app.version ?? shell.version ?? "0.1.0",
    build: app.build ?? shell.build ?? null,
    nshVersion: shell.nshVersion || "0.9.0",
    os: platform.os,
    isDev: app.development,
    isLocalNightly: app.id === LOCAL_NIGHTLY_APP_ID,
  };
}

function showUnsupportedToast(): void {
  const info = currentAppVersionInfo();
  if (info.isDev) {
    showToast("Updates unavailable in development build", "info");
    return;
  }
  if (info.isLocalNightly) {
    showToast("Updates unavailable in local Nightly build", "info");
    return;
  }
  showToast("Updates unavailable in this build", "info");
}

function setUpdateErrorState(
  err: unknown,
  channel: UpdateChannel,
  fallbackTitle: string,
  allowCalmNoReleaseToast = false,
): void {
  const formatted = formatUpdateError(err, channel, fallbackTitle);
  updateStateSignal.set({
    kind: "error",
    title: formatted.title,
    message: formatted.message,
    noRelease: formatted.noRelease,
    channel,
  });
  if (allowCalmNoReleaseToast && formatted.noRelease) {
    showToast(formatted.message, "info");
    return;
  }
  showToast(`${formatted.title}: ${formatted.message}`, "error");
}

function shouldSkipQuietCheck(
  quiet: boolean,
  current: UpdateState,
  settings: LaneSettings | null,
): boolean {
  if (!quiet) return false;
  if (current.kind === "downloading" || current.kind === "ready") return true;
  return Boolean(settings && !settings.autoCheckUpdates);
}

function isSkippedQuietVersion(quiet: boolean, settings: LaneSettings | null, version: string): boolean {
  if (!quiet) return false;
  const skipped = settings?.skippedUpdateVersion.trim() ?? "";
  return Boolean(skipped && skipped === version.trim());
}

function applyCheckedUpdateResult(
  update: AppUpdate | null,
  channel: UpdateChannel,
  quiet: boolean,
  settings: LaneSettings | null,
): { foundUpdate: AppUpdate | null; shouldAutoDownload: boolean } {
  if (!update) {
    updateStateSignal.set({ kind: "up-to-date", checkedAt: Date.now(), channel });
    if (!quiet) {
      showToast(`Lane is up to date (v${currentAppVersionInfo().version})`, "success");
    }
    return { foundUpdate: null, shouldAutoDownload: false };
  }
  if (isSkippedQuietVersion(quiet, settings, update.version)) {
    updateStateSignal.set({ kind: "idle" });
    return { foundUpdate: null, shouldAutoDownload: false };
  }
  updateStateSignal.set({ kind: "available", update, channel });
  return {
    foundUpdate: update,
    shouldAutoDownload: quiet && Boolean(settings?.autoInstallUpdates) && update.canInstall,
  };
}

export async function checkForAppUpdates(options?: {
  quiet?: boolean;
  channel?: UpdateChannel;
}): Promise<AppUpdate | null> {
  const quiet = options?.quiet === true;
  if (inFlight) return null;

  if (!isUpdaterSupported()) {
    if (!quiet) showUnsupportedToast();
    return null;
  }

  const current = updateStateSignal();
  const settings = readSettingsSafely();
  if (shouldSkipQuietCheck(quiet, current, settings)) return null;

  const channel = options?.channel ?? normalizeUpdateChannel(settings?.updateChannel);
  inFlight = true;
  updateStateSignal.set({ kind: "checking" });
  let outcome: { foundUpdate: AppUpdate | null; shouldAutoDownload: boolean } = {
    foundUpdate: null,
    shouldAutoDownload: false,
  };

  try {
    const checkOpts: UpdateCheckOptions | undefined =
      channel === "nightly" ? { channel: "nightly" } : undefined;
    const update = await callCheckForUpdate(checkOpts);
    outcome = applyCheckedUpdateResult(update, channel, quiet, settings);
  } catch (err) {
    if (quiet) {
      updateStateSignal.set(current.kind === "checking" ? { kind: "idle" } : current);
      return null;
    }
    setUpdateErrorState(err, channel, "Update check failed", true);
    return null;
  } finally {
    inFlight = false;
  }

  if (outcome.shouldAutoDownload) {
    void downloadAppUpdate({ quiet: true, autoInstallOnQuit: true });
  }
  return outcome.foundUpdate;
}

export async function downloadAppUpdate(options?: {
  quiet?: boolean;
  autoInstallOnQuit?: boolean;
}): Promise<void> {
  const quiet = options?.quiet === true;
  const autoArmOnQuit = options?.autoInstallOnQuit === true;
  const state = updateStateSignal();
  if (state.kind !== "available" || inFlight) return;

  const { update, channel } = state;
  if (!update.canInstall) {
    if (quiet) return;
    try {
      await callOpenUrl(update.url);
      showToast("Opened download page in browser", "info");
    } catch (err) {
      showToast(`Could not open download link: ${describeUpdateError(err)}`, "error");
    }
    return;
  }

  inFlight = true;
  const controller = new AbortController();
  activeDownloadController = controller;
  updateStateSignal.set({ kind: "downloading", update, channel, received: 0, total: null });

  try {
    await callDownloadUpdate((progress) => {
      if (controller.signal.aborted) return;
      updateStateSignal.set({
        kind: "downloading",
        update,
        channel,
        received: progress.received,
        total: progress.total ?? null,
      });
    }, controller.signal);

    if (!controller.signal.aborted) {
      let armed = false;
      if (autoArmOnQuit) {
        try {
          await callInstallOnQuit();
          armed = true;
        } catch {
          armed = false;
        }
      }
      updateStateSignal.set({ kind: "ready", update, channel, installOnQuitArmed: armed });
      if (!quiet) {
        showToast(`Lane v${update.version} is ready to install`, "success");
      }
    }
  } catch (err) {
    if (controller.signal.aborted || isAbortError(err)) {
      updateStateSignal.set({ kind: "available", update, channel });
      if (!quiet) showToast("Update download cancelled", "info");
    } else if (quiet) {
      updateStateSignal.set({ kind: "available", update, channel });
    } else {
      setUpdateErrorState(err, channel, "Update download failed");
    }
  } finally {
    if (activeDownloadController === controller) activeDownloadController = null;
    inFlight = false;
  }
}

export function cancelUpdateDownload(): void {
  if (activeDownloadController) {
    activeDownloadController.abort();
  }
}

export async function restartToApplyUpdate(): Promise<void> {
  const state = updateStateSignal();
  if (state.kind !== "ready" || inFlight) return;
  inFlight = true;
  try {
    // Release native frame server and ACP child handles before replacing binaries (critical on Windows).
    callShutdownCore();
    await callInstallAndRestart();
  } catch (err) {
    setUpdateErrorState(err, state.channel, "Could not install update");
  } finally {
    inFlight = false;
  }
}

export async function armInstallOnQuit(): Promise<void> {
  const state = updateStateSignal();
  if (state.kind !== "ready" || state.installOnQuitArmed || inFlight) return;
  inFlight = true;
  try {
    await callInstallOnQuit();
    updateStateSignal.set({ ...state, installOnQuitArmed: true });
    showToast(`Lane v${state.update.version} will install when you quit`, "success");
  } catch (err) {
    showToast(`Could not schedule install on quit: ${describeUpdateError(err)}`, "error");
  } finally {
    inFlight = false;
  }
}

export async function openUpdateReleaseNotes(version: string, channel: UpdateChannel): Promise<void> {
  try {
    await callOpenUrl(releaseNotesPageUrl(version, channel));
  } catch (err) {
    showToast(`Could not open release notes: ${describeUpdateError(err)}`, "error");
  }
}

export async function skipUpdateVersion(version: string): Promise<void> {
  const clean = version.trim();
  const settings = readSettingsSafely();
  if (settings) {
    try {
      await persistSettings({ ...settings, skippedUpdateVersion: clean });
    } catch (err) {
      showToast(`Could not save skipped version: ${describeUpdateError(err)}`, "error");
      return;
    }
  }
  updateStateSignal.set({ kind: "idle" });
  showToast(`Skipped Lane v${clean}`, "info");
}

function shouldResetStaleState(state: UpdateState, previousChannel: UpdateChannel, nextChannel: UpdateChannel): boolean {
  if (state.kind === "idle" || state.kind === "downloading") return false;
  if (previousChannel !== nextChannel) return true;
  return "channel" in state && state.channel !== nextChannel;
}

export async function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  const normalized = normalizeUpdateChannel(channel);
  const settings = readSettingsSafely();
  const previousChannel = normalizeUpdateChannel(settings?.updateChannel);
  if (settings) {
    try {
      await persistSettings({ ...settings, updateChannel: normalized });
    } catch (err) {
      showToast(`Could not save update channel: ${describeUpdateError(err)}`, "error");
      return;
    }
  }
  const cur = updateStateSignal();
  if (shouldResetStaleState(cur, previousChannel, normalized)) {
    updateStateSignal.set({ kind: "idle" });
  }
}

export async function setAutoCheckUpdates(enabled: boolean): Promise<void> {
  const settings = readSettingsSafely();
  if (!settings) return;
  try {
    await persistSettings({
      ...settings,
      autoCheckUpdates: enabled,
      autoInstallUpdates: enabled ? settings.autoInstallUpdates : false,
    });
  } catch (err) {
    showToast(`Could not save update preference: ${describeUpdateError(err)}`, "error");
  }
}

export async function setAutoInstallUpdates(enabled: boolean): Promise<void> {
  const settings = readSettingsSafely();
  if (!settings) return;
  try {
    await persistSettings({
      ...settings,
      autoCheckUpdates: enabled ? true : settings.autoCheckUpdates,
      autoInstallUpdates: enabled,
    });
  } catch (err) {
    showToast(`Could not save update preference: ${describeUpdateError(err)}`, "error");
  }
}

export function setUpdaterAdapterForTests(adapter: UpdaterRuntimeAdapter | null): void {
  testAdapter = adapter;
}

export function resetUpdaterStateForTests(): void {
  if (activeDownloadController) activeDownloadController.abort();
  activeDownloadController = null;
  inFlight = false;
  updateStateSignal.set({ kind: "idle" });
}
