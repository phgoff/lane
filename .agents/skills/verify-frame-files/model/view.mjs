export const title = "Frame revisions and standalone HTML export";

export function state(v) {
  return {
    Frame: v.listed === "missing" ? "Frame has no listed revision"
      : v.html === "original" ? "Original nested frame" : "Edited nested frame",
    Export: {
      missing: "No export",
      original: "Export contains the original frame",
      edited: "Export contains the edited frame",
    }[v.export],
  };
}

export function step(action) {
  return {
    SaveNestedFrame: "Save the frame and publish its revision",
    ExportStandalone: "Save a standalone HTML export",
  }[action] ?? null;
}
