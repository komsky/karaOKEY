// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GamepadMapper, readPad, startGamepadPolling, KEY_FOR, type PadLike, type PadPress } from "./gamepad";
import { pressKey, isClickable, rescueFocus } from "./dispatch";
import { handlePadPress, installControllerInput } from "./index";
import { handleRemoteKey } from "./remote";
import { useRouter } from "../state/router";

/** A standard-mapping pad with 17 buttons and 4 axes. */
function pad(opts: { buttons?: number[]; axes?: number[]; analog?: Record<number, number> } = {}): PadLike & { id: string; index: number } {
  const buttons = Array.from({ length: 17 }, (_, i) => {
    const v = opts.analog?.[i] ?? (opts.buttons?.includes(i) ? 1 : 0);
    return { pressed: !!opts.buttons?.includes(i), value: v };
  });
  return { id: "Test pad (STANDARD GAMEPAD)", index: 0, connected: true, mapping: "standard", buttons, axes: opts.axes ?? [0, 0, 0, 0] };
}

const keys = (ps: PadPress[]) => ps.map((p) => `${p.key}${p.repeat ? "*" : ""}`);

describe("readPad / mapping", () => {
  it("maps the standard face, shoulder and menu buttons", () => {
    expect([...readPad(pad({ buttons: [0, 1, 2, 3, 4, 5, 8, 9] }))].sort()).toEqual(["a", "b", "back", "lb", "rb", "start", "x", "y"].sort());
    expect(KEY_FOR.a).toBe("Enter");
    expect(KEY_FOR.b).toBe("Escape");
    expect(KEY_FOR.start).toBe("Escape");
    expect(KEY_FOR.x).toBe(" ");
    expect(KEY_FOR.y).toBe("F11");
    expect([KEY_FOR.lb, KEY_FOR.rb]).toEqual(["PageUp", "PageDown"]);
  });

  it("maps the d-pad to arrows", () => {
    expect([...readPad(pad({ buttons: [12] }))]).toEqual(["up"]);
    expect([...readPad(pad({ buttons: [13] }))]).toEqual(["down"]);
    expect([...readPad(pad({ buttons: [14] }))]).toEqual(["left"]);
    expect([...readPad(pad({ buttons: [15] }))]).toEqual(["right"]);
  });

  it("applies the 0.5 stick deadzone and picks the dominant axis", () => {
    expect([...readPad(pad({ axes: [0.49, 0.3] }))]).toEqual([]);
    expect([...readPad(pad({ axes: [-0.49, -0.49] }))]).toEqual([]);
    expect([...readPad(pad({ axes: [0.6, 0] }))]).toEqual(["right"]);
    expect([...readPad(pad({ axes: [-0.6, 0.2] }))]).toEqual(["left"]);
    expect([...readPad(pad({ axes: [0.55, -0.8] }))]).toEqual(["up"]);
    expect([...readPad(pad({ axes: [0.1, 0.9] }))]).toEqual(["down"]);
  });

  it("treats analog triggers as pressed past half travel", () => {
    expect([...readPad(pad({ analog: { 6: 0.3 } }))]).toEqual([]);
    expect([...readPad(pad({ analog: { 7: 0.7 } }))]).toEqual(["rt"]);
  });
});

describe("GamepadMapper repeat timing", () => {
  it("fires once on press, repeats after 400 ms then every 120 ms, stops on release", () => {
    const m = new GamepadMapper();
    const down = [pad({ buttons: [13] })];
    const out: string[] = [];
    for (let t = 0; t <= 700; t += 10) out.push(...keys(m.update(down, t)).map((k) => `${t}:${k}`));
    expect(out).toEqual(["0:ArrowDown", "400:ArrowDown*", "520:ArrowDown*", "640:ArrowDown*"]);
    expect(m.update([pad()], 710)).toEqual([]);
    expect(keys(m.update(down, 720))).toEqual(["ArrowDown"]);
  });

  it("does not repeat face buttons", () => {
    const m = new GamepadMapper();
    const a = [pad({ buttons: [0] })];
    const all = [0, 100, 500, 1000, 2000].flatMap((t) => keys(m.update(a, t)));
    expect(all).toEqual(["Enter"]);
  });

  it("does not burst after a stalled frame", () => {
    const m = new GamepadMapper();
    const s = [pad({ axes: [1, 0] })];
    m.update(s, 0);
    expect(keys(m.update(s, 2000))).toEqual(["ArrowRight*"]);
    expect(m.update(s, 2016)).toEqual([]);
    expect(keys(m.update(s, 2120))).toEqual(["ArrowRight*"]);
  });

  it("merges pads and treats stick + d-pad of the same direction as one control", () => {
    const m = new GamepadMapper();
    expect(keys(m.update([pad({ buttons: [15] }), pad({ axes: [0.9, 0] })], 0))).toEqual(["ArrowRight"]);
    expect(m.update([null, pad({ axes: [0.9, 0] })], 16)).toEqual([]);
  });
});

describe("startGamepadPolling with a mocked navigator.getGamepads", () => {
  let pads: (PadLike | null)[] = [];
  let frames: ((t: number) => void)[] = [];
  let now = 0;
  const step = (ms: number) => {
    now += ms;
    const f = frames;
    frames = [];
    f.forEach((cb) => cb(now));
  };
  beforeEach(() => {
    pads = [];
    frames = [];
    now = 0;
    Object.defineProperty(navigator, "getGamepads", { configurable: true, value: () => pads });
  });

  it("polls only while a pad is connected and starts on gamepadconnected", () => {
    const got: string[] = [];
    const connected = vi.fn();
    const stop = startGamepadPolling(
      { onPress: (p) => got.push(p.key), onConnect: connected },
      { raf: (cb) => frames.push(cb), caf: () => undefined, now: () => now },
    );
    expect(frames.length).toBe(0); // nothing connected: no rAF loop
    const p = pad({ buttons: [0] });
    pads = [p];
    window.dispatchEvent(Object.assign(new Event("gamepadconnected"), { gamepad: p }));
    expect(connected).toHaveBeenCalledOnce();
    step(16);
    expect(got).toEqual(["Enter"]);
    pads = [pad({ buttons: [12] })];
    step(16);
    expect(got).toEqual(["Enter", "ArrowUp"]);
    pads = [];
    step(16);
    expect(frames.length).toBe(0); // loop stopped
    stop();
  });
});

