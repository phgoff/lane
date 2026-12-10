import { Scroll, Text, token, View } from "nsh";
import { Button, TextView, type PopoverProps, type TextViewClasses } from "nsh/base";
import {
  armInstallOnQuit,
  downloadAppUpdate,
  formatReleaseNotesPreview,
  openSettingsDialog,
  openUpdateReleaseNotes,
  restartToApplyUpdate,
  type AppUpdate,
  type UpdateChannel,
} from "../store";
import { UiButton, UiIcon, UiPopover, SQUIRCLE } from "../ui";
import { SUBTLE_SCROLLBAR_THEME } from "../ui/scrollbar";

function releaseNotesMarkdownClasses(): TextViewClasses {
  const emphasis = `font-[${token("weight-emphasis")}]`;
  const regular = `font-[${token("weight-regular")}]`;
  const body = "text-[12.5px]/[17.5px]";
  const caption = "text-(--type-caption-size)/(--type-caption-leading)";
  return {
    root: `gap-1.5 ${body} ${regular} text-muted-foreground`,
    paragraph: `${body} my-0 text-muted-foreground`,
    heading: `${body} ${emphasis} mt-1 mb-0 text-foreground`,
    heading1: `${body} ${emphasis} text-foreground`,
    heading2: `${body} ${emphasis} text-foreground`,
    heading3: `${body} ${emphasis} text-foreground`,
    strong: `${emphasis} text-foreground`,
    list: "gap-1.5 my-0",
    listItem: "my-0",
    listItemContent: `gap-0.5 ${body} text-muted-foreground`,
    listMarker: `${body} text-foreground`,
    code: `${caption} font-mono bg-field text-foreground`,
    codeBlock: "bg-field border border-hairline rounded-md",
    codeBlockCode: `${caption} font-mono text-foreground`,
    blockquote: `${body} text-muted-foreground`,
  };
}

function truncatedSummaryLine(remainingCount: number): string {
  if (remainingCount <= 0) return "More details in the full release notes.";
  const noun = remainingCount === 1 ? "change" : "changes";
  return `Plus ${remainingCount} more ${noun}.`;
}

function UpdatePopoverFooter(props: {
  phase: "available" | "ready";
  canInstall: boolean;
  installOnQuitArmed?: boolean;
  onClose: () => void;
}) {
  return (
    <View class="flex-row items-center justify-between gap-2 border-t border-hairline px-3.5 py-2.5">
      <If
        when={props.phase === "ready"}
        else={
          <>
            <UiButton
              testID="updates-popover-settings-btn"
              label="Settings…"
              size="sm"
              variant="ghost"
              onPress={() => {
                props.onClose();
                openSettingsDialog("updates");
              }}
            />
            <If
              when={props.canInstall}
              else={
                <UiButton
                  testID="updates-popover-download-manual-btn"
                  label="Download manually"
                  icon="Download"
                  size="sm"
                  variant="primary"
                  onPress={() => {
                    props.onClose();
                    void downloadAppUpdate();
                  }}
                />
              }
            >
              <UiButton
                testID="updates-popover-download-btn"
                label="Download and install"
                icon="Download"
                size="sm"
                variant="primary"
                onPress={() => {
                  props.onClose();
                  void downloadAppUpdate();
                }}
              />
            </If>
          </>
        }
      >
        <UiButton
          testID="updates-popover-install-on-quit-btn"
          label={props.installOnQuitArmed ? "Installing on quit" : "Install on quit"}
          size="sm"
          variant="secondary"
          disabled={Boolean(props.installOnQuitArmed)}
          onPress={() => {
            props.onClose();
            void armInstallOnQuit();
          }}
        />
        <UiButton
          testID="updates-popover-restart-btn"
          label="Restart to update"
          icon="RefreshCw"
          size="sm"
          variant="primary"
          onPress={() => {
            props.onClose();
            void restartToApplyUpdate();
          }}
        />
      </If>
    </View>
  );
}

export function UpdateReleaseNotesPopover(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  phase: "available" | "ready";
  update: AppUpdate;
  channel: UpdateChannel;
  installOnQuitArmed?: boolean;
  showActions?: boolean;
  placement?: PopoverProps["placement"];
  align?: PopoverProps["align"];
  trigger: PopoverProps["trigger"];
}) {
  const preview = () => formatReleaseNotesPreview(props.update.notes);
  const heading = () => (props.phase === "ready" ? "Update ready to install" : "Update ready to download");
  const channelLabel = () => (props.channel === "nightly" ? "Nightly" : "Stable");
  const linkLabel = () => (preview()?.truncated ? "View full release notes" : "View release on GitHub");

  return (
    <UiPopover
      open={props.open}
      onOpenChange={(e) => props.onOpenChange(e.open)}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "end"}
      offset={6}
      closeOnEscape
      closeOnPressOutside
      popupClass={`w-92 overflow-hidden rounded-xl ${SQUIRCLE} border border-border shadow-lg`}
      trigger={props.trigger}
    >
      <If when={props.open}>
        <View testID="updates-notes-popover">
          <View class="gap-0.5 border-b border-hairline px-3.5 pt-3 pb-2.5">
            <Text
              class={`text-foreground text-(--type-control-size)/(--type-control-leading) font-[${token("weight-emphasis")}]`}
            >
              {heading()}
            </Text>
            <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading) tabular-nums">
              {`${props.update.version} · ${channelLabel()}`}
            </Text>
          </View>

          <Scroll
            testID="updates-notes-scroll"
            scrollbar={SUBTLE_SCROLLBAR_THEME}
            class="max-h-60"
            contentClass="px-3.5 py-2.5"
          >
            <If
              when={preview()}
              else={
                <Text class="text-muted-foreground text-(--type-control-size)/(--type-control-leading)">
                  No release notes included for this build.
                </Text>
              }
            >
              {(p) => (
                <TextView
                  markdown={p().markdown}
                  selectable
                  links="open"
                  classes={releaseNotesMarkdownClasses()}
                />
              )}
            </If>
          </Scroll>

          <View class="gap-1.5 border-t border-hairline px-3.5 py-2.5">
            <If when={preview()?.truncated}>
              <Text
                testID="updates-notes-more-summary"
                class={`text-foreground text-(--type-caption-size)/(--type-caption-leading) font-[${token("weight-emphasis")}]`}
              >
                {truncatedSummaryLine(preview()?.remainingCount ?? 0)}
              </Text>
            </If>

            <Button
              testID="updates-notes-github-link"
              accessibilityLabel={linkLabel()}
              onPress={() => void openUpdateReleaseNotes(props.update.version, props.channel)}
              class="self-start flex-row items-center gap-1.5 rounded-md py-0.5 pl-0 pr-1.5 hover:opacity-80 active:scale-[0.96] transition-transform duration-150"
            >
              <Text class="text-muted-foreground text-(--type-caption-size)/(--type-caption-leading)">
                {linkLabel()}
              </Text>
              <UiIcon name="ExternalLink" size={11.5} tone="icon-muted" />
            </Button>
          </View>

          <If when={props.showActions}>
            <UpdatePopoverFooter
              phase={props.phase}
              canInstall={props.update.canInstall}
              installOnQuitArmed={props.installOnQuitArmed}
              onClose={() => props.onOpenChange(false)}
            />
          </If>
        </View>
      </If>
    </UiPopover>
  );
}
