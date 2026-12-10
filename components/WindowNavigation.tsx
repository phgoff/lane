import { colorScheme, computed, Scroll, setColorScheme, signal, Text, token, View } from "nsh";
import { Button, TitleBar } from "nsh/base";
import { closeProjectTab, nav, openedProjectSlugs, openProjectsHome, openProjectWorkspace } from "../nav";
import {
  openSettingsDialog,
  projectBySlug,
  updateProgressPercent,
  updateState,
} from "../store";
import { isMacOs, toolTooltip, UiIcon, UiIconButton } from "../ui";
import { ThinkingOrb } from "../ui/ThinkingOrb";
import { UpdateReleaseNotesPopover } from "./UpdateReleaseNotesPopover";

function formatDownloadingPillLabel(received: number, total: number | null): string {
  const pct = updateProgressPercent(received, total);
  return pct !== null ? `Updating ${pct}%` : "Updating…";
}

function TitleBarUpdatePill() {
  const availableOpen = signal(false);
  const readyOpen = signal(false);
  const availableState = () => {
    const s = updateState();
    return s.kind === "available" ? s : null;
  };
  const downloadingState = () => {
    const s = updateState();
    return s.kind === "downloading" ? s : null;
  };
  const readyState = () => {
    const s = updateState();
    return s.kind === "ready" ? s : null;
  };

  return (
    <>
      <If when={availableState()}>
        {(s) => (
          <UpdateReleaseNotesPopover
            open={availableOpen()}
            onOpenChange={(next) => availableOpen.set(next)}
            phase="available"
            update={s().update}
            channel={s().channel}
            showActions
            placement="bottom"
            align="end"
            trigger={
              <Button
                testID="titlebar-update-pill"
                accessibilityLabel={`Update v${s().update.version}`}
                tooltip={toolTooltip(`Update to v${s().update.version}`)}
                class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-full border border-accent/25 bg-accent/12 px-2 hover:bg-accent/18 active:scale-[0.96] transition-transform duration-150"
              >
                <UiIcon name="Download" size={11} tone="accent" />
                <Text
                  class={`text-accent text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums font-[${token("weight-emphasis")}]`}
                >
                  {`Update v${s().update.version}`}
                </Text>
              </Button>
            }
          />
        )}
      </If>

      <If when={downloadingState()}>
        {(s) => (
          <Button
            testID="titlebar-update-pill"
            accessibilityLabel={formatDownloadingPillLabel(s().received, s().total)}
            tooltip={toolTooltip("View update progress")}
            onPress={() => openSettingsDialog("updates")}
            class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-full border border-accent/25 bg-accent/12 px-2 hover:bg-accent/18 active:scale-[0.96] transition-transform duration-150"
          >
            <ThinkingOrb active state="working" size={11} />
            <Text
              class={`text-accent text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 tabular-nums font-[${token("weight-emphasis")}]`}
            >
              {formatDownloadingPillLabel(s().received, s().total)}
            </Text>
          </Button>
        )}
      </If>

      <If when={readyState()}>
        {(s) => (
          <UpdateReleaseNotesPopover
            open={readyOpen()}
            onOpenChange={(next) => readyOpen.set(next)}
            phase="ready"
            update={s().update}
            channel={s().channel}
            installOnQuitArmed={s().installOnQuitArmed}
            showActions
            placement="bottom"
            align="end"
            trigger={
              <Button
                testID="titlebar-update-pill"
                accessibilityLabel="Restart to update"
                tooltip={toolTooltip(`Install v${s().update.version} and relaunch`)}
                class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-full bg-accent px-2.5 hover:opacity-90 active:scale-[0.96] transition-transform duration-150"
              >
                <UiIcon name="RefreshCw" size={11} tone="accent-foreground" />
                <Text
                  class={`text-accent-foreground text-(--type-caption-size)/(--type-caption-leading) line-clamp-1 font-[${token("weight-emphasis")}]`}
                >
                  Restart to update
                </Text>
              </Button>
            }
          />
        )}
      </If>
    </>
  );
}

