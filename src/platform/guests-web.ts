/**
 * Web/dev mock of the desktop guest server: the phone page (`/guest.html`, opened in another tab of the
 * same origin) and the host talk over a BroadcastChannel. Mirrors the Rust server's checks
 * (src-tauri/src/guests.rs) so e2e tests exercise the same rules.
 *
 * Channel "karaokey-guests" messages:
 * - phone -> host `{ dir: "g2h", type: "hello"|"join"|"request"|"reaction"|"skip"|"leave", guestId, name?, songId?, kind?, rid? }`
 * - host -> phones `{ dir: "h2g", type: "state", state }`, `{ dir: "h2g", type: "ack", to, for, ok, error?, requestId?, rid? }`,
 *   `{ dir: "h2g", type: "closed" }`
 * - sing along: phone `{ type: "sing-sub" }` -> current `sing-song` + `sing-pos` (to that phone); host `sing-*` messages
 *   are broadcast (positions stamped `ts` = this tab's clock); phone `{ type: "time-ping", t0 }` -> `{ type: "time-pong", to, t0, ts }`.
 */
import {
  GUEST_REACTIONS,
  type GuestEvent,
  type GuestPublicState,
  type GuestReactionKind,
  type GuestServerApi,
  type PhoneMicEvent,
  type PhoneMicFrame,
  type PhoneMicHub,
  type SingAlongMessage,
} from "./types";

export const GUEST_CHANNEL = "karaokey-guests";
/** Phone mic page (`/mic.html`) <-> host: `{dir:"p2h", type:"mic-hello"|"mic-frames"|"mic-pong"|"mic-bye", phoneId, ...}`, `{dir:"h2p", to, ...msg}` */
export const MIC_CHANNEL = "karaokey-mics";
const MAX_MIC_FRAMES = 128;
const REACTION_GAP_MS = 200;

