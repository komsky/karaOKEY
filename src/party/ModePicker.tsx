import type { ReactNode } from "react";
import { useParty } from "../state/party";
import { Button, Tabs, Toggle, cx } from "../ui/components";
import { IconSparkle } from "../ui/Icons";
import { MODES, modeInfo, raceName, type PartyMode } from "./logic";
import { TOURNEY_MAX, TOURNEY_MIN } from "./tournament";
import { useT, fmtNumber } from "../i18n";

/** Bold 64x64 line art per mode (no emoji), drawn in the mode's colour. */
export function ModeArt({ mode, size = "4.2rem" }: { mode: PartyMode; size?: string }) {
  const c = modeInfo(mode).color;
  const common = { width: size, height: size, viewBox: "0 0 64 64", fill: "none", stroke: c, strokeWidth: 3.2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  let body: ReactNode;
  switch (mode) {
    case "classic":
      body = (
        <>
          <rect x="22" y="8" width="20" height="30" rx="10" />
          <path d="M14 30a18 18 0 0 0 36 0M32 48v8M22 56h20" />
          <path d="M27 18h10M27 24h10" opacity="0.6" />
        </>
      );
      break;
    case "passmic":
      body = (
        <>
          <rect x="24" y="20" width="16" height="24" rx="8" />
          <path d="M8 22c4-10 14-15 24-15M56 42c-4 10-14 15-24 15" />
          <path d="M28 3l5 4-5 4M36 53l-5 4 5 4" />
          <circle cx="9" cy="40" r="4" stroke="#FF3D8B" />
          <circle cx="55" cy="24" r="4" stroke="#3DE0FF" />
        </>
      );
      break;
    case "blind":
      body = (
        <>
          <path d="M5 32s10-16 27-16 27 16 27 16-10 16-27 16S5 32 5 32z" />
          <circle cx="32" cy="32" r="7" />
          <path d="M10 54L54 10" stroke="#FF3D8B" />
        </>
      );
      break;
    case "race":
      body = (
        <>
          <path d="M14 58V8" />
          <path d="M14 10h34l-7 10 7 10H14" />
          <path d="M24 10v20M34 10v20M14 20h30" opacity="0.55" />
          <path d="M44 40l-6 10h8l-6 10" stroke="#FF3D8B" />
        </>
      );
      break;
    case "wheel":
      body = (
        <>
          <circle cx="32" cy="34" r="24" />
          <path d="M32 10v48M8 34h48M15 17l34 34M49 17L15 51" opacity="0.55" />
          <circle cx="32" cy="34" r="5" />
          <path d="M26 2h12l-6 9z" fill={c} />
        </>
      );
      break;
    case "tournament":
      body = (
        <>
          <path d="M4 10h10v12h8M4 34h10V22M4 30h10v12h8M4 54h10V42M22 22v20M22 32h10" />
          <path d="M40 22h16v6a8 8 0 0 1-16 0zM48 36v8M42 48h12" stroke="#FFC53D" />
          <path d="M40 24h-3a3 3 0 0 0 3 5M56 24h3a3 3 0 0 1-3 5" stroke="#FFC53D" opacity="0.7" />
        </>
      );
      break;
  }
  return <svg {...common}>{body}</svg>;
}

/** Big card picker for tonight's game, plus the chosen mode's options. */
export function ModePicker({ onSpin }: { onSpin: () => void }) {
  const mode = useParty((s) => s.mode);
  const opts = useParty((s) => s.opts);
  const setMode = useParty((s) => s.setMode);
  const t = useT();
  return (
    <section className="modes" aria-label={t("mode.gameMode")}>
      <div className="modes__cards" role="radiogroup" aria-label={t("mode.tonightsGame")}>
        {MODES.map((m) => {
          const on = m.id === mode;
          const name = m.id === "race" ? raceName(opts.target) : m.name;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={`${name}: ${m.tagline}`}
              data-mode={m.id}
              className={cx("mode", on && "is-on")}
              style={{ ["--mc" as string]: m.color }}
              onClick={() => setMode(m.id)}
            >
              <span className="mode__art">
                <ModeArt mode={m.id} />
              </span>
              <span className="mode__name">{name}</span>
              <span className="mode__tag">{m.tagline}</span>
              <span className="mode__foot">
                <span className="mode__needs">{m.needs}</span>
                {on && <span className="mode__on">{t("mode.tonight")}</span>}
              </span>
            </button>
          );
        })}
      </div>
      <ModeOptions onSpin={onSpin} />
    </section>
  );
}

