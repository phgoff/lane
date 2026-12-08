export const title = "Install kits, derive shared tokens, and audit the project";
export const state = v => {
  const phase = v.tokens.phase;
  if (phase === "original") return v.kit.pending ? "Kit install pending" : "Shared system unchanged";
  if (phase === "staged") return "Token files staged";
  if (phase === "CSS published") return "CSS published, JSON pending";
  if (phase === "derived") return "Shared tokens published";
  if (phase === "recovery files") return "Recovery files remain";
  return "Token derivation rejected";
};
export const step = action => ({
  AgentStarts: "agent starts",
  AgentEnds: "agent ends",
  BeginKitInstall: "start kit install",
  PublishKit: "publish one kit",
  BeginDerive: "stage token derivation",
  PublishCss: "publish CSS",
  PublishJson: "publish JSON",
  FailAndRestore: "restore after failure",
  RollbackFails: "rollback leaves recovery files",
  RunAudit: "run audit",
  Wait: null,
})[action];
