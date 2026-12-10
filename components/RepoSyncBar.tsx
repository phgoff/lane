import { computed, signal, Text, token, View } from "nsh";
import {
  exportFramesToLinkedRepo,
  inspectLocalRepo,
  linkProjectRepo,
  pickLocalDirectory,
  pullRepoTokens,
  type RepoProfile,
} from "../store/workspace-extras";
import { basenamePath, UiButton, UiIcon, SQUIRCLE } from "../ui";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";

function formatStack(profile: RepoProfile | null): string {
  if (!profile) return "";
  return [profile.framework, profile.styling].filter((part) => part.length > 0).join(" · ");
}

export function RepoSyncBar(props: {
  slug: string;
  linkedRepo?: string | null;
  frameIds: string[];
  format: string;
  theme: "light" | "dark";
  onSynced?: () => void;
}) {
  const busy = signal(false);
  const feedback = signal<{ text: string; tone: "muted" | "error" } | null>(null);
  const linkedPath = () => props.linkedRepo?.trim() || null;

  const profile = computed<RepoProfile | null>(() => {
    const dir = linkedPath();
    if (!dir) return null;
    const res = inspectLocalRepo(dir);
    return res.ok ? res.data : null;
  });

  const stackPill = () => formatStack(profile());
  const branchPill = () => profile()?.branch?.trim() || "";

  const setResult = (ok: boolean, text: string) => {
    feedback.set({ text, tone: ok ? "muted" : "error" });
    if (ok) props.onSynced?.();
  };

  const handleLink = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      const picked = await pickLocalDirectory("Link local repository", linkedPath() ?? "");
      if (!picked) return;
      const res = linkProjectRepo(props.slug, picked);
      setResult(res.ok, res.ok ? `Linked ${basenamePath(picked)}.` : res.error);
    } finally {
      busy.set(false);
    }
  };

  const handlePullTokens = () => {
    const dir = linkedPath();
    if (!dir || busy()) return;
    const res = pullRepoTokens(props.slug, dir);
    if (!res.ok) { setResult(false, res.error); return; }
    const n = res.data.tokenCount;
    setResult(true, n > 0 ? `Pulled ${n} ${n === 1 ? "token" : "tokens"} from repo.` : "Synced tokens from repo.");
  };

  const handleExport = () => {
    const dir = linkedPath();
    if (!dir || busy() || props.frameIds.length === 0) return;
    const res = exportFramesToLinkedRepo(props.slug, props.frameIds, props.format, props.theme, true, dir);
    if (!res.ok) { setResult(false, res.error); return; }
    const n = res.data.writtenPaths.length;
    const w = res.data.warnings.length;
    const base = `Synced ${n} ${n === 1 ? "file" : "files"} to repo.`;
    setResult(true, w > 0 ? `${base} ${w} ${w === 1 ? "warning" : "warnings"}.` : base);
  };

  const handleUnlink = () => {
    if (busy()) return;
    const res = linkProjectRepo(props.slug, null);
    setResult(res.ok, res.ok ? "Unlinked local repository." : res.error);
  };

  return (
    <View testID="repo-sync-bar" class={`gap-2 rounded-xl ${SQUIRCLE} border border-hairline bg-card px-3 py-2.5`}>
      <If
        when={linkedPath()}
        else={
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0 flex-row items-center gap-2">
              <UiIcon name="Terminal" size={13} tone="icon-muted" />
              <Text class={`flex-1 text-foreground ${CTRL} line-clamp-1 font-[${token("weight-emphasis")}]`}>
                Sync with local repo
              </Text>
            </View>
            <UiButton testID="repo-link-btn" label="Link folder…" size="sm" variant="secondary" disabled={busy()} onPress={() => { void handleLink(); }} />
          </View>
        }
      >
        {(repo) => (
          <View class="gap-2">
            <View class="flex-row items-center gap-1.5 min-w-0">
              <UiIcon name="Terminal" size={13} tone="icon" />
              <Text class={`min-w-0 shrink text-foreground ${CTRL} line-clamp-1 font-[${token("weight-emphasis")}]`}>
                {basenamePath(repo())}
              </Text>
              <If when={Boolean(stackPill())}>
                <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
                  <Text class={`text-muted-foreground ${CAP} line-clamp-1`}>{stackPill()}</Text>
                </View>
              </If>
              <If when={Boolean(branchPill())}>
                <View class="shrink-0 rounded-md bg-field px-1.5 py-0.5">
                  <Text class={`text-muted-foreground ${CAP} line-clamp-1`}>{branchPill()}</Text>
                </View>
              </If>
            </View>
            <View class="flex-row items-center justify-between gap-1.5">
              <View class="flex-row items-center gap-1.5">
                <UiButton testID="repo-pull-tokens-btn" label="Pull tokens" icon="Download" size="sm" variant="secondary" disabled={busy()} onPress={handlePullTokens} />
                <UiButton testID="repo-export-btn" label="Sync to repo" icon="Upload" size="sm" variant="secondary" disabled={busy() || props.frameIds.length === 0} onPress={handleExport} />
              </View>
              <UiButton testID="repo-unlink-btn" label="Unlink" size="sm" variant="ghost" disabled={busy()} onPress={handleUnlink} />
            </View>
          </View>
        )}
      </If>
      <If when={feedback()}>
        {(msg) => (
          <Text class={`${CAP} tabular-nums line-clamp-2 ${msg().tone === "error" ? "text-destructive" : "text-muted-foreground"}`}>
            {msg().text}
          </Text>
        )}
      </If>
    </View>
  );
}
