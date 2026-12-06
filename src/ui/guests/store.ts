/**
 * Guests on phones: host-side state + the bridge between the party store and the platform guest server.
 *
 * - `useGuests` (zustand): server status, connected guests, pending requests, recent reactions, skip votes.
 * - While the server runs, every change to the party/library store is published (debounced) to phones,
 *   and phone events (join/leave/request/reaction/skip) update the party store.
 * - `useGuests.getState().reactions` / `onGuestReaction(fn)` is the store event the stage may display;
 *   `GuestReactions` (./GuestReactions.tsx) renders them as floating icons over the sing screen.
 * - Phone mics (src/audio/remote-mic.ts): installed into the audio engine at startup; a phone that joins as a
 *   singer takes the party slot it picked (or becomes a new singer) with mic `phone:<id>`. `useGuests().phones`.
 * - Sing along (./singalong.ts): while the server runs and "Lyrics on phones" is on, every live sing screen
 *   (party or quick sing) streams its lyrics + position to phones.
 */
import { create } from "zustand";
import { platform } from "../../platform";
import type { GuestEvent, GuestPublicState, GuestReactionKind, GuestServerInfo } from "../../platform";
import type { SongEntry } from "../../chart/types";
import { useParty, type QueueItem } from "../../state/party";
import { useLibraryStore, isDuet, songDuration } from "../../state/library";
import { useSettings } from "../../state/settings";
import { toast } from "../../state/toasts";
import { getAudioEngine } from "../../audio";
import { installPhoneMics, isPhoneMic, phoneMicId, type PhoneInfo, type PhoneMics } from "../../audio/remote-mic";
import { t } from "../../i18n";
import { observeStage } from "../../stage/observer";
import { createSingCaster } from "./singalong";

export interface GuestInfo {
  guestId: string;
  name: string;
  online: boolean;
  joinedAt: number;
}
export interface PendingRequest {
  requestId: string;
  guestId: string;
  name: string;
  songId: string;
  at: number;
}
export interface GuestReaction {
  id: number;
  kind: GuestReactionKind;
  name: string;
  at: number;
  /** 0..1 horizontal lane, so icons do not stack */
  x: number;
}

interface GuestsState {
  running: boolean;
  starting: boolean;
  error?: string;
  info?: GuestServerInfo;
  /** URL shown in the QR code (host picks if there are several LAN addresses) */
  url?: string;
  guests: Record<string, GuestInfo>;
  /** host approves each request (else requests go straight into the queue) */
  approvals: boolean;
  /** sing along: stream the lyrics of the song being sung to phones */
  lyricsOnPhones: boolean;
  pending: PendingRequest[];
  reactions: GuestReaction[];
  /** skip votes for the song being sung now */
  skip: { itemId?: string; voters: string[] };
  /** phones used as mics this session (online or away) */
  phones: PhoneInfo[];
  available: boolean;
  start(port?: number): Promise<void>;
  stop(): Promise<void>;
  setUrl(url: string): void;
  setApprovals(on: boolean): void;
  setLyricsOnPhones(on: boolean): void;
  approve(requestId: string): void;
  decline(requestId: string): void;
}

const APPROVALS_KEY = "karaokey:guestApprovals";
const LYRICS_KEY = "karaokey:guestLyrics";
const REACTION_TTL_MS = 4200;
const MAX_REACTIONS = 40;

let rseq = 1;
let unbridge: (() => void) | null = null;

function loadLyrics(): boolean {
  try {
    return localStorage.getItem(LYRICS_KEY) !== "false";
  } catch {
    return true;
  }
}

function loadApprovals(): boolean {
  try {
    return localStorage.getItem(APPROVALS_KEY) === "true";
  } catch {
    return false;
  }
}

export const useGuests = create<GuestsState>((set, get) => ({
  running: false,
  starting: false,
  guests: {},
  approvals: loadApprovals(),
  lyricsOnPhones: loadLyrics(),
  pending: [],
  reactions: [],
  skip: { voters: [] },
  phones: [],
  available: !!platform.guests,
  async start(port) {
    const api = platform.guests;
    if (!api || get().starting) return;
    set({ starting: true, error: undefined });
    try {
      const info = await api.start(port);
      const url = info.urls.includes(get().url ?? "") ? get().url : info.urls[0];
      set({ running: true, info, url });
      bridge();
    } catch (e) {
      set({ error: String((e as Error)?.message ?? e), running: false });
    } finally {
      set({ starting: false });
    }
  },
  async stop() {
    unbridge?.();
    unbridge = null;
    set({ running: false, info: undefined, guests: {}, pending: [], skip: { voters: [] } });
    await platform.guests?.stop().catch(console.error);
  },
  setUrl: (url) => set({ url }),
  setApprovals(on) {
    try {
      localStorage.setItem(APPROVALS_KEY, String(on));
    } catch {
      /* ignore */
    }
    set({ approvals: on });
  },
  setLyricsOnPhones(on) {
    try {
      localStorage.setItem(LYRICS_KEY, String(on));
    } catch {
      /* ignore */
    }
    set({ lyricsOnPhones: on });
  },
  approve(requestId) {
    const r = get().pending.find((p) => p.requestId === requestId);
    if (!r) return;
    set((s) => ({ pending: s.pending.filter((p) => p.requestId !== requestId) }));
    addRequestToQueue(r.guestId, r.name, r.songId);
  },
  decline: (requestId) => set((s) => ({ pending: s.pending.filter((p) => p.requestId !== requestId) })),
}));

