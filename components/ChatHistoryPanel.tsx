import { computed, List, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { activeChatSessionId, chatSessionsForProject, deleteChatSession, renameChatSession, selectChatSession, toggleChatSessionArchived } from "../store";
import type { ChatSession } from "../types";
import { type IconName, UiButton, UiConfirmDelete, UiIcon, UiInput, SQUIRCLE } from "../ui";
import { assertNever } from "../ui/activity-classifier";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";

type SessionHoverAction = "rename" | "archive" | "delete";
interface SessionActionDef {
  kind: SessionHoverAction; icon: (s: ChatSession) => IconName; label: (s: ChatSession) => string; hoverTone: "foreground" | "destructive";
}

const SESSION_ACTIONS: ReadonlyArray<SessionActionDef> = [
  { kind: "rename", icon: () => "Pencil", label: () => "Rename", hoverTone: "foreground" },
  { kind: "archive", icon: (s) => (s.archived ? "Undo2" : "Archive"), label: (s) => (s.archived ? "Restore" : "Archive"), hoverTone: "foreground" },
];

const captionCls = "text-(--type-caption-size)/(--type-caption-leading)";
const controlCls = "text-(--type-control-size)/(--type-control-leading)";

function since(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return days < 7 ? `${days}d ago` : new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function sessionSubtitle(session: ChatSession): string {
  const turns = session.messages.filter((m) => m.role === "user").length;
  const base = `${turns} ${turns === 1 ? "turn" : "turns"} · ${since(session.updatedAt)}`;
  return session.archived ? `${base} · archived` : base;
}

function displaySessionTitle(session: ChatSession): string {
  const raw = session.title;
  if (raw.length === 44 && !raw.endsWith("…")) {
    const firstUser = session.messages.find((m) => m.role === "user")?.content.replace(/\s+/g, " ").trim();
    if (firstUser && firstUser.startsWith(raw) && firstUser.length > 44) return firstUser;
  }
  return raw;
}

function emptyHistoryCopy(hasQuery: boolean, archived: boolean): { icon: IconName; title: string; subtitle: string } {
  if (hasQuery) return { icon: "Search", title: "No matching threads", subtitle: "Try a different keyword or clear the filter." };
  if (archived) return { icon: "MessageSquare", title: "No archived threads", subtitle: "Archived conversations will appear here." };
  return { icon: "MessageSquare", title: "No history yet", subtitle: "Past conversations for this project appear here." };
}

export function ChatHistoryPanel(props: { slug: string; onSelectSession: () => void; onNewChat: () => void }) {
  const search = signal("");
  const showArchived = signal(false);
  const renaming = signal<{ id: string; draft: string } | null>(null);
  const hovered = signal<{ id: string; action?: SessionHoverAction } | null>(null);
  const armedDeleteId = signal<string | null>(null);

  const filteredSessions = computed(() => {
    const q = search().trim().toLowerCase();
    const list = chatSessionsForProject(props.slug, showArchived());
    return q ? list.filter((s) => s.title.toLowerCase().includes(q)) : list;
  });
  const emptyCopy = computed(() => emptyHistoryCopy(search().trim().length > 0, showArchived()));

  const commitRename = () => {
    const state = renaming();
    if (!state) return;
    const next = state.draft.trim();
    if (next) renameChatSession(props.slug, state.id, next);
    renaming.set(null);
  };

  const runSessionAction = (kind: SessionHoverAction, session: ChatSession) => {
    switch (kind) {
      case "rename": renaming.set({ id: session.id, draft: session.title }); return;
      case "archive": toggleChatSessionArchived(props.slug, session.id); return;
      case "delete": deleteChatSession(props.slug, session.id); return;
      default: assertNever(kind);
    }
  };

  return (
    <View class="flex-1 min-h-0 gap-2 pt-2.5" testID="chat-history-panel">
      <View class="px-3">
        <UiInput value={search()} onChange={(v) => search.set(v)} icon="Search" placeholder="Filter history…" accessibilityLabel="Filter history" />
      </View>

      <If
        when={filteredSessions().length > 0}
        else={
          <View class="flex-1 min-h-0 items-center justify-center px-6 py-10 gap-2.5">
            <View class="size-9 rounded-full bg-field items-center justify-center">
              <UiIcon name={emptyCopy().icon} size={15} tone="icon-muted" />
            </View>
            <View class="items-center gap-1">
              <Text class={`text-center text-foreground ${controlCls} font-[${token("weight-emphasis")}]`}>{emptyCopy().title}</Text>
              <Text class={`text-center text-muted-foreground ${captionCls} max-w-[220px]`}>{emptyCopy().subtitle}</Text>
            </View>
            <If
              when={search().trim().length > 0}
              else={<If when={!showArchived()}><UiButton label="Start a thread" icon="Plus" size="sm" variant="secondary" onPress={props.onNewChat} /></If>}
            >
              <UiButton label="Clear filter" size="sm" variant="ghost" onPress={() => search.set("")} />
            </If>
          </View>
        }
      >
        <List
          testID="chat-session-list" each={filteredSessions()} keyExtractor={(s) => s.id}
          estimatedItemSize={64} scrollbar={SUBTLE_SCROLLBAR_THEME} contentClass="gap-1 px-3 pb-2" class="flex-1 min-h-0 px-0"
        >
          {(session) => {
            const isActive = () => activeChatSessionId(props.slug) === session().id;
            const isRenaming = () => renaming()?.id === session().id;
            const isHovered = () => hovered()?.id === session().id;
            const isArmed = () => armedDeleteId() === session().id;
            return (
              <View
                class={`gap-1 px-2.5 py-2 rounded-lg ${SQUIRCLE}`}
                classList={{ "bg-selection-row": isActive(), "hover:bg-field": !isActive() }}
                onMouseEnter={() => hovered.set({ id: session().id })}
                onMouseLeave={() => { if (hovered()?.id === session().id) hovered.set(null); }}
              >
                <If
                  when={isRenaming()}
                  else={
                    <View class="flex-row items-center justify-between gap-2">
                      <Button onPress={() => { selectChatSession(props.slug, session().id); props.onSelectSession(); }} class="flex-1 min-w-0 gap-0.5">
                        <Text class={`min-w-0 w-full text-left text-foreground ${controlCls} line-clamp-1`}>{displaySessionTitle(session())}</Text>
                        <Text class={`text-left text-muted-foreground ${controlCls} line-clamp-1 tabular-nums`}>{sessionSubtitle(session())}</Text>
                      </Button>
                      <View class="flex-row items-center gap-0.5 shrink-0 transition-opacity duration-150" classList={{ "opacity-100": isHovered() || isActive() || isArmed(), "opacity-0": !isHovered() && !isActive() && !isArmed() }}>
                        <Each of={SESSION_ACTIONS} key={(act) => act.kind}>
                          {(act) => {
                            const actionHovered = () => hovered()?.id === session().id && hovered()?.action === act().kind;
                            return (
                              <Button
                                accessibilityLabel={act().label(session())}
                                onMouseEnter={() => hovered.set({ id: session().id, action: act().kind })}
                                onMouseLeave={() => { if (actionHovered()) hovered.set({ id: session().id }); }}
                                onPress={() => runSessionAction(act().kind, session())}
                                class="size-6 items-center justify-center bg-transparent active:scale-[0.96]"
                              >
                                <UiIcon name={act().icon(session())} size={11.5} tone={actionHovered() ? act().hoverTone : "icon-muted"} />
                              </Button>
                            );
                          }}
                        </Each>
                        <UiConfirmDelete
                          accessibilityLabel={`Delete ${session().title}`}
                          tooltip="Delete"
                          size={11.5}
                          onArmedChange={(next) => {
                            if (next) armedDeleteId.set(session().id);
                            else if (armedDeleteId() === session().id) armedDeleteId.set(null);
                          }}
                          onConfirm={() => runSessionAction("delete", session())}
                        />
                      </View>
                    </View>
                  }
                >
                  <View class="flex-row items-center gap-1.5">
                    <View class="flex-1">
                      <UiInput
                        value={renaming()?.draft ?? ""}
                        onChange={(v) => renaming.update((cur) => (cur ? { ...cur, draft: v } : cur))}
                        onSubmit={commitRename} placeholder="Chat title…" accessibilityLabel="Rename chat"
                      />
                    </View>
                    <UiButton label="Save" size="sm" variant="primary" onPress={commitRename} />
                    <UiButton label="Cancel" size="sm" variant="ghost" onPress={() => renaming.set(null)} />
                  </View>
                </If>
              </View>
            );
          }}
        </List>
      </If>

      <View class="flex-row items-center justify-between border-t border-hairline px-3 pt-2">
        <UiButton label={showArchived() ? "Hide archived" : "Show archived"} icon="Archive" size="sm" variant="ghost" onPress={() => showArchived.update((v) => !v)} />
        <Text class={`text-muted-foreground ${captionCls} tabular-nums`}>
          {filteredSessions().length === 1 ? "1 thread" : `${filteredSessions().length} threads`}
        </Text>
      </View>
    </View>
  );
}