function ModeOptions({ onSpin }: { onSpin: () => void }) {
  const mode = useParty((s) => s.mode);
  const opts = useParty((s) => s.opts);
  const setOpts = useParty((s) => s.setOpts);
  const shuffle = useParty((s) => s.shuffleTeams);
  const players = useParty((s) => s.players);
  const t = useT();
  const c = modeInfo(mode).color;
  let body: ReactNode;
  switch (mode) {
    case "classic":
      body = <p className="modes__hint">{t("mode.classic.hint")}</p>;
      break;
    case "passmic":
      body = (
        <>
          <Opt label={t("mode.passEvery")}>
            <Tabs
              label={t("mode.passEvery")}
              color={c}
              value={String(opts.linesPerTurn)}
              onChange={(v) => setOpts({ linesPerTurn: Number(v) })}
              options={[
                { value: "1", label: t("mode.line") },
                { value: "2", label: t("common.lines", { count: 2 }) },
                { value: "4", label: t("common.lines", { count: 4 }) },
              ]}
            />
          </Opt>
          <Opt label={t("mode.mics")}>
            <Tabs
              label={t("mode.mics")}
              color={c}
              value={String(opts.mics)}
              onChange={(v) => setOpts({ mics: v === "2" ? 2 : 1 })}
              options={[
                { value: "1", label: t("mode.oneMic") },
                { value: "2", label: t("mode.micPerTeam") },
              ]}
            />
          </Opt>
          <Button variant="ghost" icon={<IconSparkle />} onClick={shuffle} disabled={players.length < 2}>
            {t("mode.shuffle")}
          </Button>
        </>
      );
      break;
    case "blind":
      body = (
        <>
          <Opt label={t("mode.hideNotes")}>
            <Tabs
              label={t("mode.hideNotes")}
              color={c}
              value={opts.blindScope}
              onChange={(v) => setOpts({ blindScope: v })}
              options={[
                { value: "sections", label: t("mode.randomSections") },
                { value: "song", label: t("mode.wholeSong") },
              ]}
            />
          </Opt>
          <Opt label={t("mode.bonus")}>
            <Tabs
              label={t("mode.blindBonus")}
              color={c}
              value={String(opts.blindBonus)}
              onChange={(v) => setOpts({ blindBonus: Number(v) })}
              options={[
                { value: "1.5", label: "×1.5" },
                { value: "2", label: "×2" },
              ]}
            />
          </Opt>
          <p className="modes__hint">{t("mode.blind.hint")}</p>
        </>
      );
      break;
    case "race":
      body = (
        <>
          <Opt label={t("mode.target")}>
            <Tabs
              label={t("mode.targetScore")}
              color={c}
              value={String(opts.target)}
              onChange={(v) => setOpts({ target: Number(v) })}
              options={[2500, 5000, 7500].map((n) => ({ value: String(n), label: fmtNumber(n) }))}
            />
          </Opt>
          <Opt label={t("mode.playAs")}>
            <Tabs
              label={t("mode.playAs")}
              color={c}
              value={opts.raceTeams ? "teams" : "singers"}
              onChange={(v) => setOpts({ raceTeams: v === "teams" })}
              options={[
                { value: "singers", label: t("sheet.singers") },
                { value: "teams", label: t("mode.teamsPass") },
              ]}
            />
          </Opt>
          <p className="modes__hint">{opts.raceTeams && opts.mics === 1 ? t("mode.race.teamsHint", { n: fmtNumber(2500) }) : t("mode.race.hint")}</p>
        </>
      );
      break;
    case "tournament":
      body = (
        <>
          <Opt label={t("party.tour.mics")}>
            <Tabs
              label={t("party.tour.mics")}
              color={c}
              value={String(opts.tourMics)}
              onChange={(v) => setOpts({ tourMics: v === "2" ? 2 : 1 })}
              options={[
                { value: "1", label: t("party.tour.oneMic") },
                { value: "2", label: t("party.tour.twoMics") },
              ]}
            />
          </Opt>
          <Opt label={t("party.tour.seeding")}>
            <Tabs
              label={t("party.tour.seeding")}
              color={c}
              value={opts.tourSeeding}
              onChange={(v) => setOpts({ tourSeeding: v })}
              options={[
                { value: "random", label: t("party.tour.seedRandom") },
                { value: "scores", label: t("party.tour.seedScores") },
              ]}
            />
          </Opt>
          <Opt label={t("party.tour.pick")}>
            <Tabs
              label={t("party.tour.pick")}
              color={c}
              value={opts.tourPick}
              onChange={(v) => setOpts({ tourPick: v })}
              options={[
                { value: "wheel", label: t("party.tour.pickWheel") },
                { value: "host", label: t("party.tour.pickHost") },
              ]}
            />
          </Opt>
          <p className="modes__hint">
            {players.length < TOURNEY_MIN || players.length > TOURNEY_MAX ? t("party.tour.needCount", { n: players.length }) : t("party.tour.hint")}
          </p>
        </>
      );
      break;
    case "wheel":
      body = (
        <>
          <div className="modes__toggles">
            <Toggle label={t("mode.wheelFresh")} checked={opts.wheelFresh} onChange={(v) => setOpts({ wheelFresh: v })} />
            <Toggle label={t("mode.wheelSinger")} checked={opts.wheelSinger} onChange={(v) => setOpts({ wheelSinger: v })} />
          </div>
          <Button variant="gold" size="lg" onClick={onSpin}>
            {t("mode.spinWheel")}
          </Button>
        </>
      );
      break;
  }
  return (
    <div className="modes__opts" style={{ ["--mc" as string]: c }} key={mode}>
      {body}
    </div>
  );
}

function Opt({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="modes__opt">
      <span className="modes__optlabel">{label}</span>
      {children}
    </div>
  );
}
