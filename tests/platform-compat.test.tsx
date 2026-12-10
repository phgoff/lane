import { expect, test } from "nsh/test";
import { isZoomWheelModifier } from "../components/camera-input";
import { resolvePressModifiers } from "../components/canvas-pointer";
import { isWindowsWebView2UnavailableError } from "../components/CanvasArtboardSurface";
import { shouldSuppressLiveWebViews, type WindowsWebViewOverlayFlags } from "../pages/ProjectWorkspace";
import { needsSnapshotTiles, supportsSnapshotTiles } from "../store/snapshots";
import { glassStyle } from "../ui/glass";
import {
  basenamePath,
  continuousCurve,
  dirnamePath,
  formatShortcut,
  isDesktopOs,
  isLinuxOs,
  isMacOs,
  isPrimaryModifier,
  isWindowsOs,
  squircleClass,
} from "../ui/platform";

const ALL_OVERLAYS_CLOSED: WindowsWebViewOverlayFlags = {
  settingsOpen: false,
  commandPaletteOpen: false,
  exportOpen: false,
  raceBoardOpen: false,
  livePreviewOpen: false,
  compareRefOpen: false,
  referencePreviewOpen: false,
  modelPickerOpen: false,
  squadPickerOpen: false,
  presetMenuOpen: false,
};

test("OS helper predicates classify desktop and non-desktop platforms", () => {
  expect(isMacOs("macos")).toBe(true);
  expect(isMacOs("windows")).toBe(false);
  expect(isWindowsOs("windows")).toBe(true);
  expect(isWindowsOs("linux")).toBe(false);
  expect(isLinuxOs("linux")).toBe(true);
  expect(isLinuxOs("macos")).toBe(false);

  expect(isDesktopOs("macos")).toBe(true);
  expect(isDesktopOs("windows")).toBe(true);
  expect(isDesktopOs("linux")).toBe(true);
  expect(isDesktopOs("ios")).toBe(false);
  expect(isDesktopOs("android")).toBe(false);
  expect(isDesktopOs("web")).toBe(false);
});

test("formatShortcut renders macOS glyphs and Windows/Linux text labels", () => {
  expect(formatShortcut("mod+z", "macos")).toBe("⌘Z");
  expect(formatShortcut("mod+z", "windows")).toBe("Ctrl+Z");
  expect(formatShortcut("mod+z", "linux")).toBe("Ctrl+Z");

  expect(formatShortcut("mod+shift+z", "macos")).toBe("⇧⌘Z");
  expect(formatShortcut("mod+shift+z", "windows")).toBe("Ctrl+Shift+Z");
  expect(formatShortcut("mod+shift+z", "linux")).toBe("Ctrl+Shift+Z");

  expect(formatShortcut("mod+shift+i", "macos")).toBe("⇧⌘I");
  expect(formatShortcut("mod+shift+i", "windows")).toBe("Ctrl+Shift+I");

  expect(formatShortcut("mod+\\", "macos")).toBe("⌘\\");
  expect(formatShortcut("mod+\\", "windows")).toBe("Ctrl+\\");

  expect(formatShortcut("mod+enter", "macos")).toBe("⌘↵");
  expect(formatShortcut("mod+enter", "windows")).toBe("Ctrl+Enter");
  expect(formatShortcut("enter", "macos")).toBe("↵");
  expect(formatShortcut("enter", "linux")).toBe("Enter");

  expect(formatShortcut("delete", "macos")).toBe("⌫");
  expect(formatShortcut("delete", "windows")).toBe("Del");
  expect(formatShortcut("backspace", "linux")).toBe("Backspace");

  expect(formatShortcut("shift+1", "macos")).toBe("⇧1");
  expect(formatShortcut("shift+1", "windows")).toBe("Shift+1");

  expect(formatShortcut("mod++", "macos")).toBe("⌘+");
  expect(formatShortcut("mod++", "windows")).toBe("Ctrl++");
  expect(formatShortcut("mod+-", "macos")).toBe("⌘−");
  expect(formatShortcut("mod+-", "linux")).toBe("Ctrl+-");
  expect(formatShortcut("mod++ / mod+- / mod+0", "macos")).toBe("⌘+ / ⌘− / ⌘0");
  expect(formatShortcut("mod++ / mod+- / mod+0", "windows")).toBe("Ctrl++ / Ctrl+- / Ctrl+0");
});

