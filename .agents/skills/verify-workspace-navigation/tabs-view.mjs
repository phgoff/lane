export const title = "Open and switch project tabs";
export const state = (v) => v.active === 0 ? "Projects" : `Project ${v.active}`;
export const step = (action) => ({
  OpenFromGallery: "Open a project",
  SwitchTab: "Select an open tab",
  ShowGallery: "Return to Projects",
  SelectPage: "Select a page",
  ChangeProjectFolder: "Change project folder",
})[action];
