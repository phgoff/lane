export const title = "Testing an MCP server draft";
export function state(v) {
  if (v.dialog === "saved") return "Settings saved";
  if (v.dialog === "cancelled") return "Draft discarded";
  if (v.testing && v.testing !== v.draft) return "Draft edited since last test";
  if (v.phase === "idle") return "Draft ready to test";
  if (v.phase === "done") return v.connected ? "Connected" : "Test failed";
  if (v.phase === "list") return "Reading tools";
  return "Testing connection";
}
export function step(action, from) {
  if (["Save", "Cancel"].includes(action) && !["idle", "done"].includes(from.phase)) return null;
  return {
    Cancel: "discard changes", Closed: "close dialog", Edit: "edit server details", Save: "save settings", Test: "test draft", Initialize: "server responds",
    Notify: "finish initialization", List: "read tools", Publish: "show test result",
  }[action];
}
