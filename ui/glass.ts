import { platform, token, type ViewStyle } from "nsh";

export function glassStyle(kind: "regular" | "clear" = "regular"): ViewStyle {
  return {
    glassEffect: kind,
    glassTintColor: token("glass-tint"),
    // macOS glassEffect uses native AppKit vibrancy; skip redundant backdropFilter blur pass.
    backdropFilter: platform.os === "macos" ? undefined : `blur(${token("glass-blur")})`,
    backgroundColor: token(kind === "clear" ? "glass-clear" : "glass-regular"),
    borderColor: token("glass-border"),
  };
}
