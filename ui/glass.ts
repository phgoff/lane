import { platform, token, type ViewStyle } from "nsh";
import { isLinuxOs, isMacOs } from "./platform";

export function glassStyle(
  kind: "regular" | "clear" = "regular",
  os: string = platform.os,
): ViewStyle {
  if (isLinuxOs(os)) {
    // GTK4 (`nsh-platform-linux`) skips glassEffect and backdropFilter; use solid elevated
    // surfaces with circular corners so popovers stay crisp and fast without text bleed-through.
    return {
      borderCurve: "circular",
      backgroundColor: token(kind === "clear" ? "card" : "popover"),
      borderColor: token("floating-border"),
    };
  }
  if (isMacOs(os)) {
    // macOS glassEffect uses native AppKit vibrancy; skip redundant backdropFilter blur pass.
    return {
      glassEffect: kind,
      glassTintColor: token("glass-tint"),
      backgroundColor: token(kind === "clear" ? "glass-clear" : "glass-regular"),
      borderColor: token("glass-border"),
    };
  }
  return {
    backdropFilter: `blur(${token("glass-blur")})`,
    backgroundColor: token(kind === "clear" ? "glass-clear" : "glass-regular"),
    borderColor: token("glass-border"),
  };
}
