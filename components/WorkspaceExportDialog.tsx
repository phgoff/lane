import { signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { activeFrameId, exportWorkspaceHtml, pickExportSavePath, selectedFrameIds, setUiInputFocused } from "../store";
import { basenamePath, dirnamePath, UiButton, UiIconButton, UiSegmented } from "../ui";
import { glassStyle } from "../ui/glass";

const CTRL = "text-(--type-control-size)/(--type-control-leading)";

export function createWorkspaceExportDialog(getSlug: () => string) {
  const open = signal(false), scope = signal<"selected" | "all">("selected"), destination = signal("");
  const show = () => {
    const sel = selectedFrameIds(), fid = activeFrameId();
    const defScope: "selected" | "all" = sel.length > 0 || fid ? "selected" : "all";
    const suffix = defScope === "selected" && sel.length <= 1 && fid ? `-${fid}` : "-prototype";
    scope.set(defScope);
    destination.set(`~/Downloads/${getSlug()}${suffix}.html`);
    open.set(true);
  };
  const close = () => { setUiInputFocused(false); open.set(false); };
  return { open, scope, destination, show, close };
}

export function WorkspaceExportDialog(props: { slug: string; pageFrameCount: number; dialog: ReturnType<typeof createWorkspaceExportDialog> }) {
  const submit = () => { exportWorkspaceHtml(props.slug, props.dialog.scope() === "all", props.dialog.destination()); props.dialog.close(); };
  const chooseFolder = () => {
    const cur = props.dialog.destination().trim();
    const trailingSep = /[\\/]$/.test(cur);
    const defaultName = trailingSep ? `${props.slug}.html` : (basenamePath(cur) || `${props.slug}.html`);
    const defaultDir = trailingSep ? cur : (dirnamePath(cur) || undefined);
    const picked = pickExportSavePath(defaultName, defaultDir);
    if (picked) props.dialog.destination.set(picked);
  };

  return (
    <View testID="export-html-dialog" class="items-center justify-center bg-background/60 p-6 absolute inset-0">
      <View class="w-[420px] max-w-full border p-4 gap-3 rounded-xl corner-squircle shadow-md" style={glassStyle()}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class={`text-foreground text-(--type-heading-size)/(--type-heading-leading) font-[${token("weight-emphasis")}]`}>Export HTML</Text>
          <UiIconButton icon="X" size={13} accessibilityLabel="Close export dialog" onPress={() => props.dialog.close()} class="size-6" />
        </View>
        <View class="gap-1.5">
          <Text class={`text-muted-foreground ${CTRL}`}>Scope</Text>
          <UiSegmented<"selected" | "all">
            class="w-full"
            options={[{ id: "selected", label: `Selected (${Math.max(1, selectedFrameIds().length)})` }, { id: "all", label: `All frames (${props.pageFrameCount})` }]}
            value={props.dialog.scope()} onChange={(next) => props.dialog.scope.set(next)}
          />
        </View>
        <View class="gap-1.5">
          <Text class={`text-muted-foreground ${CTRL}`}>Save to</Text>
          <View class="flex-row items-center gap-1.5">
            <View class="flex-1 min-w-0">
              <Input
                testID="export-html-path-input" accessibilityLabel="Export destination path"
                value={props.dialog.destination()} onFocus={() => setUiInputFocused(true)} onBlur={() => setUiInputFocused(false)}
                onChange={({ value }) => props.dialog.destination.set(value)} onSubmit={submit}
                class={`h-8 w-full border border-hairline bg-field px-2.5 text-foreground focus:border-ring ${CTRL} rounded-lg corner-squircle`}
              />
            </View>
            <UiButton label="Choose…" size="sm" variant="secondary" accessibilityLabel="Choose export folder" onPress={chooseFolder} />
          </View>
          <Text class={`text-muted-foreground ${CTRL}`}>Exports a self-contained offline HTML file with inlined CSS and assets.</Text>
        </View>
        <View class="flex-row items-center justify-end gap-2 pt-1">
          <UiButton label="Cancel" size="sm" variant="ghost" onPress={props.dialog.close} />
          <UiButton testID="confirm-export-html" label="Export HTML" size="sm" variant="primary" disabled={!props.dialog.destination().trim()} onPress={submit} />
        </View>
      </View>
    </View>
  );
}
