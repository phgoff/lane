import { computed, List, Scroll, signal, Text, token, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  activeFrameId,
  currentThemePreviewMode,
  exportFramesToHtml,
  exportFrameToPng,
  pickExportSavePath,
  projectBySlug,
  selectedFrameIds,
  setUiInputFocused,
  showToast,
} from "../store";
import {
  buildFrameCodeExport,
  buildTokensCodeExport,
  copyExportedCode,
  exportBatchFrames,
  saveExportedCode,
  type ExportFormat,
  type ExportPreviewOutcome,
  type TokenExportFormat,
} from "../store/io";
import { openExportedInBrowser, pickLocalDirectory } from "../store/workspace-extras";
import type { DesignFrame } from "../types";
import { basenamePath, dirnamePath, UiButton, UiIcon, UiIconButton, type IconName, SQUIRCLE } from "../ui";
import { RepoSyncBar } from "./RepoSyncBar";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAPTION = "text-(--type-caption-size)/(--type-caption-leading)";
const EAGER_EXPORT_FRAME_LIMIT = 24;
const PREVIEW_CHAR_LIMIT = 6000;

const EXPORT_FORMAT_OPTIONS: ReadonlyArray<{ id: ExportFormat; label: string }> = [
  { id: "html", label: "HTML" },
  { id: "figma-svg", label: "Figma" },
  { id: "react-tailwind", label: "React" },
  { id: "swiftui", label: "SwiftUI" },
  { id: "tokens", label: "Tokens" },
  { id: "png", label: "PNG" },
];

const TOKEN_FORMAT_OPTIONS: ReadonlyArray<{ id: TokenExportFormat; label: string }> = [
  { id: "css", label: "CSS" },
  { id: "tailwind", label: "Tailwind" },
  { id: "dtcg", label: "DTCG" },
  { id: "swiftui", label: "SwiftUI" },
  { id: "figma-variables", label: "Figma JSON" },
];

function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === "string" && EXPORT_FORMAT_OPTIONS.some((opt) => opt.id === value);
}

function isCodeFormat(format: ExportFormat): boolean {
  return format === "figma-svg" || format === "react-tailwind" || format === "swiftui";
}

function tokenFilename(slug: string, tokenFormat: TokenExportFormat): string {
  switch (tokenFormat) {
    case "css":
      return `${slug}-tokens.css`;
    case "tailwind":
      return `${slug}-theme.css`;
    case "dtcg":
      return `${slug}-tokens.json`;
    case "swiftui":
      return `${slug}-Tokens.swift`;
    case "figma-variables":
      return `${slug}-figma-variables.json`;
  }
}

function defaultExportDestination(
  slug: string,
  format: ExportFormat,
  tokenFormat: TokenExportFormat,
  frameIds: readonly string[],
): string {
  if (format === "tokens") {
    return `~/Downloads/${tokenFilename(slug, tokenFormat)}`;
  }
  if (format === "html") {
    const suffix = frameIds.length === 1 ? `-${frameIds[0]}` : "-prototype";
    return `~/Downloads/${slug}${suffix}.html`;
  }
  const singleId = frameIds.length === 1 ? frameIds[0] : null;
  if (!singleId) {
    return `~/Downloads/${slug}-${format}`;
  }
  switch (format) {
    case "figma-svg":
      return `~/Downloads/${slug}-${singleId}.svg`;
    case "react-tailwind":
      return `~/Downloads/${slug}-${singleId}.tsx`;
    case "swiftui":
      return `~/Downloads/${slug}-${singleId}.swift`;
    case "png":
      return `~/Downloads/${slug}-${singleId}.png`;
  }
}

function formatSubtitle(format: ExportFormat): string {
  switch (format) {
    case "html":
      return "Self-contained offline HTML with inlined CSS and assets.";
    case "figma-svg":
      return "Editable vector SVG ready to paste into Figma.";
    case "react-tailwind":
      return "React component with Tailwind CSS.";
    case "swiftui":
      return "Native SwiftUI view code for selected frames.";
    case "tokens":
      return "Export project light and dark design tokens.";
    case "png":
      return "High-resolution PNG snapshot of selected frames.";
  }
}