test("isPrimaryModifier maps platform on macOS and control on Windows/Linux", () => {
  expect(isPrimaryModifier(null, "macos")).toBe(false);
  expect(isPrimaryModifier(undefined, "windows")).toBe(false);

  expect(isPrimaryModifier({ platform: true, control: false }, "macos")).toBe(true);
  expect(isPrimaryModifier({ platform: false, control: true }, "macos")).toBe(false);

  expect(isPrimaryModifier({ platform: false, control: true }, "windows")).toBe(true);
  expect(isPrimaryModifier({ platform: true, control: false }, "windows")).toBe(false);

  expect(isPrimaryModifier({ platform: false, control: true }, "linux")).toBe(true);
  expect(isPrimaryModifier({ platform: true, control: false }, "linux")).toBe(false);
});

test("basenamePath and dirnamePath handle POSIX and Windows paths", () => {
  expect(basenamePath("/Users/alice/projects/home.html")).toBe("home.html");
  expect(dirnamePath("/Users/alice/projects/home.html")).toBe("/Users/alice/projects");

  expect(basenamePath("/Users/alice/projects/")).toBe("projects");
  expect(dirnamePath("/Users/alice/projects/")).toBe("/Users/alice");

  expect(basenamePath("/home.html")).toBe("home.html");
  expect(dirnamePath("/home.html")).toBe("/");

  expect(basenamePath("home.html")).toBe("home.html");
  expect(dirnamePath("home.html")).toBe("");

  expect(basenamePath("C:\\Users\\alice\\Downloads\\export.html")).toBe("export.html");
  expect(dirnamePath("C:\\Users\\alice\\Downloads\\export.html")).toBe("C:\\Users\\alice\\Downloads");

  expect(basenamePath("C:\\Users\\alice\\Downloads\\")).toBe("Downloads");
  expect(dirnamePath("C:\\Users\\alice\\Downloads\\")).toBe("C:\\Users\\alice");

  expect(basenamePath("C:\\export.html")).toBe("export.html");
  expect(dirnamePath("C:\\export.html")).toBe("C:\\");

  expect(basenamePath("C:\\Users/alice\\ref-card.png")).toBe("ref-card.png");
  expect(dirnamePath("C:\\Users/alice\\ref-card.png")).toBe("C:\\Users/alice");

  expect(basenamePath("\\\\server\\share\\folder\\shot.png")).toBe("shot.png");
  expect(dirnamePath("\\\\server\\share\\folder\\shot.png")).toBe("\\\\server\\share\\folder");
});

test("resolvePressModifiers resolves primary and shift modifiers per OS", () => {
  expect(resolvePressModifiers({ platform: true, control: false, shift: false }, "macos")).toEqual({
    cmd: true,
    shift: false,
  });
  expect(resolvePressModifiers({ platform: false, control: true, shift: true }, "macos")).toEqual({
    cmd: false,
    shift: true,
  });

  expect(resolvePressModifiers({ platform: false, control: true, shift: false }, "windows")).toEqual({
    cmd: true,
    shift: false,
  });
  expect(resolvePressModifiers({ platform: true, control: false, shift: true }, "windows")).toEqual({
    cmd: false,
    shift: true,
  });

  expect(resolvePressModifiers({ platform: false, control: true, shift: true }, "linux")).toEqual({
    cmd: true,
    shift: true,
  });
  expect(resolvePressModifiers({ platform: true, control: false, shift: false }, "linux")).toEqual({
    cmd: false,
    shift: false,
  });
});

