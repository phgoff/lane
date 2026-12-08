export const title = "Race promotion and project history";

export function state(v) {
  if (v.html !== v.asset) return "Original HTML restored with winner assets";
  if (v.history !== "none" && v.log < 3) return "Newer operation lost during promotion";
  if (v.history !== "none" && v.run === "one-finished") return "Winner promoted while sibling is running";
  if (v.run === "discarded") {
    return v.html === "candidate" ? "Race discarded, winner in project" : "Race discarded, original project";
  }
  if (v.history === "undo") return "Winner in project";
  if (v.history === "redo") return "Original project restored";
  if (v.run === "running") return "Candidate work in progress";
  if (v.run === "one-finished") return "One candidate still working";
  if (v.run === "completed") return "Candidates finished";
  return "Candidates prepared";
}

export function step(action) {
  return {
    StartCandidates: "Run the models",
    FirstCandidateFinishes: "First candidate finishes",
    FinishCandidates: "All candidates finish",
    SaveDuringRace: "Save an edit in the project",
    Promote: "Promote a candidate",
    Undo: "Undo promotion",
    Redo: "Redo promotion",
    Discard: "Discard the race",
  }[action] ?? null;
}
