import { cleanup, computed, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { setUiInputFocused } from "../store";
import {
  componentsForProject,
  deleteProjectComponent,
  insertProjectComponent,
  saveElementAsComponent,
} from "../store/workspace-extras";
import { UiButton, UiIcon, UiIconButton } from "../ui";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";
const CAP = "text-(--type-caption-size)/(--type-caption-leading)";

export function ComponentLibrarySection(props: {
  slug: string;
  activeFrameFile: string | null;
  disabled?: boolean;
}) {
  const collapsed = signal(false);
  const items = computed(() => componentsForProject(props.slug));
  const toggle = () => collapsed.update((v) => !v);

  return (
    <View testID="component-library-section" class="mt-1 gap-0.5">
      <View class="h-6 flex-row items-center justify-between px-1.5">
        <Button accessibilityLabel={collapsed() ? "Expand components" : "Collapse components"} onPress={toggle} class="flex-1 min-w-0 flex-row items-center gap-1.5">
          <Text class={`text-muted-foreground ${CTRL}`}>Components</Text>
          <Text class={`rounded bg-field px-1.5 text-muted-foreground ${CAP} line-clamp-1 tabular-nums`}>{String(items().length)}</Text>
        </Button>
        <UiIconButton
          icon={collapsed() ? "ChevronRight" : "ChevronDown"} size={11}
          accessibilityLabel={collapsed() ? "Expand components list" : "Collapse components list"}
          tooltip={collapsed() ? "Expand components" : "Collapse components"}
          onPress={toggle} class="size-5"
        />
      </View>

      <If when={!collapsed()}>
        <If
          when={items().length > 0}
          else={<Text class={`px-1.5 py-1 text-muted-foreground ${CAP} line-clamp-2`}>Select any element and save it as a reusable component.</Text>}
        >
          <Each of={items()} key={(item) => item.id}>
            {(item) => (
              <View testID={`component-row-${item().id}`} class="h-7 flex-row items-center gap-1.5 px-1.5 rounded-[5px] corner-squircle hover:bg-field">
                <UiIcon name="Layers" size={11.5} tone="icon-muted" />
                <Text class={`flex-1 min-w-0 text-foreground ${CTRL} line-clamp-1`}>{item().name}</Text>
                <UiButton
                  testID={`component-insert-${item().id}`} label="Insert" size="sm" variant="secondary"
                  disabled={!props.activeFrameFile || Boolean(props.disabled)}
                  onPress={() => { if (props.activeFrameFile) insertProjectComponent(props.slug, props.activeFrameFile, item().id); }}
                  class="h-5 px-1.5"
                />
                <UiIconButton
                  testID={`component-delete-${item().id}`} icon="Trash2" size={11}
                  accessibilityLabel={`Delete ${item().name}`} tooltip="Delete component"
                  disabled={Boolean(props.disabled)}
                  onPress={() => { deleteProjectComponent(props.slug, item().id); }}
                  class="size-5"
                />
              </View>
            )}
          </Each>
        </If>
      </If>
    </View>
  );
}

export function SaveComponentTrigger(props: {
  slug: string;
  frameFile: string;
  selector: string;
  defaultName: string;
  disabled?: boolean;
}) {
  const open = signal(false);
  const draft = signal("");
  let inputFocused = false;

  const setFocused = (next: boolean) => {
    if (inputFocused === next) return;
    inputFocused = next;
    setUiInputFocused(next);
  };
  cleanup(() => setFocused(false));

  const closeForm = () => { open.set(false); setFocused(false); };
  const toggleForm = () => {
    if (open()) { closeForm(); return; }
    draft.set(props.defaultName.trim() || "Component");
    open.set(true);
  };

  const submit = () => {
    if (props.disabled) return;
    const name = draft().trim();
    if (!name) return;
    if (saveElementAsComponent(props.slug, props.frameFile, props.selector, name).ok) closeForm();
  };

  return (
    <View class="gap-1.5">
      <UiButton
        testID="save-element-component-btn" label="Save component" icon="Plus" size="sm" variant="secondary"
        active={open()} disabled={Boolean(props.disabled)} onPress={toggleForm} class="self-start"
      />
      <If when={open()}>
        <View class="flex-row items-center gap-1.5">
          <Input
            testID="save-component-name-input" accessibilityLabel="Component name" placeholder="Component name"
            value={draft()} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            onChange={({ value }) => draft.set(value)} onSubmit={submit}
            class={`h-6 min-w-0 flex-1 rounded-md corner-squircle border border-hairline bg-field px-2 text-foreground focus:border-ring ${CTRL}`}
          />
          <UiButton testID="confirm-save-component-btn" label="Save" size="sm" variant="secondary" disabled={Boolean(props.disabled) || !draft().trim()} onPress={submit} />
          <UiIconButton icon="X" size={11} accessibilityLabel="Cancel saving component" tooltip="Cancel" onPress={closeForm} class="size-6" />
        </View>
      </If>
    </View>
  );
}
