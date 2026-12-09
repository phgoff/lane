import { glassStyle } from "../ui/glass";
import { cleanup, Clipboard, effect, type JSX, keymap, Scroll, signal, Text, token, View, windowSize } from "nsh";
import { Button, Dialog, Input, type SelectItem, Switch } from "nsh/base";
import type { AcpHarnessInfo } from "../bridge/acp";
import {
  nativeConfigFilePaths,
  nativeGetSettings,
  nativeResolveAssetRoot,
  nativeResolveCacheRoot,
  nativeSaveSettings,
  type CustomAcpHarness,
  type LaneSettings,
  type McpServerConfig,
} from "../bridge/core";
import { nativeMcpTestServer } from "../bridge/mcp";
import { openProjectsHome } from "../nav";
import {
  activeSettingsTab,
  agentHarnesses,
  applyAgentSettings,
  armInstallOnQuit,
  cancelUpdateDownload,
  checkForAppUpdates,
  closeSettingsDialog,
  currentAppVersionInfo,
  currentDesignRoot,
  currentFrameServerOrigin,
  downloadAppUpdate,
  formatUpdateBytes,
  hydrateCatalogCache,
  INSPECTOR_SHORTCUTS,
  isUpdaterSupported,
  modelsForHarness,
  normalizeUpdateChannel,
  REASONING_EFFORTS,
  refreshAgentHarnesses,
  restartFrameServer,
  restartToApplyUpdate,
  setAutoCheckUpdates,
  setSaveStatus,
  setSettingsTab,
  setUpdateChannel,
  showToast,
  skipUpdateVersion,
  updateProgressPercent,
  updateState,
  type UpdateChannel,
  type UpdateState,
} from "../store";
import { formatShortcut, HarnessIcon, toolTooltip, UiButton, UiIcon, UiIconButton, UiInput, UiSegmented, UiSelect } from "../ui";
import { ThinkingOrb } from "../ui/ThinkingOrb";
import { HARNESS_ICON_OPTIONS } from "../ui/Icons";

const AGENT_ROW_ICON_SIZE = 18;
const SETTINGS_CARD = "rounded-xl corner-squircle border border-hairline bg-card px-3.5";

const TABS = [
  { id: "general", label: "General", icon: "Sliders" },
  { id: "agents", label: "Agents & ACP", icon: "Terminal" },
  { id: "mcp", label: "MCP Servers", icon: "Globe" },
  { id: "ai-assets", label: "AI Assets", icon: "Sparkles" },
  { id: "storage", label: "Storage & Paths", icon: "Archive" },
  { id: "shortcuts", label: "Shortcuts", icon: "Command" },
  { id: "updates", label: "Updates", icon: "Download" },
] as const;

const DEFAULT_SETTINGS: LaneSettings = {
  projectsRoot: "",
  assetsRoot: "",
  cacheRoot: "",
  defaultHarness: "opencode",
  defaultModel: "",
  defaultReasoningEffort: "default",
  lastChatHarness: "",
  lastChatModel: "",
  lastChatReasoningEffort: "",
  lastModelsByHarness: {},
  followUpMode: "steer",
  autoApprove: true,
  autoCompact: true,
  favoriteModels: [],
  disabledHarnesses: [],
  customHarnesses: [],
  mcpServers: [],
  aiAssetProvider: "none",
  xaiApiKey: "",
  xaiModel: "",
  falApiKey: "",
  falModel: "",
  geminiApiKey: "",
  geminiModel: "",
  autoCheckUpdates: true,
  updateChannel: "stable",
  skippedUpdateVersion: "",
  figmaToken: "",
};

const AI_ASSET_PROVIDERS: SelectItem[] = [
  { value: "none", title: "Prompt only" },
  { value: "xai", title: "xAI Grok Imagine" },
  { value: "fal", title: "fal.ai" },
  { value: "gemini", title: "Gemini" },
];

function buildShortcutGroups() {
  return [
    { title: "Canvas", rows: [
      { label: "Select, pan, comment, or preview", keys: formatShortcut("v / h / c / p") },
      { label: "Fit canvas to frames", keys: formatShortcut("shift+1") },
      { label: "Zoom in, out, or reset", keys: formatShortcut("mod++ / mod+- / mod+0") },
      { label: "Nudge selection by 1 or 10 px", keys: formatShortcut("Arrows / shift+Arrows") },
      { label: "Copy, cut, or paste the selection", keys: formatShortcut("mod+c / mod+x / mod+v") },
      { label: "Duplicate selection", keys: formatShortcut("mod+d") },
      { label: "Delete selection", keys: formatShortcut("backspace") },
      { label: "Undo or redo", keys: formatShortcut("mod+z / mod+shift+z") },
      { label: "Exit tool or clear selection", keys: formatShortcut("esc") },
    ] },
    { title: "App", rows: [
      { label: "Command palette", keys: formatShortcut("mod+k") },
      { label: "Settings", keys: formatShortcut("mod+,") },
      ...INSPECTOR_SHORTCUTS.map(({ label, shortcut }) => ({
        label: `Open ${label} tab`,
        keys: formatShortcut(shortcut),
      })),
      { label: "Toggle agent chat", keys: formatShortcut("mod+\\ / mod+j") },
      { label: "Toggle Race Board", keys: formatShortcut("mod+r") },
      { label: "Toggle inspector", keys: formatShortcut("mod+shift+i") },
      { label: "Queue a message during a turn", keys: formatShortcut("mod+enter") },
      { label: "Switch light or dark appearance", keys: formatShortcut("mod+shift+d") },
      { label: "Reload projects", keys: formatShortcut("mod+shift+r") },
    ] },
  ];
}

interface CommandEditor {
  command: string;
  argsText: string;
  envText: string;
}

interface HarnessEditor extends CommandEditor {
  id: string;
  label: string;
  enabled: boolean;
  injectMcp: boolean;
  defaultModel: string;
  icon: string;
  modelPrefix: string;
}

interface ServerEditor extends CommandEditor {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpServerConfig["transport"];
  url: string;
  headersText: string;
}

