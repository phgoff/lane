export const title = "Refreshing models across a settings change";
export function state(v) {
  if (v.generation === 1) return v.probe[1] === "idle" ? "Ready to refresh" :
    v.probe[1] === "done" ? "First refresh ended" : "Checking old settings";
  if (v.publishedNew && v.disk !== 2) return "Old result replaced new models";
  if (v.disk === 2) return v.probe[1] === "running" ? "New models cached while old probe runs" : "New models cached";
  if (v.probe[2] === "done") return "New refresh failed";
  return v.probe[2] === "idle" ? "Using new settings" : "Checking new settings";
}
export const step = (action, from, to) => ({
  Start: "refresh models", Change: "save new settings", ProbeFailed: "probe fails",
  Acquire: from.probe[1] === "running" && to.probe[1] === "done" ? "discard old result" : "check settings before saving", Publish: "save model list", Done: "done",
})[action];