/* ------------------------------------------------------------------ reactions (store event) */

type ReactionListener = (r: GuestReaction) => void;
const reactionListeners = new Set<ReactionListener>();
/** Subscribe to guest reactions as they arrive (for the stage, if it wants its own rendering). */
export function onGuestReaction(fn: ReactionListener): () => void {
  reactionListeners.add(fn);
  return () => reactionListeners.delete(fn);
}

export function pushReaction(kind: GuestReactionKind, name: string) {
  const now = Date.now();
  const r: GuestReaction = { id: rseq++, kind, name, at: now, x: 0.08 + ((rseq * 0.37) % 1) * 0.84 };
  useGuests.setState((s) => ({ reactions: [...s.reactions.filter((x) => now - x.at < REACTION_TTL_MS), r].slice(-MAX_REACTIONS) }));
  reactionListeners.forEach((f) => f(r));
}

/* ------------------------------------------------------------------ requests */

/** Queue a guest's song with the guest as the singer (matched by name, else added to the singers). */
export function addRequestToQueue(guestId: string, name: string, songId: string) {
  const party = useParty.getState();
  if (!useLibraryStore.getState().songs.some((e) => e.id === songId)) return;
  let player = party.players.find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (!player) {
    const st = useSettings.getState();
    player = party.addPlayer({ name, difficulty: st.defaultDifficulty, micDeviceId: st.micDeviceId, channel: st.micChannel });
  }
  useParty.getState().enqueue(songId, "solo", [player.id], { requestedBy: name, guestId });
}

function titleOf(songId: string) {
  return useLibraryStore.getState().songs.find((e) => e.id === songId)?.song.header.title ?? "a song";
}

export function handleGuestEvent(e: GuestEvent) {
  const s = useGuests.getState();
  switch (e.type) {
    case "join": {
      const known = s.guests[e.guestId];
      useGuests.setState({ guests: { ...s.guests, [e.guestId]: { guestId: e.guestId, name: e.name, online: true, joinedAt: known?.joinedAt ?? Date.now() } } });
      if (!known) toast(t("guest.joined", { name: e.name }), "ok", 2600);
      break;
    }
    case "leave": {
      const g = s.guests[e.guestId];
      if (g) useGuests.setState({ guests: { ...s.guests, [e.guestId]: { ...g, online: false } } });
      break;
    }
    case "request": {
      if (!useLibraryStore.getState().songs.some((x) => x.id === e.songId)) return;
      if (s.approvals) {
        if (s.pending.some((p) => p.guestId === e.guestId && p.songId === e.songId)) return;
        useGuests.setState({ pending: [...s.pending, { requestId: e.requestId, guestId: e.guestId, name: e.name, songId: e.songId, at: Date.now() }] });
        toast(t("guest.asks", { name: e.name, title: titleOf(e.songId) }), "info");
      } else {
        addRequestToQueue(e.guestId, e.name, e.songId);
        toast(t("guest.added", { name: e.name, title: titleOf(e.songId) }), "ok");
      }
      break;
    }
    case "reaction":
      pushReaction(e.kind, e.name);
      break;
    case "skip": {
      const cur = useParty.getState().current;
      if (!cur) return;
      const voters = s.skip.itemId === cur.id ? s.skip.voters : [];
      if (voters.includes(e.guestId)) return;
      useGuests.setState({ skip: { itemId: cur.id, voters: [...voters, e.guestId] } });
      break;
    }
  }
}

/* ------------------------------------------------------------------ publishing */

function guestSong(e: SongEntry, kind: "tauri" | "web") {
  const cover = e.song.header.cover;
  const base = {
    id: e.id,
    title: e.song.header.title,
    artist: e.song.header.artist,
    durationSec: Math.round(songDuration(e)) || undefined,
    duet: isDuet(e) || undefined,
    language: e.song.header.language || undefined,
  };
  if (kind === "tauri") return { ...base, coverPath: cover ? joinPath(e.folder, cover) : undefined };
  return { ...base, cover: e.coverUrl };
}

function joinPath(dir: string, name: string) {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + sep + name;
}