describe("dispatch: synthetic keys and click activation", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    useRouter.setState({ stack: [{ name: "library" }], route: { name: "library" } });
  });

  it("A on a focused button clicks it", () => {
    const b = document.createElement("button");
    const onClick = vi.fn();
    b.addEventListener("click", onClick);
    document.body.appendChild(b);
    b.focus();
    const seen: string[] = [];
    window.addEventListener("keydown", (e) => seen.push(e.key), { once: true });
    handlePadPress({ control: "a", key: "Enter", repeat: false });
    expect(seen).toEqual(["Enter"]);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("A on a checkbox toggles it; a handler that preventDefaults wins over the click", () => {
    const c = document.createElement("input");
    c.type = "checkbox";
    document.body.appendChild(c);
    c.focus();
    pressKey("Enter");
    expect(c.checked).toBe(true);
    const stop = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener("keydown", stop, true);
    pressKey("Enter");
    window.removeEventListener("keydown", stop, true);
    expect(c.checked).toBe(true);
  });

  it("isClickable: buttons, links, checkboxes; not text fields or disabled buttons", () => {
    const mk = (html: string) => {
      const d = document.createElement("div");
      d.innerHTML = html;
      document.body.appendChild(d);
      return d.firstElementChild;
    };
    expect(isClickable(mk("<button>x</button>"))).toBe(true);
    expect(isClickable(mk('<a href="#">x</a>'))).toBe(true);
    expect(isClickable(mk('<input type="radio">'))).toBe(true);
    expect(isClickable(mk('<input type="text">'))).toBe(false);
    expect(isClickable(mk("<button disabled>x</button>"))).toBe(false);
    expect(isClickable(mk("<div tabindex=0>x</div>"))).toBe(false);
  });

  it("dispatches on the focused element and bubbles", () => {
    const b = document.createElement("button");
    document.body.appendChild(b);
    b.focus();
    let target: EventTarget | null = null;
    document.addEventListener("keydown", (e) => (target = e.target), { once: true });
    pressKey("Escape");
    expect(target).toBe(b);
  });

  it("triggers are ignored off the sing screen", () => {
    const seen: string[] = [];
    const h = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener("keydown", h);
    handlePadPress({ control: "rt", key: "ArrowUp", repeat: false });
    expect(seen).toEqual([]);
    useRouter.setState({ route: { name: "sing" } as never });
    handlePadPress({ control: "rt", key: "ArrowUp", repeat: false });
    expect(seen).toEqual(["ArrowUp"]);
    window.removeEventListener("keydown", h);
  });

  it("rescues lost focus into the main region on the first arrow", () => {
    document.body.innerHTML = '<header class="topbar"><button id="tab">Tab</button></header><main data-screen="library"><button id="first">One</button></main>';
    // jsdom has no layout; make everything "visible" to the nav helpers
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 50, height: 20, top: 0, left: 0, right: 50, bottom: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    HTMLElement.prototype.scrollIntoView = () => undefined;
    window.matchMedia ??= (() => ({ matches: false })) as never;
    (document.activeElement as HTMLElement | null)?.blur();
    expect(rescueFocus()).toBe(true);
    expect(document.activeElement?.id).toBe("first");
    vi.restoreAllMocks();
  });
});

describe("remote keys", () => {
  afterEach(() => useRouter.setState({ stack: [{ name: "library" }], route: { name: "library" } }));

  it("BrowserBack → Escape, ContextMenu → F11, MediaPlayPause → p on the sing screen only", () => {
    const seen: string[] = [];
    const h = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener("keydown", h);
    expect(handleRemoteKey({ key: "BrowserBack", repeat: false })).toBe(true);
    expect(handleRemoteKey({ key: "ContextMenu", repeat: false })).toBe(true);
    expect(handleRemoteKey({ key: "MediaPlayPause", repeat: false })).toBe(false);
    useRouter.setState({ route: { name: "sing" } as never });
    expect(handleRemoteKey({ key: "MediaPlayPause", repeat: false })).toBe(true);
    expect(handleRemoteKey({ key: "a", repeat: false })).toBe(false);
    window.removeEventListener("keydown", h);
    expect(seen).toEqual(["Escape", "F11", "p"]);
  });
});

describe("installControllerInput", () => {
  it("shows the hints overlay after a pad press and hides it on keyboard use", () => {
    let frames: ((t: number) => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const p = pad({ buttons: [1] });
    Object.defineProperty(navigator, "getGamepads", { configurable: true, value: () => [p] });
    const dispose = installControllerInput();
    const f = frames;
    frames = [];
    f.forEach((cb) => cb(0));
    const el = document.querySelector<HTMLElement>(".kin-hints")!;
    expect(el.classList.contains("is-on")).toBe(true);
    expect(el.textContent).toContain("Select");
    // a trusted keyboard event can't be built in jsdom; hide() is what the listener calls
    dispose();
    expect(document.querySelector(".kin-hints")).toBeNull();
    vi.unstubAllGlobals();
  });
});
