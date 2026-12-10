import { cleanup, signal, type WebViewRef } from "nsh";

// Returns true when two loopback frame URLs point at the same HTML document revision
// and differ only by the shared stylesheet hash (`<docHash>_<styleHash>`).
export function isStylesheetOnlyUrlChange(prevUrl: string | null, nextUrl: string | null): boolean {
  if (!prevUrl || !nextUrl || prevUrl === nextUrl) return false;
  try {
    const prev = new URL(prevUrl);
    const next = new URL(nextUrl);
    if (prev.origin !== next.origin || prev.pathname !== next.pathname) return false;
    const prevRev = prev.searchParams.get("v");
    const nextRev = next.searchParams.get("v");
    if (!prevRev || !nextRev || prevRev === nextRev) return false;
    const prevSep = prevRev.indexOf("_");
    const nextSep = nextRev.indexOf("_");
    if (prevSep <= 0 || nextSep <= 0) return false;
    return prevRev.slice(0, prevSep) === nextRev.slice(0, nextSep) &&
      prevRev.slice(prevSep + 1) !== nextRev.slice(nextSep + 1);
  } catch {
    return false;
  }
}

// A navigation can finish before WebKit composites its first frame. Offscreen
// WebViews can throttle animation frames, so a background tab must not hold up reveal.
export function trackFramePaint() {
  const painted = signal<string | null>(null);
  let navigation = 0;
  const present = (document: string | null) => {
    navigation++;
    painted.set(document);
  };
  const reset = () => present(null);
  cleanup(reset);
  return {
    painted: () => painted(),
    present,
    reset,
    async didLoad(ref: WebViewRef | undefined, source: string | null, url: string, html?: string) {
      if (source && url) {
        try {
          if (new URL(source).href !== new URL(url).href) return;
        } catch {
          if (source !== url) return;
        }
      }
      const current = ++navigation;
      if (ref) {
        const startedAt = Date.now();
        try {
          await ref.evaluate(`
            new Promise(resolve => {
              const fallback = setTimeout(() => resolve(true), 220);
              const raf = window.__laneNativeRaf || requestAnimationFrame;
              (document.fonts ? document.fonts.ready : Promise.resolve()).then(() =>
                raf(() => raf(() => {
                  clearTimeout(fallback);
                  resolve(true);
                }))
              );
            })`, { timeout: 280 });
        } catch {
          // Targets whose evaluateJavaScript does not await Promises fall through to host settle.
        }
        // Ensure WebKit's GPU process commits its first composited frame before lifting the cover.
        const elapsed = Date.now() - startedAt;
        if (current === navigation) {
          await new Promise<void>((resolve) => {
            const delay = elapsed < 48 ? Math.max(32, 90 - elapsed) : 16;
            setTimeout(() => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }, delay);
          });
        }
      }
      if (current === navigation) painted.set(source ?? html ?? url);
    },
  };
}
