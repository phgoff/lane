import { cleanup, Clipboard, computed, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import type { AcpHarnessInfo } from "../bridge/acp";
import { agentHarnesses, openSettingsDialog, refreshAgentHarnesses } from "../store";
import { HarnessIcon, isWindowsOs, toolTooltip, UiButton, UiIcon, UiIconButton, SQUIRCLE } from "../ui";

const FALLBACK_INSTALL_COMMANDS: Readonly<Record<string, string>> = {
  codex: "npm i -g @openai/codex",
  opencode: "npm i -g opencode-ai",
  antigravity: "https://antigravity.google",
  pi: "npm i -g pi-acp",
};

function installCommandFor(harness: AcpHarnessInfo): string {
  const hint = harness.installHint?.trim();
  if (hint) return hint;
  if (harness.id === "claude") {
    return isWindowsOs() ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash";
  }
  if (harness.id === "grok") {
    return isWindowsOs() ? "https://grok.com/product/build" : "curl -fsSL https://grok.com/product/build/install.sh | bash";
  }
  return FALLBACK_INSTALL_COMMANDS[harness.id] ?? harness.command;
}

function HarnessInstallRow(props: {
  harness: AcpHarnessInfo; separated: boolean; copied: boolean; onCopy: (id: string, command: string) => void;
}) {
  const command = () => installCommandFor(props.harness);
  return (
    <View
      testID={`agent-setup-row-${props.harness.id}`}
      class="h-7 flex-row items-center gap-2"
      classList={{ "border-t border-hairline": props.separated }}
    >
      <View class="shrink-0">
        <HarnessIcon harness={props.harness.id} size={14} />
      </View>
      <Text class="w-24 shrink-0 text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
        {props.harness.label}
      </Text>
      <Button
        testID={`agent-setup-copy-${props.harness.id}`}
        accessibilityLabel={`Copy ${props.harness.label} install command`}
        tooltip={toolTooltip(props.copied ? "Copied" : "Copy install command")}
        onPress={() => props.onCopy(props.harness.id, command())}
        class="h-6 flex-1 min-w-0 flex-row items-center justify-between gap-1.5 rounded-md px-1.5 hover:bg-muted active:scale-[0.98] transition-transform duration-150"
      >
        <Text class="min-w-0 flex-1 font-mono text-[11.5px]/[16px] text-muted-foreground line-clamp-1">{command()}</Text>
        <If when={props.copied} else={<UiIcon name="Copy" size={11.5} tone="icon-muted" />}>
          <View class="shrink-0 flex-row items-center gap-1">
            <UiIcon name="Check" size={11.5} tone="live" />
            <Text class="text-live text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">Copied</Text>
          </View>
        </If>
      </Button>
    </View>
  );
}

export function AgentSetupBanner() {
  const dismissed = signal(false);
  const copiedId = signal<string | null>(null);
  const recheckNote = signal("");
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;

  cleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    if (recheckTimer !== undefined) clearTimeout(recheckTimer);
  });

  const visible = computed(() => {
    if (dismissed()) return false;
    const harnesses = agentHarnesses();
    return harnesses.length > 0 && !harnesses.some((h) => h.available);
  });

  const rows = computed(() => {
    const list = agentHarnesses();
    const builtIn = list.filter((h) => !h.custom);
    return builtIn.length > 0 ? builtIn : list;
  });

  const copyCommand = (id: string, command: string) => {
    if (!command) return;
    try { void Clipboard.writeText(command); } catch {}
    copiedId.set(id);
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { if (copiedId() === id) copiedId.set(null); }, 1500);
  };

  const handleRecheck = () => {
    if (refreshAgentHarnesses().some((h) => h.available)) { recheckNote.set(""); return; }
    recheckNote.set("No CLI found yet");
    if (recheckTimer !== undefined) clearTimeout(recheckTimer);
    recheckTimer = setTimeout(() => recheckNote.set(""), 2500);
  };

  return (
    <If when={visible()}>
      <View testID="agent-setup-banner" class={`shrink-0 gap-2.5 rounded-[10px] ${SQUIRCLE} border border-hairline bg-card p-3.5`}>
        <View class="flex-row items-start justify-between gap-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
              Connect an agent CLI to design with AI
            </Text>
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
              Install any supported CLI below, then click Recheck. You can still inspect and export projects without one.
            </Text>
          </View>
          <UiIconButton
            testID="dismiss-agent-setup-banner" icon="X" size={12.5} class="size-6"
            accessibilityLabel="Dismiss agent setup banner" tooltip="Dismiss"
            onPress={() => dismissed.set(true)}
          />
        </View>
        <View>
          <Each of={rows()} key={(harness) => harness.id}>
            {(harness, index) => (
              <HarnessInstallRow harness={harness()} separated={index() > 0} copied={copiedId() === harness().id} onCopy={copyCommand} />
            )}
          </Each>
        </View>
        <View class="flex-row items-center justify-between gap-2 pt-0.5">
          <View class="flex-row items-center gap-1.5">
            <UiButton testID="recheck-agent-harnesses-btn" label="Recheck" icon="RefreshCw" size="sm" onPress={handleRecheck} />
            <UiButton testID="agent-setup-open-settings-btn" label="Open Settings" icon="Sliders" size="sm" variant="ghost" onPress={() => openSettingsDialog("agents")} />
          </View>
          <If when={Boolean(recheckNote())}>
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1">{recheckNote()}</Text>
          </If>
        </View>
      </View>
    </If>
  );
}