function formatHeadersText(headers?: Record<string, string> | null): string {
  return Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`).join("\n");
}

function parseHeadersText(text: string): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const sep = line.indexOf(":");
    const name = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    if (sep <= 0 || !name || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n\0]/.test(value)) {
      throw new Error("Enter one HTTP header per line in Header-Name: value form.");
    }
    entries.push([name, value]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function commandEditor(
  command?: string | null,
  args?: string[] | null,
  env?: Record<string, string> | null,
): CommandEditor {
  return {
    command: command ?? "",
    argsText: args?.length ? JSON.stringify(args) : "",
    envText: Object.entries(env ?? {}).map(([key, value]) => key + "=" + value).join("\n"),
  };
}

function commandConfig(editor: CommandEditor) {
  if (!editor.command.trim()) throw new Error("Enter a command.");
  let args: unknown;
  try {
    args = editor.argsText.trim() ? JSON.parse(editor.argsText) : [];
  } catch {
    throw new Error('Enter arguments as a JSON array, for example ["acp", "--flag"].');
  }
  const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  if (!isStringArray(args)) throw new Error("Each argument must be a string.");
  const entries: [string, string][] = [];
  for (const line of editor.envText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();
    if (separator <= 0 || !key || key.includes("\0")) {
      throw new Error("Enter one environment variable per line in KEY=VALUE form.");
    }
    entries.push([key, line.slice(separator + 1)]);
  }
  return { command: editor.command.trim(), args, env: Object.fromEntries(entries) };
}

function updateEntry<T extends { id: string }>(entries: T[], entry: T): T[] {
  if (!entries.some((item) => item.id === entry.id)) return [...entries, entry];
  return entries.map((item) => item.id === entry.id ? entry : item);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function SettingsField(props: {
  label: string;
  detail?: string;
  class?: string;
  children: JSX.Element;
}) {
  return (
    <View class={"gap-1.5 " + (props.class ?? "")}>
      <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">{props.label}</Text>
      {props.children}
      <If when={props.detail}>
        <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">{props.detail}</Text>
      </If>
    </View>
  );
}

interface SettingsSelectProps {
  label: string;
  value: string;
  items: SelectItem[];
  onChange: (value: string) => void;
}

function SettingsSelect(props: SettingsSelectProps & { alignEnd?: boolean }) {
  const open = signal(false);
  return (
    <UiSelect
      accessibilityLabel={props.label}
      items={props.items}
      value={props.value}
      onOpenChange={(event) => open.set(event.open)}
      onChange={(event) => {
        if (event.value !== null) props.onChange(event.value);
      }}
      popupClass="gap-0.5 rounded-lg border p-1 shadow-md"
      popupStyle={props.alignEnd ? { width: 272 } : undefined}
      itemClass="rounded px-2 py-1.5 text-foreground focus:bg-muted selected:bg-selection-row"
      trigger={
        <Button
          class="h-8 w-full flex-row border border-transparent px-0 focus-visible:border-ring rounded-md corner-squircle"
          style={{ width: "100%" }}
          classList={{ "justify-end": !!props.alignEnd, "justify-start": !props.alignEnd }}
        >
          <View
            class="flex-row items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted"
            classList={{
              "-mr-2 border-transparent": !!props.alignEnd,
              "border-hairline bg-field": !props.alignEnd,
            }}
          >
            <Text class="min-w-0 shrink text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1" classList={{ "text-right": !!props.alignEnd }}>
              {props.items.find((item) => item.value === props.value)?.title ?? props.value}
            </Text>
            <View class="w-4 shrink-0 items-end">
              <View class="items-center justify-center transition-transform duration-150" classList={{ "rotate-180": open() }}>
                <UiIcon name="ChevronDown" size={13} tone="icon" />
              </View>
            </View>
          </View>
        </Button>
      }
    />
  );
}

function SettingsChoiceRow(props: SettingsSelectProps & { detail?: string; inline: boolean; divider?: boolean }) {
  return (
    <View
      class="gap-2"
      classList={{
        "flex-row items-center": props.inline,
        "border-t border-hairline": Boolean(props.divider),
        "py-2.5": Boolean(props.detail) || !props.inline,
        "min-h-10 py-1.5": !props.detail && props.inline,
      }}
    >
      <View class="min-w-0 gap-0.5" classList={{ "flex-1": props.inline }}>
        <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">{props.label}</Text>
        <If when={props.detail}>
          <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">{props.detail}</Text>
        </If>
      </View>
      <View
        class="shrink-0"
        style={{ width: props.inline ? 256 : undefined }}
      >
        <SettingsSelect {...props} alignEnd={props.inline} />
      </View>
    </View>
  );
}

function SettingsInputRow(props: {
  label: string;
  inline: boolean;
  divider?: boolean;
  children: JSX.Element;
}) {
  return (
    <View
      class="gap-2"
      classList={{
        "flex-row items-center min-h-10 py-1.5": props.inline,
        "py-2.5": !props.inline,
        "border-t border-hairline": Boolean(props.divider),
      }}
    >
      <Text
        class="text-foreground text-(--type-body-size)/(--type-body-leading)"
        classList={{ "w-[96px] shrink-0": props.inline }}
      >
        {props.label}
      </Text>
      <View class="min-w-0" classList={{ "flex-1": props.inline }}>
        {props.children}
      </View>
    </View>
  );
}

function SettingsToggle(props: {
  testID?: string;
  label: string;
  value: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      testID={props.testID}
      accessibilityLabel={props.label}
      checked={props.value}
      onChange={(event) => props.onChange(event.checked)}
      trackClass="h-[18px] w-9 rounded-full bg-slider-track p-0.5 transition-colors checked:bg-accent"
      thumbClass="h-3.5 w-5 rounded-full bg-switch-thumb shadow-xs transition-transform checked:translate-x-3"
    />
  );
}

function formatAgentCommand(raw: string): string {
  return raw.trim().replace(/^\/(?:Users|home)\/[^/]+(\/|$)/, "~$1");
}

function BuiltInAgentRow(props: {
  harness: AcpHarnessInfo;
  index: number;
  enabled: boolean;
  hovered: boolean;
  copied: boolean;
  onHoverChange: (hovered: boolean) => void;
  onCopy: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const missing = () => !props.harness.available;
  const displayCommand = () =>
    missing() && props.harness.installHint ? props.harness.installHint : props.harness.command;
  const copyTooltip = () => {
    if (props.copied) return "Copied";
    return missing() && props.harness.installHint ? "Copy install command" : "Copy command";
  };
  const showCopy = () => props.hovered || props.copied || (missing() && Boolean(props.harness.installHint));

  return (
    <View
      class="h-10 flex-row items-center gap-2.5"
      classList={{ "border-t border-hairline": props.index > 0 }}
      onMouseEnter={() => props.onHoverChange(true)}
      onMouseLeave={() => props.onHoverChange(false)}
    >
      <View class="shrink-0" classList={{ "opacity-50": missing() }}>
        <HarnessIcon harness={props.harness.id} size={AGENT_ROW_ICON_SIZE} />
      </View>
      <Text
        class="w-[132px] shrink-0 text-(--type-body-size)/(--type-body-leading) line-clamp-1"
        classList={{ "text-foreground": !missing(), "text-muted-foreground": missing() }}
      >
        {props.harness.label}
      </Text>
      <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
        <Text class="min-w-0 shrink font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">
          {formatAgentCommand(displayCommand())}
        </Text>
        <If when={showCopy()}>
          <Button
            accessibilityLabel={`Copy ${props.harness.label} install command`}
            tooltip={toolTooltip(copyTooltip())}
            onPress={props.onCopy}
            class="size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted active:scale-[0.96] transition-transform duration-150"
          >
            <UiIcon name={props.copied ? "Check" : "Copy"} size={12} tone={props.copied ? "live" : "icon-muted"} />
          </Button>
        </If>
      </View>
      <If when={missing()}>
        <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
            {props.harness.baseCliAvailable ? "Adapter missing" : "Missing"}
          </Text>
        </View>
      </If>
      <SettingsToggle
        testID={`settings-agent-toggle-${props.harness.id}`}
        label={`Enable ${props.harness.label}`}
        value={props.enabled}
        onChange={props.onToggle}
      />
    </View>
  );
}

function CustomAgentRow(props: {
  harness: CustomAcpHarness;
  index: number;
  editDisabled: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <View
      testID={`settings-custom-agent-${props.harness.id}`}
      class="h-10 flex-row items-center gap-2.5"
      classList={{ "border-t border-hairline": props.index > 0 }}
    >
      <View class="shrink-0">
        <HarnessIcon harness={props.harness.icon ?? props.harness.id} size={AGENT_ROW_ICON_SIZE} />
      </View>
      <Text class="w-[132px] shrink-0 text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1">
        {props.harness.label}
      </Text>
      <Text class="flex-1 min-w-0 font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">
        {formatAgentCommand(props.harness.command)}
      </Text>
      <View class="shrink-0 flex-row items-center gap-0.5">
        <Button
          accessibilityLabel={`Edit ${props.harness.label}`}
          tooltip={toolTooltip("Edit")}
          disabled={props.editDisabled}
          onPress={props.onEdit}
          class="size-6 items-center justify-center rounded-md hover:bg-field active:scale-[0.96] disabled:opacity-40 transition-transform duration-150"
        >
          <UiIcon name="Pencil" size={12.5} tone="icon-muted" />
        </Button>
        <Button
          accessibilityLabel={`Delete ${props.harness.label}`}
          tooltip={toolTooltip("Delete")}
          onPress={props.onDelete}
          class="size-6 items-center justify-center rounded-md hover:bg-destructive/10 active:scale-[0.96] transition-transform duration-150"
        >
          <UiIcon name="Trash2" size={12.5} tone="icon-muted" />
        </Button>
      </View>
      <View class="h-3.5 w-px bg-hairline shrink-0" />
      <SettingsToggle
        testID={`settings-agent-toggle-${props.harness.id}`}
        label={`Enable ${props.harness.label}`}
        value={props.harness.enabled !== false}
        onChange={props.onToggle}
      />
    </View>
  );
}

function McpServerRow(props: {
  server: McpServerConfig;
  index: number;
  testing: boolean;
  anyTesting: boolean;
  editDisabled: boolean;
  result?: { ok: boolean; text: string };
  onToggle: (enabled: boolean) => void;
  onTest: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const endpoint = () =>
    props.server.transport === "stdio"
      ? formatAgentCommand(props.server.command ?? "")
      : (props.server.url ?? "");

  return (
    <View classList={{ "border-t border-hairline": props.index > 0 }}>
      <View class="h-10 flex-row items-center gap-2.5">
        <Text class="w-[132px] shrink-0 text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1">
          {props.server.name}
        </Text>
        <Text class="flex-1 min-w-0 font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">
          {endpoint()}
        </Text>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <Button
            accessibilityLabel={props.testing ? `Testing ${props.server.name}` : `Test ${props.server.name}`}
            tooltip={toolTooltip(props.testing ? "Testing…" : "Test")}
            disabled={props.anyTesting}
            onPress={props.onTest}
            class="size-6 items-center justify-center rounded-md hover:bg-field active:scale-[0.96] disabled:opacity-40 transition-transform duration-150"
          >
            <If when={props.testing} else={<UiIcon name="Play" size={12} tone="icon-muted" />}>
              <ThinkingOrb active state="working" size={13} />
            </If>
          </Button>
          <Button
            accessibilityLabel={`Edit ${props.server.name}`}
            tooltip={toolTooltip("Edit")}
            disabled={props.editDisabled}
            onPress={props.onEdit}
            class="size-6 items-center justify-center rounded-md hover:bg-field active:scale-[0.96] disabled:opacity-40 transition-transform duration-150"
          >
            <UiIcon name="Pencil" size={12.5} tone="icon-muted" />
          </Button>
          <Button
            accessibilityLabel={`Delete ${props.server.name}`}
            tooltip={toolTooltip("Delete")}
            onPress={props.onDelete}
            class="size-6 items-center justify-center rounded-md hover:bg-destructive/10 active:scale-[0.96] transition-transform duration-150"
          >
            <UiIcon name="Trash2" size={12.5} tone="icon-muted" />
          </Button>
        </View>
        <View class="h-3.5 w-px bg-hairline shrink-0" />
        <SettingsToggle
          label={"Enable " + props.server.name}
          value={props.server.enabled}
          onChange={props.onToggle}
        />
      </View>
      <If when={props.result}>
        {(res) => (
          <Text
            class={`pb-2.5 -mt-0.5 ${res().ok ? "text-muted-foreground" : "text-destructive"} text-(--type-control-size)/(--type-control-leading)`}
          >
            {res().text}
          </Text>
        )}
      </If>
    </View>
  );
}

function AiProviderCard(props: {
  title: string;
  removeLabel: string;
  keyLabel: string;
  keyPlaceholder: string;
  keyValue: string;
  revealed: boolean;
  onToggleReveal: () => void;
  onKeyChange: (value: string) => void;
  modelLabel: string;
  modelPlaceholder: string;
  modelValue: string;
  onModelChange: (value: string) => void;
  onRemove: () => void;
}) {
  const needsKey = () => !props.keyValue.trim();

  return (
    <View class={SETTINGS_CARD}>
      <View class="h-10 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}] line-clamp-1`}>
            {props.title}
          </Text>
          <If when={needsKey()}>
            <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">Key needed</Text>
            </View>
          </If>
        </View>
        <Button
          accessibilityLabel={props.removeLabel}
          tooltip={toolTooltip("Remove")}
          onPress={props.onRemove}
          class="size-6 items-center justify-center rounded-md hover:bg-destructive/10 active:scale-[0.96] transition-transform duration-150"
        >
          <UiIcon name="Trash2" size={12.5} tone="icon-muted" />
        </Button>
      </View>
      <View class="flex-row gap-3 border-t border-hairline py-3">
        <SettingsField label="API key" class="flex-1 min-w-0">
          <SecretInput
            accessibilityLabel={props.keyLabel}
            placeholder={props.keyPlaceholder}
            value={props.keyValue}
            revealed={props.revealed}
            onToggleReveal={props.onToggleReveal}
            onChange={props.onKeyChange}
          />
        </SettingsField>
        <SettingsField label="Model" class="flex-1 min-w-0">
          <UiInput
            accessibilityLabel={props.modelLabel}
            placeholder={props.modelPlaceholder}
            value={props.modelValue}
            onChange={props.onModelChange}
          />
        </SettingsField>
      </View>
    </View>
  );
}

