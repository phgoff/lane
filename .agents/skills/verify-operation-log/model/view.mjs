export const title = "Operation log append and recovery";

export function state(v) {
  if (Object.values(v.records).some((sequence, i) => sequence !== i + 1)) return "Duplicate operation sequence";
  if (v.seen[1] === 0) return "Reader saw an incomplete operation";
  if (Object.values(v.pending).some((sequence) => sequence !== 0)) return "Append in progress";
  if (v.torn) return "Incomplete final line";
  if (Object.keys(v.records).length) return "Committed operations";
  return "Empty log";
}

export function step(action) {
  return {
    PrepareAppend: "Acquire the writer lock",
    AppendRecord: "Commit the next operation",
    TearWrite: "Write stops before the newline",
    ReadLast: "Read committed operations",
    Recover: "Trim the incomplete line",
  }[action] ?? null;
}
