import type { ScrollbarTheme } from "nsh/base";

export const SUBTLE_SCROLLBAR_THEME: ScrollbarTheme = {
  mode: "scrolling",
  motion: { idle: 900, enter: 120, exit: 220 },
  vertical: {
    class: "absolute inset-y-0 right-0 w-2 px-0.5 py-1",
    thumbClass: "rounded-full bg-muted-foreground/20 hover:bg-muted-foreground/40",
  },
};
