import { signal } from "nsh";
import type { DesignFrame } from "../types";

export interface ClipboardFrameItem {
  frame: DesignFrame;
  html: string;
  revision: string | null;
}

type CanvasClipboard =
  | { kind: "frames"; sourceSlug: string; items: ClipboardFrameItem[] }
  | { kind: "element"; html: string; sourceSlug: string };

export const canvasClipboard = signal<CanvasClipboard | null>(null);
