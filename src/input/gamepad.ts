/**
 * Gamepad → keyboard bridge.
 *
 * The whole app is keyboard-driven, so a controller simply "types" the keys the app already
 * understands. `GamepadMapper` is the pure part (pad snapshots in, key presses out, with key
 * repeat); `startGamepadPolling` reads `navigator.getGamepads()` once per animation frame while
 * at least one pad is connected and hands each press to a sink (see dispatch.ts).
 *
 * Standard mapping (https://w3c.github.io/gamepad/#remapping), Xbox names:
 *
 *   D-pad / left stick   ArrowUp/Down/Left/Right   repeats: 400 ms, then every 120 ms; stick deadzone 0.5
 *   A                    Enter                     (+ click() on a focused button / link / checkbox)
 *   B                    Escape                    back / close / resume
 *   X                    Space                     pause on the sing screen, toggles elsewhere
 *   Y                    F11                       fullscreen on/off (the one global "context" action)
 *   LB / RB              PageUp / PageDown         previous / next top-bar tab (wizard: previous / next step)
 *   LT / RT              ArrowDown / ArrowUp       guide-vocal volume, sing screen only (repeats)
 *   Start (Menu)         Escape                    pause menu while singing, back elsewhere
 *   Back (View)          Escape
 *
 * All pads are merged (any pad pressing a button counts). A second pad acting as player 2 in the
 * party lobby is out of scope: party players pick their mic, and every pad drives the same UI.
 */

export type Control =
  | "up"
  | "down"
  | "left"
  | "right"
  | "a"
  | "b"
  | "x"
  | "y"
  | "lb"
  | "rb"
  | "lt"
  | "rt"
  | "start"
  | "back";

export interface PadPress {
  control: Control;
  /** keyboard key the press stands for (KeyboardEvent.key) */
  key: string;
  /** true for auto-repeat presses while the control is held */
  repeat: boolean;
}

/** Minimal shape of a Gamepad we read (so tests can pass plain objects). */
export interface PadLike {
  connected?: boolean;
  mapping?: string;
  buttons: ReadonlyArray<{ pressed: boolean; value: number } | undefined>;
  axes: ReadonlyArray<number>;
}

export const REPEAT_DELAY_MS = 400;
export const REPEAT_INTERVAL_MS = 120;
export const STICK_DEADZONE = 0.5;
export const TRIGGER_THRESHOLD = 0.5;

export const KEY_FOR: Record<Control, string> = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  a: "Enter",
  b: "Escape",
  x: " ",
  y: "F11",
  lb: "PageUp",
  rb: "PageDown",
  lt: "ArrowDown",
  rt: "ArrowUp",
  start: "Escape",
  back: "Escape",
};

const REPEATS = new Set<Control>(["up", "down", "left", "right", "lt", "rt"]);

/** Standard-mapping button indices. */
const BUTTON: Partial<Record<Control, number>> = {
  a: 0,
  b: 1,
  x: 2,
  y: 3,
  lb: 4,
  rb: 5,
  lt: 6,
  rt: 7,
  back: 8,
  start: 9,
  up: 12,
  down: 13,
  left: 14,
  right: 15,
};

const ORDER: Control[] = ["up", "down", "left", "right", "a", "b", "x", "y", "lb", "rb", "lt", "rt", "start", "back"];

function btn(p: PadLike, i: number, analog = false) {
  const b = p.buttons[i];
  if (!b) return false;
  return analog ? b.pressed || b.value > TRIGGER_THRESHOLD : b.pressed;
}

/** Which logical controls this pad holds right now. */
export function readPad(p: PadLike, deadzone = STICK_DEADZONE): Set<Control> {
  const held = new Set<Control>();
  for (const c of ORDER) {
    const i = BUTTON[c];
    if (i !== undefined && btn(p, i, c === "lt" || c === "rt")) held.add(c);
  }
  // left stick: dominant axis only, so a diagonal push doesn't move focus twice
  const x = p.axes[0] ?? 0;
  const y = p.axes[1] ?? 0;
  if (Math.max(Math.abs(x), Math.abs(y)) >= deadzone) {
    if (Math.abs(x) >= Math.abs(y)) held.add(x < 0 ? "left" : "right");
    else held.add(y < 0 ? "up" : "down");
  }
  return held;
}

