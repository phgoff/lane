export const title = "Copy an element or a whole frame";
export const state = v => v.kind === "empty" ? "Empty clipboard" :
  v.pasted !== 0 ? "Pasted " + v.kind :
  v.kind === "frame" ? "Frame ready to paste" :
  v.dest === v.source && !v.locked ? "Element ready to paste" : "Element needs an unlocked frame in the source project";
export const step = action => ({ Copy: "copy", EditSource: "edit original", Target: "change target", Paste: "paste" })[action];
