import { glassStyle } from "../ui/glass";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";
import {
  computed,
  type Point,
  Scroll,
  type ScrollRef,
  signal,
  Text,
  token,
  View,
} from "nsh";
import { Button, Dialog, NavPage } from "nsh/base";
import {
  isAvailable as isDesktopMenuAvailable,
  Menu,
  type MenuItem,
} from "nsh/desktop";
import { AgentSetupBanner } from "../components/AgentSetupBanner";
import { SettingsDialog } from "../components/SettingsDialog";
import { openProjectWorkspace, prewarmProjectWorkspace } from "../nav";
import {
  allProjects,
  createLocalProject,
  currentSaveStatus,
  currentToast,
  duplicateProject,
  isLoadingProjects,
  isSettingsOpen,
  openSettingsDialog,
  refreshProjectsFromCore,
  renameProject,
  setProjectArchived,
} from "../store";
import type { DesignProjectSummary } from "../types";
import { isDesktopOs, UiButton, UiDivider, UiIcon, UiInput, UiPopover } from "../ui";

const FILTER_THRESHOLD = 8;

function updatedTime(raw?: string | null): number {
  if (!raw) return 0;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function formatUpdatedLabel(updated: number): string {
  if (!updated) return "Local";
  const diff = Math.max(0, Date.now() - updated);
  if (diff < 60_000) return "updated just now";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `updated ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `updated ${days}d ago`;
  const date = new Date(updated).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  return `updated ${date}`;
}

function ProjectRow(props: {
  item: DesignProjectSummary;
  separated: boolean;
  onOpen: (slug: string) => void;
  onHover?: (item: DesignProjectSummary) => void;
  onContextMenu: (item: DesignProjectSummary, position: Point) => void;
  onRename: (item: DesignProjectSummary) => void;
  onDuplicate: (item: DesignProjectSummary) => void;
  onToggleArchive: (item: DesignProjectSummary) => void;
}) {
  const menuOpen = signal(false);
  const isArchived = () => Boolean(props.item.project.archived);
  const meta = () => {
    const count = props.item.project.frames.length;
    const updated = formatUpdatedLabel(updatedTime(props.item.project.updated));
    return `${count} ${count === 1 ? "frame" : "frames"} · ${updated}`;
  };

  return (
    <View
      testID={`launcher-project-row-${props.item.slug}`}
      onContextMenu={(e) => props.onContextMenu(props.item, e.pagePosition)}
      class="flex-row items-center pr-2 hover:bg-muted focus-within:bg-muted"
      classList={{ "border-t border-border": props.separated }}
    >
      <Button
        accessibilityLabel={props.item.project.name}
        onMouseEnter={() => props.onHover?.(props.item)}
        onPress={() => props.onOpen(props.item.slug)}
        class="min-h-13 flex-1 min-w-0 flex-row items-center justify-between gap-2 pl-3.5 pr-1.5 py-2.5 active:bg-selection-row"
      >
        <View class="flex-1 min-w-0 gap-0.5">
          <Text
            class={`text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
          >
            {props.item.project.name}
          </Text>
          <Text
            class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums"
          >
            {meta()}
          </Text>
        </View>
      </Button>

      <UiPopover
        open={menuOpen()}
        onOpenChange={(e) => menuOpen.set(e.open)}
        placement="bottom"
        popupClass="w-40 gap-0.5 border p-1 rounded-[10px] corner-squircle shadow-md"
        trigger={
          <Button
            testID={`project-actions-${props.item.slug}`}
            accessibilityLabel={`Actions for ${props.item.project.name}`}
            class="size-7 shrink-0 flex-row items-center justify-center gap-0.5 rounded-md opacity-70 hover:bg-selection-row hover:opacity-100 active:scale-[0.96]"
          >
            <View class="size-[2.5px] rounded-full bg-muted-foreground" />
            <View class="size-[2.5px] rounded-full bg-muted-foreground" />
            <View class="size-[2.5px] rounded-full bg-muted-foreground" />
          </Button>
        }
      >
        <If when={menuOpen()}>
          <View
            class="gap-0.5"
          >
            <Button
              onPress={() => {
                menuOpen.set(false);
                props.onOpen(props.item.slug);
              }}
              class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-muted"
            >
              <UiIcon name="ChevronRight" size={12} tone="muted-foreground" />
              <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                Open
              </Text>
            </Button>
            <Button
              onPress={() => {
                menuOpen.set(false);
                props.onRename(props.item);
              }}
              class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-muted"
            >
              <UiIcon name="Pencil" size={12} tone="muted-foreground" />
              <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                Rename…
              </Text>
            </Button>
            <Button
              onPress={() => {
                menuOpen.set(false);
                props.onDuplicate(props.item);
              }}
              class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-muted"
            >
              <UiIcon name="Copy" size={12} tone="muted-foreground" />
              <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                Duplicate
              </Text>
            </Button>
            <UiDivider />
            <Button
              onPress={() => {
                menuOpen.set(false);
                props.onToggleArchive(props.item);
              }}
              class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-muted"
            >
              <UiIcon name="Archive" size={12} tone="muted-foreground" />
              <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
                {isArchived() ? "Unarchive" : "Archive"}
              </Text>
            </Button>
          </View>
        </If>
      </UiPopover>
    </View>
  );
}

