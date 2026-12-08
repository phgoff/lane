export const title = "Native capture timeout and immutable thumbnails";

export function state(v) {
  if (v.served === "fallback") return "Quick Look thumbnail returned";
  if (v.served === "canvas") return "Native thumbnail returned";
  if (v.capture === "timed-out" && v.reply) return "Rust context reached after timeout";
  if (v.cached === "other pixels") return "Saved thumbnail overwritten";
  if (v.storedAt === 1) return "Stale pixels cached";
  if (v.cached !== "missing") return "Thumbnail saved";
  if (v.capture === "timed-out") return "Worker returned without pixels";
  if (v.capture === "waiting") return "Waiting for native capture";
  if (v.revision !== 0) return "Capture is out of date";
  return "Pixels ready to cache";
}

export function step(action) {
  return {
    EditFrame: "Edit the frame",
    CompletePixels: "Native capture returns pixels",
    Timeout: "Worker wait expires",
    Store: "Save pixels under their revision",
    DuplicateStore: "Reuse the existing thumbnail",
    LatePixels: "WebKit completes after timeout",
    LookupWarmCache: "Read the existing native thumbnail",
  }[action] ?? null;
}