test("Windows WebView2 airspace suppression and runtime-missing error detection", () => {
  expect(shouldSuppressLiveWebViews(ALL_OVERLAYS_CLOSED, "windows")).toBe(false);
  expect(shouldSuppressLiveWebViews({ ...ALL_OVERLAYS_CLOSED, settingsOpen: true }, "macos")).toBe(false);
  expect(shouldSuppressLiveWebViews({ ...ALL_OVERLAYS_CLOSED, commandPaletteOpen: true }, "linux")).toBe(false);

  const overlayKeys: Array<keyof WindowsWebViewOverlayFlags> = [
    "settingsOpen",
    "commandPaletteOpen",
    "exportOpen",
    "raceBoardOpen",
    "livePreviewOpen",
    "compareRefOpen",
    "referencePreviewOpen",
    "modelPickerOpen",
    "squadPickerOpen",
    "presetMenuOpen",
  ];
  for (const key of overlayKeys) {
    expect(shouldSuppressLiveWebViews({ ...ALL_OVERLAYS_CLOSED, [key]: true }, "windows")).toBe(true);
  }

  expect(
    isWindowsWebView2UnavailableError({ code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", message: "missing" }, "windows"),
  ).toBe(true);
  expect(
    isWindowsWebView2UnavailableError({ code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", message: "missing" }, "macos"),
  ).toBe(false);
  expect(
    isWindowsWebView2UnavailableError({ code: "ERR_ACCESS_DENIED", message: "denied" }, "windows"),
  ).toBe(false);
});

test("isZoomWheelModifier recognizes Ctrl+wheel for Windows/Linux pinch and zoom", () => {
  expect(isZoomWheelModifier({ control: true, platform: false, alt: false })).toBe(true);
  expect(isZoomWheelModifier({ control: false, platform: true, alt: false })).toBe(true);
  expect(isZoomWheelModifier({ control: false, platform: false, alt: false })).toBe(false);
  expect(isZoomWheelModifier({ ctrlKey: true, metaKey: false, altKey: false })).toBe(true);
});

test("squircleClass and continuousCurve omit continuous curves on Linux and preserve them on macOS and Windows", () => {
  expect(squircleClass("linux")).toBe("");
  expect(squircleClass("macos")).toBe("corner-squircle");
  expect(squircleClass("windows")).toBe("corner-squircle");
  expect(continuousCurve("linux")).toBe("circular");
  expect(continuousCurve("macos")).toBe("continuous");
  expect(continuousCurve("windows")).toBe("continuous");
});

test("glassStyle uses solid circular surfaces on Linux, vibrancy on macOS, and blur on Windows", () => {
  const linuxRegular = glassStyle("regular", "linux");
  expect(linuxRegular.borderCurve).toBe("circular");
  expect(linuxRegular.glassEffect).toBe(undefined);
  expect(linuxRegular.backdropFilter).toBe(undefined);
  expect(linuxRegular.backgroundColor).toBeDefined();
  expect(linuxRegular.borderColor).toBeDefined();

  const linuxClear = glassStyle("clear", "linux");
  expect(linuxClear.borderCurve).toBe("circular");
  expect(linuxClear.glassEffect).toBe(undefined);
  expect(linuxClear.backdropFilter).toBe(undefined);

  const macRegular = glassStyle("regular", "macos");
  expect(macRegular.glassEffect).toBe("regular");
  expect(macRegular.glassTintColor).toBeDefined();
  expect(macRegular.backdropFilter).toBe(undefined);

  const macClear = glassStyle("clear", "macos");
  expect(macClear.glassEffect).toBe("clear");

  const winRegular = glassStyle("regular", "windows");
  expect(winRegular.glassEffect).toBe(undefined);
  expect(winRegular.glassTintColor).toBe(undefined);
  expect(typeof winRegular.backdropFilter).toBe("string");
  expect(winRegular.backdropFilter).toContain("blur(");
});

test("snapshot vertical tiles are required only on macOS", () => {
  expect(supportsSnapshotTiles("macos")).toBe(true);
  expect(supportsSnapshotTiles("linux")).toBe(false);
  expect(supportsSnapshotTiles("windows")).toBe(false);

  expect(needsSnapshotTiles(852, "macos")).toBe(true);
  expect(needsSnapshotTiles(0, "macos")).toBe(false);
  expect(needsSnapshotTiles(852, "linux")).toBe(false);
  expect(needsSnapshotTiles(1800, "windows")).toBe(false);
});
