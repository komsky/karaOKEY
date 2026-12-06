/** Cross-screen flows: quick sing, party run, results -> leaderboard -> next up. */
import type { SongEntry } from "../chart/types";
import type { ScoreState } from "../score/types";
import type { PlayerSetup } from "../ui/deps";
import { useRouter } from "./router";
import { useParty, playerSetupsFor } from "./party";
import { useLibraryStore, libraryFocus } from "./library";
import { toast } from "./toasts";
import { recordRun, isPracticeResult } from "./scores";
import { stopPreview } from "../ui/preview";
import { t } from "../i18n";

export function startQuickSing(entry: SongEntry, players: PlayerSetup[], opts: { practice?: boolean } = {}) {
  stopPreview();
  libraryFocus.songId = entry.id;
  useRouter.getState().go({ name: "sing", entry, players, origin: "quick", ...(opts.practice ? { practice: true } : {}) });
}

export function openEditor(entry: SongEntry) {
  stopPreview();
  libraryFocus.songId = entry.id;
  useRouter.getState().go({ name: "editor", entry });
}

export function editorClosed(saved?: SongEntry) {
  if (saved) {
    useLibraryStore.getState().upsert(saved);
    toast(t("flow.timingSaved"), "ok");
  }
  useRouter.getState().back();
}

/** Party: show the Next-up card for the head of the queue (or the final board). */
export function partyNextUp() {
  const party = useParty.getState();
  const r = useRouter.getState();
  if (party.tournament && (party.mode === "tournament" || !party.queue.length || party.queue[0].match)) {
    r.replace({ name: "nextUp" });
    return;
  }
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
    toast(t("flow.skippedMissing"), "warn");
    party.dequeue(item.id);
    item = useParty.getState().queue[0];
  }
  if (!item) return partyNextUp();
  const entry = lib.get(item.songId)!;
  const players = playerSetupsFor(item, party.players);
  if (!players.length) {
    toast(t("flow.addSinger"), "warn");
    useRouter.getState().replace({ name: "party" });
    return;
  }
  useParty.getState().startNext();
  useRouter.getState().replace({ name: "sing", entry, players, origin: "party" });
}

export function singFinished(
  entry: SongEntry,
  players: PlayerSetup[],
  results: ScoreState[],
  origin: "quick" | "party",
  opts: { practice?: boolean } = {},
) {
  // practice runs are shown but never saved: no high scores, no singer stats, no party leaderboard
  const practice = !!opts.practice || isPracticeResult(results);
  if (origin === "party" && !practice) useParty.getState().record(entry, players, results);
  void recordRun(entry, players, results, practice);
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
    const p = useParty.getState();
    const duel = !!p.tournament && !!p.history[p.history.length - 1]?.match;
    p.finishCurrent();
    // tournament duels go back to the bracket
    r.replace({ name: duel ? "nextUp" : "leaderboard" });
    return;
  }
  r.back();
}
