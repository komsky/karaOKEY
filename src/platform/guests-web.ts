/**
 * Web/dev mock of the desktop guest server: the phone page (`/guest.html`, opened in another tab of the
 * same origin) and the host talk over a BroadcastChannel. Mirrors the Rust server's checks
 * (src-tauri/src/guests.rs) so e2e tests exercise the same rules.
 *
 * Channel "karaokey-guests" messages:
 * - phone -> host `{ dir: "g2h", type: "hello"|"join"|"request"|"reaction"|"skip"|"leave", guestId, name?, songId?, kind?, rid? }`
 * - host -> phones `{ dir: "h2g", type: "state", state }`, `{ dir: "h2g", type: "ack", to, for, ok, error?, requestId?, rid? }`,
 *   `{ dir: "h2g", type: "closed" }`
 */
import { GUEST_REACTIONS, type GuestEvent, type GuestPublicState, type GuestReactionKind, type GuestServerApi } from "./types";

export const GUEST_CHANNEL = "karaokey-guests";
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
}

export function createWebGuests(): GuestServerApi {
  let ch: BroadcastChannel | null = null;
  let state: GuestPublicState | null = null;
  const guests = new Map<string, { name: string; last?: number }>();
  const handlers = new Set<(e: GuestEvent) => void>();
  let seq = 1;

  const emit = (e: GuestEvent) => handlers.forEach((h) => h(e));
  const send = (m: object) => ch?.postMessage({ dir: "h2g", ...m });
  const withGuests = (s: GuestPublicState): GuestPublicState => ({ ...s, guests: guests.size });

  function onMessage(ev: MessageEvent<Msg>) {
    const m = ev.data;
    if (!m || m.dir !== "g2h" || typeof m.type !== "string") return;
    const reply = (r: object) => send({ type: "ack", to: m.guestId, for: m.type, rid: m.rid, ...r });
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
      return { urls: [new URL("guest.html", location.origin + "/").href], port };
    },
    async stop() {
      send({ type: "closed" });
      ch?.close();
      ch = null;
      guests.clear();
    },
    async publish(s) {
      state = s;
      send({ type: "state", state: withGuests(s) });
    },
    onEvent(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
}
