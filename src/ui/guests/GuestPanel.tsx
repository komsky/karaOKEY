/**
 * Party lobby panel: "Let guests join" -> big QR code + URL (pick the LAN address if there are several),
 * connected guests, request-approval toggle. Plus `PendingRequests` for the queue card.
 */
import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { platform } from "../../platform";
import { useLibraryStore } from "../../state/library";
import { Button, Card, Select, Toggle, cx } from "../components";
import { IconUsers } from "../Icons";
import { useGuests } from "./store";
import "./guests.css";

function useQr(url?: string) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let live = true;
    if (!url) return setSrc(undefined);
    QRCode.toDataURL(url, { margin: 1, width: 480, errorCorrectionLevel: "M", color: { dark: "#0E0B1F", light: "#FFFFFF" } })
      .then((d) => live && setSrc(d))
      .catch(() => live && setSrc(undefined));
    return () => {
      live = false;
    };
  }, [url]);
  return src;
}

/** "Sing with your phone": QR for the HTTPS mic page + the certificate warning steps + connected phone mics. */
function PhoneMicPanel() {
  const g = useGuests();
  const i = Math.max(0, g.info?.urls.indexOf(g.url ?? "") ?? 0);
  const micUrl = g.info?.micUrls?.[i] ?? g.info?.micUrls?.[0];
  const qr = useQr(micUrl);
  if (!micUrl) return null;
  return (
    <div className="guestpanel__mic" role="group" aria-label="Phone mics">
      <div className="guestpanel__micqr">{qr && <img src={qr} alt={`Phone mic page code: ${micUrl}`} />}</div>
      <div className="guestpanel__micmain">
        <span className="eyebrow">No mic? Use a phone</span>
        <p className="guestpanel__scan">Sing with your phone</p>
        <div className="guestpanel__url guestpanel__url--sm" data-testid="mic-url">
          {micUrl}
        </div>
        {platform.kind === "tauri" ? (
          <p className="guestpanel__hint muted" data-testid="mic-cert-note">
            Your phone will warn about the certificate (it is this PC's own). Android Chrome: tap <strong>Advanced</strong> →{" "}
            <strong>Proceed</strong>. iPhone Safari: tap <strong>Show Details</strong> → <strong>visit this website</strong>.
          </p>
        ) : (
          <p className="guestpanel__hint muted">Browser preview: open this address in another tab to try a phone mic.</p>
        )}
      </div>
      {g.phones.length > 0 && (
        <ul className="guestchips guestpanel__phones" aria-label="Phone mics connected">
          {g.phones.map((p) => (
            <li key={p.phoneId} className={cx("guestchip", !p.online && "is-away")}>
              {p.name}
              {p.online && Number.isFinite(p.rttMs) ? <span className="guestchip__meta"> · {Math.round(p.rttMs)} ms</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function GuestPanel() {
  const g = useGuests();
  const qr = useQr(g.running ? g.url : undefined);
  if (!g.available) return null;
  const guests = Object.values(g.guests).sort((a, b) => a.joinedAt - b.joinedAt);
  const online = guests.filter((x) => x.online).length;

  if (!g.running) {
    return (
      <Card className="guestpanel" aria-label="Guests">
        <div className="guestpanel__off">
          <h2 className="section-title">
            <IconUsers /> Guests
          </h2>
          <p className="muted">Let friends add songs, see the queue and cheer from their phones. They scan a code; no app needed.</p>
          <Button variant="cyan" size="lg" disabled={g.starting} onClick={() => g.start()}>
            {g.starting ? "Opening..." : "Let guests join"}
          </Button>
        </div>
        {g.error && <p className="warn-text">{g.error}</p>}
      </Card>
    );
  }

  return (
    <Card className="guestpanel" glow="p2" aria-label="Guests">
      <div className="guestpanel__grid">
        <div className="guestpanel__qr">{qr && <img src={qr} alt={`QR code for ${g.url}`} />}</div>
        <div className="guestpanel__main">
          <span className="eyebrow">Guests can join</span>
          <p className="guestpanel__scan">Scan with your phone camera</p>
          <div className="guestpanel__url" data-testid="guest-url">
            {g.url}
          </div>
          {g.info && g.info.urls.length > 1 && (
            <Select label="Network address" value={g.url} options={g.info.urls.map((u) => ({ value: u, label: u }))} onChange={g.setUrl} />
          )}
          <p className="guestpanel__hint muted">
            {platform.kind === "tauri"
              ? "Phones must be on the same Wi-Fi. The first time, Windows may ask whether KaraOKEY can use the network: allow Private networks, or phones cannot connect."
              : "Browser preview: open this address in another tab of this browser to try the phone page."}
          </p>
        </div>
        <div className="guestpanel__side">
          <div className="party__panelhead">
            <h2 className="section-title">
              <IconUsers /> Guests
            </h2>
            <span className="muted" aria-label={`${online} guests online`}>
              {online}
            </span>
          </div>
          {guests.length === 0 ? (
            <p className="muted">Nobody yet. Names show up here as phones join.</p>
          ) : (
            <ul className="guestchips" aria-label="Connected guests">
              {guests.map((x) => (
                <li key={x.guestId} className={cx("guestchip", !x.online && "is-away")}>
                  {x.name}
                </li>
              ))}
            </ul>
          )}
          <Toggle label="Approve requests" hint={g.approvals ? "Requests wait for you in the queue" : "Requests go straight into the queue"} checked={g.approvals} onChange={g.setApprovals} />
          <Button variant="ghost" size="sm" onClick={() => g.stop()}>
            Stop guest access
          </Button>
        </div>
      </div>
      <PhoneMicPanel />
    </Card>
  );
}

/** Requests waiting for the host (approvals on). Rendered at the top of the lobby's queue card. */
export function PendingRequests() {
  const pending = useGuests((s) => s.pending);
  const approve = useGuests((s) => s.approve);
  const decline = useGuests((s) => s.decline);
  const songs = useLibraryStore((s) => s.songs);
  if (!pending.length) return null;
  return (
    <div className="gpending" role="group" aria-label="Song requests">
      <span className="gpending__head">Requests from phones</span>
      {pending.map((p) => {
        const e = songs.find((x) => x.id === p.songId);
        const title = e?.song.header.title ?? p.songId;
        return (
          <div key={p.requestId} className="gpending__row">
            <span className="gpending__text">
              <strong>{p.name}</strong> <span className="muted">wants</span> {title}
            </span>
            <Button size="sm" variant="primary" aria-label={`Approve ${title} for ${p.name}`} onClick={() => approve(p.requestId)}>
              Add
            </Button>
            <Button size="sm" variant="ghost" aria-label={`Decline ${title} for ${p.name}`} onClick={() => decline(p.requestId)}>
              Decline
            </Button>
          </div>
        );
      })}
    </div>
  );
}
