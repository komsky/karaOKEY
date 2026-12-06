import { beforeEach, describe, expect, it } from "vitest";
import { useParty } from "../../state/party";
import { useLibraryStore } from "../../state/library";
import { assignPhoneMic, buildGuestState, handleGuestEvent, useGuests } from "./store";
import type { SongEntry } from "../../chart/types";

const song = (id: string, title: string): SongEntry =>
  ({ id, folder: `/lib/${id}`, status: "ready", coverUrl: `/c/${id}.jpg`, song: { header: { title, artist: "Ada", cover: "cover.jpg" }, tracks: [{ name: "P1", lines: [] }] } }) as unknown as SongEntry;

describe("guest store", () => {
  beforeEach(() => {
    useLibraryStore.setState({ songs: [song("a", "Song A"), song("b", "Song B")] });
    useParty.setState({ players: [], queue: [], current: undefined, history: [] });
    useGuests.setState({ guests: {}, pending: [], reactions: [], skip: { voters: [] }, approvals: false });
  });

  it("auto-adds a request with the guest as singer, requested by them", () => {
    handleGuestEvent({ type: "join", guestId: "g1", name: "Zoe" });
    handleGuestEvent({ type: "request", guestId: "g1", name: "Zoe", songId: "a", requestId: "r1" });
    handleGuestEvent({ type: "request", guestId: "g1", name: "Zoe", songId: "nope", requestId: "r2" });
    const { queue, players } = useParty.getState();
    expect(players.map((p) => p.name)).toEqual(["Zoe"]);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ songId: "a", requestedBy: "Zoe", guestId: "g1", playerIds: [players[0].id] });
    // a second request reuses the singer
    handleGuestEvent({ type: "request", guestId: "g1", name: "zoe", songId: "b", requestId: "r3" });
    expect(useParty.getState().players).toHaveLength(1);
    const st = buildGuestState();
    expect(st.queue.map((q) => [q.title, q.requestedBy, q.singers])).toEqual([
      ["Song A", "Zoe", ["Zoe"]],
      ["Song B", "zoe", ["Zoe"]],
    ]);
    expect(st.songs[0]).toMatchObject({ id: "a", title: "Song A", cover: "/c/a.jpg" });
  });

  it("holds requests for approval when approvals are on", () => {
    useGuests.setState({ approvals: true });
    handleGuestEvent({ type: "request", guestId: "g1", name: "Zoe", songId: "b", requestId: "r1" });
    handleGuestEvent({ type: "request", guestId: "g1", name: "Zoe", songId: "b", requestId: "r2" });
    expect(useGuests.getState().pending).toHaveLength(1);
    expect(useParty.getState().queue).toHaveLength(0);
    expect(buildGuestState().pending).toMatchObject([{ title: "Song B", name: "Zoe" }]);
    useGuests.getState().approve("r1");
    expect(useGuests.getState().pending).toHaveLength(0);
    expect(useParty.getState().queue[0]).toMatchObject({ songId: "b", requestedBy: "Zoe" });
  });

  it("collects reactions and skip votes for the current song", () => {
    handleGuestEvent({ type: "reaction", guestId: "g1", name: "Zoe", kind: "heart" });
    expect(useGuests.getState().reactions).toMatchObject([{ kind: "heart", name: "Zoe" }]);
    handleGuestEvent({ type: "skip", guestId: "g1", name: "Zoe" });
    expect(useGuests.getState().skip.voters).toEqual([]); // nothing playing
    useParty.setState({ current: { id: "q1", songId: "a", mode: "solo", playerIds: [] } });
    handleGuestEvent({ type: "skip", guestId: "g1", name: "Zoe" });
    handleGuestEvent({ type: "skip", guestId: "g1", name: "Zoe" });
    handleGuestEvent({ type: "skip", guestId: "g2", name: "Bob" });
    expect(buildGuestState().skip?.votes).toBe(2);
    expect(buildGuestState().now?.title).toBe("Song A");
  });

  it("a phone mic takes the slot it picked, else its name's player, else a new singer", () => {
    const party = useParty.getState();
    const ann = party.addPlayer({ name: "Ann", micDeviceId: "usb1" });
    party.addPlayer({ name: "Ben" });
    expect(assignPhoneMic("pX1", "Somebody", 1).name).toBe("Ben");
    expect(useParty.getState().players.map((p) => p.micDeviceId)).toEqual(["usb1", "phone:pX1"]);
    // the same phone moves to Ann: Ben goes back to the default mic
    expect(assignPhoneMic("pX1", "Somebody", -1).name).toBe("Ben"); // reconnect: keeps its player
    expect(assignPhoneMic("pX1", "Somebody", 0).id).toBe(ann.id);
    expect(useParty.getState().players.map((p) => p.micDeviceId)).toEqual(["phone:pX1", undefined]);
    const c = assignPhoneMic("pY2", "Cleo", -1);
    expect(c).toMatchObject({ name: "Cleo", micDeviceId: "phone:pY2", channel: 0 });
    expect(buildGuestState().players).toEqual([
      { name: "Ann", color: expect.any(String), phone: true },
      { name: "Ben", color: expect.any(String) },
      { name: "Cleo", color: expect.any(String), phone: true },
    ]);
  });
});
