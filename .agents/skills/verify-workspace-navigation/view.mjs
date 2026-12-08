export const title = "Open a workspace and follow its preview links";
export const state = v => v.screen === "Preview" ? ["Preview", "Page " + v.page] : v.screen;
export const step = action => ({
  Prewarm: "prewarm the workspace", Open: "open project", Home: "return to projects",
  Select: "select frame", Play: "play", Follow: "follow link", Back: "go back", Exit: "exit preview",
})[action];
