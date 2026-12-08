export const title = "Publishing a project while another writer can claim the same name";

export function state(v) {
  const writers = [1, 2];
  const dirs = Object.values(v.disk);
  const failed = [];
  if (dirs.some(dir => dir.manifest === 3)) failed.push("Gallery shows the source title");
  if (dirs.some(dir => dir.manifest > 0 && dir.manifest < 3 && dir.manifest !== dir.asset)) {
    failed.push("Gallery entry contains another writer's files");
  }
  if (writers.some(w => v.phase[w] === "done" &&
      (v.disk[v.slot[w]].manifest !== w || v.disk[v.slot[w]].asset !== w))) {
    failed.push("A returned project lost its files");
  }
  if (writers.every(w => ["done", "failed"].includes(v.phase[w])) &&
      writers.some(n => v.disk[n].present && !writers.some(w => v.phase[w] === "done" && v.slot[w] === n))) {
    failed.push("Failed operation left a directory");
  }
  if (failed.length) return failed.join(" and ");
  const step = v.phase[1];
  if (step === "start") return "Requested";
  if (step === "chosen") return "Found an available name";
  if (step === "failed") return "Operation failed";
  if (step === "done") return v.slot[1] === 1 ? "Published under original name" : "Published with suffix";
  if (step === "ready") return v.slot[1] === 1 ? "Ready to claim original name" : "Ready to claim next name";
  return "Preparing files";
}

export function step(action, from, to) {
  if (action === "Publish") {
    return from.slot[1] !== to.slot[1] ? "name taken, try the next suffix" : "claim the available name";
  }
  return ({
  Choose: "check the project name",
  Begin: "make the project directory",
  CopyManifest: "copy the source manifest",
  WriteAsset: "write the asset",
  Seal: "write the final manifest",
  Fail: "disk operation fails",
  Quiescent: "both operations have finished",
  })[action];
}