function SecretInput(props: {
  value: string;
  placeholder?: string;
  accessibilityLabel: string;
  revealed: boolean;
  onToggleReveal: () => void;
  onChange: (value: string) => void;
}) {
  return (
    <View
      class="h-7 w-full min-w-0 flex-row items-center gap-1 bg-field pl-2.5 pr-1 border border-hairline focus-within:border-ring rounded-md corner-squircle"
    >
      <Input
        value={props.value}
        masked={!props.revealed}
        autoCorrect={false}
        autoCapitalize="none"
        autoComplete="off"
        onChange={({ value }) => props.onChange(value)}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel}
        class="flex-1 min-w-0 bg-transparent text-foreground text-(--type-body-size)/(--type-body-leading)"
      />
      <UiIconButton
        icon={props.revealed ? "EyeOff" : "Eye"}
        size={12.5}
        class="size-5"
        accessibilityLabel={props.revealed ? `Hide ${props.accessibilityLabel}` : `Show ${props.accessibilityLabel}`}
        tooltip={props.revealed ? "Hide key" : "Show key"}
        onPress={props.onToggleReveal}
      />
    </View>
  );
}

function AddProviderButton(props: {
  provider: string;
  testID: string;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={`Add ${props.provider}`}
      onPress={props.onPress}
      class="h-6 shrink-0 flex-row items-center gap-1.5 border border-border bg-card pl-1.5 pr-2 hover:bg-field active:scale-[0.96] rounded-md corner-squircle"
    >
      <UiIcon name="Plus" size={11} tone="icon" />
      <View class="flex-row items-center gap-[3px]">
        <Text class="text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1">Add</Text>
        <Text class="text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1">{props.provider}</Text>
      </View>
    </Button>
  );
}

function CommandFields(props: {
  value: CommandEditor;
  onChange: (patch: Partial<CommandEditor>) => void;
}) {
  return (
    <>
      <SettingsField label="Command">
        <UiInput
          accessibilityLabel="Command"
          placeholder="Command name or full path"
          value={props.value.command}
          onChange={(command) => props.onChange({ command })}
        />
      </SettingsField>
      <SettingsField label="Arguments">
        <UiInput
          accessibilityLabel="Arguments"
          placeholder={'["acp", "--flag"]'}
          value={props.value.argsText}
          onChange={(argsText) => props.onChange({ argsText })}
        />
      </SettingsField>
      <SettingsField label="Environment variables">
        <Input
          accessibilityLabel="Environment variables"
          multiline
          autoCorrect={false}
          autoCapitalize="none"
          placeholder="KEY=VALUE, one per line"
          value={props.value.envText}
          onChange={(event) => props.onChange({ envText: event.value })}
          class="h-16 rounded-md border border-hairline bg-field px-2.5 py-1.5 text-foreground focus:border-ring text-(--type-body-size)/(--type-body-leading)"
        />
      </SettingsField>
    </>
  );
}

function formatOsBadge(os: string): string {
  if (os === "macos") return "macOS";
  if (os === "windows") return "Windows";
  if (os === "linux") return "Linux";
  return os;
}

function formatCheckedAt(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp);
  if (diff < 60_000) return "Checked just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `Checked ${minutes}m ago`;
  return `Checked ${Math.floor(minutes / 60)}h ago`;
}

function formatDownloadMeta(received: number, total: number | null): string {
  const pct = updateProgressPercent(received, total);
  if (pct !== null && total !== null) {
    return `${pct}% · ${formatUpdateBytes(received)} / ${formatUpdateBytes(total)}`;
  }
  return formatUpdateBytes(received);
}

function UpdateReleaseNotes(props: { notes?: string | null }) {
  const trimmed = () => props.notes?.trim() ?? "";
  return (
    <If when={Boolean(trimmed())}>
      <View class="rounded-lg border border-hairline bg-field px-3 py-2">
        <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
          {trimmed()}
        </Text>
      </View>
    </If>
  );
}