function tokenFormatHint(tokenFormat: TokenExportFormat): string {
  switch (tokenFormat) {
    case "css":
      return "Light and dark CSS custom properties";
    case "tailwind":
      return "Tailwind v4 @theme token block";
    case "dtcg":
      return "W3C Design Tokens JSON format";
    case "swiftui":
      return "SwiftUI Color extension tokens";
    case "figma-variables":
      return "Figma Variables import JSON";
  }
}

function computeFooterHint(
  format: ExportFormat,
  tokenFormat: TokenExportFormat,
  count: number,
): string {
  if (format === "tokens") return tokenFormatHint(tokenFormat);
  if (count === 0) return "Select at least one frame to export";
  switch (format) {
    case "html":
      return count === 1
        ? "Single standalone HTML file"
        : `Interactive ${count}-screen HTML prototype`;
    case "figma-svg":
      return count === 1
        ? "Editable Figma vector SVG"
        : `Batch export ${count} frames as Figma SVGs`;
    case "react-tailwind":
      return count === 1
        ? "Single React and Tailwind component"
        : `Batch export ${count} frames as .tsx`;
    case "swiftui":
      return count === 1
        ? "Single SwiftUI View file"
        : `Batch export ${count} frames as .swift`;
    case "png":
      return count === 1
        ? "Single PNG image snapshot"
        : `Batch export ${count} frames as PNG`;
  }
}

function primaryCtaLabel(format: ExportFormat, count: number): string {
  switch (format) {
    case "html":
      return "Export HTML";
    case "figma-svg":
      return count > 1 ? "Export SVGs" : "Save SVG";
    case "react-tailwind":
      return count > 1 ? "Export TSX" : "Save TSX";
    case "swiftui":
      return count > 1 ? "Export Swift" : "Save Swift";
    case "tokens":
      return "Save tokens";
    case "png":
      return "Export PNG";
  }
}

function copyButtonLabel(format: ExportFormat): string {
  switch (format) {
    case "figma-svg":
      return "Copy for Figma";
    case "react-tailwind":
      return "Copy TSX";
    case "swiftui":
      return "Copy Swift";
    case "tokens":
    case "html":
    case "png":
      return "Copy";
  }
}

function copySuccessMessage(format: ExportFormat): string {
  switch (format) {
    case "figma-svg":
      return "Copied Figma SVG. Paste in Figma.";
    case "react-tailwind":
      return "Copied React and Tailwind code";
    case "swiftui":
      return "Copied SwiftUI code";
    case "tokens":
      return "Copied design tokens";
    case "html":
    case "png":
      return "Copied to clipboard";
  }
}

function formatExportLabel(format: ExportFormat): string {
  switch (format) {
    case "figma-svg":
      return "Figma SVG";
    case "react-tailwind":
      return "React component";
    case "swiftui":
      return "SwiftUI view";
    case "tokens":
      return "design tokens";
    case "html":
      return "HTML";
    case "png":
      return "PNG";
  }
}

function formatByteSize(length: number): string {
  if (length < 1024) return `${length} B`;
  const kb = length / 1024;
  return kb < 100 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
}

function formatCodePreviewMeta(code: string): string {
  const lineCount = code.length === 0 ? 0 : code.split("\n").length;
  const lineWord = lineCount === 1 ? "line" : "lines";
  return `${lineCount} ${lineWord} · ${formatByteSize(code.length)}`;
}

function truncateCodePreview(code: string): string {
  if (code.length <= PREVIEW_CHAR_LIMIT) return code;
  const clipped = code.slice(0, PREVIEW_CHAR_LIMIT);
  return `${clipped}\n... Preview truncated. Copy and Save include all ${formatByteSize(code.length)}.`;
}

function visibleProjectFrames(slug: string): DesignFrame[] {
  return projectBySlug(slug)?.project.frames.filter((f) => !f.hidden) ?? [];
}

function resolveCanvasSelection(frames: readonly DesignFrame[]): string[] {
  const selected = new Set(selectedFrameIds());
  if (selected.size > 0) {
    const matched = frames.filter((f) => selected.has(f.id)).map((f) => f.id);
    if (matched.length > 0) return matched;
  }
  const active = activeFrameId();
  if (active && frames.some((f) => f.id === active)) return [active];
  return [];
}

