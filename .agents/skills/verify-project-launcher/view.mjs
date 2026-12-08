export const title = "Create or duplicate a project";
export function state(v) {
  if (v.last === "failed") return v.screen === "form" ? "Create error" : "Duplicate error";
  if (v.screen === "launcher" && v.last === "saved") return "Copy in project list";
  return { launcher: "Project list", form: "Name the project", workspace: "New workspace" }[v.screen];
}
export function step(action) {
  return {
    OpenCreate: "choose New project", Create: "save the project", DuplicateSample: "duplicate a project",
    DuplicateDisk: "duplicate a project", DiskFails: "disk write fails", Return: "return to projects",
  }[action] ?? action;
}
