import { expect, test } from "nsh/test";
import { parseUserMessagePills } from "../components/ChatDrawer";
import {
  createAttachedFile,
  mergeAttachedFiles,
  parseDroppedFileUri,
  prepareChatSubmissionWithAttachments,
} from "../components/chat-attachments";

test("createAttachedFile and mergeAttachedFiles classify and deduplicate local paths", () => {
  const img = createAttachedFile("/tmp/assets/Hero Banner.PNG");
  expect(img).toEqual({
    id: "/tmp/assets/Hero Banner.PNG",
    path: "/tmp/assets/Hero Banner.PNG",
    name: "Hero Banner.PNG",
    kind: "image",
  });

  const doc = createAttachedFile("/tmp/design-spec.md");
  expect(doc?.kind).toBe("file");
  expect(doc?.name).toBe("design-spec.md");

  if (!img) throw new Error("Expected image attachment");
  const merged = mergeAttachedFiles([img], [
    "/tmp/assets/Hero Banner.PNG",
    "/tmp/design-spec.md",
    "   ",
  ]);
  expect(merged.map((f) => f.name)).toEqual(["Hero Banner.PNG", "design-spec.md"]);
});

test("parseDroppedFileUri decodes file URIs and rejects remote URLs", () => {
  expect(parseDroppedFileUri("file:///tmp/My%20Spec.md")).toBe("/tmp/My Spec.md");
  expect(parseDroppedFileUri("file://localhost/tmp/hero.png")).toBe("/tmp/hero.png");
  expect(parseDroppedFileUri("https://example.com/hero.png")).toBe(null);
});

test("prepareChatSubmissionWithAttachments appends structured file hints and concise display text", () => {
  const files = mergeAttachedFiles([], ["/tmp/ref.png", "/tmp/copy.md"]);
  const withText = prepareChatSubmissionWithAttachments("Match this hero", "Match this hero", files);
  expect(withText.displayText).toBe("Attached ref.png, copy.md\nMatch this hero");
  expect(withText.prompt).toContain("Match this hero");
  expect(withText.prompt).toContain("- reference image: /tmp/ref.png");
  expect(withText.prompt).toContain("- file: /tmp/copy.md");

  const fileOnly = prepareChatSubmissionWithAttachments("", "", [files[0]]);
  expect(fileOnly.displayText).toBe("Attached ref.png");
  expect(fileOnly.prompt).toContain("<attached_files>");
  expect(fileOnly.prompt).toContain("- reference image: /tmp/ref.png");
});

test("parseUserMessagePills keeps skill mentions inline with message text while peeling frame/element pills", () => {
  expect(parseUserMessagePills("$learn-taste can you read this skill?", "demo")).toEqual({
    pills: [],
    text: "$learn-taste can you read this skill?",
  });
  expect(parseUserMessagePills("/skill:learn-taste can you read this skill?", "demo")).toEqual({
    pills: [],
    text: "$learn-taste can you read this skill?",
  });
  expect(parseUserMessagePills("$learn-taste @frame:ios-home refine spacing", "demo")).toEqual({
    pills: [{ kind: "frame", label: "ios-home", raw: "ios-home" }],
    text: "$learn-taste refine spacing",
  });
  expect(parseUserMessagePills("@frame:ios-home $learn-taste refine spacing", "demo")).toEqual({
    pills: [{ kind: "frame", label: "ios-home", raw: "ios-home" }],
    text: "$learn-taste refine spacing",
  });
});
