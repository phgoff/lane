export const title = "Opening and closing an agent session";
export function state(v) {
  if (v.attempt === "warm" && v.phase === "failed") return "Previous session failed";
  if (v.child === "parked") return "Ready to reuse the session";
  if (v.child === "reaped") return "Process closed";
  return { starting: "Starting agent", initialize: "Waiting for agent", session: "Opening session",
    prompt: "Waiting for prompt reply", completed: "Turn completed", cancelled: "Turn cancelled",
    failed: "Connection failed" }[v.phase];
}
export const step = (action, from, to) => ({
  Install: to.stop ? "stop reaches starting agent" : from.attempt === "warm" ? "reuse previous session" : "start process", InitializeReply: "agent responds", SessionReply: "session opens",
  BeginPromptRead: "wait for the prompt reply", ExtensionNotice: "extension notification arrives", PromptReply: "prompt reply arrives", InvalidReplyOrClosedOutput: "invalid reply or connection closes",
  Cancel: "stop turn", Kill: "terminate process", ObserveCancel: "agent stops", Dispose: to.child === "parked" ? "keep session for next turn" : "reap process", RetryCold: "retry with a new process", Done: "done",
})[action];
