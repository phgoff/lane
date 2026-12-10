import { cleanup, computed, Scroll, signal, Text, token, View } from "nsh";
import { Button, Input, Switch } from "nsh/base";
import { setUiInputFocused } from "../store";
import {
  importFromFigmaJson,
  importFromFigmaUrl,
  importLocalFiles,
  importPastedMarkup,
  pickImportFiles,
  previewFigmaJson,
  previewFigmaUrl,
  readClipboardText,
  savedFigmaToken,
  saveFigmaToken,
  type FigmaFrameOption,
  type FigmaPreviewResult,
  type ImportMarkupKind,
} from "../store/io";
import { basenamePath, dirnamePath, UiButton, UiIcon, UiIconButton } from "../ui";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAPTION = "text-(--type-caption-size)/(--type-caption-leading)";

export type ImportTab = "figma" | "paste" | "files";
type PasteFormatChoice = "auto" | "svg" | "figma-json" | "html" | "tokens";

const IMPORT_TAB_OPTIONS: ReadonlyArray<{ id: ImportTab; label: string }> = [
  { id: "figma", label: "Figma" },
  { id: "paste", label: "Paste SVG or JSON" },
  { id: "files", label: "Files" },
];

const PASTE_FORMAT_OPTIONS: ReadonlyArray<{ id: PasteFormatChoice; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "svg", label: "SVG" },
  { id: "figma-json", label: "Figma JSON" },
  { id: "html", label: "HTML" },
  { id: "tokens", label: "Tokens" },
];

function isImportTab(value: unknown): value is ImportTab {
  return value === "figma" || value === "paste" || value === "files";
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function initialFigmaSelection(preview: FigmaPreviewResult): string[] {
  const requested = preview.requestedNodeId?.trim();
  if (requested && preview.frames.some((frame) => frame.nodeId === requested)) {
    return [requested];
  }
  return preview.frames.map((frame) => frame.nodeId);
}

function looksLikeFigmaJson(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return false;
  return trimmed.includes('"document"') || trimmed.includes('"nodes"');
}

function shouldInspectFigmaJson(choice: PasteFormatChoice, content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return false;
  if (choice === "figma-json") return true;
  return choice === "auto" && looksLikeFigmaJson(trimmed);
}

function resolvePasteMarkupKind(choice: PasteFormatChoice, content: string): ImportMarkupKind {
  if (choice === "tokens") {
    const trimmed = content.trim();
    return trimmed.startsWith("{") || trimmed.startsWith("[") ? "tokens-json" : "tokens-css";
  }
  return choice;
}

function detectPasteBadge(
  choice: PasteFormatChoice,
  content: string,
  figmaPreview: FigmaPreviewResult | null,
): string {
  const trimmed = content.trim();
  if (!trimmed) return "";
  if (figmaPreview && figmaPreview.frames.length > 0) {
    return `${pluralize(figmaPreview.frames.length, "Figma frame", "Figma frames")} detected`;
  }
  if (choice === "svg") return "SVG";
  if (choice === "figma-json") return "Figma JSON";
  if (choice === "html") return "HTML";
  if (choice === "tokens") return trimmed.startsWith("{") ? "Token JSON" : "CSS tokens";
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("<svg") || lower.includes("<svg ")) return "SVG detected";
  if (lower.startsWith("<!doctype") || lower.startsWith("<html") || lower.startsWith("<")) {
    return "HTML detected";
  }
  if (trimmed.startsWith("{")) return "JSON detected";
  if (trimmed.includes("--") && trimmed.includes(":")) return "CSS tokens detected";
  return "Text ready";
}

function computeImportFooterHint(params: {
  tab: ImportTab;
  fetchingFigma: boolean;
  importing: boolean;
  figmaPreview: FigmaPreviewResult | null;
  figmaCheckedCount: number;
  figmaSyncTokens: boolean;
  pasteHasText: boolean;
  pasteFigmaCount: number;
  pasteBadge: string;
  fileCount: number;
}): string {
  if (params.importing) return "Importing into project…";
  if (params.tab === "figma") {
    if (params.fetchingFigma) return "Loading frames from Figma…";
    if (!params.figmaPreview) return "Paste a Figma URL and click Fetch frames";
    if (params.figmaCheckedCount === 0) return "Select at least one frame to import";
    const tokenSuffix = params.figmaSyncTokens ? " and tokens" : "";
    return `Ready to import ${pluralize(params.figmaCheckedCount, "frame", "frames")}${tokenSuffix}`;
  }
  if (params.tab === "paste") {
    if (!params.pasteHasText) return "Paste SVG, Figma JSON, HTML, or design tokens";
    if (params.pasteFigmaCount > 0) {
      return `Ready to import ${pluralize(params.pasteFigmaCount, "Figma frame", "Figma frames")}`;
    }
    const kind = params.pasteBadge.replace(/ detected$/i, "").trim();
    return kind && kind !== "Text ready" ? `Ready to import ${kind}` : "Ready to import";
  }
  if (params.fileCount === 0) return "Choose one or more local files to import";
  return `Ready to import ${pluralize(params.fileCount, "file", "files")}`;
}