/** Trim, control chars to spaces, collapse spaces, max 20 chars (same as the Rust server). */
export function cleanGuestName(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const out = Array.from(s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").split(/\s+/).filter(Boolean).join(" ")).slice(0, 20).join("").trim();
  return out || undefined;
}

const validId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{3,40}$/.test(s);

interface Msg {
  dir?: string;
  type?: string;
  guestId?: unknown;
  name?: unknown;
  songId?: unknown;
  kind?: unknown;
  rid?: unknown;
  t0?: unknown;
}

/** the mock server's clock (ms): `ts` of `sing-pos` / `time-pong` */
const serverNow = () => Math.round(performance.now() * 1000) / 1000;

export function createWebGuests(): GuestServerApi {
  let ch: BroadcastChannel | null = null;
  let state: GuestPublicState | null = null;
  const guests = new Map<string, { name: string; last?: number }>();
  const handlers = new Set<(e: GuestEvent) => void>();
  let seq = 1;
  let singSong: SingAlongMessage | null = null;
  let singPos: SingAlongMessage | null = null;

  const emit = (e: GuestEvent) => handlers.forEach((h) => h(e));
  const send = (m: object) => ch?.postMessage({ dir: "h2g", ...m });
  const withGuests = (s: GuestPublicState): GuestPublicState => ({ ...s, guests: guests.size });

  function onMessage(ev: MessageEvent<Msg>) {
    const m = ev.data;
    if (!m || m.dir !== "g2h" || typeof m.type !== "string") return;
    const reply = (r: object) => send({ type: "ack", to: m.guestId, for: m.type, rid: m.rid, ...r });
    if (m.type === "time-ping") {
      if (typeof m.t0 === "number" && Number.isFinite(m.t0)) send({ type: "time-pong", to: m.guestId, t0: m.t0, ts: serverNow() });
      return;
    }
    if (m.type === "sing-sub") {
      if (!singSong) return send({ type: "sing-end", to: m.guestId });
      send({ ...singSong, to: m.guestId });
      if (singPos) send({ ...singPos, to: m.guestId });
      return;
    }
    if (m.type === "hello") {
      if (state) send({ type: "state", state: withGuests(state) });
      return;
    }
    if (!validId(m.guestId)) return reply({ ok: false, error: "Join first" });
    const gid = m.guestId;
    if (m.type === "join") {
      const name = cleanGuestName(m.name);
      if (!name) return reply({ ok: false, error: "Tell us your name" });
      guests.set(gid, { ...guests.get(gid), name });
      emit({ type: "join", guestId: gid, name });
      reply({ ok: true, guestId: gid, name });
      if (state) send({ type: "state", state: withGuests(state) });
      return;
    }
    let g = guests.get(gid);
    if (!g) {
      const name = cleanGuestName(m.name);
      if (!name) return reply({ ok: false, error: "Join first" });
      g = { name };
      guests.set(gid, g);
      emit({ type: "join", guestId: gid, name });
    }
    const name = g.name;
    switch (m.type) {
      case "request": {
        const songId = m.songId;
        if (typeof songId !== "string" || !state?.songs.some((s) => s.id === songId)) return reply({ ok: false, error: "That song is not in the library" });
        const requestId = `r${(seq++).toString(16)}`;
        emit({ type: "request", guestId: gid, name, songId, requestId });
        return reply({ ok: true, requestId });
      }
      case "reaction": {
        if (!GUEST_REACTIONS.includes(m.kind as GuestReactionKind)) return reply({ ok: false, error: "Unknown reaction" });
        const now = Date.now();
        const throttled = g.last !== undefined && now - g.last < REACTION_GAP_MS;
        if (!throttled) {
          g.last = now;
          emit({ type: "reaction", guestId: gid, name, kind: m.kind as GuestReactionKind });
        }
        return reply({ ok: true, throttled });
      }
      case "skip":
        emit({ type: "skip", guestId: gid, name });
        return reply({ ok: true });
      case "leave":
        emit({ type: "leave", guestId: gid, name });
        return;
      default:
        return reply({ ok: false, error: "Unknown action" });
    }
  }

  return {
    async start() {
      if (typeof BroadcastChannel === "undefined") throw new Error("This browser cannot host guests (no BroadcastChannel)");
      if (!ch) {
        ch = new BroadcastChannel(GUEST_CHANNEL);
        ch.onmessage = onMessage;
        if (state) send({ type: "state", state: withGuests(state) });
      }
      const port = Number(location.port) || (location.protocol === "https:" ? 443 : 80);
      return { urls: [new URL("guest.html", location.origin + "/").href], micUrls: [new URL("mic.html", location.origin + "/").href], port };
    },
    async stop() {
      send({ type: "closed" });
      ch?.close();
      ch = null;
      guests.clear();
      singSong = singPos = null;
    },
    async publish(s) {
      state = s;
      send({ type: "state", state: withGuests(s) });
    },
    onEvent(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    async sing(msg) {
      if (msg.type === "sing-song") {
        singSong = msg;
        singPos = null;
      } else if (msg.type === "sing-pos") {
        if (!singSong || singSong.type !== "sing-song" || msg.key !== singSong.key || !Number.isFinite(msg.pos)) return;
        msg = singPos = { ...msg, ts: serverNow() };
      } else {
        singSong = singPos = null;
        msg = { type: "sing-end", key: msg.key };
      }
      send(msg);
    },
  };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Parse a `mic-frames` batch like the Rust server: objects only, at most 128, numeric fields. */
export function cleanMicFrames(v: unknown): PhoneMicFrame[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_MIC_FRAMES) return undefined;
  const out: PhoneMicFrame[] = [];
  for (const f of v) {
    if (!f || typeof f !== "object") return undefined;
    const o = f as Record<string, unknown>;
    const tPhone = num(o.tPhone);
    if (tPhone === undefined) continue;
    out.push({ tPhone, hz: Math.max(0, num(o.hz) ?? 0), clarity: num(o.clarity) ?? 0, db: num(o.db) ?? -120 });
  }
  return out;
}

/**
 * Web/dev mock of the phone mic relay: the mic page (`/mic.html` in another tab) and the host talk over
 * BroadcastChannel `karaokey-mics` (desktop: WSS to the guest server). The channel opens on the first subscriber.
 */
export function createWebPhoneMics(): PhoneMicHub {
  let ch: BroadcastChannel | null = null;
  const handlers = new Set<(e: PhoneMicEvent) => void>();
  const phones = new Set<string>();
  const emit = (e: PhoneMicEvent) => handlers.forEach((h) => h(e));

  function onMessage(ev: MessageEvent<Record<string, unknown>>) {
    const m = ev.data;
    if (!m || m.dir !== "p2h" || !validId(m.phoneId)) return;
    const phoneId = m.phoneId;
    switch (m.type) {
      case "mic-hello": {
        const name = cleanGuestName(m.name) ?? "Phone";
        const slot = typeof m.slot === "number" && Number.isInteger(m.slot) && m.slot >= -1 && m.slot < 16 ? m.slot : -1;
        phones.add(phoneId);
        emit({ type: "join", phoneId, name, slot });
        ch?.postMessage({ dir: "h2p", to: phoneId, type: "ack", for: "mic-hello", ok: true, phoneId, name });
        return;
      }
      case "mic-frames": {
        const frames = phones.has(phoneId) ? cleanMicFrames(m.frames) : undefined;
        if (frames) emit({ type: "frames", phoneId, seq: num(m.seq) ?? 0, frames });
        return;
      }
      case "mic-pong": {
        const [t0, t1, t2] = [num(m.t0), num(m.t1), num(m.t2)];
        if (phones.has(phoneId) && t0 !== undefined && t1 !== undefined && t2 !== undefined) emit({ type: "pong", phoneId, id: num(m.id) ?? 0, t0, t1, t2 });
        return;
      }
      case "mic-bye":
        if (phones.delete(phoneId)) emit({ type: "leave", phoneId });
        return;
    }
  }

  return {
    async send(phoneId, msg) {
      if (!ch || !phones.has(phoneId)) return false;
      ch.postMessage({ dir: "h2p", to: phoneId, ...msg });
      return true;
    },
    onEvent(h) {
      if (!ch && typeof BroadcastChannel !== "undefined") {
        ch = new BroadcastChannel(MIC_CHANNEL);
        ch.onmessage = onMessage;
      }
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
}
