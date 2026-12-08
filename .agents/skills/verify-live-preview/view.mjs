export const title = "Keep Live Preview and Race Preview covered until painted with zero-layout gestures";
export const state = (v) =>
  !v.visible
    ? "Preview closed"
    : v.gestureActive
      ? "120Hz gesture active"
      : v.paintedTarget === v.target
        ? v.target === 2
          ? "Race candidate live"
          : "Frame live"
        : v.coverShown
          ? "Cached snapshot covering load"
          : "Unprotected blank flash";
export const step = (action) => ({
  OpenFrame: "open frame preview",
  OpenRace: "open race preview",
  SwitchToRace: "switch to race candidate",
  SwitchToFrame: "switch to frame",
  FinishLoad: "WebView paint completes",
  StartGesture: "start pan or zoom gesture",
  GestureTick: "120Hz AnimatedValue tick",
  SettleGesture: "settle gesture layout",
  ClosePreview: "exit preview",
})[action];