function computeImportCtaLabel(params: {
  tab: ImportTab;
  importing: boolean;
  figmaCheckedCount: number;
  pasteFigmaCount: number;
  fileCount: number;
}): string {
  if (params.importing) return "Importing…";
  if (params.tab === "figma" && params.figmaCheckedCount > 0) {
    return `Import ${pluralize(params.figmaCheckedCount, "frame", "frames")}`;
  }
  if (params.tab === "paste" && params.pasteFigmaCount > 0) {
    return `Import ${pluralize(params.pasteFigmaCount, "frame", "frames")}`;
  }
  if (params.tab === "files" && params.fileCount > 0) {
    return `Import ${pluralize(params.fileCount, "file", "files")}`;
  }
  return "Import";
}

export function createWorkspaceImportDialog(
  getSlug: () => string,
  getPageId: () => string,
) {
  const open = signal(false);
  const tab = signal<ImportTab>("figma");

  const setTab = (next: ImportTab) => {
    tab.set(next);
  };

  const show = (initialTab?: ImportTab) => {
    tab.set(isImportTab(initialTab) ? initialTab : "figma");
    open.set(true);
  };

  const close = () => {
    setUiInputFocused(false);
    open.set(false);
  };

  return { open, tab, setTab, getSlug, getPageId, show, close };
}