function AboutLaneCard(props: { channel: UpdateChannel }) {
  const info = () => currentAppVersionInfo();
  const versionLine = () => {
    const v = info();
    return v.build !== null ? `v${v.version} (build ${v.build})` : `v${v.version}`;
  };
  const buildBadge = () => {
    const v = info();
    if (v.isLocalNightly) return "Local Nightly";
    if (v.isDev) return "Dev";
    if (props.channel === "nightly") return "Nightly";
    return null;
  };

  return (
    <View class="gap-2">
      <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
        About Lane
      </Text>
      <View testID="updates-about-card" class={SETTINGS_CARD}>
        <View class="min-h-10 flex-row items-center justify-between gap-2 py-2.5">
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) tabular-nums font-[${token("weight-emphasis")}]`}>
                {`Lane ${versionLine()}`}
              </Text>
              <If when={Boolean(buildBadge())}>
                <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                    {buildBadge() ?? ""}
                  </Text>
                </View>
              </If>
            </View>
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
              {`NSH runtime ${info().nshVersion}`}
            </Text>
          </View>
          <View class="shrink-0 rounded-md border border-hairline bg-field px-2 py-0.5">
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
              {formatOsBadge(info().os)}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
}

function downloadFillWidth(received: number, total: number | null): `${number}%` {
  const pct = updateProgressPercent(received, total);
  return `${pct ?? 12}%`;
}

function SoftwareUpdateStateBody(props: {
  state: UpdateState;
  channel: UpdateChannel;
  supported: boolean;
  onCheck: () => void;
  onSkipVersion: (version: string) => void;
}) {
  const info = () => currentAppVersionInfo();
  const unsupportedCopy = () => {
    if (info().isLocalNightly) return "In-app updates are disabled in local Nightly builds.";
    if (info().isDev) return "In-app updates are disabled in development builds.";
    return "In-app updates are unavailable in this build.";
  };
  const upToDateState = () => (props.state.kind === "up-to-date" ? props.state : null);
  const availableState = () => (props.state.kind === "available" ? props.state : null);
  const downloadingState = () => (props.state.kind === "downloading" ? props.state : null);
  const readyState = () => (props.state.kind === "ready" ? props.state : null);
  const errorState = () => (props.state.kind === "error" ? props.state : null);

  return (
    <View>
      <If when={props.state.kind === "idle"}>
        <View class="min-h-12 flex-row items-center justify-between gap-3 py-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
              {props.supported ? "Ready to check for updates" : "Updates unavailable"}
            </Text>
            <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
              {props.supported ? "Signed updates are verified automatically before install." : unsupportedCopy()}
            </Text>
          </View>
          <UiButton
            testID="updates-check-btn"
            label="Check for Updates"
            icon="RefreshCw"
            size="sm"
            onPress={props.onCheck}
          />
        </View>
      </If>

      <If when={props.state.kind === "checking"}>
        <View class="min-h-12 flex-row items-center justify-between gap-3 py-3">
          <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
            <ThinkingOrb active state="working" size={14} />
            <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
              Checking for updates…
            </Text>
          </View>
          <UiButton label="Checking…" size="sm" disabled onPress={props.onCheck} />
        </View>
      </If>

      <If when={upToDateState()}>
        {(s) => (
          <View class="min-h-12 flex-row items-center justify-between gap-3 py-3">
            <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
              <View class="size-7 shrink-0 items-center justify-center rounded-lg bg-live/10">
                <UiIcon name="CheckCircle2" size={14} tone="live" />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
                  Lane is up to date
                </Text>
                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
                  {`v${info().version} · ${formatCheckedAt(s().checkedAt)}`}
                </Text>
              </View>
            </View>
            <UiButton
              testID="updates-check-btn"
              label="Check for Updates"
              icon="RefreshCw"
              size="sm"
              onPress={props.onCheck}
            />
          </View>
        )}
      </If>

      <If when={availableState()}>
        {(s) => (
          <View class="gap-3 py-3">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2.5 min-w-0">
                <View class="size-7 shrink-0 items-center justify-center rounded-lg bg-accent/10">
                  <UiIcon name="Download" size={14} tone="accent" />
                </View>
                <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) tabular-nums font-[${token("weight-emphasis")}]`}>
                  {`Lane v${s().update.version} is available`}
                </Text>
              </View>
              <If when={s().channel === "nightly"}>
                <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                    Nightly
                  </Text>
                </View>
              </If>
            </View>
            <UpdateReleaseNotes notes={s().update.notes} />
            <View class="flex-row items-center justify-end gap-2">
              <UiButton
                testID="updates-skip-btn"
                label="Skip"
                size="sm"
                variant="ghost"
                onPress={() => props.onSkipVersion(s().update.version)}
              />
              <If
                when={s().update.canInstall}
                else={
                  <UiButton
                    testID="updates-download-manual-btn"
                    label="Download manually"
                    icon="Download"
                    size="sm"
                    variant="primary"
                    onPress={() => void downloadAppUpdate()}
                  />
                }
              >
                <UiButton
                  testID="updates-download-btn"
                  label="Download & Install"
                  icon="Download"
                  size="sm"
                  variant="primary"
                  onPress={() => void downloadAppUpdate()}
                />
              </If>
            </View>
          </View>
        )}
      </If>

      <If when={downloadingState()}>
        {(s) => (
          <View class="gap-2.5 py-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) tabular-nums font-[${token("weight-emphasis")}]`}>
                {`Downloading Lane v${s().update.version}…`}
              </Text>
              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
                {formatDownloadMeta(s().received, s().total)}
              </Text>
            </View>
            <View class="h-1.5 w-full overflow-hidden rounded-full bg-slider-track">
              <View
                class="h-full rounded-full bg-accent"
                style={{ width: downloadFillWidth(s().received, s().total) }}
              />
            </View>
            <View class="flex-row justify-end">
              <UiButton
                testID="updates-cancel-download-btn"
                label="Cancel"
                size="sm"
                variant="ghost"
                onPress={cancelUpdateDownload}
              />
            </View>
          </View>
        )}
      </If>

      <If when={readyState()}>
        {(s) => (
          <View class="gap-3 py-3">
            <View class="flex-row items-center gap-2.5">
              <View class="size-7 shrink-0 items-center justify-center rounded-lg bg-live/10">
                <UiIcon name="CheckCircle2" size={14} tone="live" />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) tabular-nums font-[${token("weight-emphasis")}]`}>
                  {`Lane v${s().update.version} is ready to install`}
                </Text>
                <If when={s().installOnQuitArmed}>
                  <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                    Scheduled to install automatically when you quit Lane.
                  </Text>
                </If>
              </View>
            </View>
            <UpdateReleaseNotes notes={s().update.notes} />
            <View class="flex-row items-center justify-end gap-2">
              <UiButton
                testID="updates-install-on-quit-btn"
                label={s().installOnQuitArmed ? "Install on Quit Armed" : "Install on Quit"}
                accessibilityLabel="Install on Quit"
                size="sm"
                variant="secondary"
                disabled={s().installOnQuitArmed}
                onPress={() => void armInstallOnQuit()}
              />
              <UiButton
                testID="updates-restart-btn"
                label="Restart to Update"
                icon="RefreshCw"
                size="sm"
                variant="primary"
                onPress={() => void restartToApplyUpdate()}
              />
            </View>
          </View>
        )}
      </If>

      <If when={errorState()}>
        {(s) => (
          <View class="min-h-12 flex-row items-center justify-between gap-3 py-3">
            <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
              <View
                class={`size-7 shrink-0 items-center justify-center rounded-lg ${
                  s().noRelease ? "bg-field" : "bg-destructive/10"
                }`}
              >
                <UiIcon
                  name={s().noRelease ? "Info" : "AlertTriangle"}
                  size={14}
                  tone={s().noRelease ? "icon-muted" : "destructive"}
                />
              </View>
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
                  {s().title ?? "Update check failed"}
                </Text>
                <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                  {s().message}
                </Text>
              </View>
            </View>
            <UiButton
              testID="updates-retry-btn"
              label="Retry"
              icon="RefreshCw"
              size="sm"
              onPress={props.onCheck}
            />
          </View>
        )}
      </If>
    </View>
  );
}

function UpdatesTab(props: {
  autoCheckUpdates: boolean;
  channel: UpdateChannel;
  onAutoCheckChange: (enabled: boolean) => void;
  onChannelChange: (channel: UpdateChannel) => void;
  onSkipVersion: (version: string) => void;
}) {
  const supported = () => isUpdaterSupported();
  const state = () => updateState();

  return (
    <View testID="settings-updates-tab" class="gap-4">
      <AboutLaneCard channel={props.channel} />

      <View class="gap-2">
        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
          Software Update
        </Text>
        <View testID="updates-status-card" class={SETTINGS_CARD}>
          <SoftwareUpdateStateBody
            state={state()}
            channel={props.channel}
            supported={supported()}
            onCheck={() => void checkForAppUpdates({ quiet: false, channel: props.channel })}
            onSkipVersion={props.onSkipVersion}
          />
        </View>
      </View>

      <View class="gap-2">
        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
          Preferences
        </Text>
        <View class={SETTINGS_CARD}>
          <View class="min-h-10 flex-row items-center justify-between gap-2 py-2.5">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
                Check for updates automatically
              </Text>
              <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                Checks quietly in the background shortly after Lane launches.
              </Text>
            </View>
            <SettingsToggle
              testID="updates-auto-check-toggle"
              label="Check for updates automatically"
              value={props.autoCheckUpdates}
              onChange={props.onAutoCheckChange}
            />
          </View>
          <View class="flex-row items-center justify-between gap-3 border-t border-hairline py-2.5">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">
                Release channel
              </Text>
              <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                Nightly receives rolling prereleases with early improvements.
              </Text>
            </View>
            <UiSegmented
              testID="updates-channel-selector"
              compact
              value={props.channel}
              options={[
                { id: "stable", label: "Stable", testID: "updates-channel-stable" },
                { id: "nightly", label: "Nightly", testID: "updates-channel-nightly" },
              ]}
              onChange={props.onChannelChange}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

export function SettingsDialog() {
  hydrateCatalogCache();
  let initialSettings = DEFAULT_SETTINGS;
  let readError = "";
  try {
    initialSettings = nativeGetSettings();
  } catch (err) {
    readError = describeError(err);
  }
  const draft = signal(initialSettings);
  const configFiles = nativeConfigFilePaths();
  const tab = activeSettingsTab;
  const shortcutGroups = buildShortcutGroups();
  const builtinMcpUrl = () => {
    const origin = currentFrameServerOrigin();
    return origin ? `${origin}/mcp` : null;
  };
  const error = signal(readError);
  const saving = signal(false);
  const harnessEditor = signal<HarnessEditor | null>(null);
  const serverEditor = signal<ServerEditor | null>(null);
  const testing = signal<string | null>(null);
  const serverResults = signal<Record<string, { ok: boolean; text: string }>>({});
  const copiedHintId = signal<string | null>(null);
  const hoveredHarnessId = signal<string | null>(null);
  const revealXaiKey = signal(false);
  const revealFalKey = signal(false);
  const revealGeminiKey = signal(false);
  const addedXai = signal(false);
  const addedFal = signal(false);
  const addedGemini = signal(false);
  const showXaiCard = () =>
    addedXai() ||
    draft().aiAssetProvider === "xai" ||
    Boolean((draft().xaiApiKey ?? "").trim()) ||
    Boolean((draft().xaiModel ?? "").trim());
  const showFalCard = () =>
    addedFal() ||
    draft().aiAssetProvider === "fal" ||
    Boolean(draft().falApiKey.trim()) ||
    Boolean(draft().falModel.trim());
  const showGeminiCard = () =>
    addedGemini() ||
    draft().aiAssetProvider === "gemini" ||
    Boolean(draft().geminiApiKey.trim()) ||
    Boolean(draft().geminiModel.trim());
  const anyAiCardShown = () => showXaiCard() || showFalCard() || showGeminiCard();
  const someAiCardHidden = () => !showXaiCard() || !showFalCard() || !showGeminiCard();
  const xaiKeyVal = () => draft().xaiApiKey ?? "";
  const xaiModelVal = () => draft().xaiModel ?? "";
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });
  effect(() => {
    try {
      const unbind = keymap.bind({
        escape: () => {
          if (harnessEditor()) {
            harnessEditor.set(null);
          } else if (serverEditor()) {
            serverEditor.set(null);
          } else {
            closeSettingsDialog();
          }
        },
      });
      cleanup(() => unbind());
    } catch {
      // Ignore in headless environments without keymap host.
    }
  });
  const width = () => Math.min(784, Math.max(1, (windowSize().width || 816) - 32));
  const inlineChoices = () => width() >= 680;
  const height = () => Math.min(600, Math.max(1, (windowSize().height || 632) - 32));
  const isBuiltInEnabled = (id: string) => !(draft().disabledHarnesses ?? []).includes(id);
  const setBuiltInEnabled = (id: string, enabled: boolean) => {
    const current = draft().disabledHarnesses ?? [];
    let next: string[];
    if (enabled) {
      next = current.filter((item) => item !== id);
    } else {
      next = current.includes(id) ? current : [...current, id];
    }
    patchDraft({ disabledHarnesses: next });
  };
  const standard = () => agentHarnesses().filter((harness) => !harness.custom);
  const agents = () => {
    const selected = draft().defaultHarness;
    const builtIns = standard()
      .filter((harness) => isBuiltInEnabled(harness.id) || harness.id === selected)
      .map((harness) => ({ value: harness.id, title: harness.label }));
    const customs = draft().customHarnesses
      .filter((harness) => harness.enabled !== false || harness.id === selected)
      .map((harness) => ({ value: harness.id, title: harness.label }));
    return [...builtIns, ...customs];
  };
  const modelItems = (): SelectItem[] => {
    const harness = draft().defaultHarness;
    const discovered = modelsForHarness(harness).filter(
      (model) => model.id !== `${harness}/default`,
    );
    const items: SelectItem[] = [
      { value: "", title: "Agent default" },
      ...discovered.map((model) => ({ value: model.id, title: model.label })),
    ];
    const current = draft().defaultModel.trim();
    if (current && !items.some((item) => item.value === current)) {
      items.push({ value: current, title: current });
    }
    return items;
  };
  const copyInstallHint = (id: string, command: string) => {
    if (!command) return;
    try {
      void Clipboard.writeText(command);
    } catch {
      // Ignore in headless environments without clipboard host.
    }
    copiedHintId.set(id);
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      if (copiedHintId() === id) copiedHintId.set(null);
    }, 1500);
  };
  let nextId = Date.now();
  let testVersion = 0;

  const patchDraft = (patch: Partial<LaneSettings>) =>
    draft.update((settings) => ({ ...settings, ...patch }));
  const addAiProvider = (provider: "xai" | "fal" | "gemini") => {
    if (provider === "xai") addedXai.set(true);
    else if (provider === "fal") addedFal.set(true);
    else addedGemini.set(true);
    patchDraft({ aiAssetProvider: provider });
  };
  const removeAiProvider = (provider: "xai" | "fal" | "gemini") => {
    if (provider === "xai") {
      addedXai.set(false);
      revealXaiKey.set(false);
      patchDraft({
        xaiApiKey: "",
        xaiModel: "",
        ...(draft().aiAssetProvider === "xai" ? { aiAssetProvider: "none" } : {}),
      });
    } else if (provider === "fal") {
      addedFal.set(false);
      revealFalKey.set(false);
      patchDraft({
        falApiKey: "",
        falModel: "",
        ...(draft().aiAssetProvider === "fal" ? { aiAssetProvider: "none" } : {}),
      });
    } else {
      addedGemini.set(false);
      revealGeminiKey.set(false);
      patchDraft({
        geminiApiKey: "",
        geminiModel: "",
        ...(draft().aiAssetProvider === "gemini" ? { aiAssetProvider: "none" } : {}),
      });
    }
  };
  const patchHarness = (patch: Partial<HarnessEditor>) =>
    harnessEditor.update((editor) => editor && { ...editor, ...patch });
  const patchServer = (patch: Partial<ServerEditor>) => {
    const id = serverEditor()?.id;
    if (id) {
      serverResults.update((results) => {
        const next = { ...results };
        delete next[id];
        return next;
      });
      if (testing() === id) {
        testVersion += 1;
        testing.set(null);
      }
    }
    serverEditor.update((editor) => editor && { ...editor, ...patch });
  };

  const editHarness = (harness?: CustomAcpHarness) =>
    harnessEditor.set({
      ...commandEditor(harness?.command, harness?.args, harness?.env),
      id: harness?.id ?? "harness-" + nextId++,
      label: harness?.label ?? "",
      enabled: harness?.enabled ?? true,
      defaultModel: harness?.defaultModel ?? "",
      icon: harness?.icon ?? "",
      modelPrefix: harness?.modelPrefix ?? "",
      injectMcp: harness?.injectMcp ?? true,
    });
  const editServer = (server?: McpServerConfig) =>
    serverEditor.set({
      ...commandEditor(server?.command, server?.args, server?.env),
      id: server?.id ?? "server-" + nextId++,
      name: server?.name ?? "",
      enabled: server?.enabled ?? true,
      transport: server?.transport ?? "stdio",
      url: server?.url ?? "",
      headersText: formatHeadersText(server?.headers),
    });

  const compileHarness = (editor: HarnessEditor): CustomAcpHarness => {
    if (!editor.label.trim()) throw new Error("Enter a name for the agent.");
    return {
      ...commandConfig(editor),
      id: editor.id,
      label: editor.label.trim(),
      enabled: editor.enabled,
      injectMcp: editor.injectMcp,
      defaultModel: editor.defaultModel.trim() || null,
      icon: editor.icon.trim() || null,
      modelPrefix: editor.modelPrefix.trim() || null,
    };
  };
  const compileServer = (editor: ServerEditor): McpServerConfig => {
    const name = editor.name.trim();
    if (!name) throw new Error("Enter a name for the MCP server.");
    const identity = { id: editor.id, name, enabled: editor.enabled };
    if (editor.transport === "stdio") return { ...identity, ...commandConfig(editor), transport: "stdio" };
    const url = editor.url.trim();
    if (!/^https?:\/\/[^\s/]+/i.test(url)) throw new Error("Enter an HTTP or HTTPS URL.");
    const headers = parseHeadersText(editor.headersText);
    return headers ? { ...identity, transport: "http", url, headers } : { ...identity, transport: "http", url };
  };

  const applyHarnessEdit = () => {
    const editor = harnessEditor();
    if (!editor) return;
    patchDraft({ customHarnesses: updateEntry(draft().customHarnesses, compileHarness(editor)) });
    harnessEditor.set(null);
  };
  const applyServerEdit = () => {
    const editor = serverEditor();
    if (!editor) return;
    patchDraft({ mcpServers: updateEntry(draft().mcpServers, compileServer(editor)) });
    serverEditor.set(null);
  };
  const applyEdit = (update: () => void) => {
    error.set("");
    try {
      update();
    } catch (err) {
      error.set(describeError(err));
    }
  };

  const testServer = async (server: () => McpServerConfig) => {
    let config: McpServerConfig;
    try {
      config = server();
    } catch (err) {
      error.set(describeError(err));
      return;
    }
    error.set("");
    const version = ++testVersion;
    testing.set(config.id);
    try {
      const tools = await nativeMcpTestServer(config);
      const count = tools.length + (tools.length === 1 ? " tool" : " tools");
      const names = tools.slice(0, 5).map((tool) => tool.name).join(", ");
      if (version === testVersion) {
        serverResults.update((results) => ({
          ...results,
          [config.id]: { ok: true, text: "Connected · " + count + (names ? " · " + names : "") },
        }));
      }
    } catch (err) {
      if (version === testVersion) {
        serverResults.update((results) => ({ ...results, [config.id]: { ok: false, text: describeError(err) } }));
      }
    } finally {
      if (version === testVersion) testing.set(null);
    }
  };

  const handleSave = async () => {
    if (saving()) return;
    saving.set(true);
    error.set("");
    try {
      if (harnessEditor()) {
        setSettingsTab("agents");
        applyHarnessEdit();
      }
      if (serverEditor()) {
        setSettingsTab("mcp");
        applyServerEdit();
      }
      const previousRoot = currentDesignRoot();
      const saved = await nativeSaveSettings(draft());
      applyAgentSettings(saved);
      if (saved.projectsRoot.trim() !== initialSettings.projectsRoot.trim()) restartFrameServer();
      setSaveStatus("Settings saved");
      closeSettingsDialog();
      if (currentDesignRoot() !== previousRoot) openProjectsHome(true);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      saving.set(false);
    }
  };

  const serverResult = (id: string) => {
    const result = serverResults()[id];
    return result && (
      <Text
        class={`${result.ok ? "text-muted-foreground" : "text-destructive"} text-(--type-control-size)/(--type-control-leading)`}
      >
        {result.text}
      </Text>
    );
  };

  return (
    <Dialog
      open
      accessibilityLabel="Settings"
      onOpenChange={(event) => { if (!event.open) closeSettingsDialog(); }}
      closeOnEscape
      closeOnBackdropPress
      backdropClass="bg-black/35"
      class="m-auto overflow-hidden border rounded-xl corner-squircle shadow-md"
      style={{
        ...glassStyle(),
        width: width(),
        height: height(),
      }}
    >
      <View testID="settings-dialog" class="w-full flex-col" style={{ height: height() }}>
        <View class="h-12 shrink-0 flex-row items-center justify-between border-b border-hairline px-4">
          <Text class={`text-foreground text-(--type-heading-size)/(--type-heading-leading) font-[${token("weight-emphasis")}]`}>Settings</Text>
          <UiIconButton icon="X" size={13} accessibilityLabel="Close settings" onPress={closeSettingsDialog} />
        </View>

        <View class="flex-row" style={{ height: Math.max(0, height() - 97) }}>
          <View
            class="shrink-0 gap-1 border-r border-hairline bg-sidebar p-2.5"
            style={{ width: Math.min(180, Math.floor(width() * 0.36)) }}
          >
            <Each of={TABS} key={(section) => section.id}>
              {(section) => (
                <Button
                  testID={"settings-tab-" + section().id}
                  accessibilityLabel={section().label}
                  class="h-8 shrink-0 flex-row items-center gap-2 rounded-md px-2.5"
                  classList={{ "bg-selection-row": tab() === section().id, "hover:bg-field": tab() !== section().id }}
                  onPress={() => setSettingsTab(section().id)}
                >
                  <UiIcon name={section().icon} size={13} tone={tab() === section().id ? "foreground" : "icon"} />
                  <Text
                    class="flex-1 text-(--type-body-size)/(--type-body-leading) line-clamp-1"
                    classList={{
                      [`text-foreground font-[${token("weight-regular")}]`]: tab() === section().id,
                      [`text-muted-foreground font-[${token("weight-light")}]`]: tab() !== section().id,
                    }}
                  >
                    {section().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>

          <View class="flex-1 min-w-0 min-h-0">
            <If when={Boolean(error())}>
              <View testID="settings-error" class="mx-5 mt-3 shrink-0 flex-row items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2">
                <UiIcon name="AlertTriangle" tone="destructive" size={13} />
                <Text class="flex-1 text-destructive text-(--type-body-size)/(--type-body-leading) line-clamp-3">{error()}</Text>
              </View>
            </If>
            <Each of={[tab()]} key={(id) => id}>
              {() => (
                <Scroll testID="settings-dialog-body" class="flex-1 min-h-0">
                  <View class="gap-4 px-5 py-4">
                    <Text class={`text-foreground text-(--type-heading-size)/(--type-heading-leading) font-[${token("weight-emphasis")}]`}>
                      {TABS.find((section) => section.id === tab())?.label}
                    </Text>

                    <If when={tab() === "general"}>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Defaults</Text>
                        <View class={SETTINGS_CARD}>
                          <SettingsChoiceRow
                            inline={inlineChoices()}
                            label="Default agent"
                            value={draft().defaultHarness}
                            items={agents()}
                            onChange={(defaultHarness) =>
                              patchDraft({
                                defaultHarness,
                                defaultModel: "",
                                lastChatHarness: "",
                                lastChatModel: "",
                                lastChatReasoningEffort: "",
                              })
                            }
                          />
                          <SettingsChoiceRow
                            divider
                            inline={inlineChoices()}
                            label="Default model"
                            detail="Leave on Agent default to let the selected agent choose its model."
                            value={draft().defaultModel}
                            items={modelItems()}
                            onChange={(defaultModel) =>
                              patchDraft({
                                defaultModel,
                                lastChatHarness: "",
                                lastChatModel: "",
                              })
                            }
                          />
                          <SettingsChoiceRow
                            divider
                            inline={inlineChoices()}
                            label="Reasoning effort"
                            value={draft().defaultReasoningEffort}
                            items={REASONING_EFFORTS.map((effort) => ({ value: effort.id, title: effort.label }))}
                            onChange={(defaultReasoningEffort) =>
                              patchDraft({
                                defaultReasoningEffort,
                                lastChatReasoningEffort: "",
                              })
                            }
                          />
                        </View>
                      </View>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Behavior</Text>
                        <View class={SETTINGS_CARD}>
                          <SettingsChoiceRow
                            inline={inlineChoices()}
                            label="Follow-up messages"
                            detail="Choose what happens when you send a message during a turn."
                            value={draft().followUpMode ?? "steer"}
                            items={[
                              { value: "steer", title: "Steer · Guide the active agent" },
                              { value: "queue", title: "Queue · Wait for the current turn" },
                            ]}
                            onChange={(mode) => patchDraft({ followUpMode: mode === "queue" ? "queue" : "steer" })}
                          />
                          <View class="h-10 flex-row items-center justify-between gap-2 border-t border-hairline">
                            <Text class="flex-1 text-foreground text-(--type-body-size)/(--type-body-leading)">Auto-approve file writes</Text>
                            <SettingsToggle label="Auto-approve file writes" value={draft().autoApprove} onChange={(autoApprove) => patchDraft({ autoApprove })} />
                          </View>
                          <View class="min-h-10 flex-row items-center justify-between gap-2 border-t border-hairline py-2.5">
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">Auto-compact long threads</Text>
                              <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">Summarize older turns before reaching the model context limit.</Text>
                            </View>
                            <SettingsToggle
                              testID="settings-auto-compact-toggle"
                              label="Auto-compact long threads"
                              value={draft().autoCompact !== false}
                              onChange={(autoCompact) => patchDraft({ autoCompact })}
                            />
                          </View>
                        </View>
                      </View>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Integrations</Text>
                        <View class={SETTINGS_CARD}>
                          <View class="gap-2 py-3">
                            <View class="flex-row items-center justify-between gap-2">
                              <View class="flex-1 min-w-0 gap-0.5">
                                <Text class="text-foreground text-(--type-body-size)/(--type-body-leading)">Figma personal access token</Text>
                                <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">Used when importing frames by Figma URL. Leave empty to use paste SVG or JSON offline.</Text>
                              </View>
                              <If when={Boolean((draft().figmaToken ?? "").trim())}>
                                <UiButton
                                  label="Clear"
                                  size="sm"
                                  variant="ghost"
                                  onPress={() => patchDraft({ figmaToken: "" })}
                                />
                              </If>
                            </View>
                            <View testID="settings-figma-token-input">
                              <UiInput
                                accessibilityLabel="Figma personal access token"
                                value={draft().figmaToken ?? ""}
                                onChange={(figmaToken) => patchDraft({ figmaToken })}
                                placeholder="figd_…"
                              />
                            </View>
                          </View>
                        </View>
                      </View>
                    </If>

                    <If when={tab() === "agents"}>
                      <If when={!harnessEditor()}>
                        <View class="gap-2">
                          <View class="flex-row items-center justify-between gap-2">
                            <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Built-in agents</Text>
                            <UiButton
                              label="Refresh"
                              icon="RefreshCw"
                              size="sm"
                              variant="ghost"
                              onPress={() => refreshAgentHarnesses()}
                            />
                          </View>
                          <View class={SETTINGS_CARD}>
                            <Each of={standard()} key={(harness) => harness.id}>
                              {(harness, index) => (
                                <BuiltInAgentRow
                                  harness={harness()}
                                  index={index()}
                                  enabled={isBuiltInEnabled(harness().id)}
                                  hovered={hoveredHarnessId() === harness().id}
                                  copied={copiedHintId() === harness().id}
                                  onHoverChange={(over) => hoveredHarnessId.set(over ? harness().id : null)}
                                  onCopy={() => copyInstallHint(harness().id, harness().installHint ?? harness().command)}
                                  onToggle={(enabled) => setBuiltInEnabled(harness().id, enabled)}
                                />
                              )}
                            </Each>
                          </View>
                        </View>
                      </If>

                      <View class="gap-2">
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Custom agents</Text>
                          <UiButton label="Add agent" icon="Plus" size="sm" disabled={Boolean(harnessEditor())} onPress={() => editHarness()} />
                        </View>
                        <If when={harnessEditor()}>
                          {(editor) => (
                            <View class={`gap-3 py-3 ${SETTINGS_CARD}`}>
                              <View class="flex-row gap-3">
                                <SettingsField label="Agent name" class="flex-1 min-w-0">
                                  <UiInput accessibilityLabel="Agent name" value={editor().label} onChange={(label) => patchHarness({ label })} />
                                </SettingsField>
                                <SettingsField label="Default model" class="flex-1 min-w-0">
                                  <UiInput accessibilityLabel="Default model" placeholder="Model ID" value={editor().defaultModel} onChange={(defaultModel) => patchHarness({ defaultModel })} />
                                </SettingsField>
                              </View>
                              <View class="flex-row items-start gap-3">
                                <SettingsField label="Icon" class="flex-1 min-w-0">
                                  <View class="flex-row flex-wrap gap-1.5">
                                    <Each of={HARNESS_ICON_OPTIONS} key={(option) => option.id}>
                                      {(option) => {
                                        const selected = () => (editor().icon || "terminal") === option().id;
                                        return (
                                          <Button
                                            testID={`harness-icon-option-${option().id}`}
                                            accessibilityLabel={option().label}
                                            tooltip={toolTooltip(option().label)}
                                            selected={selected()}
                                            onPress={() => patchHarness({ icon: option().id })}
                                            class="size-8 shrink-0 items-center justify-center border active:scale-[0.96] focus-visible:border-ring rounded-md corner-squircle"
                                            classList={{
                                              "bg-selection-row border-accent": selected(),
                                              "bg-field border-hairline hover:bg-muted": !selected(),
                                            }}
                                          >
                                            <HarnessIcon harness={option().id} size={15} />
                                          </Button>
                                        );
                                      }}
                                    </Each>
                                  </View>
                                </SettingsField>
                                <SettingsField
                                  label="Model prefix"
                                  detail="Optional prefix filter for advertised models, such as openai/ or anthropic/."
                                  class="flex-1 min-w-0"
                                >
                                  <UiInput
                                    accessibilityLabel="Model prefix"
                                    placeholder="openai/"
                                    value={editor().modelPrefix}
                                    onChange={(modelPrefix) => patchHarness({ modelPrefix })}
                                  />
                                </SettingsField>
                              </View>
                              <CommandFields value={editor()} onChange={patchHarness} />
                              <View class="flex-row items-center justify-between gap-2">
                                <Text class="flex-1 text-foreground text-(--type-body-size)/(--type-body-leading)">Pass enabled MCP servers</Text>
                                <SettingsToggle label="Pass enabled MCP servers" value={editor().injectMcp} onChange={(injectMcp) => patchHarness({ injectMcp })} />
                              </View>
                              <View class="flex-row justify-end gap-2">
                                <UiButton label="Discard edit" size="sm" variant="ghost" onPress={() => harnessEditor.set(null)} />
                                <UiButton label="Done" size="sm" onPress={() => applyEdit(applyHarnessEdit)} />
                              </View>
                            </View>
                          )}
                        </If>
                        <If when={!harnessEditor() && draft().customHarnesses.length === 0}>
                          <View class={`py-2.5 ${SETTINGS_CARD}`}>
                            <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">No custom agents added.</Text>
                          </View>
                        </If>
                        <If when={draft().customHarnesses.filter((item) => item.id !== harnessEditor()?.id).length > 0}>
                          <View class={SETTINGS_CARD}>
                            <Each of={draft().customHarnesses.filter((item) => item.id !== harnessEditor()?.id)} key={(harness) => harness.id}>
                              {(harness, index) => (
                                <CustomAgentRow
                                  harness={harness()}
                                  index={index()}
                                  editDisabled={Boolean(harnessEditor())}
                                  onToggle={(enabled) => {
                                    patchDraft({
                                      customHarnesses: updateEntry(draft().customHarnesses, { ...harness(), enabled }),
                                    });
                                  }}
                                  onEdit={() => editHarness(harness())}
                                  onDelete={() => {
                                    const id = harness().id;
                                    const settings = draft();
                                    patchDraft({
                                      customHarnesses: settings.customHarnesses.filter((item) => item.id !== id),
                                      ...(settings.defaultHarness === id ? { defaultHarness: "opencode", defaultModel: "" } : {}),
                                    });
                                  }}
                                />
                              )}
                            </Each>
                          </View>
                        </If>
                      </View>
                    </If>

                    <If when={tab() === "mcp"}>
                      {() => {
                        const copiedTarget = signal<string | null>(null);
                        const copyMcpSnippet = (id: string, label: string, content: string) => {
                          try {
                            void Clipboard.writeText(content);
                          } catch {
                            // Ignore in headless test environments without clipboard host.
                          }
                          copiedTarget.set(id);
                          showToast(`Copied ${label} MCP config`, "success");
                          setTimeout(() => {
                            if (copiedTarget() === id) copiedTarget.set(null);
                          }, 2000);
                        };
                        const mcpEndpoint = () => builtinMcpUrl() ?? "http://127.0.0.1:43820/mcp";
                        const mcpJsonSnippet = () =>
                          JSON.stringify(
                            {
                              mcpServers: {
                                "lane": {
                                  type: "http",
                                  url: mcpEndpoint(),
                                },
                              },
                            },
                            null,
                            2,
                          );

                        return (
                          <View class="gap-2">
                            <View class="flex-row items-center justify-between gap-2">
                              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Built-in Lane MCP</Text>
                              <If when={!builtinMcpUrl()}>
                                <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
                                  <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">Offline</Text>
                                </View>
                              </If>
                            </View>
                            <View
                              testID="builtin-mcp-card"
                              class={SETTINGS_CARD}
                            >
                              <View class="gap-1 py-2.5">
                                <Text class="text-foreground font-mono text-[11.5px]/[16px] line-clamp-1">
                                  {mcpEndpoint()}
                                </Text>
                                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                  get_context · apply_changes · get_design_spec · get_design_tokens · get_design_screenshot
                                </Text>
                              </View>
                              <View class="flex-row flex-wrap items-center gap-1.5 border-t border-hairline py-2.5">
                                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) pr-1">
                                  Connect IDE
                                </Text>
                                <UiButton
                                  testID="copy-mcp-claude"
                                  label={copiedTarget() === "claude" ? "Copied" : "Claude Code"}
                                  icon={copiedTarget() === "claude" ? "Check" : "Copy"}
                                  size="sm"
                                  variant="secondary"
                                  onPress={() =>
                                    copyMcpSnippet(
                                      "claude",
                                      "Claude Code",
                                      `claude mcp add --transport http lane ${mcpEndpoint()}`,
                                    )
                                  }
                                />
                                <UiButton
                                  testID="copy-mcp-codex"
                                  label={copiedTarget() === "codex" ? "Copied" : "Codex"}
                                  icon={copiedTarget() === "codex" ? "Check" : "Copy"}
                                  size="sm"
                                  variant="secondary"
                                  onPress={() =>
                                    copyMcpSnippet(
                                      "codex",
                                      "Codex",
                                      `codex mcp add lane --url ${mcpEndpoint()}`,
                                    )
                                  }
                                />
                                <UiButton
                                  testID="copy-mcp-json"
                                  label={copiedTarget() === "json" ? "Copied" : "MCP JSON"}
                                  icon={copiedTarget() === "json" ? "Check" : "Copy"}
                                  size="sm"
                                  variant="secondary"
                                  onPress={() =>
                                    copyMcpSnippet("json", "MCP JSON", mcpJsonSnippet())
                                  }
                                />
                                <UiButton
                                  testID="copy-mcp-url"
                                  label={copiedTarget() === "url" ? "Copied" : "URL"}
                                  icon={copiedTarget() === "url" ? "Check" : "Copy"}
                                  size="sm"
                                  variant="secondary"
                                  onPress={() =>
                                    copyMcpSnippet("url", "MCP URL", mcpEndpoint())
                                  }
                                />
                              </View>
                            </View>
                          </View>
                        );
                      }}
                      <View class="gap-2">
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>External servers</Text>
                          <UiButton label="Add server" icon="Plus" size="sm" disabled={Boolean(serverEditor())} onPress={() => editServer()} />
                        </View>
                        <If when={serverEditor()}>
                          {(editor) => (
                            <View class={`gap-3 py-3 ${SETTINGS_CARD}`}>
                              <SettingsField label="Server name">
                                <UiInput accessibilityLabel="Server name" value={editor().name} onChange={(name) => patchServer({ name })} />
                              </SettingsField>
                              <SettingsField label="Transport">
                                <SettingsSelect
                                  label="Transport"
                                  value={editor().transport}
                                  items={[{ value: "stdio", title: "Stdio" }, { value: "http", title: "Streamable HTTP" }]}
                                  onChange={(value) => {
                                    if (value === "stdio" || value === "http") patchServer({ transport: value });
                                  }}
                                />
                              </SettingsField>
                              <If when={editor().transport === "stdio"} else={
                                <View class="gap-3">
                                  <SettingsField label="Server URL">
                                    <UiInput accessibilityLabel="Server URL" value={editor().url} placeholder="https://example.com/mcp" onChange={(url) => patchServer({ url })} />
                                  </SettingsField>
                                  <SettingsField label="Headers (optional)">
                                    <Input
                                      accessibilityLabel="HTTP headers"
                                      multiline
                                      autoCorrect={false}
                                      autoCapitalize="none"
                                      placeholder="Authorization: Bearer ..."
                                      value={editor().headersText}
                                      onChange={(event) => patchServer({ headersText: event.value })}
                                      class="h-16 rounded-md border border-hairline bg-field px-2.5 py-1.5 text-foreground focus:border-ring text-(--type-body-size)/(--type-body-leading)"
                                    />
                                  </SettingsField>
                                </View>
                              }>
                                <CommandFields value={editor()} onChange={patchServer} />
                              </If>
                              {serverResult(editor().id)}
                              <View class="flex-row items-center justify-between gap-2">
                                <UiButton label={testing() === editor().id ? "Testing…" : "Test"} size="sm" disabled={testing() !== null} onPress={() => void testServer(() => compileServer(editor()))} />
                                <View class="flex-row gap-2">
                                  <UiButton label="Discard edit" size="sm" variant="ghost" onPress={() => serverEditor.set(null)} />
                                  <UiButton label="Done" size="sm" onPress={() => applyEdit(applyServerEdit)} />
                                </View>
                              </View>
                            </View>
                          )}
                        </If>
                        <If when={!serverEditor() && draft().mcpServers.length === 0}>
                          <View class={`py-2.5 ${SETTINGS_CARD}`}>
                            <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">No external servers added.</Text>
                          </View>
                        </If>
                        <If when={draft().mcpServers.filter((item) => item.id !== serverEditor()?.id).length > 0}>
                          <View class={SETTINGS_CARD}>
                            <Each of={draft().mcpServers.filter((item) => item.id !== serverEditor()?.id)} key={(server) => server.id}>
                              {(server, index) => (
                                <McpServerRow
                                  server={server()}
                                  index={index()}
                                  testing={testing() === server().id}
                                  anyTesting={testing() !== null}
                                  editDisabled={Boolean(serverEditor())}
                                  result={serverResults()[server().id]}
                                  onToggle={(enabled) => {
                                    patchDraft({ mcpServers: updateEntry(draft().mcpServers, { ...server(), enabled }) });
                                  }}
                                  onTest={() => void testServer(server)}
                                  onEdit={() => editServer(server())}
                                  onDelete={() => {
                                    const id = server().id;
                                    patchDraft({ mcpServers: draft().mcpServers.filter((item) => item.id !== id) });
                                  }}
                                />
                              )}
                            </Each>
                          </View>
                        </If>
                      </View>
                    </If>

                    <If when={tab() === "ai-assets"}>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Generation</Text>
                        <View class={SETTINGS_CARD}>
                          <SettingsChoiceRow
                            inline={inlineChoices()}
                            label="Image generation"
                            detail="Generate or edit canvas images directly, or stay in prompt-only mode."
                            value={draft().aiAssetProvider || "none"}
                            items={AI_ASSET_PROVIDERS}
                            onChange={(aiAssetProvider) => {
                              if (aiAssetProvider === "xai") addedXai.set(true);
                              if (aiAssetProvider === "fal") addedFal.set(true);
                              if (aiAssetProvider === "gemini") addedGemini.set(true);
                              patchDraft({ aiAssetProvider });
                            }}
                          />
                        </View>
                      </View>

                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Providers</Text>
                        <If when={!anyAiCardShown()}>
                          <View class={SETTINGS_CARD}>
                            <View class="py-2.5">
                              <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                                No provider configured. API keys are stored locally on this Mac.
                              </Text>
                            </View>
                            <View class="flex-row flex-wrap items-center gap-2 border-t border-hairline py-2.5">
                              <AddProviderButton
                                testID="ai-assets-add-xai"
                                provider="xAI"
                                onPress={() => addAiProvider("xai")}
                              />
                              <AddProviderButton
                                testID="ai-assets-add-fal"
                                provider="fal.ai"
                                onPress={() => addAiProvider("fal")}
                              />
                              <AddProviderButton
                                testID="ai-assets-add-gemini"
                                provider="Gemini"
                                onPress={() => addAiProvider("gemini")}
                              />
                            </View>
                          </View>
                        </If>

                        <If when={showXaiCard()}>
                          <AiProviderCard
                            title="xAI Grok Imagine"
                            removeLabel="Remove xAI"
                            keyLabel="xAI API key"
                            keyPlaceholder="xai-..."
                            keyValue={xaiKeyVal()}
                            revealed={revealXaiKey()}
                            onToggleReveal={() => revealXaiKey.update((v) => !v)}
                            onKeyChange={(xaiApiKey) => patchDraft({ xaiApiKey })}
                            modelLabel="xAI model"
                            modelPlaceholder="grok-imagine-image-2.0"
                            modelValue={xaiModelVal()}
                            onModelChange={(xaiModel) => patchDraft({ xaiModel })}
                            onRemove={() => removeAiProvider("xai")}
                          />
                        </If>

                        <If when={showFalCard()}>
                          <AiProviderCard
                            title="fal.ai"
                            removeLabel="Remove fal.ai"
                            keyLabel="fal.ai API key"
                            keyPlaceholder="fal_... or key_id:key_secret"
                            keyValue={draft().falApiKey}
                            revealed={revealFalKey()}
                            onToggleReveal={() => revealFalKey.update((v) => !v)}
                            onKeyChange={(falApiKey) => patchDraft({ falApiKey })}
                            modelLabel="fal.ai model"
                            modelPlaceholder="fal-ai/nano-banana-2"
                            modelValue={draft().falModel}
                            onModelChange={(falModel) => patchDraft({ falModel })}
                            onRemove={() => removeAiProvider("fal")}
                          />
                        </If>

                        <If when={showGeminiCard()}>
                          <AiProviderCard
                            title="Gemini"
                            removeLabel="Remove Gemini"
                            keyLabel="Gemini API key"
                            keyPlaceholder="AIza..."
                            keyValue={draft().geminiApiKey}
                            revealed={revealGeminiKey()}
                            onToggleReveal={() => revealGeminiKey.update((v) => !v)}
                            onKeyChange={(geminiApiKey) => patchDraft({ geminiApiKey })}
                            modelLabel="Gemini model"
                            modelPlaceholder="gemini-3.1-flash-image"
                            modelValue={draft().geminiModel}
                            onModelChange={(geminiModel) => patchDraft({ geminiModel })}
                            onRemove={() => removeAiProvider("gemini")}
                          />
                        </If>

                        <If when={anyAiCardShown() && someAiCardHidden()}>
                          <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
                            <If when={!showXaiCard()}>
                              <AddProviderButton
                                testID="ai-assets-add-xai"
                                provider="xAI"
                                onPress={() => addAiProvider("xai")}
                              />
                            </If>
                            <If when={!showFalCard()}>
                              <AddProviderButton
                                testID="ai-assets-add-fal"
                                provider="fal.ai"
                                onPress={() => addAiProvider("fal")}
                              />
                            </If>
                            <If when={!showGeminiCard()}>
                              <AddProviderButton
                                testID="ai-assets-add-gemini"
                                provider="Gemini"
                                onPress={() => addAiProvider("gemini")}
                              />
                            </If>
                          </View>
                        </If>
                      </View>
                    </If>

                    <If when={tab() === "storage"}>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Directories</Text>
                        <View class={SETTINGS_CARD}>
                          <SettingsInputRow label="Projects root" inline={inlineChoices()}>
                            <UiInput accessibilityLabel="Projects root" value={draft().projectsRoot} placeholder={currentDesignRoot()} onChange={(projectsRoot) => patchDraft({ projectsRoot })} />
                          </SettingsInputRow>
                          <SettingsInputRow label="Assets root" inline={inlineChoices()} divider>
                            <UiInput accessibilityLabel="Assets root" value={draft().assetsRoot} placeholder={nativeResolveAssetRoot()} onChange={(assetsRoot) => patchDraft({ assetsRoot })} />
                          </SettingsInputRow>
                          <SettingsInputRow label="Cache root" inline={inlineChoices()} divider>
                            <UiInput accessibilityLabel="Cache root" value={draft().cacheRoot} placeholder={nativeResolveCacheRoot()} onChange={(cacheRoot) => patchDraft({ cacheRoot })} />
                          </SettingsInputRow>
                        </View>
                      </View>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Local frame server</Text>
                        <View class={SETTINGS_CARD}>
                          <View class="h-10 flex-row items-center gap-2">
                            <Text class="w-[96px] shrink-0 text-foreground text-(--type-body-size)/(--type-body-leading)">Endpoint</Text>
                            <Text class="flex-1 min-w-0 font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">
                              {currentFrameServerOrigin() ?? "Stopped"}
                            </Text>
                            <If when={!currentFrameServerOrigin()}>
                              <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
                                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">Offline</Text>
                              </View>
                            </If>
                            <Button
                              accessibilityLabel="Restart local frame server"
                              tooltip={toolTooltip("Restart")}
                              onPress={() => restartFrameServer()}
                              class="size-6 shrink-0 items-center justify-center rounded-md hover:bg-field active:scale-[0.96] transition-transform duration-150"
                            >
                              <UiIcon name="RefreshCw" size={12.5} tone="icon-muted" />
                            </Button>
                          </View>
                        </View>
                      </View>
                      <View class="gap-2">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Config files</Text>
                        <View class={SETTINGS_CARD}>
                          <View class="h-10 flex-row items-center gap-2">
                            <Text class="w-[96px] shrink-0 text-foreground text-(--type-body-size)/(--type-body-leading)">Settings</Text>
                            <Text class="flex-1 min-w-0 font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">{formatAgentCommand(configFiles.settings)}</Text>
                          </View>
                          <View class="h-10 flex-row items-center gap-2 border-t border-hairline">
                            <Text class="w-[96px] shrink-0 text-foreground text-(--type-body-size)/(--type-body-leading)">Secrets</Text>
                            <Text class="flex-1 min-w-0 font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">{formatAgentCommand(configFiles.secrets)}</Text>
                          </View>
                        </View>
                      </View>
                    </If>

                    <If when={tab() === "shortcuts"}>
                      <Each of={shortcutGroups} key={(group) => group.title}>
                        {(group) => (
                          <View class="gap-2">
                            <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>{group().title}</Text>
                            <View class={SETTINGS_CARD}>
                              <Each of={group().rows} key={(row) => row.label}>
                                {(row, index) => (
                                  <View class="h-9 flex-row items-center justify-between gap-3" classList={{ "border-t border-hairline": index() > 0 }}>
                                    <Text class="flex-1 min-w-0 text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1">{row().label}</Text>
                                    <View class="shrink-0 rounded bg-field border border-hairline px-1.5 py-0.5">
                                      <Text class="font-mono text-[11px]/[15px] text-muted-foreground tabular-nums">{row().keys}</Text>
                                    </View>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </View>
                        )}
                      </Each>
                    </If>

                    <If when={tab() === "updates"}>
                      <UpdatesTab
                        autoCheckUpdates={draft().autoCheckUpdates !== false}
                        channel={normalizeUpdateChannel(draft().updateChannel)}
                        onAutoCheckChange={(enabled) => {
                          patchDraft({ autoCheckUpdates: enabled });
                          void setAutoCheckUpdates(enabled);
                        }}
                        onChannelChange={(channel) => {
                          patchDraft({ updateChannel: channel });
                          void setUpdateChannel(channel);
                        }}
                        onSkipVersion={(version) => {
                          patchDraft({ skippedUpdateVersion: version });
                          void skipUpdateVersion(version);
                        }}
                      />
                    </If>
                  </View>
                </Scroll>
              )}
            </Each>
          </View>
        </View>

        <View class="h-12 shrink-0 flex-row items-center justify-end gap-2 border-t border-hairline px-4">
          <UiButton label="Cancel" onPress={closeSettingsDialog} />
          <UiButton label="Save" accessibilityLabel="Save settings" variant="primary" disabled={saving()} onPress={() => void handleSave()} />
        </View>
      </View>
    </Dialog>
  );
}
