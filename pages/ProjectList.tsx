import {
  Canvas,
  colorScheme,
  computed,
  effect,
  Image,
  Path2D,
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
  openProjectFolder,
  openSettingsDialog,
  refreshProjectsFromCore,
  renameProject,
  setProjectArchived,
} from "../store";
import {
  latestFrameThumbnailUrl,
  syncSnapshotsOnceForProject,
} from "../store/index";
import type { DesignFrame, DesignProjectSummary } from "../types";
import {
  isDesktopOs,
  SQUIRCLE,
  toolTooltip,
  UiButton,
  UiDivider,
  UiIcon,
  UiInput,
  UiPopover,
} from "../ui";
import { glassStyle } from "../ui/glass";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";

const FILTER_THRESHOLD = 8;
const MAX_PREFETCHED_PROJECTS = 18;
const MAX_PREVIEW_FRAMES = 3;

type LauncherViewMode = "grid" | "list";

interface ProjectGridRow {
  items: DesignProjectSummary[];
  emptySlots: number[];
}

interface ProjectItemHandlers {
  item: DesignProjectSummary;
  onOpen: (slug: string) => void;
  onOpenFolder: (item: DesignProjectSummary) => void;
  onHover?: (item: DesignProjectSummary) => void;
  onContextMenu: (item: DesignProjectSummary, position: Point) => void;
  onRename: (item: DesignProjectSummary) => void;
  onDuplicate: (item: DesignProjectSummary) => void;
  onToggleArchive: (item: DesignProjectSummary) => void;
}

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

function formatProjectMeta(item: DesignProjectSummary): string {
  const count = item.project.frames.length;
  const updated = formatUpdatedLabel(updatedTime(item.project.updated));
  const frameUnit = count === 1 ? "frame" : "frames";
  return `${count} ${frameUnit} · ${updated}`;
}

function resolveFrameThumbnail(
  slug: string,
  frame: DesignFrame,
  scheme: "light" | "dark",
): string | null {
  const primary = latestFrameThumbnailUrl(slug, frame, scheme, "lo");
  if (primary) return primary;
  const fallbackScheme = scheme === "dark" ? "light" : "dark";
  return latestFrameThumbnailUrl(slug, frame, fallbackScheme, "lo");
}

function computeArtboardThumbSize(
  frameWidth: number,
  frameHeight: number,
  totalCount: number,
): { width: number; height: number } {
  const rawW = frameWidth > 0 ? frameWidth : 390;
  const rawH = frameHeight > 0 ? frameHeight : 844;
  // Cap tall scrolling frames to their above-the-fold viewport proportions so thumbnails stay crisp.
  const maxAspectHeight = rawW >= 900 ? Math.round(rawW * 0.78) : Math.round(rawW * 2.2);
  const effH = Math.min(rawH, maxAspectHeight);

  let maxW = 76;
  let maxH = 98;
  if (totalCount === 1) {
    maxW = 196;
    maxH = 104;
  } else if (totalCount === 2) {
    maxW = 116;
    maxH = 100;
  }

  const scale = Math.min(maxW / rawW, maxH / effH);
  return {
    width: Math.max(36, Math.round(rawW * scale)),
    height: Math.max(40, Math.round(effH * scale)),
  };
}

function chunkProjectsIntoRows(
  items: readonly DesignProjectSummary[],
  cols: number,
): ProjectGridRow[] {
  const safeCols = Math.max(1, cols);
  const rows: ProjectGridRow[] = [];
  for (let i = 0; i < items.length; i += safeCols) {
    const slice = items.slice(i, i + safeCols);
    const missing = safeCols - slice.length;
    const emptySlots = missing > 0 ? Array.from({ length: missing }, (_, idx) => idx) : [];
    rows.push({ items: slice, emptySlots });
  }
  return rows;
}

const LIST_GLYPH_PATH = "M4 6.5H20M4 12H20M4 17.5H20";

function ListGlyph(props: { size?: number; active?: boolean }) {
  const sz = () => props.size ?? 13;
  return (
    <Canvas
      style={{ width: sz(), height: sz() }}
      draw={(cx, size) => {
        void colorScheme();
        const color = token(props.active ? "foreground" : "icon");
        const scale = Math.min(size.width, size.height) / 24;
        cx.scale(scale, scale);
        cx.strokeStyle = color;
        cx.lineWidth = 1.6;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.stroke(new Path2D(LIST_GLYPH_PATH));
      }}
    />
  );
}