/** Edge detection + key repeat over the merged state of all pads. */
export class GamepadMapper {
  /** control → time it was first pressed and time of its next repeat */
  private held = new Map<Control, { next: number }>();

  constructor(
    private opts: { delay?: number; interval?: number; deadzone?: number } = {},
  ) {}

  /** True while any control is held (used to show the on-screen hints). */
  get active() {
    return this.held.size > 0;
  }

  reset() {
    this.held.clear();
  }

  update(pads: ReadonlyArray<PadLike | null | undefined>, now: number): PadPress[] {
    const delay = this.opts.delay ?? REPEAT_DELAY_MS;
    const interval = this.opts.interval ?? REPEAT_INTERVAL_MS;
    const cur = new Set<Control>();
    for (const p of pads) {
      if (!p || p.connected === false) continue;
      for (const c of readPad(p, this.opts.deadzone)) cur.add(c);
    }
    const out: PadPress[] = [];
    for (const c of ORDER) {
      const was = this.held.get(c);
      if (!cur.has(c)) {
        if (was) this.held.delete(c);
        continue;
      }
      if (!was) {
        this.held.set(c, { next: now + delay });
        out.push({ control: c, key: KEY_FOR[c], repeat: false });
      } else if (REPEATS.has(c) && now >= was.next) {
        // one repeat per frame at most; after a stalled frame, don't burst to catch up
        was.next += interval;
        if (was.next <= now) was.next = now + interval;
        out.push({ control: c, key: KEY_FOR[c], repeat: true });
      }
    }
    return out;
  }
}

export interface PollingDeps {
  getGamepads?: () => ReadonlyArray<PadLike | null>;
  raf?: (cb: (t: number) => void) => number;
  caf?: (id: number) => void;
  now?: () => number;
}

export interface PollingHandlers {
  onPress: (p: PadPress) => void;
  onConnect?: (pad: { id: string; index: number }) => void;
  onDisconnect?: (pad: { id: string; index: number }) => void;
}

function anyConnected(pads: ReadonlyArray<PadLike | null>) {
  return pads.some((p) => p && p.connected !== false);
}

/**
 * Poll pads every animation frame while one is connected. Returns a disposer.
 * The loop stops by itself when the last pad disconnects and restarts on `gamepadconnected`.
 */
export function startGamepadPolling(h: PollingHandlers, deps: PollingDeps = {}) {
  const getPads =
    deps.getGamepads ??
    (() => (typeof navigator !== "undefined" && navigator.getGamepads ? (navigator.getGamepads() as ReadonlyArray<PadLike | null>) : []));
  const raf = deps.raf ?? ((cb) => requestAnimationFrame(cb));
  const caf = deps.caf ?? ((id) => cancelAnimationFrame(id));
  const now = deps.now ?? (() => performance.now());
  const mapper = new GamepadMapper();
  let frame = 0;
  let running = false;

  const tick = () => {
    frame = 0;
    let pads: ReadonlyArray<PadLike | null> = [];
    try {
      pads = getPads() ?? [];
    } catch {
      pads = [];
    }
    for (const p of mapper.update(pads, now())) h.onPress(p);
    if (anyConnected(pads)) frame = raf(tick);
    else {
      running = false;
      mapper.reset();
    }
  };
  const start = () => {
    if (running) return;
    running = true;
    frame = raf(tick);
  };
  const onConnect = (e: Event) => {
    const g = (e as GamepadEvent).gamepad;
    h.onConnect?.({ id: g?.id ?? "", index: g?.index ?? 0 });
    start();
  };
  const onDisconnect = (e: Event) => {
    const g = (e as GamepadEvent).gamepad;
    h.onDisconnect?.({ id: g?.id ?? "", index: g?.index ?? 0 });
  };
  window.addEventListener("gamepadconnected", onConnect);
  window.addEventListener("gamepaddisconnected", onDisconnect);
  try {
    if (anyConnected(getPads() ?? [])) start();
  } catch {
    /* getGamepads can throw in insecure contexts / permission-policy blocked frames */
  }
  return () => {
    window.removeEventListener("gamepadconnected", onConnect);
    window.removeEventListener("gamepaddisconnected", onDisconnect);
    if (frame) caf(frame);
    running = false;
  };
}
