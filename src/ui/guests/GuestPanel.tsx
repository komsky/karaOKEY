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
import { useT } from "../../i18n";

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
  const t = useT();
  const i = Math.max(0, g.info?.urls.indexOf(g.url ?? "") ?? 0);
  const micUrl = g.info?.micUrls?.[i] ?? g.info?.micUrls?.[0];
  const qr = useQr(micUrl);
  if (!micUrl) return null;
  return (
    <div className="guestpanel__mic" role="group" aria-label={t("gp.phoneMics")}>
      <div className="guestpanel__micqr">{qr && <img src={qr} alt={t("gp.micQrAlt", { url: micUrl })} />}</div>
      <div className="guestpanel__micmain">
        <span className="eyebrow">{t("gp.noMic")}</span>
        <p className="guestpanel__scan">{t("gp.singWithPhone")}</p>
        <div className="guestpanel__url guestpanel__url--sm" data-testid="mic-url">
          {micUrl}
        </div>
        {platform.kind === "tauri" ? (
          <p className="guestpanel__hint muted" data-testid="mic-cert-note">
            {t("gp.cert1")} <strong>Advanced</strong> → <strong>Proceed</strong>. {t("gp.cert2")} <strong>Show Details</strong> →{" "}
            <strong>visit this website</strong>.
          </p>
        ) : (
          <p className="guestpanel__hint muted">{t("gp.micWeb")}</p>
        )}
      </div>
      {g.phones.length > 0 && (
        <ul className="guestchips guestpanel__phones" aria-label={t("gp.phonesConnected")}>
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
  const t = useT();
  const qr = useQr(g.running ? g.url : undefined);
  if (!g.available) return null;
  const guests = Object.values(g.guests).sort((a, b) => a.joinedAt - b.joinedAt);
  const online = guests.filter((x) => x.online).length;

  if (!g.running) {
    return (
      <Card className="guestpanel" aria-label={t("gp.guests")}>
        <div className="guestpanel__off">
          <h2 className="section-title">
            <IconUsers /> {t("gp.guests")}
          </h2>
          <p className="muted">{t("gp.offBody")}</p>
          <Button variant="cyan" size="lg" disabled={g.starting} onClick={() => g.start()}>
            {g.starting ? t("gp.opening") : t("gp.letJoin")}
          </Button>
        </div>
        {g.error && <p className="warn-text">{g.error}</p>}
      </Card>
    );
  }

  return (
    <Card className="guestpanel" glow="p2" aria-label={t("gp.guests")}>
      <div className="guestpanel__grid">
        <div className="guestpanel__qr">{qr && <img src={qr} alt={t("gp.qrAlt", { url: g.url })} />}</div>
        <div className="guestpanel__main">
          <span className="eyebrow">{t("gp.canJoin")}</span>
          <p className="guestpanel__scan">{t("gp.scan")}</p>
          <div className="guestpanel__url" data-testid="guest-url">
            {g.url}
          </div>
          {g.info && g.info.urls.length > 1 && (
            <Select label={t("gp.netAddress")} value={g.url} options={g.info.urls.map((u) => ({ value: u, label: u }))} onChange={g.setUrl} />
          )}
          <p className="guestpanel__hint muted">
            {platform.kind === "tauri"
              ? t("gp.wifiHint")
              : t("gp.webHint")}
          </p>
        </div>
        <div className="guestpanel__side">
          <div className="party__panelhead">
            <h2 className="section-title">
              <IconUsers /> {t("gp.guests")}
            </h2>
            <span className="muted" aria-label={t("gp.online", { count: online })}>
              {online}
            </span>
          </div>
          {guests.length === 0 ? (
            <p className="muted">{t("gp.nobody")}</p>
          ) : (
            <ul className="guestchips" aria-label={t("gp.connected")}>
              {guests.map((x) => (
                <li key={x.guestId} className={cx("guestchip", !x.online && "is-away")}>
                  {x.name}
                </li>
              ))}
            </ul>
          )}
          <Toggle label={t("gp.approve")} hint={g.approvals ? t("gp.approveOn") : t("gp.approveOff")} checked={g.approvals} onChange={g.setApprovals} />
          <Toggle label={t("gp.lyrics")} hint={g.lyricsOnPhones ? t("gp.lyricsOn") : t("gp.lyricsOff")} checked={g.lyricsOnPhones} onChange={g.setLyricsOnPhones} />
          <Button variant="ghost" size="sm" onClick={() => g.stop()}>
            {t("gp.stop")}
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
  const t = useT();
  if (!pending.length) return null;
  return (
    <div className="gpending" role="group" aria-label={t("gp.requests")}>
      <span className="gpending__head">{t("gp.requestsHead")}</span>
      {pending.map((p) => {
        const e = songs.find((x) => x.id === p.songId);
        const title = e?.song.header.title ?? p.songId;
        return (
          <div key={p.requestId} className="gpending__row">
            <span className="gpending__text">
              <strong>{p.name}</strong> <span className="muted">{t("gp.wants")}</span> {title}
            </span>
            <Button size="sm" variant="primary" aria-label={t("gp.approveAria", { title, name: p.name })} onClick={() => approve(p.requestId)}>
              {t("gp.add")}
            </Button>
            <Button size="sm" variant="ghost" aria-label={t("gp.declineAria", { title, name: p.name })} onClick={() => decline(p.requestId)}>
              {t("gp.decline")}
            </Button>
          </div>
        );
      })}
    </div>
  );
}
