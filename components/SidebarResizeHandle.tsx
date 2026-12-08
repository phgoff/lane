import { View } from "nsh";

export function SidebarResizeHandle(props: {
  side: "left" | "right";
  offset: number;
  resizing: boolean;
  onStart: (x: number) => void;
  onMove: (event: { pagePosition: { x: number } }) => void;
  onEnd: () => void;
}) {
  const position = () => props.side === "left"
    ? { left: props.offset - 3 }
    : { right: props.offset - 3 };

  return (
    <View
      testID={`resize-${props.side}-sidebar`}
      accessibilityLabel={props.side === "left" ? "Resize left sidebar" : "Resize right inspector"}
      class="absolute inset-y-0 w-1.5 z-31 cursor-col-resize"
      style={position()}
      onPressDown={(event) => props.onStart(event.pagePosition.x)}
      onMouseMove={props.onMove}
      onMouseUp={props.onEnd}
    >
      <If when={props.resizing}>
        <View
          class="absolute inset-y-0 w-px bg-accent pointer-events-none"
          style={{ left: props.side === "left" ? 2 : 3 }}
        />
      </If>
    </View>
  );
}