/** Build the snapshot phones see. Pure apart from reading the stores. */
export function buildGuestState(): GuestPublicState {
  const songs = useLibraryStore.getState().songs;
  const party = useParty.getState();
  const g = useGuests.getState();
  const byId = new Map(songs.map((e) => [e.id, e]));
  const item = (q: QueueItem) => {
    const e = byId.get(q.songId);
    return {
      id: q.id,
      songId: q.songId,
      title: e?.song.header.title ?? q.songId,
      artist: e?.song.header.artist ?? "",
      singers: q.playerIds.map((id) => party.players.find((p) => p.id === id)?.name).filter((x): x is string => !!x),
      requestedBy: q.requestedBy,
      guestId: q.guestId,
    };
  };
  const cur = party.current;
  return {
    v: 1,
    approvals: g.approvals,
    songs: songs.map((e) => guestSong(e, platform.kind)),
    now: cur ? item(cur) : null,
    queue: party.queue.filter((q) => byId.has(q.songId)).map(item),
    pending: g.pending.map((p) => {
      const e = byId.get(p.songId);
      return { requestId: p.requestId, songId: p.songId, title: e?.song.header.title ?? p.songId, artist: e?.song.header.artist ?? "", name: p.name, guestId: p.guestId };
    }),
    skip: cur && g.skip.itemId === cur.id ? { votes: g.skip.voters.length, voters: g.skip.voters.map((id) => g.guests[id]?.name ?? t("guest.guest")) } : { votes: 0, voters: [] },
    players: party.players.map((p) => ({ name: p.name, color: p.color, phone: isPhoneMic(p.micDeviceId) || undefined })),
  };
}

function bridge() {
  unbridge?.();
  const api = platform.guests;
  if (!api) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastJson = "";
  const publish = () => {
    timer = undefined;
    const state = buildGuestState();
    const json = JSON.stringify(state);
    if (json === lastJson) return;
    lastJson = json;
    api.publish(state).catch(console.error);
  };
  const schedule = () => {
    if (!timer) timer = setTimeout(publish, 120);
  };
  // sing along on phones: the live sing screen -> sing-song / sing-pos / sing-end
  const caster = createSingCaster({ send: (m) => void api.sing?.(m).catch(console.error), enabled: useGuests.getState().lyricsOnPhones });
  const offStage = api.sing ? observeStage(caster) : () => {};
  const offEvents = api.onEvent((e) => {
    handleGuestEvent(e);
    // a new phone needs the snapshot even if nothing changed
    if (e.type === "join") lastJson = "";
    schedule();
  });
  const unsubs = [
    useParty.subscribe(schedule),
    useLibraryStore.subscribe(schedule),
    useGuests.subscribe((s, prev) => {
      if (s.lyricsOnPhones !== prev.lyricsOnPhones) caster.setEnabled(s.lyricsOnPhones);
      if (s.pending !== prev.pending || s.approvals !== prev.approvals || s.skip !== prev.skip || s.guests !== prev.guests) schedule();
    }),
  ];
  publish();
  unbridge = () => {
    caster.setEnabled(false);
    offStage();
    offEvents();
    unsubs.forEach((u) => u());
    if (timer) clearTimeout(timer);
  };
}

/* ------------------------------------------------------------------ phone mics */

/**
 * A phone joined as a singer: give it the party slot it picked (`slot` = index in party.players), else the
 * player with its name, else a new player. Its mic becomes `phone:<id>`; any other player using that phone
 * goes back to the default mic. Returns the player.
 */
export function assignPhoneMic(phoneId: string, name: string, slot: number) {
  const dev = phoneMicId(phoneId);
  const party = useParty.getState();
  const st = useSettings.getState();
  let player = slot >= 0 ? party.players[slot] : undefined;
  player ??= party.players.find((p) => p.micDeviceId === dev) ?? party.players.find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (!player) player = party.addPlayer({ name, difficulty: st.defaultDifficulty, micDeviceId: dev, channel: 0 });
  else if (player.micDeviceId !== dev) useParty.getState().updatePlayer(player.id, { micDeviceId: dev, channel: 0 });
  for (const p of useParty.getState().players)
    if (p.id !== player.id && p.micDeviceId === dev) useParty.getState().updatePlayer(p.id, { micDeviceId: st.micDeviceId, channel: st.micChannel });
  const idx = useParty.getState().players.findIndex((p) => p.id === player.id);
  void platform.phoneMics?.send(phoneId, { type: "mic-status", player: player.name, slotLabel: idx >= 0 ? t("guest.player", { n: idx + 1 }) : undefined });
  return player;
}

let phoneRegistry: PhoneMics | null = null;

/** Hook phone mics into the audio engine and the party (once, at app start). */
export function initPhoneMics(): PhoneMics | null {
  if (phoneRegistry) return phoneRegistry;
  phoneRegistry = installPhoneMics(getAudioEngine(), platform.phoneMics);
  // diagnostics (devtools / e2e): __karaokeyPhoneMics.list(), .stats(phoneId)
  if (phoneRegistry && typeof window !== "undefined") (window as unknown as { __karaokeyPhoneMics?: PhoneMics }).__karaokeyPhoneMics = phoneRegistry;
  phoneRegistry?.subscribe((e, phones) => {
    useGuests.setState({ phones });
    if (e.type === "join") {
      const p = assignPhoneMic(e.phoneId, e.name, e.slot);
      toast(t("guest.phoneMic", { name: p.name }), "ok", 2600);
    }
  });
  return phoneRegistry;
}

// at app start (not in unit tests: the web hub would open a BroadcastChannel)
if (typeof window !== "undefined" && import.meta.env?.MODE !== "test") initPhoneMics();
