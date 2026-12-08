export const title = "Answering a question while an approval is open";
export function state(v) {
  if (v.ended) return v.cancelled ? "Turn cancelled" : "Turn finished";
  if (v.cancelled) return "Stopping the turn";
  if (v.question === "pending" || v.question === "answered") {
    return v.permission === "pending" ? "Question with approval pending" : "Question open";
  }
  return v.permission === "pending" ? "Approval pending" : "Agent working";
}
export const step = action => ({
  RegisterPermission: "agent requests approval", Ask: "agent asks a question", Choose: "choose allow or deny",
  Answer: "submit answer", RemovePermission: "approval closes", CloseQuestion: "question closes",
  Cancel: "stop turn", Finish: "turn ends",
})[action];
