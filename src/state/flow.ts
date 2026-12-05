/** Cross-screen flows: quick sing, party run, results -> leaderboard -> next up. */
import type { SongEntry } from "../chart/types";
import type { ScoreState } from "../score/types";
import type { PlayerSetup } from "../ui/deps";
import { useRouter } from "./router";
import { useParty, playerSetupsFor } from "./party";
import { useLibraryStore } from "./library";
import { toast } from "./toasts";
import { stopPreview } from "../ui/preview";

export function startQuickSing(entry: SongEntry, players: PlayerSetup[]) {
  stopPreview();
  useRouter.getState().go({ name: "sing", entry, players, origin: "quick" });
}

export function openEditor(entry: SongEntry) {
  stopPreview();
  useRouter.getState().go({ name: "editor", entry });
}

export function editorClosed(saved?: SongEntry) {
  if (saved) {
    useLibraryStore.getState().upsert(saved);
    toast("Timing saved", "ok");
  }
  useRouter.getState().back();
}

/** Party: show the Next-up card for the head of the queue (or the final board). */
export function partyNextUp() {
  const party = useParty.getState();
  const r = useRouter.getState();
  if (!party.queue.length) {
    r.replace({ name: "leaderboard", final: true });
    return;
  }
  r.replace({ name: "nextUp" });
}

/** Party: actually start singing the head of the queue. */
export function partyStartHead() {
  stopPreview();
  const party = useParty.getState();
  const lib = useLibraryStore.getState();
  let item = party.queue[0];
  while (item && !lib.get(item.songId)) {
    toast("Skipped a song that is no longer in the library", "warn");
    party.dequeue(item.id);
    item = useParty.getState().queue[0];
  }
  if (!item) return partyNextUp();
  const entry = lib.get(item.songId)!;
  const players = playerSetupsFor(item, party.players);
  if (!players.length) {
    toast("Add a singer to this song first", "warn");
    useRouter.getState().replace({ name: "party" });
    return;
  }
  useParty.getState().startNext();
  useRouter.getState().replace({ name: "sing", entry, players, origin: "party" });
}

export function singFinished(entry: SongEntry, players: PlayerSetup[], results: ScoreState[], origin: "quick" | "party") {
  if (origin === "party") useParty.getState().record(entry, players, results);
  useRouter.getState().replace({ name: "results", entry, players, results, origin });
}

export function singQuit(origin: "quick" | "party") {
  const r = useRouter.getState();
  if (origin === "party") {
    // put the song back at the head of the queue
    const p = useParty.getState();
    if (p.current) useParty.setState({ queue: [p.current, ...p.queue], current: undefined });
    r.replace({ name: "party" });
    return;
  }
  r.back();
}

export function resultsContinue(origin: "quick" | "party") {
  const r = useRouter.getState();
  if (origin === "party") {
    useParty.getState().finishCurrent();
    r.replace({ name: "leaderboard" });
    return;
  }
  r.back();
}