function ArtboardWireframePlaceholder(props: { width: number; height: number }) {
  return (
    <View
      class="shrink-0 gap-1 overflow-hidden rounded-[4px] border border-hairline bg-card/70 p-1.5"
      style={{ width: props.width, height: props.height }}
    >
      <View class="h-1 w-2/3 rounded-[1px] bg-muted" />
      <View class="flex-1 w-full rounded-[2px] bg-muted/60" />
    </View>
  );
}

function ArtboardThumb(props: {
  slug: string;
  frame: DesignFrame;
  totalCount: number;
}) {
  const failedUrl = signal<string | null>(null);
  const size = () =>
    computeArtboardThumbSize(props.frame.width, props.frame.height, props.totalCount);
  const thumbUrl = () => resolveFrameThumbnail(props.slug, props.frame, colorScheme());
  const visibleUrl = () => {
    const url = thumbUrl();
    if (!url || failedUrl() === url) return null;
    return url;
  };

  return (
    <If
      when={visibleUrl()}
      else={<ArtboardWireframePlaceholder width={size().width} height={size().height} />}
    >
      {(url) => (
        <View
          class="shrink-0 overflow-hidden rounded-[4px] border border-hairline bg-card"
          style={{ width: size().width, height: size().height }}
        >
          <Image
            src={url()}
            fadeDuration={0}
            onError={() => failedUrl.set(url())}
            class="h-full w-full object-cover object-top"
          />
        </View>
      )}
    </If>
  );
}

