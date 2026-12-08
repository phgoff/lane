export const title = "Canvas gestures during an agent turn";
export const state = v => ({
  Editing: v.agentBusy ? "Locked during agent turn" : "Available",
  Gesture: v.phase === "idle" ? "Canvas" : v.phase === "pressed" ? "Pointer down" :
    v.owner === "frame" ? "Dragging an artboard" : "Dragging another canvas target",
});
export const step = (action, from) => ({
  Press: "press", Move: "move past the drag threshold",
  Finish: from.phase === "pressed" ? "release or leave" : "finish drag",
  StartTurn: "agent starts working",
  EndTurn: "agent finishes",
})[action];
