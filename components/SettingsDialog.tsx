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
  agentHarnesses,
  applyAgentSettings,
  closeSettingsDialog,
  currentDesignRoot,
  currentFrameServerOrigin,
  hydrateCatalogCache,
  INSPECTOR_SHORTCUTS,
  modelsForHarness,
  REASONING_EFFORTS,
  refreshAgentHarnesses,
  restartFrameServer,
  setSaveStatus,
  showToast,
} from "../store";
import { HarnessIcon, toolTooltip, UiButton, UiIcon, UiIconButton, UiInput, UiSelect } from "../ui";
import { ThinkingOrb } from "../ui/ThinkingOrb";
import { HARNESS_ICON_OPTIONS } from "../ui/Icons";

const AGENT_ROW_ICON_SIZE = 18;

const TABS = [
  { id: "general", label: "General", icon: "Sliders" },
  { id: "agents", label: "Agents & ACP", icon: "Terminal" },
  { id: "mcp", label: "MCP Servers", icon: "Globe" },
  { id: "ai-assets", label: "AI Assets", icon: "Sparkles" },
  { id: "storage", label: "Storage & Paths", icon: "Archive" },
  { id: "shortcuts", label: "Shortcuts", icon: "Command" },
] as const;
type Tab = (typeof TABS)[number]["id"];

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
};

const AI_ASSET_PROVIDERS: SelectItem[] = [
  { value: "none", title: "Prompt only" },
  { value: "xai", title: "xAI Grok Imagine" },
  { value: "fal", title: "fal.ai" },
  { value: "gemini", title: "Gemini" },
];

const SHORTCUTS = [
  { title: "Canvas", rows: [
    { label: "Select, pan, comment, or preview", keys: "V / H / C / P" },
    { label: "Fit canvas to frames", keys: "⇧1" },
    { label: "Zoom in, out, or reset", keys: "⌘+ / ⌘− / ⌘0" },
    { label: "Nudge selection by 1 or 10 px", keys: "Arrows / ⇧ Arrows" },
    { label: "Copy, cut, or paste the selection", keys: "⌘C / ⌘X / ⌘V" },
    { label: "Duplicate selection", keys: "⌘D" },
    { label: "Delete selection", keys: "⌫" },
    { label: "Undo or redo", keys: "⌘Z / ⇧⌘Z" },
    { label: "Exit tool or clear selection", keys: "Esc" },
  ] },
  { title: "App", rows: [
    { label: "Command palette", keys: "⌘K" },
    { label: "Settings", keys: "⌘," },
    ...INSPECTOR_SHORTCUTS.map(({ label, shortcut }) => ({ label: `Open ${label} tab`, keys: keymap.label(shortcut) })),
    { label: "Toggle agent chat", keys: "⌘\\ / ⌘J" },
    { label: "Toggle Race Board", keys: "⌘R" },
    { label: "Toggle inspector", keys: "⇧⌘I" },
    { label: "Queue a message during a turn", keys: "⌘↵" },
    { label: "Switch light or dark appearance", keys: "⇧⌘D" },
    { label: "Reload projects", keys: "⇧⌘R" },
  ] },
];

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
              "border-transparent": !!props.alignEnd,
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

