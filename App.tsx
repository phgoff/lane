import { cleanup, effect, mount, token, View } from "nsh";
import { NavStack } from "nsh/base";
import { Application, currentWindow, isAvailable as isDesktopAvailable } from "nsh/desktop";
import { nativeShutdownCore } from "./bridge/core";
import { WindowNavigation } from "./components/WindowNavigation";
import { installDesktopMenu } from "./desktop/menu";
import { listenForRouteChanges, nav, restoreRouteFromUrl } from "./nav";
import { ProjectList } from "./pages/ProjectList";
import { ProjectWorkspace } from "./pages/ProjectWorkspace";
import {
  applyAgentSettings,
  checkForAppUpdates,
  isUpdaterSupported,
  refreshProjectsFromCore,
  syncAgentSettingsFromDisk,
} from "./store";
import { isDesktopOs, isMacOs } from "./ui";

const MAX_DESKTOP_WINDOW_SIZE = { width: 1920, height: 1200 };
const MIN_DESKTOP_WINDOW_SIZE = { width: 1080, height: 700 };
const DESKTOP_WINDOW_MARGIN = 28;
const STARTUP_UPDATE_CHECK_DELAY_MS = 4000;

function App() {
  installDesktopMenu();
  if (isDesktopOs()) {
    const win = currentWindow();
    win.set(
      isMacOs()
        ? {
            titleBar: { style: "hidden", height: 34 },
            minSize: MIN_DESKTOP_WINDOW_SIZE,
          }
        : {
            // Keep the system title bar on Windows/Linux so the native menu bar stays visible
            // and WindowNavigation renders as a clean tab strip without double titlebars.
            minSize: MIN_DESKTOP_WINDOW_SIZE,
          },
    );
    let sizedInitialWindow = false;
    effect(() => {
      if (sizedInitialWindow) return;
      const state = win.state();
      if (!state?.display) return;
      sizedInitialWindow = true;
      const current = state.bounds.size;
      // Only expand default desktop runner startup bounds (e.g. 800x600, 1080x700, or 1200x800);
      // preserve larger user/test viewports (like 1440x900) and explicit small test viewports.
      if (current.width > 1220 || current.height < 600 || current.height > 820) return;
      const visible = state.display.visibleBounds.size;
      const visibleOrigin = state.display.visibleBounds.origin;
      const width = Math.min(
        MAX_DESKTOP_WINDOW_SIZE.width,
        Math.max(MIN_DESKTOP_WINDOW_SIZE.width, Math.floor(visible.width - DESKTOP_WINDOW_MARGIN)),
      );
      const height = Math.min(
        MAX_DESKTOP_WINDOW_SIZE.height,
        Math.max(MIN_DESKTOP_WINDOW_SIZE.height, Math.floor(visible.height - DESKTOP_WINDOW_MARGIN)),
      );
      const targetWidth = Math.max(current.width, width);
      const targetHeight = Math.max(current.height, height);
      win.setBounds({
        origin: {
          x: visibleOrigin.x + Math.round((visible.width - targetWidth) / 2),
          y: visibleOrigin.y + Math.round((visible.height - targetHeight) / 2),
        },
        size: {
          width: targetWidth,
          height: targetHeight,
        },
      });
      win.center();
    });
    try {
      const stopFocusSync = win.on("focusChange", ({ focused }) => {
        if (focused) syncAgentSettingsFromDisk();
      });
      cleanup(stopFocusSync);
    } catch (err) {
      console.warn("Could not register window focus settings sync", err);
    }
  }
  if (isDesktopAvailable) {
    try {
      const stopQuitListen = Application.on("quit", () => {
        nativeShutdownCore();
      });
      const stopLastWindowListen = Application.on("lastWindowClosed", () => {
        nativeShutdownCore();
      });
      cleanup(() => {
        stopQuitListen();
        stopLastWindowListen();
      });
    } catch (err) {
      console.warn("Could not register quit cleanup handler", err);
    }
  }
  if (isUpdaterSupported()) {
    const updateCheckTimer = setTimeout(() => {
      void checkForAppUpdates({ quiet: true });
    }, STARTUP_UPDATE_CHECK_DELAY_MS);
    cleanup(() => clearTimeout(updateCheckTimer));
  }

  refreshProjectsFromCore();
  restoreRouteFromUrl();
  const stopListening = listenForRouteChanges();
  if (stopListening) cleanup(stopListening);
  applyAgentSettings();

  return (
    <View class={`flex-1 bg-background font-[${token("weight-regular")}]`}>
      <WindowNavigation />
      <NavStack state={nav} class="flex-1">
        {(route) =>
          route.name === "projects"
            ? <ProjectList />
            : <ProjectWorkspace slug={route.slug} />
        }
      </NavStack>
    </View>
  );
}

mount(App);