function deviceIconName(device: DesignFrame["device"]): IconName {
  if (device === "ios") return "Smartphone";
  if (device === "desktop") return "Monitor";
  return "Globe";
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

function exportTokensToFile(
  slug: string,
  tokenFormat: TokenExportFormat,
  dest: string,
  preview: ExportPreviewOutcome | null,
): boolean {
  const built = preview?.ok ? preview : buildTokensCodeExport(slug, tokenFormat);
  if (!built.ok) {
    showToast(`Token export failed: ${built.error}`, "error");
    return false;
  }
  return saveExportedCode(dest, built.data.code, "design tokens").ok;
}

function exportCodeFrames(params: {
  slug: string;
  format: ExportFormat;
  theme: "light" | "dark";
  ids: string[];
  dest: string;
  preview: ExportPreviewOutcome | null;
}): boolean {
  if (params.ids.length === 0) return false;
  const firstId = params.ids[0];
  if (params.ids.length === 1 && firstId) {
    const built = params.preview?.ok
      ? params.preview
      : buildFrameCodeExport(params.slug, firstId, params.format, params.theme);
    if (!built.ok) {
      showToast(`Export failed: ${built.error}`, "error");
      return false;
    }
    return saveExportedCode(params.dest, built.data.code, formatExportLabel(params.format)).ok;
  }
  return exportBatchFrames(params.slug, params.ids, params.format, params.theme, params.dest).ok;
}

async function exportPngSelection(
  slug: string,
  ids: string[],
  theme: "light" | "dark",
  dest: string,
): Promise<boolean> {
  if (ids.length === 0) return false;
  const firstId = ids[0];
  if (ids.length === 1 && firstId) {
    return (await exportFrameToPng(slug, firstId, dest)).ok;
  }
  return exportBatchFrames(slug, ids, "png", theme, dest).ok;
}

async function executeExportSubmit(params: {
  slug: string;
  format: ExportFormat;
  tokenFormat: TokenExportFormat;
  theme: "light" | "dark";
  ids: string[];
  start: string | null;
  dest: string;
  preview: ExportPreviewOutcome | null;
}): Promise<boolean> {
  switch (params.format) {
    case "html": {
      if (!params.start || params.ids.length === 0) return false;
      exportFramesToHtml(params.slug, params.ids, params.start, params.dest);
      return true;
    }
    case "tokens":
      return exportTokensToFile(params.slug, params.tokenFormat, params.dest, params.preview);
    case "figma-svg":
    case "react-tailwind":
    case "swiftui":
      return exportCodeFrames(params);
    case "png":
      return await exportPngSelection(params.slug, params.ids, params.theme, params.dest);
  }
}

export function createWorkspaceExportDialog(getSlug: () => string) {
  const open = signal(false);
  const format = signal<ExportFormat>("html");
  const tokenFormat = signal<TokenExportFormat>("css");
  const themeMode = signal<"light" | "dark">("light");
  const checkedIds = signal<string[]>([]);
  const destination = signal("");
  const customDestination = signal(false);

  const syncAutoDestination = (
    nextFormat: ExportFormat,
    nextTokenFormat: TokenExportFormat,
    nextIds: readonly string[],
  ) => {
    if (!customDestination()) {
      destination.set(defaultExportDestination(getSlug(), nextFormat, nextTokenFormat, nextIds));
    }
  };

  const setCheckedIds = (ids: string[]) => {
    checkedIds.set(ids);
    syncAutoDestination(format(), tokenFormat(), ids);
  };

  const setFormat = (next: ExportFormat) => {
    format.set(next);
    syncAutoDestination(next, tokenFormat(), checkedIds());
  };

  const setTokenFormat = (next: TokenExportFormat) => {
    tokenFormat.set(next);
    syncAutoDestination(format(), next, checkedIds());
  };

  const setThemeMode = (next: "light" | "dark") => {
    themeMode.set(next);
  };

  const show = (initialFormat?: ExportFormat) => {
    const slug = getSlug();
    const resolvedFormat: ExportFormat = isExportFormat(initialFormat) ? initialFormat : "html";
    const frames = visibleProjectFrames(slug);
    const canvasSel = resolveCanvasSelection(frames);
    const initialIds = canvasSel.length > 0 ? canvasSel : frames.map((f) => f.id);
    customDestination.set(false);
    format.set(resolvedFormat);
    themeMode.set(currentThemePreviewMode());
    checkedIds.set(initialIds);
    destination.set(defaultExportDestination(slug, resolvedFormat, tokenFormat(), initialIds));
    open.set(true);
  };

  const setDestination = (next: string) => {
    customDestination.set(true);
    destination.set(next);
  };

  const close = () => {
    setUiInputFocused(false);
    open.set(false);
  };

  return {
    open,
    format,
    setFormat,
    tokenFormat,
    setTokenFormat,
    themeMode,
    setThemeMode,
    checkedIds,
    setCheckedIds,
    destination,
    setDestination,
    show,
    close,
  };
}

function ScopePillButton(props: {
  testID: string;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      class={`h-6 shrink-0 items-center justify-center rounded-md ${SQUIRCLE} px-2 active:scale-[0.97]`}
      classList={{
        "bg-selection-row": props.active,
        "bg-transparent hover:bg-field": !props.active,
      }}
    >
      <Text
        class={`${CAPTION} tabular-nums font-[${token(props.active ? "weight-emphasis" : "weight-regular")}]`}
        classList={{
          "text-foreground": props.active,
          "text-muted-foreground": !props.active,
        }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

function ExportFormatTabs(props: {
  value: ExportFormat;
  onChange: (next: ExportFormat) => void;
}) {
  return (
    <View class={`flex-row items-center gap-0.5 rounded-lg ${SQUIRCLE} bg-field p-0.5`}>
      <Each of={EXPORT_FORMAT_OPTIONS} key={(opt) => opt.id}>
        {(opt) => {
          const isSelected = () => props.value === opt().id;
          return (
            <Button
              testID={`export-format-${opt().id}`}
              onPress={() => props.onChange(opt().id)}
              class={`h-7 flex-1 items-center justify-center rounded-md ${SQUIRCLE} px-1.5 active:scale-[0.97]`}
              classList={{
                "bg-selection-row": isSelected(),
                "bg-transparent hover:bg-muted/60": !isSelected(),
              }}
            >
              <Text
                class={`${CTRL} line-clamp-1 font-[${token(isSelected() ? "weight-emphasis" : "weight-regular")}]`}
                classList={{
                  "text-foreground": isSelected(),
                  "text-muted-foreground": !isSelected(),
                }}
              >
                {opt().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

function TokenFormatBar(props: {
  value: TokenExportFormat;
  onChange: (next: TokenExportFormat) => void;
}) {
  return (
    <View class="gap-1.5">
      <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Token format</Text>
      <View class="flex-row items-center gap-1">
        <Each of={TOKEN_FORMAT_OPTIONS} key={(opt) => opt.id}>
          {(opt) => {
            const isSelected = () => props.value === opt().id;
            return (
              <Button
                testID={`export-token-format-${opt().id}`}
                onPress={() => props.onChange(opt().id)}
                class={`h-6 shrink-0 items-center justify-center rounded-md ${SQUIRCLE} px-2.5 active:scale-[0.97]`}
                classList={{
                  "bg-selection-row": isSelected(),
                  "bg-field hover:bg-muted/70": !isSelected(),
                }}
              >
                <Text
                  class={`${CAPTION} line-clamp-1 font-[${token(isSelected() ? "weight-emphasis" : "weight-regular")}]`}
                  classList={{
                    "text-foreground": isSelected(),
                    "text-muted-foreground": !isSelected(),
                  }}
                >
                  {opt().label}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function ExportFrameRow(props: {
  frame: () => DesignFrame;
  isChecked: () => boolean;
  isStart: () => boolean;
  onToggleFrame: (frameId: string) => void;
}) {
  return (
    <Button
      testID={`export-frame-${props.frame().id}`}
      accessibilityLabel={`Toggle ${props.frame().title}`}
      onPress={() => props.onToggleFrame(props.frame().id)}
      class="min-h-8 w-full flex-row items-center gap-2.5 px-3 py-1.5 hover:bg-field active:opacity-85"
    >
      <View
        class="size-4 shrink-0 items-center justify-center rounded-[5px]"
        classList={{
          "bg-accent": props.isChecked(),
          "border border-input bg-background": !props.isChecked(),
        }}
      >
        <If when={props.isChecked()}>
          <UiIcon name="Check" size={10} tone="accent-foreground" strokeWidth={2.2} />
        </If>
      </View>
      <UiIcon
        name={deviceIconName(props.frame().device)}
        size={13}
        tone={props.isChecked() ? "icon" : "icon-muted"}
      />
      <Text
        class={`min-w-0 flex-1 ${CTRL} line-clamp-1`}
        classList={{
          "text-foreground": props.isChecked(),
          "text-muted-foreground": !props.isChecked(),
        }}
      >
        {props.frame().title}
      </Text>
      <If when={props.isStart()}>
        <View class="shrink-0 rounded bg-accent/12 px-1.5 py-0.5">
          <Text class={`text-accent text-[10px]/[12px] font-[${token("weight-emphasis")}]`}>
            Start
          </Text>
        </View>
      </If>
      <Text class={`shrink-0 text-muted-foreground ${CAPTION} tabular-nums`}>
        {`${props.frame().width}×${props.frame().height}`}
      </Text>
    </Button>
  );
}

function ExportFrameList(props: {
  frames: DesignFrame[];
  checkedIds: string[];
  canvasSelection: string[];
  allIds: string[];
  startFrameId: string | null;
  showStartBadge: boolean;
  compact: boolean;
  onSelectIds: (ids: string[]) => void;
  onToggleFrame: (frameId: string) => void;
}) {
  const checkedSet = computed(() => new Set(props.checkedIds));
  const matchesCanvasSelection = () =>
    props.canvasSelection.length > 0 && sameIdSet(props.checkedIds, props.canvasSelection);
  const matchesAll = () =>
    props.allIds.length > 0 && props.checkedIds.length === props.allIds.length;

  return (
    <View class="gap-2">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Frames</Text>
          <View class="rounded-md bg-field px-1.5 py-0.5">
            <Text class={`text-muted-foreground ${CAPTION} tabular-nums`}>
              {`${props.checkedIds.length} of ${props.frames.length}`}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center gap-1">
          <If when={props.canvasSelection.length > 0 && props.canvasSelection.length < props.frames.length}>
            <ScopePillButton
              testID="export-scope-selected"
              label={`Selected (${props.canvasSelection.length})`}
              active={matchesCanvasSelection()}
              onPress={() => props.onSelectIds(props.canvasSelection)}
            />
          </If>
          <ScopePillButton
            testID="export-scope-all"
            label={`All (${props.frames.length})`}
            active={matchesAll()}
            onPress={() => props.onSelectIds(props.allIds)}
          />
        </View>
      </View>

      <View
        testID="export-frame-list"
        class={`overflow-hidden rounded-xl ${SQUIRCLE} border border-hairline bg-card`}
      >
        <If
          when={props.frames.length > 0}
          else={
            <View class="items-center justify-center px-3 py-5">
              <Text class={`text-muted-foreground ${CTRL}`}>No visible frames to export.</Text>
            </View>
          }
        >
          <If
            when={props.frames.length > EAGER_EXPORT_FRAME_LIMIT}
            else={
              <Scroll
                class={props.compact ? "max-h-[144px] w-full" : "max-h-[212px] w-full"}
                contentClass="py-1"
              >
                <Each of={props.frames} key={(frame) => frame.id}>
                  {(frame) => (
                    <ExportFrameRow
                      frame={frame}
                      isChecked={() => checkedSet().has(frame().id)}
                      isStart={() =>
                        props.showStartBadge &&
                        props.checkedIds.length > 1 &&
                        props.startFrameId === frame().id
                      }
                      onToggleFrame={props.onToggleFrame}
                    />
                  )}
                </Each>
              </Scroll>
            }
          >
            <List
              class={props.compact ? "h-[144px] w-full" : "h-[212px] w-full"}
              each={props.frames}
              keyExtractor={(frame) => frame.id}
              estimatedItemSize={34}
              contentClass="py-1"
            >
              {(frame) => (
                <ExportFrameRow
                  frame={frame}
                  isChecked={() => checkedSet().has(frame().id)}
                  isStart={() =>
                    props.showStartBadge &&
                    props.checkedIds.length > 1 &&
                    props.startFrameId === frame().id
                  }
                  onToggleFrame={props.onToggleFrame}
                />
              )}
            </List>
          </If>
        </If>
      </View>
    </View>
  );
}

function ExportCodePreview(props: {
  format: ExportFormat;
  theme: "light" | "dark";
  showThemeToggle: boolean;
  preview: ExportPreviewOutcome;
  onChangeTheme: (next: "light" | "dark") => void;
}) {
  const filename = () => (props.preview.ok ? props.preview.data.filename : "");
  const metaText = () => (props.preview.ok ? formatCodePreviewMeta(props.preview.data.code) : "");
  const previewText = () => (props.preview.ok ? truncateCodePreview(props.preview.data.code) : "");
  const warnings = () => (props.preview.ok ? props.preview.data.warnings : []);
  const errorText = () => (props.preview.ok ? "" : props.preview.error);

  return (
    <View testID="export-code-preview" class="gap-1.5">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>Preview</Text>
          <If when={Boolean(filename())}>
            <Text class={`min-w-0 shrink text-muted-foreground font-mono text-[11px]/[15px] line-clamp-1`}>
              {filename()}
            </Text>
          </If>
          <If when={Boolean(metaText())}>
            <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
              <Text class={`text-muted-foreground ${CAPTION} tabular-nums`}>{metaText()}</Text>
            </View>
          </If>
        </View>
        <If when={props.showThemeToggle}>
          <View class={`shrink-0 flex-row items-center gap-0.5 rounded-md ${SQUIRCLE} bg-field p-0.5`}>
            <ScopePillButton
              testID="export-theme-light"
              label="Light"
              active={props.theme === "light"}
              onPress={() => props.onChangeTheme("light")}
            />
            <ScopePillButton
              testID="export-theme-dark"
              label="Dark"
              active={props.theme === "dark"}
              onPress={() => props.onChangeTheme("dark")}
            />
          </View>
        </If>
      </View>

      <View class={`overflow-hidden rounded-xl ${SQUIRCLE} border border-hairline bg-card`}>
        <If
          when={props.preview.ok}
          else={
            <View class="flex-row items-start gap-2 px-3 py-3">
              <UiIcon name="AlertTriangle" size={13} tone="destructive" />
              <Text class={`flex-1 text-destructive ${CAPTION}`}>{errorText()}</Text>
            </View>
          }
        >
          <Scroll class="max-h-[168px] w-full" contentClass="px-3 py-2.5">
            <Text class="font-mono text-[11px]/[16px] text-foreground/90">{previewText()}</Text>
          </Scroll>
        </If>
      </View>

      <If when={warnings().length > 0}>
        <View class="flex-row items-center gap-1.5 px-0.5">
          <UiIcon name="Info" size={12} tone="icon-muted" />
          <Text class={`flex-1 text-muted-foreground ${CAPTION} line-clamp-1`}>
            {warnings()[0] ?? ""}
          </Text>
        </View>
      </If>
    </View>
  );
}

function ExportDestinationRow(props: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onChoose: () => void;
}) {
  return (
    <View class="gap-1.5">
      <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
        {props.label}
      </Text>
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1">
          <Input
            testID="export-html-path-input"
            accessibilityLabel="Export destination path"
            value={props.value}
            onFocus={() => setUiInputFocused(true)}
            onBlur={() => setUiInputFocused(false)}
            onChange={({ value }) => props.onChange(value)}
            onSubmit={props.onSubmit}
            class={`h-8 w-full rounded-lg ${SQUIRCLE} border border-hairline bg-field px-2.5 text-foreground focus:border-ring ${CTRL}`}
          />
        </View>
        <UiButton
          label="Choose…"
          size="md"
          variant="secondary"
          class="h-8 rounded-lg px-3"
          accessibilityLabel="Choose export folder"
          onPress={props.onChoose}
        />
      </View>
    </View>
  );
}

export function WorkspaceExportDialog(props: {
  slug: string;
  dialog: ReturnType<typeof createWorkspaceExportDialog>;
}) {
  const frames = computed(() => visibleProjectFrames(props.slug));
  const canvasSelection = computed(() => resolveCanvasSelection(frames()));
  const orderedCheckedIds = computed(() => {
    const picked = new Set(props.dialog.checkedIds());
    return frames()
      .filter((f) => picked.has(f.id))
      .map((f) => f.id);
  });
  const startFrameId = computed(() => {
    const ids = orderedCheckedIds();
    const active = activeFrameId();
    if (active && ids.includes(active)) return active;
    return ids[0] ?? null;
  });
  const allIds = computed(() => frames().map((f) => f.id));

  const showPreview = computed(() => {
    const fmt = props.dialog.format();
    if (fmt === "tokens") return true;
    return isCodeFormat(fmt) && orderedCheckedIds().length === 1;
  });

  const codePreview = computed<ExportPreviewOutcome | null>(() => {
    if (!props.dialog.open() || !showPreview()) return null;
    const fmt = props.dialog.format();
    if (fmt === "tokens") {
      return buildTokensCodeExport(props.slug, props.dialog.tokenFormat());
    }
    const frameId = orderedCheckedIds()[0];
    if (!frameId) return null;
    return buildFrameCodeExport(props.slug, frameId, fmt, props.dialog.themeMode());
  });

  const previewCodeText = () => {
    const res = codePreview();
    return res?.ok ? res.data.code : "";
  };

  const isBatchFolder = () => {
    const fmt = props.dialog.format();
    return fmt !== "html" && fmt !== "tokens" && orderedCheckedIds().length > 1;
  };

  const canSubmit = () => {
    const dest = props.dialog.destination().trim();
    if (dest.length === 0) return false;
    return props.dialog.format() === "tokens" || orderedCheckedIds().length > 0;
  };

  const toggleFrame = (frameId: string) => {
    const current = new Set(orderedCheckedIds());
    if (current.has(frameId)) current.delete(frameId);
    else current.add(frameId);
    const ordered = frames()
      .filter((f) => current.has(f.id))
      .map((f) => f.id);
    props.dialog.setCheckedIds(ordered);
  };

  const handleCopy = () => {
    const code = previewCodeText();
    if (!code) return;
    void copyExportedCode(code, copySuccessMessage(props.dialog.format()));
  };

  const submit = () => {
    const dest = props.dialog.destination().trim();
    if (!dest) return;
    void executeExportSubmit({
      slug: props.slug,
      format: props.dialog.format(),
      tokenFormat: props.dialog.tokenFormat(),
      theme: props.dialog.themeMode(),
      ids: orderedCheckedIds(),
      start: startFrameId(),
      dest,
      preview: codePreview(),
    }).then((ok) => {
      if (ok) props.dialog.close();
    });
  };

  const submitHtmlAndOpen = () => {
    const dest = props.dialog.destination().trim();
    const ids = orderedCheckedIds();
    const start = startFrameId();
    if (!dest || !start || ids.length === 0) return;
    const res = exportFramesToHtml(props.slug, ids, start, dest);
    if (res.ok) {
      openExportedInBrowser(res.path);
      props.dialog.close();
    }
  };

  const showRepoSync = () => {
    const fmt = props.dialog.format();
    return fmt === "html" || fmt === "react-tailwind" || fmt === "swiftui" || fmt === "tokens";
  };

  const chooseFolder = () => {
    const cur = props.dialog.destination().trim();
    const trailingSep = /[\\/]$/.test(cur);
    if (isBatchFolder()) {
      const startDir = cur || undefined;
      void pickLocalDirectory("Choose export folder", startDir ?? "").then((picked) => {
        if (picked) props.dialog.setDestination(picked);
      });
      return;
    }
    const fallbackName = basenamePath(
      defaultExportDestination(
        props.slug,
        props.dialog.format(),
        props.dialog.tokenFormat(),
        orderedCheckedIds(),
      ),
    );
    const defaultName = trailingSep ? fallbackName : basenamePath(cur) || fallbackName;
    const defaultDir = trailingSep ? cur : dirnamePath(cur) || undefined;
    void pickExportSavePath(defaultName, defaultDir).then((picked) => {
      if (picked) props.dialog.setDestination(picked);
    });
  };

  return (
    <View
      testID="export-html-dialog"
      class="absolute inset-0 items-center justify-center bg-background/60 p-6"
    >
      <View class={`w-[520px] max-w-full overflow-hidden rounded-2xl ${SQUIRCLE} border border-floating-border bg-popover shadow-lg`}>
        <View class="flex-row items-start justify-between gap-3 border-b border-hairline px-4 py-3.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text
              class={`text-foreground text-(--type-heading-size)/(--type-heading-leading) font-[${token("weight-emphasis")}]`}
            >
              Export
            </Text>
            <Text class={`text-muted-foreground ${CAPTION}`}>
              {formatSubtitle(props.dialog.format())}
            </Text>
          </View>
          <UiIconButton
            icon="X"
            size={13}
            accessibilityLabel="Close export dialog"
            onPress={() => props.dialog.close()}
            class="size-6"
          />
        </View>

        <View class="gap-3.5 p-4">
          <ExportFormatTabs
            value={props.dialog.format()}
            onChange={props.dialog.setFormat}
          />

          <If when={props.dialog.format() === "tokens"}>
            <TokenFormatBar
              value={props.dialog.tokenFormat()}
              onChange={props.dialog.setTokenFormat}
            />
          </If>

          <If when={props.dialog.format() !== "tokens"}>
            <ExportFrameList
              frames={frames()}
              checkedIds={orderedCheckedIds()}
              canvasSelection={canvasSelection()}
              allIds={allIds()}
              startFrameId={startFrameId()}
              showStartBadge={props.dialog.format() === "html"}
              compact={showPreview()}
              onSelectIds={props.dialog.setCheckedIds}
              onToggleFrame={toggleFrame}
            />
          </If>

          <If when={codePreview()}>
            {(preview) => (
              <ExportCodePreview
                format={props.dialog.format()}
                theme={props.dialog.themeMode()}
                showThemeToggle={props.dialog.format() !== "tokens"}
                preview={preview()}
                onChangeTheme={props.dialog.setThemeMode}
              />
            )}
          </If>

          <ExportDestinationRow
            label={isBatchFolder() ? "Save folder" : "Save to"}
            value={props.dialog.destination()}
            onChange={props.dialog.setDestination}
            onSubmit={submit}
            onChoose={chooseFolder}
          />

          <If when={showRepoSync()}>
            <RepoSyncBar
              slug={props.slug}
              linkedRepo={projectBySlug(props.slug)?.project.linkedRepo}
              frameIds={orderedCheckedIds()}
              format={props.dialog.format() === "tokens" ? "auto" : props.dialog.format()}
              theme={props.dialog.themeMode()}
              onSynced={props.dialog.close}
            />
          </If>
        </View>

        <View class="flex-row items-center justify-between gap-2 border-t border-hairline bg-sidebar px-4 py-3">
          <Text class={`min-w-0 flex-1 text-muted-foreground ${CAPTION} line-clamp-1 tabular-nums`}>
            {computeFooterHint(
              props.dialog.format(),
              props.dialog.tokenFormat(),
              orderedCheckedIds().length,
            )}
          </Text>
          <View class="shrink-0 flex-row items-center gap-2">
            <UiButton label="Cancel" size="sm" variant="ghost" onPress={props.dialog.close} />
            <If when={props.dialog.format() === "html" && canSubmit()}>
              <UiButton
                testID="export-open-browser"
                icon="Globe"
                label="Open in browser"
                size="sm"
                variant="secondary"
                onPress={submitHtmlAndOpen}
              />
            </If>
            <If when={Boolean(previewCodeText())}>
              <UiButton
                testID="export-copy-code"
                icon="Copy"
                label={copyButtonLabel(props.dialog.format())}
                size="sm"
                variant="secondary"
                onPress={handleCopy}
              />
            </If>
            <UiButton
              testID="confirm-export-html"
              label={primaryCtaLabel(props.dialog.format(), orderedCheckedIds().length)}
              size="sm"
              variant="primary"
              disabled={!canSubmit()}
              onPress={submit}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
