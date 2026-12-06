import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { GUEST_CHANNEL, MIC_CHANNEL, cleanGuestName, cleanMicFrames, createWebGuests, createWebPhoneMics } from "./guests-web";
import type { GuestEvent, GuestPublicState, PhoneMicEvent } from "./types";

const STATE: GuestPublicState = {
  v: 1,
  approvals: false,
  songs: [{ id: "a", title: "Song A", artist: "Ada" }],
  queue: [],
  pending: [],
};

function phone() {
  const ch = new BroadcastChannel(GUEST_CHANNEL);
  const got: Record<string, unknown>[] = [];
  ch.onmessage = (e) => got.push(e.data);
  return { ch, got, send: (m: object) => ch.postMessage({ dir: "g2h", ...m }) };
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(f()).toBe(true);
};

describe("web guest mock (BroadcastChannel)", () => {
  beforeAll(() => {
    (globalThis as { location?: unknown }).location ??= { origin: "http://localhost:4173", port: "4173", protocol: "http:" };
  });
  const open: BroadcastChannel[] = [];
  afterEach(() => open.splice(0).forEach((c) => c.close()));

  it("cleans names like the Rust server", () => {
    expect(cleanGuestName("  Zoë \u0007  K ")).toBe("Zoë K");
    expect(cleanGuestName("   ")).toBeUndefined();
    expect(cleanGuestName("x".repeat(40))).toHaveLength(20);
  });

  it("join, request, reaction, skip round-trip", async () => {
    const host = createWebGuests();
    const events: GuestEvent[] = [];
    host.onEvent((e) => events.push(e));
    const info = await host.start();
    expect(info.urls[0]).toBe("http://localhost:4173/guest.html");
    await host.publish(STATE);
    const p = phone();
    open.push(p.ch);
    p.send({ type: "hello", guestId: "w123" });
    await until(() => p.got.some((m) => m.type === "state"));
    p.send({ type: "join", guestId: "w123", name: " Ada " });
    await until(() => events.some((e) => e.type === "join"));
    expect(events[0]).toEqual({ type: "join", guestId: "w123", name: "Ada" });
    p.send({ type: "request", guestId: "w123", songId: "a" });
    p.send({ type: "request", guestId: "w123", songId: "missing" });
    p.send({ type: "reaction", guestId: "w123", kind: "fire" });
    p.send({ type: "reaction", guestId: "w123", kind: "bomb" });
    p.send({ type: "skip", guestId: "w123" });
    await until(() => events.some((e) => e.type === "skip"));
    expect(events.filter((e) => e.type === "request")).toMatchObject([{ songId: "a", name: "Ada" }]);
    expect(events.filter((e) => e.type === "reaction")).toMatchObject([{ kind: "fire" }]);
    const acks = p.got.filter((m) => m.type === "ack");
    expect(acks.filter((a) => a.ok === false).map((a) => a.error)).toEqual(["That song is not in the library", "Unknown reaction"]);
    // unknown guest with a name is joined on the fly
    p.send({ type: "reaction", guestId: "w999", name: "Bob", kind: "clap" });
    await until(() => events.some((e) => e.type === "reaction" && e.name === "Bob"));
    await host.stop();
    await until(() => p.got.some((m) => m.type === "closed"));
  });

  it("phone mic relay: hello, frames, pong, host send, bye", async () => {
    const hub = createWebPhoneMics();
    const events: PhoneMicEvent[] = [];
    hub.onEvent((e) => events.push(e));
    const ph = new BroadcastChannel(MIC_CHANNEL);
    open.push(ph);
    const got: Record<string, unknown>[] = [];
    ph.onmessage = (e) => got.push(e.data);
    const send = (m: object) => ph.postMessage({ dir: "p2h", phoneId: "pAnna1", ...m });
    send({ type: "mic-frames", seq: 1, frames: [{ tPhone: 1, hz: 220 }] }); // before hello: ignored
    expect(await hub.send("pAnna1", { type: "mic-ping", id: 1, t0: 5 })).toBe(false);
    send({ type: "mic-hello", name: " Anna ", slot: 1 });
    await until(() => events.some((e) => e.type === "join"));
    expect(events).toEqual([{ type: "join", phoneId: "pAnna1", name: "Anna", slot: 1 }]);
    expect(await hub.send("pAnna1", { type: "mic-ping", id: 1, t0: 5 })).toBe(true);
    await until(() => got.some((m) => m.type === "mic-ping"));
    expect(got.find((m) => m.type === "mic-ping")).toMatchObject({ dir: "h2p", to: "pAnna1", id: 1, t0: 5 });
    send({ type: "mic-pong", id: 1, t0: 5, t1: 90, t2: 90.5 });
    send({ type: "mic-frames", seq: 2, frames: [{ tPhone: 10, hz: 220, clarity: 0.95, db: -20 }] });
    send({ type: "mic-bye" });
    await until(() => events.some((e) => e.type === "leave"));
    expect(events.slice(1)).toEqual([
      { type: "pong", phoneId: "pAnna1", id: 1, t0: 5, t1: 90, t2: 90.5 },
      { type: "frames", phoneId: "pAnna1", seq: 2, frames: [{ tPhone: 10, hz: 220, clarity: 0.95, db: -20 }] },
      { type: "leave", phoneId: "pAnna1" },
    ]);
  });

  it("checks mic frame batches like the Rust server", () => {
    expect(cleanMicFrames([{ tPhone: 1, hz: -5 }, { hz: 3 }])).toEqual([{ tPhone: 1, hz: 0, clarity: 0, db: -120 }]);
    expect(cleanMicFrames([1])).toBeUndefined();
    expect(cleanMicFrames(Array.from({ length: 129 }, () => ({ tPhone: 1 })))).toBeUndefined();
  });
});