export function WindowNavigation() {
  const hoveredSlug = signal<string | null>(null);
  const route = () => nav.routes().at(-1);
  const isProjects = () => route()?.name === "projects";
  const activeSlug = () => {
    const current = route();
    return current?.name === "workspace" ? current.slug : null;
  };
  const openedProjects = computed(() => openedProjectSlugs()
    .map(projectBySlug)
    .filter((project) => project !== undefined));
  const Bar = isMacOs() ? TitleBar : View;

  return (
    <Bar testID="window-navigation" class="h-[34px] shrink-0 flex-row items-center border-b border-hairline bg-sidebar">
      <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2 px-2">
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <Button
            accessibilityLabel="Projects"
            selected={isProjects()}
            onPress={() => openProjectsHome()}
            class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-md px-1.5 hover:bg-field"
          >
            <UiIcon name="Grid" size={13} tone={isProjects() ? "icon" : "icon-muted"} />
            <Text class={`text-(--type-control-size)/(--type-control-leading) font-[${token(isProjects() ? "weight-emphasis" : "weight-regular")}]`} classList={{ "text-foreground": isProjects(), "text-muted-foreground": !isProjects() }}>
              Projects
            </Text>
          </Button>
          <If when={openedProjects().length > 0}>
            <View class="h-4 w-px shrink-0 bg-hairline" />
            <Scroll
              testID="open-project-tabs"
              horizontal
              scrollbar={false}
              class="h-7 min-w-0 flex-1"
              contentClass="flex-row items-center gap-1"
            >
              <Each of={openedProjects()} key={(project) => project.slug}>
                {(project) => {
                  const selected = () => project().slug === activeSlug();
                  const isHovered = () => hoveredSlug() === project().slug;
                  const showClose = () => selected() || isHovered();
                  return (
                    <View
                      class="h-6 max-w-52 shrink-0 flex-row items-center gap-1.5 overflow-hidden rounded-md pl-2.5 pr-1"
                      classList={{
                        "bg-card": selected(),
                        "bg-transparent hover:bg-field": !selected(),
                      }}
                      onMouseEnter={() => hoveredSlug.set(project().slug)}
                      onMouseLeave={() => hoveredSlug.update((v) => (v === project().slug ? null : v))}
                    >
                      <Button
                        testID={`project-tab-${project().slug}`}
                        accessibilityLabel={`Switch to ${project().project.name}`}
                        tooltip={project().project.name}
                        selected={selected()}
                        onPress={() => openProjectWorkspace(project().slug)}
                        class="h-full min-w-0 max-w-[164px] shrink overflow-hidden flex-row items-center focus-visible:bg-field"
                      >
                        <Text
                          class={`min-w-0 max-w-[164px] shrink overflow-hidden text-(--type-control-size)/(--type-control-leading) line-clamp-1 font-[${token(selected() ? "weight-emphasis" : "weight-regular")}]`}
                          classList={{ "text-foreground": selected(), "text-muted-foreground": !selected() }}
                        >
                          {project().project.name}
                        </Text>
                      </Button>
                      <Button
                        testID={`close-project-tab-${project().slug}`}
                        accessibilityLabel={`Close ${project().project.name}`}
                        tooltip={toolTooltip("Close project")}
                        onPress={() => closeProjectTab(project().slug)}
                        class="size-[18px] shrink-0 items-center justify-center rounded-sm hover:bg-muted active:scale-[0.95] transition-opacity duration-100"
                        classList={{
                          "opacity-100": showClose(),
                          "opacity-0": !showClose(),
                        }}
                        style={{ pointerEvents: showClose() ? "auto" : "none" }}
                      >
                        <UiIcon name="X" size={10.5} tone="icon-muted" />
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </Scroll>
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <TitleBarUpdatePill />
          <If when={isProjects()}>
            <UiIconButton
              icon={colorScheme() === "dark" ? "Sun" : "Moon"}
              accessibilityLabel={colorScheme() === "dark" ? "Switch to Light" : "Switch to Dark"}
              tooltip={colorScheme() === "dark" ? "Switch to Light" : "Switch to Dark"}
              onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
            />
          </If>
        </View>
      </View>
    </Bar>
  );
}
