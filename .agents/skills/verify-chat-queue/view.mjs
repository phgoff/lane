export const title = "Sending a follow-up while a turn is running";
export function state(v) {
  if (!v.originalRunning) return Object.keys(v.started).length ? "Queued work starts" : "Original turn ends";
  if (v.first === "draft") return v.chat === "original" ? "Writing in the running chat" : "Writing in another chat";
  return { offered: "Waiting for steering confirmation", injected: "Guidance delivered", queued: "Follow-up queued" }[v.first];
}
export const step = action => ({
  SwitchChat: "switch chats", Submit: "send follow-up", Inject: "agent accepts guidance",
  Defer: "agent defers guidance", Finish: "turn ends", FinishQueued: "next turn ends",
  QueueSecond: "queue another message",
})[action];
