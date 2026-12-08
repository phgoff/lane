import { cleanup, effect, mount, platform, token, View } from "nsh";
import { NavStack } from "nsh/base";
import { Application, currentWindow, isAvailable as isDesktopAvailable } from "nsh/desktop";
import { nativeShutdownCore } from "./bridge/core";
import { WindowNavigation } from "./components/WindowNavigation";
import { installDesktopMenu } from "./desktop/menu";
import { listenForRouteChanges, nav, restoreRouteFromUrl } from "./nav";
import { ProjectList } from "./pages/ProjectList";
import { ProjectWorkspace } from "./pages/ProjectWorkspace";
import { applyAgentSettings, refreshProjectsFromCore } from "./store";

const MAX_MAC_WINDOW_SIZE = { width: 1920, height: 1200 };
const MIN_MAC_WINDOW_SIZE = { width: 1080, height: 700 };
const MAC_WINDOW_MARGIN = 28;

function App() {
  installDesktopMenu();
  if (platform.os === "macos") {
    const win = currentWindow();
    win.set({
      titleBar: { style: "hidden", height: 34 },
      minSize: MIN_MAC_WINDOW_SIZE,
    });
    let sizedInitialWindow = false;
    effect(() => {
      if (sizedInitialWindow) return;
      const state = win.state();
      if (!state?.display) return;
      sizedInitialWindow = true;
      const current = state.bounds.size;
      // Only expand default macOS runner startup bounds (e.g. 800x600, 1080x700, or 1200x800);
      // preserve larger user/test viewports (like 1440x900) and explicit small test viewports.
      if (current.width > 1220 || current.height < 600 || current.height > 820) return;
      const visible = state.display.visibleBounds.size;
      const visibleOrigin = state.display.visibleBounds.origin;
      const width = Math.min(
        MAX_MAC_WINDOW_SIZE.width,
        Math.max(MIN_MAC_WINDOW_SIZE.width, Math.floor(visible.width - MAC_WINDOW_MARGIN)),
      );
      const height = Math.min(
        MAX_MAC_WINDOW_SIZE.height,
        Math.max(MIN_MAC_WINDOW_SIZE.height, Math.floor(visible.height - MAC_WINDOW_MARGIN)),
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