function ProjectCardPreview(props: { item: DesignProjectSummary }) {
  const frames = () => props.item.project.frames.filter((f) => !f.hidden).slice(0, MAX_PREVIEW_FRAMES);
  return (
    <View class="h-32 w-full flex-row items-center justify-center gap-2 overflow-hidden bg-canvas px-3 py-2.5">
      <If
        when={frames().length > 0}
        else={<ArtboardWireframePlaceholder width={64} height={84} />}
      >
        <Each of={frames()} key={(frame) => frame.id}>
          {(frame) => (
            <ArtboardThumb
              slug={props.item.slug}
              frame={frame()}
              totalCount={frames().length}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

function ProjectActionsPopover(props: {
  item: DesignProjectSummary;
  onOpen: (slug: string) => void;
  onOpenFolder: (item: DesignProjectSummary) => void;
  onRename: (item: DesignProjectSummary) => void;
  onDuplicate: (item: DesignProjectSummary) => void;
  onToggleArchive: (item: DesignProjectSummary) => void;
}) {
  const menuOpen = signal(false);
  const isArchived = () => Boolean(props.item.project.archived);
  const projectDir = () => (props.item.projectDir ?? "").trim();

  return (
    <UiPopover
      open={menuOpen()}
      onOpenChange={(e) => menuOpen.set(e.open)}
      placement="bottom"
      align="end"
      popupClass={`w-44 gap-0.5 border p-1 rounded-[10px] ${SQUIRCLE} shadow-md`}
      trigger={
        <Button
          testID={`project-actions-${props.item.slug}`}
          accessibilityLabel={`Actions for ${props.item.project.name}`}
          class="size-7 shrink-0 flex-row items-center justify-center gap-0.5 rounded-md opacity-70 hover:bg-selection-row hover:opacity-100 active:scale-[0.97]"
        >
          <View class="size-[2.5px] rounded-full bg-muted-foreground" />
          <View class="size-[2.5px] rounded-full bg-muted-foreground" />
          <View class="size-[2.5px] rounded-full bg-muted-foreground" />
        </Button>
      }
    >
      <If when={menuOpen()}>
        <View class="gap-0.5">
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
            testID={`project-open-folder-${props.item.slug}`}
            accessibilityLabel={`Open folder for ${props.item.project.name}`}
            tooltip={projectDir() ? toolTooltip(projectDir()) : undefined}
            disabled={!projectDir()}
            onPress={() => {
              menuOpen.set(false);
              props.onOpenFolder(props.item);
            }}
            class="h-7 flex-row items-center gap-2 rounded-md px-2 hover:bg-muted disabled:opacity-40"
          >
            <UiIcon name="ExternalLink" size={12} tone="muted-foreground" />
            <Text class="text-foreground text-(--type-control-size)/(--type-control-leading) line-clamp-1">
              Open folder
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
  );
}

function ProjectGridCard(props: ProjectItemHandlers) {
  return (
    <View
      testID={`launcher-project-row-${props.item.slug}`}
      onContextMenu={(e) => props.onContextMenu(props.item, e.pagePosition)}
      class={`flex-1 min-w-0 overflow-hidden rounded-[10px] border border-border bg-card hover:border-floating-border ${SQUIRCLE}`}
    >
      <Button
        accessibilityLabel={`Preview ${props.item.project.name}`}
        onMouseEnter={() => props.onHover?.(props.item)}
        onPress={() => props.onOpen(props.item.slug)}
        class="w-full active:opacity-90"
      >
        <ProjectCardPreview item={props.item} />
      </Button>

      <View class="flex-row items-center border-t border-hairline pr-2 hover:bg-muted focus-within:bg-muted">
        <Button
          accessibilityLabel={props.item.project.name}
          onMouseEnter={() => props.onHover?.(props.item)}
          onPress={() => props.onOpen(props.item.slug)}
          class="min-h-13 flex-1 min-w-0 gap-0.5 pl-3 pr-1.5 py-2.5 active:bg-selection-row"
        >
          <Text
            class={`text-foreground text-(--type-body-size)/(--type-body-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
          >
            {props.item.project.name}
          </Text>
          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums">
            {formatProjectMeta(props.item)}
          </Text>
        </Button>

        <ProjectActionsPopover
          item={props.item}
          onOpen={props.onOpen}
          onOpenFolder={props.onOpenFolder}
          onRename={props.onRename}
          onDuplicate={props.onDuplicate}
          onToggleArchive={props.onToggleArchive}
        />
      </View>
    </View>
  );
}

function ProjectRow(props: ProjectItemHandlers & { separated: boolean }) {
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
          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums">
            {formatProjectMeta(props.item)}
          </Text>
        </View>
      </Button>

      <ProjectActionsPopover
        item={props.item}
        onOpen={props.onOpen}
        onOpenFolder={props.onOpenFolder}
        onRename={props.onRename}
        onDuplicate={props.onDuplicate}
        onToggleArchive={props.onToggleArchive}
      />
    </View>
  );
}

function EmptyProjectsState(props: {
  isEmptyCatalog: boolean;
  showArchived: boolean;
  hasActiveProjects: boolean;
}) {
  const emptyMessage = () => {
    if (props.showArchived) return "No archived projects";
    return props.hasActiveProjects ? "No matching projects" : "No recent projects";
  };

  return (
    <If
      when={props.isEmptyCatalog}
      else={
        <Text class="px-3.5 py-3 text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
          {emptyMessage()}
        </Text>
      }
    >
      <View testID="launcher-empty-state" class="gap-1 px-3.5 py-4">
        <Text
          class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}
        >
          No projects yet
        </Text>
        <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
          Create a project to start designing on the canvas.
        </Text>
      </View>
    </If>
  );
}

export function ProjectList() {
  const viewMode = signal<LauncherViewMode>("grid");
  const isGrid = () => viewMode() === "grid";
  const query = signal("");
  const newOpen = signal(false);
  const newName = signal("");
  const createError = signal("");
  const showArchived = signal(false);
  const renamingItem = signal<DesignProjectSummary | null>(null);
  const renameDraft = signal("");
  const containerWidth = signal(0);
  const recentSlotHeight = signal(0);
  const recentContentHeight = signal(0);
  let recentScroll: ScrollRef | undefined;

  const gridColumns = computed(() => {
    const width = containerWidth();
    if (width >= 840) return 3;
    if (width >= 560) return 2;
    return 1;
  });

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
  const gridRows = computed(() => chunkProjectsIntoRows(filtered(), gridColumns()));

  const refreshedSlugs = new Set<string>();
  effect(() => {
    const projects = filtered().slice(0, MAX_PREFETCHED_PROJECTS);
    for (const item of projects) {
      if (refreshedSlugs.has(item.slug)) continue;
      refreshedSlugs.add(item.slug);
      syncSnapshotsOnceForProject(item.slug);
    }
  });

  const handleRefreshProjects = () => {
    refreshedSlugs.clear();
    refreshProjectsFromCore();
    for (const item of filtered().slice(0, MAX_PREFETCHED_PROJECTS)) {
      refreshedSlugs.add(item.slug);
      syncSnapshotsOnceForProject(item.slug);
    }
  };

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

  const handleOpenFolder = (item: DesignProjectSummary) => {
    openProjectFolder(item.slug);
  };

  const showProjectContextMenu = (item: DesignProjectSummary, position: Point) => {
    if (!isDesktopMenuAvailable) return;
    const isArchived = Boolean(item.project.archived);
    const hasDir = Boolean(item.projectDir?.trim());
    const items: MenuItem[] = [
      { label: "Open", onSelect: () => openProjectWorkspace(item.slug) },
      { label: "Open project folder", disabled: !hasDir, onSelect: () => handleOpenFolder(item) },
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
      <View class="flex-1 min-h-0 items-center bg-canvas px-6 pt-12 pb-8">
        <View
          class="w-full flex-1 min-h-0 gap-6"
          classList={{
            "max-w-220": isGrid(),
            "max-w-115": !isGrid(),
          }}
        >
          <View
            class="shrink-0 gap-2"
            classList={{
              "flex-row items-center justify-between": isGrid(),
            }}
          >
            <Button
              accessibilityLabel="New project"
              onPress={() => {
                createError.set("");
                newOpen.set(true);
              }}
              class={`flex-row items-center gap-2 rounded-lg bg-launcher-primary px-3 transition-transform duration-150 active:scale-[0.97] active:opacity-85 ${SQUIRCLE}`}
              classList={{
                "h-8": isGrid(),
                "h-9": !isGrid(),
              }}
            >
              <UiIcon name="Plus" size={16} tone="accent-foreground" />
              <Text
                class={`text-accent-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}
              >
                New project
              </Text>
            </Button>
            <View class="flex-row gap-2">
              <UiButton
                label="Refresh"
                icon="RefreshCw"
                accessibilityLabel="Reload projects"
                disabled={isLoadingProjects()}
                class={isGrid() ? "bg-card" : "flex-1 bg-card"}
                onPress={handleRefreshProjects}
              />
              <UiButton
                testID="open-settings-btn"
                label="Settings…"
                icon="Sliders"
                accessibilityLabel="Settings"
                class={isGrid() ? "bg-card" : "flex-1 bg-card"}
                onPress={openSettingsDialog}
              />
            </View>
          </View>

          <AgentSetupBanner />

          <View class="flex-1 min-h-0 gap-2.5">
            <View class="shrink-0 min-h-7 flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2 min-w-0">
                <Text
                  class={`text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}
                >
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
                    class="h-5 flex-row items-center gap-1 rounded-full border border-hairline px-2 hover:bg-muted active:scale-[0.97]"
                    classList={{
                      "bg-selection-row": showArchived(),
                      "bg-card": !showArchived(),
                    }}
                  >
                    <Text
                      class={`text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums font-[${token("weight-emphasis")}]`}
                      classList={{
                        "text-foreground": showArchived(),
                        "text-muted-foreground": !showArchived(),
                      }}
                    >
                      {showArchived()
                        ? "Recent"
                        : `Archived (${archivedProjects().length})`}
                    </Text>
                  </Button>
                </If>
              </View>

              <View class="shrink-0 flex-row items-center gap-2">
                <If when={!newOpen() && currentToast()?.tone === "error"}>
                  <Text class="text-destructive text-(--type-control-size)/(--type-control-leading)">
                    {currentToast()?.message}
                  </Text>
                </If>
                <If when={showFilter()}>
                  <UiInput
                    class={isGrid() ? "w-48" : "w-36"}
                    value={query()}
                    onChange={(value) => {
                      query.set(value);
                      recentScroll?.scrollTo({ y: 0, animated: false });
                    }}
                    icon="Search"
                    placeholder="Filter projects…"
                  />
                </If>
                <View
                  class={`flex-row items-center gap-0.5 rounded-md border border-hairline bg-card p-0.5 ${SQUIRCLE}`}
                >
                  <Button
                    testID="launcher-view-grid"
                    accessibilityLabel="Grid view"
                    tooltip={toolTooltip("Grid view")}
                    onPress={() => {
                      viewMode.set("grid");
                      recentScroll?.scrollTo({ y: 0, animated: false });
                    }}
                    class="h-6 w-6 flex-row items-center justify-center rounded-[5px] transition-transform duration-150 active:scale-[0.97]"
                    classList={{
                      "bg-selection-row text-foreground": isGrid(),
                      "bg-transparent text-muted-foreground hover:bg-muted": !isGrid(),
                    }}
                  >
                    <UiIcon name="Grid" size={12} tone={isGrid() ? "foreground" : "icon"} />
                  </Button>
                  <Button
                    testID="launcher-view-list"
                    accessibilityLabel="List view"
                    tooltip={toolTooltip("List view")}
                    onPress={() => {
                      viewMode.set("list");
                      recentScroll?.scrollTo({ y: 0, animated: false });
                    }}
                    class="h-6 w-6 flex-row items-center justify-center rounded-[5px] transition-transform duration-150 active:scale-[0.97]"
                    classList={{
                      "bg-selection-row text-foreground": !isGrid(),
                      "bg-transparent text-muted-foreground hover:bg-muted": isGrid(),
                    }}
                  >
                    <ListGlyph size={12} active={!isGrid()} />
                  </Button>
                </View>
              </View>
            </View>

            <View
              class="flex-1 min-h-0"
              onLayout={(e) => {
                const w = Math.floor(e.bounds.size.width);
                const h = Math.floor(e.bounds.size.height);
                if (isGrid() && w > 0 && w !== containerWidth()) containerWidth.set(w);
                if (h > 0 && h !== recentSlotHeight()) recentSlotHeight.set(h);
              }}
            >
              <If
                when={isGrid()}
                else={
                  <View
                    class={`min-h-0 p-px bg-border rounded-[10px] ${SQUIRCLE}`}
                    classList={{ "flex-1": recentCardHeight() === undefined }}
                    style={
                      recentCardHeight() !== undefined
                        ? { height: recentCardHeight() }
                        : undefined
                    }
                  >
                    <View
                      class={`flex-1 min-h-0 overflow-hidden bg-card rounded-[9px] ${SQUIRCLE}`}
                    >
                      <Scroll
                        ref={(node) => {
                          recentScroll = node;
                        }}
                        testID="launcher-recent-scroll"
                        scrollbar={SUBTLE_SCROLLBAR_THEME}
                        class="flex-1 min-h-0"
                      >
                        <View
                          onLayout={(e) => {
                            const h = Math.ceil(e.bounds.size.height);
                            if (h > 0 && h !== recentContentHeight()) {
                              recentContentHeight.set(h);
                            }
                          }}
                        >
                          <If
                            when={filtered().length > 0}
                            else={
                              <EmptyProjectsState
                                isEmptyCatalog={allProjects().length === 0 && !showArchived()}
                                showArchived={showArchived()}
                                hasActiveProjects={activeProjects().length > 0}
                              />
                            }
                          >
                            <Each of={filtered()} key={(item) => item.slug}>
                              {(item, index) => (
                                <ProjectRow
                                  item={item()}
                                  separated={index() > 0}
                                  onHover={prewarmProject}
                                  onOpen={openProjectWorkspace}
                                  onOpenFolder={handleOpenFolder}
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
                }
              >
                <Scroll
                  ref={(node) => {
                    recentScroll = node;
                  }}
                  testID="launcher-recent-scroll"
                  scrollbar={SUBTLE_SCROLLBAR_THEME}
                  class="flex-1 min-h-0"
                >
                  <If
                    when={filtered().length > 0}
                    else={
                      <View
                        class={`overflow-hidden rounded-[10px] border border-border bg-card ${SQUIRCLE}`}
                      >
                        <EmptyProjectsState
                          isEmptyCatalog={allProjects().length === 0 && !showArchived()}
                          showArchived={showArchived()}
                          hasActiveProjects={activeProjects().length > 0}
                        />
                      </View>
                    }
                  >
                    <View class="gap-3 pb-2">
                      <Each of={gridRows()} key="index">
                        {(row) => (
                          <View class="flex-row gap-3">
                            <Each of={row().items} key={(item) => item.slug}>
                              {(item) => (
                                <ProjectGridCard
                                  item={item()}
                                  onHover={prewarmProject}
                                  onOpen={openProjectWorkspace}
                                  onOpenFolder={handleOpenFolder}
                                  onContextMenu={showProjectContextMenu}
                                  onRename={beginRename}
                                  onDuplicate={handleDuplicate}
                                  onToggleArchive={handleToggleArchive}
                                />
                              )}
                            </Each>
                            <Each of={row().emptySlots} key="index">
                              {() => <View class="flex-1 min-w-0" />}
                            </Each>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </Scroll>
              </If>
            </View>
          </View>
        </View>

        <Dialog
          open={newOpen()}
          onOpenChange={(e) => newOpen.set(e.open)}
          class={`m-auto w-96 gap-3 border p-5 rounded-xl ${SQUIRCLE} shadow-md`}
          style={glassStyle()}
          backdropClass="bg-black/50"
        >
          <Text
            class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}
          >
            New project
          </Text>
          <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
            Creates a local workspace.
          </Text>
          <UiInput
            value={newName()}
            onChange={(v) => {
              createError.set("");
              newName.set(v);
            }}
            onSubmit={submitNewProject}
            placeholder="Project name"
          />
          <If when={createError()}>
            <Text class="text-destructive text-(--type-control-size)/(--type-control-leading)">
              {createError()}
            </Text>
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
          class={`m-auto w-96 gap-3 border p-5 rounded-xl ${SQUIRCLE} shadow-md`}
          style={glassStyle()}
          backdropClass="bg-black/50"
        >
          <View class="flex-row items-center gap-2">
            <UiIcon name="Pencil" size={14} tone="muted-foreground" />
            <Text
              class={`text-foreground text-(--type-body-size)/(--type-body-leading) font-[${token("weight-emphasis")}]`}
            >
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