function SettingsChoiceRow(props: SettingsSelectProps & { detail?: string; inline: boolean }) {
  return (
    <View class="gap-2 border-b border-hairline py-3" classList={{ "flex-row items-center": props.inline }}>
      <View class="min-w-0 gap-1" classList={{ "flex-1": props.inline }}>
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

function StatusLabel(props: { text: string; active?: boolean }) {
  return (
    <View class="shrink-0 flex-row items-center gap-1.5">
      <View
        class="size-1.5 rounded-full"
        classList={{ "bg-live": props.active, "bg-muted-foreground": !props.active }}
      />
      <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">{props.text}</Text>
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
  const tab = signal<Tab>("general");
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
        tab.set("agents");
        applyHarnessEdit();
      }
      if (serverEditor()) {
        tab.set("mcp");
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
                  onPress={() => tab.set(section().id)}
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
                      <View>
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
                        <View class="flex-row items-center justify-between gap-2 border-b border-hairline py-3">
                          <Text class="flex-1 text-foreground text-(--type-body-size)/(--type-body-leading)">Auto-approve file writes</Text>
                          <SettingsToggle label="Auto-approve file writes" value={draft().autoApprove} onChange={(autoApprove) => patchDraft({ autoApprove })} />
                        </View>
                        <View class="flex-row items-center justify-between gap-2 py-3">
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
                          <View class="rounded-xl corner-squircle border border-hairline bg-card px-3.5">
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
                            <View class="gap-3 rounded-lg border border-hairline bg-card p-3">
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
                          <View class="rounded-xl corner-squircle border border-hairline bg-card px-3.5 py-2.5">
                            <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">No custom agents added.</Text>
                          </View>
                        </If>
                        <If when={draft().customHarnesses.filter((item) => item.id !== harnessEditor()?.id).length > 0}>
                          <View class="rounded-xl corner-squircle border border-hairline bg-card px-3.5">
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
                          <View
                            testID="builtin-mcp-card"
                            class="gap-2.5 rounded-lg border border-hairline bg-card px-3 py-2.5"
                          >
                            <View class="flex-row items-center gap-2">
                              <View class="flex-1 min-w-0 gap-1">
                                <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Built-in Lane MCP</Text>
                                <Text class="text-muted-foreground font-mono text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                  {mcpEndpoint()}
                                </Text>
                                <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">
                                  get_context · apply_changes · get_design_spec · get_design_tokens · get_design_screenshot
                                </Text>
                              </View>
                              <StatusLabel active={Boolean(builtinMcpUrl())} text={builtinMcpUrl() ? "Running" : "Offline"} />
                            </View>
                            <View class="flex-row flex-wrap items-center gap-1.5 border-t border-hairline pt-2">
                              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) pr-1">
                                Connect IDE:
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
                                variant="ghost"
                                onPress={() =>
                                  copyMcpSnippet("url", "MCP URL", mcpEndpoint())
                                }
                              />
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
                            <View class="gap-3 rounded-lg border border-hairline bg-card p-3">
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
                          <Text class="text-muted-foreground text-(--type-body-size)/(--type-body-leading)">No external servers added.</Text>
                        </If>
                        <Each of={draft().mcpServers.filter((item) => item.id !== serverEditor()?.id)} key={(server) => server.id}>
                          {(server) => (
                            <View class="rounded-lg border border-hairline bg-card px-3">
                              <View class="flex-row items-center justify-between gap-3 py-2.5">
                                <Text class="flex-1 min-w-0 text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1">{server().name}</Text>
                                <SettingsToggle label={"Enable " + server().name} value={server().enabled} onChange={(enabled) => {
                                  patchDraft({ mcpServers: updateEntry(draft().mcpServers, { ...server(), enabled }) });
                                }} />
                              </View>
                              <View class="gap-1.5 border-t border-hairline py-2">
                                <View class="flex-row items-center gap-2">
                                  <Text class="flex-1 min-w-0 text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">{server().transport === "stdio" ? server().command : server().url}</Text>
                                  <Button
                                    accessibilityLabel={testing() === server().id ? `Testing ${server().name}` : `Test ${server().name}`}
                                    tooltip={toolTooltip(testing() === server().id ? "Testing…" : "Test")}
                                    disabled={testing() !== null}
                                    onPress={() => void testServer(server)}
                                    class="size-7 shrink-0 items-center justify-center bg-transparent hover:bg-field active:scale-[0.97] active:bg-selection-row disabled:opacity-40 rounded-md corner-squircle"
                                  >
                                    <If
                                      when={testing() === server().id}
                                      else={<UiIcon name="Play" size={13} tone="icon" />}
                                    >
                                      <ThinkingOrb active state="working" size={14} />
                                    </If>
                                  </Button>
                                  <UiIconButton
                                    icon="Pencil"
                                    size={13}
                                    accessibilityLabel={`Edit ${server().name}`}
                                    tooltip="Edit"
                                    disabled={Boolean(serverEditor())}
                                    onPress={() => editServer(server())}
                                  />
                                  <UiIconButton icon="Trash2" accessibilityLabel={"Delete " + server().name} onPress={() => {
                                    const id = server().id;
                                    patchDraft({ mcpServers: draft().mcpServers.filter((item) => item.id !== id) });
                                  }} />
                                </View>
                                {serverResult(server().id)}
                              </View>
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>

                    <If when={tab() === "ai-assets"}>
                      <SettingsChoiceRow
                        inline={inlineChoices()}
                        label="Image generation"
                        detail="Lane builds prompts locally from your project tokens. Add an xAI, fal.ai, or Gemini key to generate or edit images directly."
                        value={draft().aiAssetProvider || "none"}
                        items={AI_ASSET_PROVIDERS}
                        onChange={(aiAssetProvider) => {
                          if (aiAssetProvider === "xai") addedXai.set(true);
                          if (aiAssetProvider === "fal") addedFal.set(true);
                          if (aiAssetProvider === "gemini") addedGemini.set(true);
                          patchDraft({ aiAssetProvider });
                        }}
                      />

                      <If when={!anyAiCardShown()}>
                        <View class="rounded-lg border border-hairline bg-card px-3">
                          <View class="flex-row items-center justify-between gap-3 py-2.5">
                            <Text class="flex-1 min-w-0 text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                              Add an xAI Grok Imagine, fal.ai, or Gemini key to generate and edit images directly. Keys stay on this Mac.
                            </Text>
                            <StatusLabel active={false} text="Prompt only" />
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
                        <View class="rounded-lg border border-hairline bg-card px-3">
                          <View class="flex-row items-center justify-between gap-2 py-2">
                            <View class="flex-row items-center gap-2.5">
                              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}] line-clamp-1`}>xAI Grok Imagine</Text>
                              <StatusLabel
                                active={Boolean(xaiKeyVal().trim())}
                                text={xaiKeyVal().trim() ? "Key saved" : "Key needed"}
                              />
                            </View>
                            <UiIconButton
                              icon="Trash2"
                              accessibilityLabel="Remove xAI"
                              tooltip="Remove"
                              onPress={() => removeAiProvider("xai")}
                            />
                          </View>
                          <View class="gap-3 border-t border-hairline py-3">
                            <SettingsField label="API key">
                              <SecretInput
                                accessibilityLabel="xAI API key"
                                placeholder="xai-..."
                                value={xaiKeyVal()}
                                revealed={revealXaiKey()}
                                onToggleReveal={() => revealXaiKey.update((v) => !v)}
                                onChange={(xaiApiKey) => patchDraft({ xaiApiKey })}
                              />
                            </SettingsField>
                            <SettingsField label="Model">
                              <UiInput
                                accessibilityLabel="xAI model"
                                placeholder="grok-imagine-image-2.0"
                                value={xaiModelVal()}
                                onChange={(xaiModel) => patchDraft({ xaiModel })}
                              />
                            </SettingsField>
                          </View>
                        </View>
                      </If>

                      <If when={showFalCard()}>
                        <View class="rounded-lg border border-hairline bg-card px-3">
                          <View class="flex-row items-center justify-between gap-2 py-2">
                            <View class="flex-row items-center gap-2.5">
                              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}] line-clamp-1`}>fal.ai</Text>
                              <StatusLabel
                                active={Boolean(draft().falApiKey.trim())}
                                text={draft().falApiKey.trim() ? "Key saved" : "Key needed"}
                              />
                            </View>
                            <UiIconButton
                              icon="Trash2"
                              accessibilityLabel="Remove fal.ai"
                              tooltip="Remove"
                              onPress={() => removeAiProvider("fal")}
                            />
                          </View>
                          <View class="gap-3 border-t border-hairline py-3">
                            <SettingsField label="API key">
                              <SecretInput
                                accessibilityLabel="fal.ai API key"
                                placeholder="fal_... or key_id:key_secret"
                                value={draft().falApiKey}
                                revealed={revealFalKey()}
                                onToggleReveal={() => revealFalKey.update((v) => !v)}
                                onChange={(falApiKey) => patchDraft({ falApiKey })}
                              />
                            </SettingsField>
                            <SettingsField label="Model">
                              <UiInput
                                accessibilityLabel="fal.ai model"
                                placeholder="fal-ai/nano-banana-2"
                                value={draft().falModel}
                                onChange={(falModel) => patchDraft({ falModel })}
                              />
                            </SettingsField>
                          </View>
                        </View>
                      </If>

                      <If when={showGeminiCard()}>
                        <View class="rounded-lg border border-hairline bg-card px-3">
                          <View class="flex-row items-center justify-between gap-2 py-2">
                            <View class="flex-row items-center gap-2.5">
                              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}] line-clamp-1`}>Gemini</Text>
                              <StatusLabel
                                active={Boolean(draft().geminiApiKey.trim())}
                                text={draft().geminiApiKey.trim() ? "Key saved" : "Key needed"}
                              />
                            </View>
                            <UiIconButton
                              icon="Trash2"
                              accessibilityLabel="Remove Gemini"
                              tooltip="Remove"
                              onPress={() => removeAiProvider("gemini")}
                            />
                          </View>
                          <View class="gap-3 border-t border-hairline py-3">
                            <SettingsField label="API key">
                              <SecretInput
                                accessibilityLabel="Gemini API key"
                                placeholder="AIza..."
                                value={draft().geminiApiKey}
                                revealed={revealGeminiKey()}
                                onToggleReveal={() => revealGeminiKey.update((v) => !v)}
                                onChange={(geminiApiKey) => patchDraft({ geminiApiKey })}
                              />
                            </SettingsField>
                            <SettingsField label="Model">
                              <UiInput
                                accessibilityLabel="Gemini model"
                                placeholder="gemini-3.1-flash-image"
                                value={draft().geminiModel}
                                onChange={(geminiModel) => patchDraft({ geminiModel })}
                              />
                            </SettingsField>
                          </View>
                        </View>
                      </If>

                      <If when={anyAiCardShown() && someAiCardHidden()}>
                        <View class="flex-row flex-wrap items-center gap-2">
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
                    </If>

                    <If when={tab() === "storage"}>
                      <SettingsField label="Projects root">
                        <UiInput accessibilityLabel="Projects root" value={draft().projectsRoot} placeholder={currentDesignRoot()} onChange={(projectsRoot) => patchDraft({ projectsRoot })} />
                      </SettingsField>
                      <SettingsField label="Assets root">
                        <UiInput accessibilityLabel="Assets root" value={draft().assetsRoot} placeholder={nativeResolveAssetRoot()} onChange={(assetsRoot) => patchDraft({ assetsRoot })} />
                      </SettingsField>
                      <SettingsField label="Cache root">
                        <UiInput accessibilityLabel="Cache root" value={draft().cacheRoot} placeholder={nativeResolveCacheRoot()} onChange={(cacheRoot) => patchDraft({ cacheRoot })} />
                      </SettingsField>
                      <View class="rounded-lg border border-hairline bg-card px-3">
                        <View class="flex-row items-center justify-between gap-3 py-2">
                          <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Local frame server</Text>
                          <UiIconButton icon="RefreshCw" size={13.5} tooltip="Restart" accessibilityLabel="Restart local frame server" onPress={() => restartFrameServer()} />
                        </View>
                        <View class="flex-row items-center justify-between gap-2 border-t border-hairline py-2.5">
                          <Text class="flex-1 min-w-0 text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">{currentFrameServerOrigin() ?? "Stopped"}</Text>
                          <StatusLabel active={Boolean(currentFrameServerOrigin())} text={currentFrameServerOrigin() ? "Running" : "Offline"} />
                        </View>
                      </View>
                      <View class="gap-1 border-t border-hairline pt-3">
                        <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>Config files</Text>
                        <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">{configFiles.settings}</Text>
                        <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">{configFiles.secrets}</Text>
                      </View>
                    </If>

                    <If when={tab() === "shortcuts"}>
                      <Each of={SHORTCUTS} key={(group) => group.title}>
                        {(group) => (
                          <View class="gap-1.5">
                            <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>{group().title}</Text>
                            <View class="rounded-lg border border-hairline bg-card px-3">
                              <Each of={group().rows} key={(row) => row.label}>
                                {(row, index) => (
                                  <View class="flex-row items-center gap-3 py-2" classList={{ "border-t border-hairline": index() > 0 }}>
                                    <Text class="flex-1 min-w-0 text-foreground text-(--type-body-size)/(--type-body-leading)">{row().label}</Text>
                                    <Text class="shrink-0 text-muted-foreground text-(--type-control-size)/(--type-control-leading) tabular-nums">{row().keys}</Text>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </View>
                        )}
                      </Each>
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
