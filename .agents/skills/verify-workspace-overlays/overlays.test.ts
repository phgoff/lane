import { expect, test } from "nsh/test";
import {
  closeChatDrawer, closeCommandPalette, closeCompareModal, closeRaceBoard,
  isChatDrawerOpen, isCommandPaletteOpen, isCompareModalOpen, isRaceBoardOpen,
  openCompareModal, setCanvasTool, toggleChatDrawer, toggleCommandPalette, toggleRaceBoard,
} from "../../../store/ui";

type Overlay = "canvas" | "palette" | "race" | "compare";
const overlays: Overlay[] = ["canvas", "palette", "race", "compare"];
const names = ["palette", "race", "compare", "dismissPalette", "dismissRace", "dismissCompare", "drawer", "play"] as const;
type Action = typeof names[number];
const actions = {
  palette: toggleCommandPalette,
  race: toggleRaceBoard,
  compare: () => openCompareModal(),
  dismissPalette: closeCommandPalette,
  dismissRace: closeRaceBoard,
  dismissCompare: closeCompareModal,
  drawer: toggleChatDrawer,
  play: () => setCanvasTool("play"),
} satisfies Record<Action, () => void>;

function nextOverlay(before: Overlay, drawer: boolean, action: Action): Overlay {
  switch (action) {
    case "race": case "palette": return before === action ? "canvas" : action;
    case "compare": return "compare";
    case "play": return "canvas";
    case "drawer": return !drawer && before !== "race" ? "canvas" : before;
    case "dismissPalette": return before === "palette" ? "canvas" : before;
    case "dismissRace": return before === "race" ? "canvas" : before;
    case "dismissCompare": return before === "compare" ? "canvas" : before;
  }
}

test("workspace overlays keep the docked chat and ignore another panel's dismiss event", () => {
  for (const before of overlays) {
    for (const drawer of [false, true]) {
      for (const action of names) {
        closeCommandPalette();
        closeRaceBoard();
        closeCompareModal();
        closeChatDrawer();
        setCanvasTool("select");
        if (drawer) toggleChatDrawer();
        if (before !== "canvas") actions[before]();
        actions[action]();
        const next = nextOverlay(before, drawer, action);
        expect({ before, drawer, action, palette: isCommandPaletteOpen(), race: isRaceBoardOpen(),
          compare: isCompareModalOpen(), chat: isChatDrawerOpen() }).toEqual({
          before, drawer, action, palette: next === "palette", race: next === "race",
          compare: next === "compare", chat: action === "drawer" ? !drawer : drawer,
        });
      }
    }
  }
});
