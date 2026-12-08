export interface ChatAttachedFile {
  id: string;
  path: string;
  name: string;
  kind: "image" | "file";
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|avif|svg|gif|heic|heif)$/i;

export function isImageAttachmentPath(path: string): boolean {
  return IMAGE_FILE_EXT_RE.test(path.trim());
}

export function basenameFromPath(path: string): string {
  const clean = path.trim().replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || clean || "file";
}

export function createAttachedFile(rawPath: string): ChatAttachedFile | null {
  const path = rawPath.trim();
  if (!path) return null;
  return {
    id: path,
    path,
    name: basenameFromPath(path),
    kind: isImageAttachmentPath(path) ? "image" : "file",
  };
}

export function mergeAttachedFiles(
  existing: readonly ChatAttachedFile[],
  incomingPaths: readonly string[],
): ChatAttachedFile[] {
  const seen = new Set(existing.map((f) => f.path));
  const next = [...existing];
  for (const raw of incomingPaths) {
    const item = createAttachedFile(raw);
    if (!item || seen.has(item.path)) continue;
    seen.add(item.path);
    next.push(item);
  }
  return next;
}

export function parseDroppedFileUri(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost")) return null;
    const path = decodeURIComponent(url.pathname).trim();
    if (!path) return null;
    return /^\/[a-zA-Z]:\//.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}

export function prepareChatSubmissionWithAttachments(
  prompt: string,
  displayText: string,
  files: readonly ChatAttachedFile[],
): { prompt: string; displayText: string } {
  if (files.length === 0) return { prompt, displayText };

  const names = files.map((f) => f.name).join(", ");
  const nextDisplay = displayText.trim()
    ? `Attached ${names}\n${displayText.trim()}`
    : `Attached ${names}`;

  const lines = files.map((f) =>
    f.kind === "image"
      ? `- reference image: ${f.path}`
      : `- file: ${f.path}`,
  );
  const block = `<attached_files>\nRead and use these user-attached local files:\n${lines.join("\n")}\n</attached_files>`;
  const basePrompt = prompt.trim() || "Inspect the attached files and help based on them.";

  return {
    prompt: `${basePrompt}\n\n${block}`,
    displayText: nextDisplay,
  };
}
