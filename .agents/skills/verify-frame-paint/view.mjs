export const title = "Keep the latest frame document on screen";
export const state = v => !v.mounted ? "Frame unmounted" :
  v.presented === 0 ? (v.expected === 0 ? "Waiting for load" : "Waiting for first paint") :
  v.expected === v.presented ? "Current document shown" : "Next document loading";
export const step = action => ({
  Load: "document loads", Publish: "show committed edit or fallback", Finish: "paint completes",
  Unmount: "leave frame", Settled: "settled",
})[action];
