/** Keyboard cheat-sheet (shown on "?"). Keep in sync with keyDown in EditorScreen.tsx. */
export const SHORTCUTS: { group: string; keys: [string, string][] }[] = [
  {
    group: "Playback",
    keys: [
      ["Space", "Play / pause (tap in tap-along mode)"],
      ["P", "Play selected note(s) only"],
      ["L", "Loop current line"],
      ["[ / ]", "Speed down / up (0.5× · 0.75× · 1×)"],
      ["Home", "Back to start"],
      ["T", "Tap-along: hold Space per syllable"],
      ["Esc", "Stop tap-along / clear selection"],
    ],
  },
  {
    group: "Navigate",
    keys: [
      ["← / →", "Previous / next note"],
      ["↑ / ↓", "Previous / next line"],
      ["U", "Next uncertain note (confidence < 50%)"],
      ["Ctrl+A", "Select all notes in line"],
      ["Ctrl+Wheel", "Zoom (or + / -)"],
      ["Wheel", "Scroll time; drag the ruler too"],
    ],
  },
  {
    group: "Timing",
    keys: [
      ["Shift+← / Shift+→", "Nudge 10 ms (add Alt: 1 ms)"],
      ["Ctrl+← / Ctrl+→", "Move start edge 10 ms"],
      ["Alt+← / Alt+→", "Move end edge 10 ms"],
      ["O", "Toggle snap to vocal onsets (Alt-drag bypasses)"],
      ["S", "Split note at playhead"],
      ["J", "Join with next note"],
      ["B", "Line break before note (toggle)"],
      [", / .", "Move line break one note earlier / later"],
    ],
  },
  {
    group: "Notes",
    keys: [
      ["Ctrl+↑ / Ctrl+↓", "Pitch up / down a semitone"],
      ["G", "Golden"],
      ["F", "Freestyle"],
      ["R", "Rap"],
      ["N", "Normal"],
      ["Enter", "Edit syllable text (Tab = next)"],
      ["Del", "Delete note"],
    ],
  },
  {
    group: "File",
    keys: [
      ["Ctrl+Z", "Undo"],
      ["Ctrl+Shift+Z", "Redo (or Ctrl+Y)"],
      ["Ctrl+S", "Save"],
      ["?", "This cheat-sheet"],
    ],
  },
];
