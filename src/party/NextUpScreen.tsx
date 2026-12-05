import { useParty, playerSetupsFor } from "../state/party";
import { useLibraryStore, fmtDuration, songDuration } from "../state/library";
import { useRouter } from "../state/router";
import { partyStartHead } from "../state/flow";
import { Avatar, Badge, Button } from "../ui/components";
import { Cover, useCoverUrl } from "../ui/Cover";
import { StatusBadge } from "../ui/SongCard";
import { IconMic, IconBack } from "../ui/Icons";
import "./party.css";

export function NextUpScreen() {
  const queue = useParty((s) => s.queue);
  const players = useParty((s) => s.players);
  const move = useParty((s) => s.move);
  const songs = useLibraryStore((s) => s.songs);
  const replace = useRouter((s) => s.replace);
  const head = queue[0];
  const entry = head && songs.find((e) => e.id === head.songId);
  const url = useCoverUrl(entry);

  if (!head || !entry) {
    return (
      <div className="screen">
        <div className="empty">
          <h2>The queue is empty</h2>
          <Button variant="primary" autoFocusNav onClick={() => replace({ name: "party" })}>
            Back to the lobby
          </Button>
        </div>
      </div>
    );
  }
  const singers = playerSetupsFor(head, players);
  const later = queue.slice(1, 4);

  return (
    <div className="nextup">
      <div className="nextup__bg" style={url ? { backgroundImage: `url("${url}")` } : undefined} />
      <div className="nextup__card">
        <div className="nextup__art">
          <Cover entry={entry} />
        </div>
        <div className="nextup__info">
          <span className="eyebrow eyebrow--gold">Next up</span>
          <h1 className="nextup__title">{entry.song.header.title}</h1>
          <div className="nextup__artist">
            {entry.song.header.artist} · {fmtDuration(songDuration(entry))}
          </div>
          <div className="nextup__singers">
            {singers.map((p, i) => (
              <div key={i} className="nextup__singer" style={{ ["--c" as string]: p.color }}>
                <Avatar name={p.name} color={p.color} size="lg" />
                <div>
                  <div className="nextup__name">{p.name}</div>
                  <div className="muted">
                    {p.difficulty[0].toUpperCase() + p.difficulty.slice(1)}
                    {head.mode === "duet" ? ` · part ${i + 1}` : ""}
                  </div>
                </div>
                {i === 0 && singers.length > 1 && <span className="nextup__vs">{head.mode === "duel" ? "VS" : "&"}</span>}
              </div>
            ))}
          </div>
          <div className="row">
            <StatusBadge entry={entry} />
            <Badge tone="gold">{head.mode === "solo" ? "Solo" : head.mode === "duel" ? "Duel" : "Duet"}</Badge>
          </div>
          <div className="row nextup__actions">
            <Button variant="primary" size="xl" icon={<IconMic />} autoFocusNav onClick={partyStartHead}>
              Let's sing
            </Button>
            {queue.length > 1 && (
              <Button size="lg" onClick={() => move(head.id, 1)}>
                Swap with next
              </Button>
            )}
            <Button size="lg" variant="ghost" icon={<IconBack />} onClick={() => replace({ name: "party" })}>
              Lobby
            </Button>
          </div>
        </div>
      </div>
      {later.length > 0 && (
        <div className="nextup__later">
          <span className="muted">Then</span>
          {later.map((q) => {
            const e = songs.find((x) => x.id === q.songId);
            const ss = playerSetupsFor(q, players);
            return e ? (
              <span key={q.id} className="nextup__chip">
                <b>{e.song.header.title}</b> <span className="muted">{ss.map((s) => s.name).join(q.mode === "duel" ? " vs " : " & ")}</span>
              </span>
            ) : null;
          })}
        </div>
      )}
    </div>
  );
}
