/** Keyboard cheat-sheet (shown on "?"). Keep in sync with keyDown in EditorScreen.tsx. */
import { t, translate, type MsgKey } from "../i18n";

type Row = [keys: string, desc: MsgKey];
/** words inside key labels that get translated ("Space", "Wheel", ...) */
const KEY_WORDS: Record<string, MsgKey> = {
  Space: "ed.keySpace",
  Wheel: "ed.keyWheel",
  Map: "ed.keyMap",
  "Line bar": "ed.keyLineBar",
  drag: "ed.keyDrag",
};

const RAW: { group: MsgKey; keys: Row[] }[] = [
  {
    group: "sc.playback",
    keys: [
      ["Space", "sc.play"],
      ["P", "sc.playSel"],
      ["L", "sc.loop"],
      ["[ / ]", "sc.speed"],
      ["Home", "sc.home"],
      ["T", "sc.tap"],
      ["Esc", "sc.esc"],
    ],
  },
  {
    group: "sc.navigate",
    keys: [
      ["← / →", "sc.prevNextNote"],
      ["↑ / ↓", "sc.prevNextLine"],
      ["U", "sc.nextUncertain"],
      ["Tab", "sc.duetSwitch"],
      ["V", "sc.spectro"],
      ["Map", "sc.map"],
      ["Ctrl+A", "sc.selectAll"],
      ["Ctrl+Wheel", "sc.zoom"],
      ["Wheel", "sc.scroll"],
    ],
  },
  {
    group: "sc.timing",
    keys: [
      ["Shift+← / Shift+→", "sc.nudge"],
      ["Ctrl+← / Ctrl+→", "sc.startEdge"],
      ["Alt+← / Alt+→", "sc.endEdge"],
      ["O", "sc.onsetSnap"],
      ["S", "sc.split"],
      ["J", "sc.join"],
      ["B", "sc.lineBreak"],
      [", / .", "sc.moveBreak"],
      ["Line bar", "sc.lineBar"],
      ["Shift+drag", "sc.stretch"],
      ["Shift+O", "sc.snapStarts"],
    ],
  },
  {
    group: "sc.notes",
    keys: [
      ["Ctrl+↑ / Ctrl+↓", "sc.pitch"],
      ["M", "sc.snapMelody"],
      ["D", "sc.copyOther"],
      ["G", "ed.kind.golden"],
      ["F", "ed.kind.freestyle"],
      ["R", "ed.kind.rap"],
      ["N", "ed.kind.normal"],
      ["Enter", "sc.editText"],
      ["Del", "sc.delete"],
    ],
  },
  {
    group: "sc.review",
    keys: [
      ["Enter", "sc.rvAccept"],
      ["← / →", "sc.rvNudge"],
      ["↑ / ↓", "sc.rvPitch"],
      ["Tab", "sc.rvSkip"],
      ["Space", "sc.rvLoop"],
      ["Esc", "sc.rvExit"],
    ],
  },
  {
    group: "sc.file",
    keys: [
      ["Ctrl+Z", "sc.undo"],
      ["Ctrl+Shift+Z", "sc.redo"],
      ["Ctrl+S", "common.save"],
      ["?", "sc.cheat"],
    ],
  },
];

function keyLabel(k: string): string {
  let out = k;
  for (const [w, key] of Object.entries(KEY_WORDS)) out = out.replace(new RegExp(`\\b${w}\\b`, "g"), t(key));
  return out;
}

/** The cheat-sheet in the current UI language. */
export function shortcuts(): { group: string; keys: [string, string][] }[] {
  return RAW.map((g) => ({ group: t(g.group), keys: g.keys.map(([k, d]) => [keyLabel(k), t(d)] as [string, string]) }));
}

/** English cheat-sheet (kept for existing imports). */
export const SHORTCUTS: { group: string; keys: [string, string][] }[] = RAW.map((g) => ({
  group: translate("en", g.group),
  keys: g.keys.map(([k, d]) => [k, translate("en", d)] as [string, string]),
}));