export function ProjectList() {
  const query = signal("");
  const newOpen = signal(false);
  const newName = signal("");
  const createError = signal("");
  const showArchived = signal(false);
  const renamingItem = signal<DesignProjectSummary | null>(null);
  const renameDraft = signal("");
  const recentSlotHeight = signal(0);
  const recentContentHeight = signal(0);
  let recentScroll: ScrollRef | undefined;
  const recentCardHeight = computed(() => {
    const slot = recentSlotHeight();
    const content = recentContentHeight();
    if (slot <= 0 || content <= 0) return undefined;
    return Math.min(slot, content + 2);
  });

  const sortedProjects = computed(() =>
    [...allProjects()].sort(
      (a, b) => updatedTime(b.project.updated) - updatedTime(a.project.updated),
    ),
  );
  const activeProjects = computed(() =>
    sortedProjects().filter((item) => !item.project.archived),
  );
  const archivedProjects = computed(() =>
    sortedProjects().filter((item) => Boolean(item.project.archived)),
  );
  const visiblePool = () =>
    showArchived() ? archivedProjects() : activeProjects();
  const showFilter = () => visiblePool().length >= FILTER_THRESHOLD;
  const filtered = computed(() => {
    const projects = visiblePool();
    const q = showFilter() ? query().trim().toLowerCase() : "";
    if (!q) return projects;
    return projects.filter((item) =>
      item.project.name.toLowerCase().includes(q) ||
      item.slug.toLowerCase().includes(q) ||
      (item.project.summary ?? "").toLowerCase().includes(q),
    );
  });

  const prewarmProject = (item: DesignProjectSummary) => {
    if (newOpen() || isSettingsOpen() || Boolean(renamingItem())) return;
    prewarmProjectWorkspace(item.slug);
  };

  const submitNewProject = () => {
    const created = createLocalProject(newName());
    if (!created) {
      if (newName().trim()) createError.set(currentSaveStatus());
      return;
    }
    newName.set("");
    newOpen.set(false);
    openProjectWorkspace(created.slug);
  };

  const beginRename = (item: DesignProjectSummary) => {
    renamingItem.set(item);
    renameDraft.set(item.project.name);
  };

  const submitRename = () => {
    const target = renamingItem();
    if (!target) return;
    const ok = renameProject(target.slug, renameDraft());
    if (!ok) return;
    renamingItem.set(null);
    renameDraft.set("");
  };

  const handleDuplicate = (item: DesignProjectSummary) => {
    if (!duplicateProject(item.slug)) return;
    if (showArchived()) showArchived.set(false);
  };

  const handleToggleArchive = (item: DesignProjectSummary) => {
    const nextArchived = !item.project.archived;
    setProjectArchived(item.slug, nextArchived);
    if (showArchived() && archivedProjects().length === 0) {
      showArchived.set(false);
    }
  };

  const showProjectContextMenu = (item: DesignProjectSummary, position: Point) => {
    if (!isDesktopMenuAvailable) return;
    const isArchived = Boolean(item.project.archived);
    const items: MenuItem[] = [
      { label: "Open", onSelect: () => openProjectWorkspace(item.slug) },
      { label: "Rename…", onSelect: () => beginRename(item) },
      { label: "Duplicate", onSelect: () => handleDuplicate(item) },
      { type: "separator" },
      {
        label: isArchived ? "Unarchive" : "Archive",
        onSelect: () => handleToggleArchive(item),
      },
    ];
    try {
      void Menu.popup(items, position).catch((err: unknown) =>
        console.warn("Could not open the project menu", err),
      );
    } catch (err) {
      console.warn("Could not open the project menu", err);
    }
  };

  return (
    <NavPage title="Lane" animation={isDesktopOs() ? "none" : "default"}>
      <View
        class="flex-1 min-h-0 items-center px-6 pt-12 pb-8 bg-canvas"
      >
        <View class="w-full flex-1 min-h-0 gap-7 max-w-115">
          <View class="shrink-0 gap-2">
            <Button
              accessibilityLabel="New project"
                onPress={() => { createError.set(""); newOpen.set(true); }}
                class="h-9 flex-row items-center gap-2 rounded-lg bg-launcher-primary px-3 transition-opacity duration-150 active:opacity-85"
              >
                <UiIcon name="Plus" size={16} tone="primary-foreground" />
                <Text class={`text-accent-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
                  New project
                </Text>
              </Button>
              <View class="flex-row gap-2">
                <UiButton
                  label="Refresh"
                  icon="RefreshCw"
                  accessibilityLabel="Reload projects"
                  disabled={isLoadingProjects()}
                  class="flex-1 bg-card"
                  onPress={refreshProjectsFromCore}
                />
                <UiButton
                  testID="open-settings-btn"
                  label="Settings…"
                  icon="Sliders"
                  accessibilityLabel="Settings"
                  class="flex-1 bg-card"
                  onPress={openSettingsDialog}
                />
              </View>
          </View>

          <AgentSetupBanner />

          <View class="flex-1 min-h-0 gap-2">
            <View class="shrink-0 min-h-6 flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <Text class={`text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}>
                  {showArchived() ? "Archived projects" : "Recent projects"}
                </Text>
                <If when={archivedProjects().length > 0 || showArchived()}>
                  <Button
                    testID="launcher-archive-toggle"
                    accessibilityLabel={
                      showArchived() ? "Show recent projects" : "Show archived projects"
                    }
                    onPress={() => {
                      showArchived.update((v) => !v);
                      recentScroll?.scrollTo({ y: 0, animated: false });
                    }}
                    class="h-5 flex-row items-center gap-1 rounded-full border border-hairline px-2 hover:bg-muted"
                    classList={{
                      "bg-selection-row": showArchived(),
                      "bg-card": !showArchived(),
                    }}
                  >
                    <Text
                      class={`text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums font-[${token("weight-emphasis")}]`}
                    >
                      {showArchived()
                        ? "Recent"
                        : `Archived (${archivedProjects().length})`}
                    </Text>
                  </Button>
                </If>
              </View>
              <If when={!newOpen() && currentToast()?.tone === "error"}>
                <Text class="text-destructive text-(--type-control-size)/(--type-control-leading)">{currentToast()?.message}</Text>
              </If>
              <If when={showFilter()}>
                <UiInput
                  class="w-40"
                  value={query()}
                  onChange={(value) => {
                    query.set(value);
                    recentScroll?.scrollTo({ y: 0, animated: false });
                  }}
                  icon="Search"
                  placeholder="Filter projects…"
                />
              </If>
            </View>
            <View
              class="flex-1 min-h-0"
              onLayout={(e) => {
                const h = Math.floor(e.bounds.size.height);
                if (h > 0 && h !== recentSlotHeight()) recentSlotHeight.set(h);
              }}
            >
              <View
                class="min-h-0 p-px bg-border rounded-[10px] corner-squircle shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                classList={{ "flex-1": recentCardHeight() === undefined }}
                style={recentCardHeight() !== undefined ? { height: recentCardHeight() } : undefined}
              >
                <View
                  class="flex-1 min-h-0 overflow-hidden bg-card rounded-[9px] corner-squircle"
                >
                  <Scroll
                    ref={(node) => { recentScroll = node; }}
                    testID="launcher-recent-scroll"
                    scrollbar={SUBTLE_SCROLLBAR_THEME}
                    class="flex-1 min-h-0"
                  >
                    <View
                      onLayout={(e) => {
                        const h = Math.ceil(e.bounds.size.height);
                        if (h > 0 && h !== recentContentHeight()) recentContentHeight.set(h);
                      }}
                    >
                      <If
                        when={filtered().length > 0}
                        else={
                          <If
                            when={allProjects().length === 0 && !showArchived()}
                            else={
                              <Text class="px-3.5 py-3 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                                {(() => {
                                  if (showArchived()) return "No archived projects";
                                  return activeProjects().length
                                    ? "No matching projects"
                                    : "No recent projects";
                                })()}
                              </Text>
                            }
                          >
                            <View testID="launcher-empty-state" class="gap-1 px-3.5 py-4">
                              <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
                                No projects yet
                              </Text>
                              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                                Create a project to start designing on the canvas.
                              </Text>
                            </View>
                          </If>
                        }
                      >
                        <Each of={filtered()} key={(item) => item.slug}>
                          {(item, index) => (
                            <ProjectRow
                              item={item()}
                              separated={index() > 0}
                              onHover={prewarmProject}
                              onOpen={openProjectWorkspace}
                              onContextMenu={showProjectContextMenu}
                              onRename={beginRename}
                              onDuplicate={handleDuplicate}
                              onToggleArchive={handleToggleArchive}
                            />
                          )}
                        </Each>
                      </If>
                    </View>
                  </Scroll>
                </View>
              </View>
            </View>
          </View>
        </View>

        <Dialog
          open={newOpen()}
          onOpenChange={(e) => newOpen.set(e.open)}
          class="m-auto w-96 gap-3 border p-5 rounded-xl corner-squircle shadow-md"
          style={glassStyle()}
          backdropClass="bg-black/50"
        >
          <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
            New project
          </Text>
          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
            Creates a local workspace.
          </Text>
          <UiInput
            value={newName()}
            onChange={(v) => { createError.set(""); newName.set(v); }}
            onSubmit={submitNewProject}
            placeholder="Project name"
          />
          <If when={createError()}>
            <Text class="text-destructive text-(--type-control-size)/(--type-control-leading)">{createError()}</Text>
          </If>
          <View class="flex-row justify-end gap-1.5 pt-1">
            <UiButton
              label="Cancel"
              size="sm"
              variant="ghost"
              onPress={() => newOpen.set(false)}
            />
            <UiButton
              label="Create"
              size="sm"
              variant="primary"
              disabled={!newName().trim()}
              onPress={submitNewProject}
            />
          </View>
        </Dialog>

        <Dialog
          open={Boolean(renamingItem())}
          onOpenChange={(e) => {
            if (!e.open) renamingItem.set(null);
          }}
          class="m-auto w-96 gap-3 border p-5 rounded-xl corner-squircle shadow-md"
          style={glassStyle()}
          backdropClass="bg-black/50"
        >
          <View class="flex-row items-center gap-2">
            <UiIcon name="Pencil" size={14} tone="muted-foreground" />
            <Text class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}>
              Rename project
            </Text>
          </View>
          <UiInput
            accessibilityLabel="Project name"
            value={renameDraft()}
            onChange={(v) => renameDraft.set(v)}
            onSubmit={submitRename}
            placeholder="Project name"
          />
          <View class="flex-row justify-end gap-1.5 pt-1">
            <UiButton
              label="Cancel"
              size="sm"
              variant="ghost"
              onPress={() => renamingItem.set(null)}
            />
            <UiButton
              label="Save name"
              size="sm"
              variant="primary"
              disabled={!renameDraft().trim()}
              onPress={submitRename}
            />
          </View>
        </Dialog>

        <If when={isSettingsOpen()}>
          <SettingsDialog />
        </If>
      </View>
    </NavPage>
  );
}
