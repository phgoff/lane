import { expect, test } from "nsh/test";
import { canvasClipboard } from "../../../store/clipboard";
import {
  copyFramesToClipboard,
  deleteFrames,
  localFrameHtml,
  pasteFramesFromClipboard,
  projectBySlug,
  saveFrameHtmlCoalesced,
  seedProjectInMemory,
} from "../../../store/projects";
import { cloneStarterProject } from "../../../tests/helpers";

test("a pasted sample frame retains its entire original document", () => {
  const starter = cloneStarterProject();
  const slug = starter.slug;
  seedProjectInMemory({ ...starter, source: "sample" });
  const original = projectBySlug(slug)?.project.frames.find((frame) => frame.id === "web-page");
  if (!original) throw new Error("Missing checkout frame");
  const customDocument = "<!doctype html><html><head><title>Checkout</title></head><body><main data-origin=\"web-page\"><h1>Checkout</h1></main></body></html>";
  expect(saveFrameHtmlCoalesced(slug, original.id, customDocument)).toBe(true);
  const document = localFrameHtml(slug, original);
  expect(document).toBe(customDocument);
  expect(copyFramesToClipboard(slug, [original.id])).toBe(1);
  const [pasted] = pasteFramesFromClipboard(slug, "system");
  if (!pasted) throw new Error("Paste produced no frame");
  expect(pasted.page).toBe("system");
  try {
    expect(copyFramesToClipboard(slug, [pasted.id])).toBe(1);
    const contents = canvasClipboard();
    if (contents?.kind !== "frames") throw new Error("No frame on the clipboard");
    expect(contents.items[0].html === document).toBe(true);
  } finally {
    deleteFrames(slug, [pasted.id]);
  }
});
