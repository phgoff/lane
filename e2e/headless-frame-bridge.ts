import { host, setTheme } from "nsh";
import theme from "../theme.json";
import { canvasSelectionRevision, handleWebViewBridgeMessage } from "../store";

setTheme(theme);
void import("../App");

host.on("frame-message", (data) => {
  if (typeof data === "string") handleWebViewBridgeMessage("starter-ios-app", data, "ios-home");
});

let capturedRevision: number | undefined;
host.on("capture-canvas-selection", () => { capturedRevision = canvasSelectionRevision(); });
host.on("canvas-message", (data) => {
  if (typeof data !== "string") return;
  const message: unknown = JSON.parse(data);
  if (typeof message !== "object" || message === null) return;
  handleWebViewBridgeMessage("starter-ios-app", JSON.stringify({ ...message, selectionRevision: capturedRevision }), "ios-home", {
    kind: "canvas",
    deleteElement: () => {},
    didSaveEdit: () => {},
  });
});
