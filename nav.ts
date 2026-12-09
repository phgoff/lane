// Navigation stack state created once at module level so pages survive hot updates.
// Stable route objects let the desktop launcher keep the workspace and its WKWebViews mounted.
import { batch, signal, UrlScheme } from "nsh";
import { createNavStack } from "nsh/base";
import { isDesktopOs } from "./ui/platform";
import { syncActiveChatSessionAgent } from "./store/agent";
import { projectBySlug, refreshFileRevisions, selectProjectDefaults, syncProjectRevision } from "./store/projects";
import {
  activePageId,
  activeProjectSlug,
  closeCommandPalette,
  closeCompareModal,
  closeRaceBoard,
  currentCanvasTool,
  setCanvasTool,
} from "./store/ui";

export type Route =
  | { name: "projects" }
  | { name: "workspace"; slug: string };

const PROJECTS_ROUTE: Route = { name: "projects" };
const workspaceRoutes = new Map<string, Extract<Route, { name: "workspace" }>>();

function getWorkspaceRoute(slug: string): Extract<Route, { name: "workspace" }> {
  let route = workspaceRoutes.get(slug);
  if (!route) {
    route = { name: "workspace", slug };
    workspaceRoutes.set(slug, route);
  }
  return route;
}

export const nav = createNavStack<Route>([PROJECTS_ROUTE]);
const openedSlugs = signal<readonly string[]>([]);
const lastPages = new Map<string, string>();
export const openedProjectSlugs = () => openedSlugs();

function browserUrl(): URL | null {
  try {
    const address = UrlScheme.url();
    if (!address) return null;
    const url = new URL(address);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function setRouteHash(hash: string): void {
  const url = browserUrl();
  if (!url || (!url.hash && hash === "#/")) return;
  try {
    const history = url.hash === hash ? "replace" : "push";
    url.hash = hash;
    UrlScheme.setUrl(url.href, { history });
  } catch {
    // The route can still open if address updates are unavailable.
  }
}

function rememberWorkspacePage(): void {
  const current = nav.routes().at(-1);
  if (current?.name === "workspace") lastPages.set(current.slug, activePageId());
}

function recentWorkspaces(except?: Route) {
  // Keep one neighbouring native workspace warm without retaining every tab's WebViews.
  return isDesktopOs() ? nav.routes().filter(r => r.name === "workspace" && r !== except).slice(-1) : [];
}

function showWorkspace(slug: string): void {
  const route = getWorkspaceRoute(slug);
  if (nav.routes().at(-1) === route) return;
  rememberWorkspacePage();
  const alreadyOpen = openedSlugs().includes(slug);
  if (alreadyOpen && nav.routes().includes(route)) syncProjectRevision(slug);
  refreshFileRevisions(slug);
  batch(() => {
    if (activeProjectSlug() !== slug) {
      if (currentCanvasTool() === "play") setCanvasTool("select");
      closeCommandPalette();
      closeCompareModal();
      closeRaceBoard();
    }
    selectProjectDefaults(slug, lastPages.get(slug));
    if (!alreadyOpen) openedSlugs.update((slugs) => [...slugs, slug]);
    nav.setRoutes([...recentWorkspaces(route), route]);
  });
  syncActiveChatSessionAgent(slug);
}

export function openProjectWorkspace(slug: string): void {
  if (!projectBySlug(slug)) return;
  showWorkspace(slug);
  setRouteHash(`#/workspace/${encodeURIComponent(slug)}`);
}

export function prewarmProjectWorkspace(slug: string): void {
  const routes = nav.routes();
  if (routes.length === 1 && routes[0]?.name === "projects") {
    refreshFileRevisions(slug);
    nav.setRoutes([getWorkspaceRoute(slug), PROJECTS_ROUTE]);
  }
}

function showProjectsHome(resetWorkspace = false): void {
  rememberWorkspacePage();
  batch(() => {
    if (currentCanvasTool() === "play") setCanvasTool("select");
    if (resetWorkspace) {
      openedSlugs.set([]);
      lastPages.clear();
      workspaceRoutes.clear();
    }
    // A second stack page adds an entry to browser history, where the hash already tracks the route.
    const retained = resetWorkspace || browserUrl() ? [] : nav.routes().filter(route => route.name === "workspace");
    nav.setRoutes([...retained, PROJECTS_ROUTE]);
  });
}

export function openProjectsHome(resetWorkspace = false): void {
  showProjectsHome(resetWorkspace);
  setRouteHash("#/");
}

export function closeProjectTab(slug: string): void {
  const current = openedSlugs();
  const idx = current.indexOf(slug);
  if (idx === -1) return;
  const next = current.filter((item) => item !== slug);
  const topRoute = nav.routes().at(-1);
  const closingActive = topRoute?.name === "workspace" && topRoute.slug === slug;
  lastPages.delete(slug);
  workspaceRoutes.delete(slug);
  openedSlugs.set(next);
  if (!closingActive) return;
  const fallbackSlug = next[Math.min(idx, next.length - 1)];
  if (fallbackSlug && projectBySlug(fallbackSlug)) {
    openProjectWorkspace(fallbackSlug);
  } else {
    openProjectsHome(true);
  }
}

export function restoreRouteFromUrl(): void {
  const url = browserUrl();
  if (!url) return;
  const encodedSlug = /^#\/workspace\/([^/]+)$/.exec(url.hash)?.[1];
  let slug: string | undefined;
  try {
    if (encodedSlug) slug = decodeURIComponent(encodedSlug);
  } catch {
  }
  if (slug && projectBySlug(slug)) {
    showWorkspace(slug);
  } else if (nav.routes().at(-1) !== PROJECTS_ROUTE) {
    showProjectsHome();
  }
}

export function listenForRouteChanges(): (() => void) | undefined {
  if (!browserUrl()) return;
  const stopListeners: Array<() => void> = [];
  try {
    stopListeners.push(UrlScheme.on("change", restoreRouteFromUrl));
    // History entries from before a reload arrive as open events.
    stopListeners.push(UrlScheme.on("open", restoreRouteFromUrl));
  } catch {
    // Some runtimes do not provide address change events.
  }
  return () => stopListeners.forEach((stop) => stop());
}