function ImportSourceTabs(props: {
  value: ImportTab;
  onChange: (next: ImportTab) => void;
}) {
  return (
    <View class="flex-row items-center gap-0.5 rounded-lg corner-squircle bg-field p-0.5">
      <Each of={IMPORT_TAB_OPTIONS} key={(opt) => opt.id}>
        {(opt) => {
          const isSelected = () => props.value === opt().id;
          return (
            <Button
              testID={`import-tab-${opt().id}`}
              onPress={() => props.onChange(opt().id)}
              class="h-7 flex-1 items-center justify-center rounded-md corner-squircle px-2 active:scale-[0.97]"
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

function CompactPill(props: {
  testID?: string;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      class="h-6 shrink-0 items-center justify-center rounded-md corner-squircle px-2 active:scale-[0.97]"
      classList={{
        "bg-selection-row": props.active,
        "bg-field hover:bg-muted/70": !props.active,
      }}
    >
      <Text
        class={`${CAPTION} line-clamp-1 font-[${token(props.active ? "weight-emphasis" : "weight-regular")}]`}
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

function InlineErrorBanner(props: {
  message: string;
  actionLabel?: string;
  actionTestID?: string;
  onAction?: () => void;
}) {
  return (
    <View class="gap-1.5 rounded-xl corner-squircle border border-destructive/30 bg-destructive/10 px-3 py-2.5">
      <View class="flex-row items-start gap-2">
        <UiIcon name="AlertTriangle" size={13} tone="destructive" />
        <Text class={`flex-1 text-destructive ${CAPTION}`}>{props.message}</Text>
      </View>
      <If when={Boolean(props.actionLabel && props.onAction)}>
        <Button
          testID={props.actionTestID}
          onPress={() => props.onAction?.()}
          class="self-start rounded-md px-1.5 py-0.5 hover:bg-destructive/10 active:opacity-80"
        >
          <Text class={`text-accent ${CAPTION} font-[${token("weight-emphasis")}]`}>
            {props.actionLabel ?? ""}
          </Text>
        </Button>
      </If>
    </View>
  );
}

function FigmaFrameChecklist(props: {
  preview: FigmaPreviewResult;
  checkedIds: string[];
  syncTokens: boolean;
  onToggleNode: (nodeId: string) => void;
  onSelectAll: () => void;
  onClearAll: () => void;
  onChangeSyncTokens: (checked: boolean) => void;
}) {
  return (
    <View class="gap-2.5">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text class={`min-w-0 shrink text-foreground ${CTRL} font-[${token("weight-emphasis")}] line-clamp-1`}>
            {props.preview.fileName}
          </Text>
          <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
            <Text class={`text-muted-foreground ${CAPTION} tabular-nums`}>
              {`${props.checkedIds.length} of ${props.preview.frames.length}`}
            </Text>
          </View>
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <CompactPill
            label="Select all"
            active={
              props.preview.frames.length > 0 &&
              props.checkedIds.length === props.preview.frames.length
            }
            onPress={props.onSelectAll}
          />
          <CompactPill
            label="Clear"
            active={props.checkedIds.length === 0}
            onPress={props.onClearAll}
          />
        </View>
      </View>

      <View
        testID="import-figma-frame-list"
        class="overflow-hidden rounded-xl corner-squircle border border-hairline bg-card"
      >
        <If
          when={props.preview.frames.length > 0}
          else={
            <View class="items-center justify-center px-3 py-4">
              <Text class={`text-muted-foreground ${CTRL}`}>
                This Figma file has no top-level frames.
              </Text>
            </View>
          }
        >
          <Scroll class="max-h-[176px] w-full" contentClass="py-1">
            <Each of={props.preview.frames} key={(frame) => frame.nodeId}>
              {(frame) => {
                const isChecked = () => props.checkedIds.includes(frame().nodeId);
                return (
                  <Button
                    testID={`import-figma-frame-${frame().nodeId}`}
                    accessibilityLabel={`Toggle ${frame().name}`}
                    onPress={() => props.onToggleNode(frame().nodeId)}
                    class="min-h-8 w-full flex-row items-center gap-2.5 px-3 py-1.5 hover:bg-field active:opacity-85"
                  >
                    <View
                      class="size-4 shrink-0 items-center justify-center rounded-[5px]"
                      classList={{
                        "bg-accent": isChecked(),
                        "border border-input bg-background": !isChecked(),
                      }}
                    >
                      <If when={isChecked()}>
                        <UiIcon name="Check" size={10} tone="accent-foreground" strokeWidth={2.2} />
                      </If>
                    </View>
                    <View class="min-w-0 flex-1">
                      <Text
                        class={`${CTRL} line-clamp-1`}
                        classList={{
                          "text-foreground": isChecked(),
                          "text-muted-foreground": !isChecked(),
                        }}
                      >
                        {frame().name}
                      </Text>
                      <Text class={`text-muted-foreground ${CAPTION} line-clamp-1`}>
                        {frame().pageName}
                      </Text>
                    </View>
                    <Text class={`shrink-0 text-muted-foreground ${CAPTION} tabular-nums`}>
                      {`${Math.round(frame().width)}×${Math.round(frame().height)}`}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </Scroll>
        </If>
      </View>

      <If when={props.preview.warnings.length > 0}>
        <View class="flex-row items-center gap-1.5 px-0.5">
          <UiIcon name="Info" size={12} tone="icon-muted" />
          <Text class={`flex-1 text-muted-foreground ${CAPTION} line-clamp-1`}>
            {props.preview.warnings[0] ?? ""}
          </Text>
        </View>
      </If>

      <View class="flex-row items-center justify-between gap-3 rounded-xl corner-squircle border border-hairline bg-card px-3 py-2">
        <View class="min-w-0 flex-1">
          <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
            Sync color tokens
          </Text>
          <Text class={`text-muted-foreground ${CAPTION} line-clamp-1`}>
            Extract palette colors into project light and dark tokens.
          </Text>
        </View>
        <Switch
          testID="import-figma-sync-tokens"
          accessibilityLabel="Sync color tokens"
          checked={props.syncTokens}
          onChange={({ checked }) => props.onChangeSyncTokens(checked)}
          trackClass="h-[18px] w-9 rounded-full bg-slider-track p-0.5 transition-colors checked:bg-accent"
          thumbClass="h-3.5 w-5 rounded-full bg-switch-thumb shadow-xs transition-transform checked:translate-x-3"
        />
      </View>
    </View>
  );
}

function FigmaImportTab(props: {
  url: string;
  tokenValue: string;
  hasSavedToken: boolean;
  revealToken: boolean;
  rememberToken: boolean;
  fetching: boolean;
  error: string;
  preview: FigmaPreviewResult | null;
  checkedIds: string[];
  syncTokens: boolean;
  onChangeUrl: (next: string) => void;
  onChangeToken: (next: string) => void;
  onToggleReveal: () => void;
  onToggleRemember: () => void;
  onFetch: () => void;
  onSwitchToPaste: () => void;
  onToggleNode: (nodeId: string) => void;
  onSelectAll: () => void;
  onClearAll: () => void;
  onChangeSyncTokens: (checked: boolean) => void;
}) {
  return (
    <View class="gap-3">
      <View class="gap-1.5">
        <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
          Figma URL or file key
        </Text>
        <View class="flex-row items-center gap-2">
          <View class="min-w-0 flex-1">
            <Input
              testID="import-figma-url-input"
              accessibilityLabel="Figma URL or file key"
              placeholder="https://www.figma.com/design/..."
              autoCorrect={false}
              autoCapitalize="none"
              value={props.url}
              onFocus={() => setUiInputFocused(true)}
              onBlur={() => setUiInputFocused(false)}
              onChange={({ value }) => props.onChangeUrl(value)}
              onSubmit={props.onFetch}
              class={`h-8 w-full rounded-lg corner-squircle border border-hairline bg-field px-2.5 text-foreground focus:border-ring ${CTRL}`}
            />
          </View>
          <UiButton
            testID="import-figma-fetch-btn"
            label={props.fetching ? "Fetching…" : "Fetch frames"}
            size="md"
            variant="secondary"
            class="h-8 rounded-lg px-3"
            disabled={props.fetching || props.url.trim().length === 0}
            onPress={props.onFetch}
          />
        </View>
      </View>

      <View class="gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
            Personal access token
          </Text>
          <If when={props.hasSavedToken}>
            <View class="rounded-md bg-field px-1.5 py-0.5">
              <Text class={`text-muted-foreground ${CAPTION}`}>Saved in Settings</Text>
            </View>
          </If>
        </View>
        <View class="h-8 w-full min-w-0 flex-row items-center gap-1 rounded-lg corner-squircle border border-hairline bg-field pl-2.5 pr-1 focus-within:border-ring">
          <Input
            testID="import-figma-token-input"
            accessibilityLabel="Figma personal access token"
            placeholder="figd_..."
            masked={!props.revealToken}
            autoCorrect={false}
            autoCapitalize="none"
            autoComplete="off"
            value={props.tokenValue}
            onFocus={() => setUiInputFocused(true)}
            onBlur={() => setUiInputFocused(false)}
            onChange={({ value }) => props.onChangeToken(value)}
            onSubmit={props.onFetch}
            class={`min-w-0 flex-1 bg-transparent text-foreground ${CTRL}`}
          />
          <UiIconButton
            icon={props.revealToken ? "EyeOff" : "Eye"}
            size={12.5}
            class="size-6"
            accessibilityLabel={props.revealToken ? "Hide Figma token" : "Show Figma token"}
            tooltip={props.revealToken ? "Hide token" : "Show token"}
            onPress={props.onToggleReveal}
          />
        </View>
        <Button
          testID="import-figma-remember-token"
          accessibilityLabel="Remember token"
          onPress={props.onToggleRemember}
          class="self-start flex-row items-center gap-2 py-0.5 active:opacity-80"
        >
          <View
            class="size-3.5 shrink-0 items-center justify-center rounded-[4px]"
            classList={{
              "bg-accent": props.rememberToken,
              "border border-input bg-background": !props.rememberToken,
            }}
          >
            <If when={props.rememberToken}>
              <UiIcon name="Check" size={9} tone="accent-foreground" strokeWidth={2.2} />
            </If>
          </View>
          <Text class={`text-muted-foreground ${CAPTION}`}>
            Remember token in Settings
          </Text>
        </Button>
      </View>

      <If when={Boolean(props.error)}>
        <InlineErrorBanner
          message={props.error}
          actionLabel="Switch to Paste SVG or JSON without a token"
          actionTestID="import-switch-to-paste"
          onAction={props.onSwitchToPaste}
        />
      </If>

      <If when={props.preview}>
        {(preview) => (
          <FigmaFrameChecklist
            preview={preview()}
            checkedIds={props.checkedIds}
            syncTokens={props.syncTokens}
            onToggleNode={props.onToggleNode}
            onSelectAll={props.onSelectAll}
            onClearAll={props.onClearAll}
            onChangeSyncTokens={props.onChangeSyncTokens}
          />
        )}
      </If>
    </View>
  );
}

function PasteImportTab(props: {
  title: string;
  format: PasteFormatChoice;
  content: string;
  badge: string;
  figmaPreview: FigmaPreviewResult | null;
  syncTokens: boolean;
  error: string;
  onChangeTitle: (next: string) => void;
  onChangeFormat: (next: PasteFormatChoice) => void;
  onChangeContent: (next: string) => void;
  onPasteClipboard: () => void;
  onClearContent: () => void;
  onChangeSyncTokens: (checked: boolean) => void;
}) {
  return (
    <View class="gap-3">
      <Text class={`text-muted-foreground ${CAPTION}`}>
        Right-click a frame in Figma and choose Copy as SVG, or paste Figma JSON, HTML, or CSS tokens.
      </Text>

      <View class="gap-2">
        <Input
          testID="import-paste-title-input"
          accessibilityLabel="Optional frame title"
          placeholder="Optional frame title"
          value={props.title}
          onFocus={() => setUiInputFocused(true)}
          onBlur={() => setUiInputFocused(false)}
          onChange={({ value }) => props.onChangeTitle(value)}
          class={`h-8 w-full rounded-lg corner-squircle border border-hairline bg-field px-2.5 text-foreground focus:border-ring ${CTRL}`}
        />

        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1">
            <Each of={PASTE_FORMAT_OPTIONS} key={(opt) => opt.id}>
              {(opt) => (
                <CompactPill
                  testID={`import-paste-kind-${opt().id}`}
                  label={opt().label}
                  active={props.format === opt().id}
                  onPress={() => props.onChangeFormat(opt().id)}
                />
              )}
            </Each>
          </View>
          <If when={Boolean(props.badge)}>
            <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
              <Text class={`text-muted-foreground ${CAPTION} tabular-nums`}>{props.badge}</Text>
            </View>
          </If>
        </View>
      </View>

      <View class="gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
            SVG, Figma JSON, HTML, or tokens
          </Text>
          <View class="shrink-0 flex-row items-center gap-1">
            <If when={props.content.length > 0}>
              <UiButton
                label="Clear"
                size="sm"
                variant="ghost"
                onPress={props.onClearContent}
              />
            </If>
            <UiButton
              testID="import-paste-clipboard-btn"
              icon="Copy"
              label="Paste"
              size="sm"
              variant="secondary"
              onPress={props.onPasteClipboard}
            />
          </View>
        </View>
        <Input
          testID="import-paste-input"
          accessibilityLabel="Paste SVG, Figma JSON, HTML, or tokens"
          multiline
          autoCorrect={false}
          autoCapitalize="none"
          placeholder="Paste <svg>, Figma JSON, HTML, or CSS tokens"
          value={props.content}
          onFocus={() => setUiInputFocused(true)}
          onBlur={() => setUiInputFocused(false)}
          onChange={({ value }) => props.onChangeContent(value)}
          class="h-36 w-full rounded-xl corner-squircle border border-hairline bg-field px-3 py-2 text-foreground font-mono text-[11.5px]/[16px] focus:border-ring"
        />
      </View>

      <If when={props.figmaPreview}>
        {(preview) => (
          <View class="flex-row items-center justify-between gap-3 rounded-xl corner-squircle border border-hairline bg-card px-3 py-2">
            <View class="min-w-0 flex-1">
              <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}] line-clamp-1`}>
                {`${preview().fileName} · ${pluralize(preview().frames.length, "frame", "frames")}`}
              </Text>
              <Text class={`text-muted-foreground ${CAPTION} line-clamp-1`}>
                Sync extracted palette colors into project tokens.
              </Text>
            </View>
            <Switch
              accessibilityLabel="Sync color tokens from Figma JSON"
              checked={props.syncTokens}
              onChange={({ checked }) => props.onChangeSyncTokens(checked)}
              trackClass="h-[18px] w-9 rounded-full bg-slider-track p-0.5 transition-colors checked:bg-accent"
              thumbClass="h-3.5 w-5 rounded-full bg-switch-thumb shadow-xs transition-transform checked:translate-x-3"
            />
          </View>
        )}
      </If>

      <If when={Boolean(props.error)}>
        <InlineErrorBanner message={props.error} />
      </If>
    </View>
  );
}

function FilesImportTab(props: {
  files: string[];
  error: string;
  onChooseFiles: () => void;
  onRemoveFile: (path: string) => void;
  onClearFiles: () => void;
}) {
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-3 rounded-xl corner-squircle border border-hairline bg-card px-3.5 py-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
            Local design files
          </Text>
          <Text class={`text-muted-foreground ${CAPTION}`}>
            Supports .html, .svg, Figma .json, and .css token files.
          </Text>
        </View>
        <UiButton
          testID="import-choose-files-btn"
          icon="Upload"
          label="Choose files…"
          size="md"
          variant="secondary"
          class="h-8 rounded-lg px-3"
          onPress={props.onChooseFiles}
        />
      </View>

      <View class="gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <Text class={`text-foreground ${CTRL} font-[${token("weight-emphasis")}]`}>
              Queued files
            </Text>
            <View class="rounded-md bg-field px-1.5 py-0.5">
              <Text class={`text-muted-foreground ${CAPTION} tabular-nums`}>
                {String(props.files.length)}
              </Text>
            </View>
          </View>
          <If when={props.files.length > 0}>
            <UiButton label="Clear" size="sm" variant="ghost" onPress={props.onClearFiles} />
          </If>
        </View>

        <View
          testID="import-files-list"
          class="overflow-hidden rounded-xl corner-squircle border border-hairline bg-card"
        >
          <If
            when={props.files.length > 0}
            else={
              <View class="items-center justify-center px-3 py-6">
                <Text class={`text-muted-foreground ${CTRL}`}>
                  No files selected.
                </Text>
              </View>
            }
          >
            <Scroll class="max-h-[180px] w-full" contentClass="py-1">
              <Each of={props.files} key={(filePath) => filePath}>
                {(filePath) => (
                  <View class="min-h-8 flex-row items-center gap-2.5 px-3 py-1.5">
                    <UiIcon name="FileText" size={13} tone="icon" />
                    <View class="min-w-0 flex-1">
                      <Text class={`text-foreground ${CTRL} line-clamp-1`}>
                        {basenamePath(filePath())}
                      </Text>
                      <Text class={`text-muted-foreground ${CAPTION} line-clamp-1`}>
                        {dirnamePath(filePath())}
                      </Text>
                    </View>
                    <UiIconButton
                      icon="X"
                      size={11}
                      class="size-6"
                      accessibilityLabel={`Remove ${basenamePath(filePath())}`}
                      onPress={() => props.onRemoveFile(filePath())}
                    />
                  </View>
                )}
              </Each>
            </Scroll>
          </If>
        </View>
      </View>

      <If when={Boolean(props.error)}>
        <InlineErrorBanner message={props.error} />
      </If>
    </View>
  );
}

export function WorkspaceImportDialog(props: {
  slug?: string;
  pageId?: string;
  dialog: ReturnType<typeof createWorkspaceImportDialog>;
}) {
  let mounted = true;
  let fetchSeq = 0;
  cleanup(() => {
    mounted = false;
  });

  const existingSavedToken = () => savedFigmaToken().trim();

  // Figma tab state
  const figmaUrl = signal("");
  const figmaToken = signal(existingSavedToken());
  const revealToken = signal(false);
  const rememberToken = signal(true);
  const fetchingFigma = signal(false);
  const figmaError = signal("");
  const figmaPreview = signal<FigmaPreviewResult | null>(null);
  const figmaCheckedIds = signal<string[]>([]);
  const figmaSyncTokens = signal(true);

  // Paste tab state
  const pasteTitle = signal("");
  const pasteFormat = signal<PasteFormatChoice>("auto");
  const pasteContent = signal("");
  const pasteSyncTokens = signal(true);
  const pasteError = signal("");

  // Files tab state
  const queuedFiles = signal<string[]>([]);
  const filesError = signal("");

  // Shared submit state
  const importing = signal(false);

  const activeSlug = () => props.slug ?? props.dialog.getSlug();
  const activePage = () => props.pageId ?? props.dialog.getPageId();

  const pasteFigmaPreview = computed<FigmaPreviewResult | null>(() => {
    const content = pasteContent();
    if (!shouldInspectFigmaJson(pasteFormat(), content)) return null;
    const outcome = previewFigmaJson(content);
    return outcome.ok && outcome.data.frames.length > 0 ? outcome.data : null;
  });

  const pasteBadge = computed(() =>
    detectPasteBadge(pasteFormat(), pasteContent(), pasteFigmaPreview()),
  );

  const canImport = computed(() => {
    if (importing() || fetchingFigma()) return false;
    const tab = props.dialog.tab();
    if (tab === "figma") {
      return figmaPreview() !== null && figmaCheckedIds().length > 0;
    }
    if (tab === "paste") {
      return pasteContent().trim().length > 0;
    }
    return queuedFiles().length > 0;
  });

  const persistTokenIfNeeded = () => {
    const tokenText = figmaToken().trim();
    if (rememberToken() && tokenText.length > 0 && tokenText !== existingSavedToken()) {
      saveFigmaToken(tokenText, true);
    }
  };

  const handleFetchFigma = async () => {
    if (fetchingFigma()) return;
    const url = figmaUrl().trim();
    if (!url) {
      figmaError.set("Enter a Figma file URL or file key.");
      return;
    }
    const seq = ++fetchSeq;
    fetchingFigma.set(true);
    figmaError.set("");
    persistTokenIfNeeded();
    const tokenArg = figmaToken().trim() || existingSavedToken() || null;
    const outcome = await previewFigmaUrl(url, tokenArg);
    if (!mounted || seq !== fetchSeq) return;
    fetchingFigma.set(false);
    if (!outcome.ok) {
      figmaPreview.set(null);
      figmaCheckedIds.set([]);
      figmaError.set(outcome.error);
      return;
    }
    figmaPreview.set(outcome.data);
    figmaCheckedIds.set(initialFigmaSelection(outcome.data));
  };

  const toggleFigmaNode = (nodeId: string) => {
    const preview = figmaPreview();
    if (!preview) return;
    const current = new Set(figmaCheckedIds());
    if (current.has(nodeId)) current.delete(nodeId);
    else current.add(nodeId);
    figmaCheckedIds.set(
      preview.frames
        .filter((frame: FigmaFrameOption) => current.has(frame.nodeId))
        .map((frame: FigmaFrameOption) => frame.nodeId),
    );
  };

  const handlePasteClipboard = async () => {
    const text = await readClipboardText();
    if (!mounted) return;
    if (!text.trim()) {
      pasteError.set("Clipboard is empty.");
      return;
    }
    pasteError.set("");
    pasteContent.set(text);
  };

  const handleChooseFiles = async () => {
    const picked = await pickImportFiles();
    if (!mounted || picked.length === 0) return;
    filesError.set("");
    const merged = Array.from(new Set([...queuedFiles(), ...picked]));
    queuedFiles.set(merged);
  };

  const handleImportFigma = async (): Promise<boolean> => {
    const preview = figmaPreview();
    const ids = figmaCheckedIds();
    if (!preview || ids.length === 0) return false;
    persistTokenIfNeeded();
    const tokenArg = figmaToken().trim() || existingSavedToken() || null;
    const outcome = await importFromFigmaUrl(
      activeSlug(),
      activePage(),
      figmaUrl().trim(),
      tokenArg,
      ids,
      figmaSyncTokens(),
    );
    if (!mounted) return false;
    if (!outcome.ok) {
      figmaError.set(outcome.error);
      return false;
    }
    return true;
  };

  const handleImportPaste = (): boolean => {
    const content = pasteContent();
    if (!content.trim()) return false;
    const figmaJson = pasteFigmaPreview();
    if (figmaJson && figmaJson.frames.length > 0) {
      const outcome = importFromFigmaJson(
        activeSlug(),
        activePage(),
        content,
        figmaJson.frames.map((frame) => frame.nodeId),
        pasteSyncTokens(),
      );
      if (!outcome.ok) {
        pasteError.set(outcome.error);
        return false;
      }
      return true;
    }
    const kind = resolvePasteMarkupKind(pasteFormat(), content);
    const outcome = importPastedMarkup(activeSlug(), activePage(), pasteTitle(), kind, content);
    if (!outcome.ok) {
      pasteError.set(outcome.error);
      return false;
    }
    return true;
  };

  const handleImportFiles = (): boolean => {
    const files = queuedFiles();
    if (files.length === 0) return false;
    const outcome = importLocalFiles(activeSlug(), activePage(), files);
    if (!outcome.ok) {
      filesError.set(outcome.error);
      return false;
    }
    return true;
  };

  const handleImport = async () => {
    if (importing() || !canImport()) return;
    importing.set(true);
    let ok = false;
    try {
      const tab = props.dialog.tab();
      if (tab === "figma") ok = await handleImportFigma();
      else if (tab === "paste") ok = handleImportPaste();
      else ok = handleImportFiles();
    } finally {
      if (mounted) importing.set(false);
    }
    if (mounted && ok) props.dialog.close();
  };

  return (
    <View
      testID="import-dialog"
      class="absolute inset-0 items-center justify-center bg-background/60 p-6"
    >
      <View class="w-[520px] max-w-full overflow-hidden rounded-2xl corner-squircle border border-floating-border bg-popover shadow-lg">
        <View class="flex-row items-start justify-between gap-3 border-b border-hairline px-4 py-3.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text
              class={`text-foreground text-(--type-heading-size)/(--type-heading-leading) font-[${token("weight-emphasis")}]`}
            >
              Import
            </Text>
            <Text class={`text-muted-foreground ${CAPTION}`}>
              Import Figma frames, SVGs, HTML screens, or design tokens.
            </Text>
          </View>
          <UiIconButton
            icon="X"
            size={13}
            accessibilityLabel="Close import dialog"
            onPress={() => props.dialog.close()}
            class="size-6"
          />
        </View>

        <View class="gap-3.5 p-4">
          <ImportSourceTabs value={props.dialog.tab()} onChange={props.dialog.setTab} />

          <If when={props.dialog.tab() === "figma"}>
            <FigmaImportTab
              url={figmaUrl()}
              tokenValue={figmaToken()}
              hasSavedToken={existingSavedToken().length > 0}
              revealToken={revealToken()}
              rememberToken={rememberToken()}
              fetching={fetchingFigma()}
              error={figmaError()}
              preview={figmaPreview()}
              checkedIds={figmaCheckedIds()}
              syncTokens={figmaSyncTokens()}
              onChangeUrl={(next) => {
                figmaUrl.set(next);
                if (figmaError()) figmaError.set("");
                if (!next.trim()) {
                  figmaPreview.set(null);
                  figmaCheckedIds.set([]);
                }
              }}
              onChangeToken={(next) => {
                figmaToken.set(next);
                if (figmaError()) figmaError.set("");
              }}
              onToggleReveal={() => revealToken.update((v) => !v)}
              onToggleRemember={() => rememberToken.update((v) => !v)}
              onFetch={() => {
                void handleFetchFigma();
              }}
              onSwitchToPaste={() => props.dialog.setTab("paste")}
              onToggleNode={toggleFigmaNode}
              onSelectAll={() => {
                const preview = figmaPreview();
                if (preview) figmaCheckedIds.set(preview.frames.map((frame) => frame.nodeId));
              }}
              onClearAll={() => figmaCheckedIds.set([])}
              onChangeSyncTokens={(checked) => figmaSyncTokens.set(checked)}
            />
          </If>

          <If when={props.dialog.tab() === "paste"}>
            <PasteImportTab
              title={pasteTitle()}
              format={pasteFormat()}
              content={pasteContent()}
              badge={pasteBadge()}
              figmaPreview={pasteFigmaPreview()}
              syncTokens={pasteSyncTokens()}
              error={pasteError()}
              onChangeTitle={(next) => pasteTitle.set(next)}
              onChangeFormat={(next) => {
                pasteFormat.set(next);
                if (pasteError()) pasteError.set("");
              }}
              onChangeContent={(next) => {
                pasteContent.set(next);
                if (pasteError()) pasteError.set("");
              }}
              onPasteClipboard={() => {
                void handlePasteClipboard();
              }}
              onClearContent={() => {
                pasteContent.set("");
                pasteError.set("");
              }}
              onChangeSyncTokens={(checked) => pasteSyncTokens.set(checked)}
            />
          </If>

          <If when={props.dialog.tab() === "files"}>
            <FilesImportTab
              files={queuedFiles()}
              error={filesError()}
              onChooseFiles={() => {
                void handleChooseFiles();
              }}
              onRemoveFile={(target) => {
                queuedFiles.update((list) => list.filter((item) => item !== target));
              }}
              onClearFiles={() => {
                queuedFiles.set([]);
                filesError.set("");
              }}
            />
          </If>
        </View>

        <View class="flex-row items-center justify-between gap-2 border-t border-hairline bg-sidebar px-4 py-3">
          <Text class={`min-w-0 flex-1 text-muted-foreground ${CAPTION} line-clamp-1 tabular-nums`}>
            {computeImportFooterHint({
              tab: props.dialog.tab(),
              fetchingFigma: fetchingFigma(),
              importing: importing(),
              figmaPreview: figmaPreview(),
              figmaCheckedCount: figmaCheckedIds().length,
              figmaSyncTokens: figmaSyncTokens(),
              pasteHasText: pasteContent().trim().length > 0,
              pasteFigmaCount: pasteFigmaPreview()?.frames.length ?? 0,
              pasteBadge: pasteBadge(),
              fileCount: queuedFiles().length,
            })}
          </Text>
          <View class="shrink-0 flex-row items-center gap-2">
            <UiButton label="Cancel" size="sm" variant="ghost" onPress={props.dialog.close} />
            <UiButton
              testID="confirm-import-btn"
              label={computeImportCtaLabel({
                tab: props.dialog.tab(),
                importing: importing(),
                figmaCheckedCount: figmaCheckedIds().length,
                pasteFigmaCount: pasteFigmaPreview()?.frames.length ?? 0,
                fileCount: queuedFiles().length,
              })}
              size="sm"
              variant="primary"
              disabled={!canImport()}
              onPress={() => {
                void handleImport();
              }}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
