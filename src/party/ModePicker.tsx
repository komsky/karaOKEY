import type { ReactNode } from "react";
import { useParty } from "../state/party";
import { Button, Tabs, Toggle, cx } from "../ui/components";
import { IconSparkle } from "../ui/Icons";
import { MODES, modeInfo, raceName, type PartyMode } from "./logic";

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
  }
  return <svg {...common}>{body}</svg>;
}

/** Big card picker for tonight's game, plus the chosen mode's options. */
export function ModePicker({ onSpin }: { onSpin: () => void }) {
  const mode = useParty((s) => s.mode);
  const opts = useParty((s) => s.opts);
  const setMode = useParty((s) => s.setMode);
  return (
    <section className="modes" aria-label="Game mode">
      <div className="modes__cards" role="radiogroup" aria-label="Tonight's game">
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
                {on && <span className="mode__on">Tonight</span>}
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
  const c = modeInfo(mode).color;
  let body: ReactNode;
  switch (mode) {
    case "classic":
      body = <p className="modes__hint">Singers rotate automatically: whoever sang least recently is up next. Queue a Duel for head-to-head.</p>;
      break;
    case "passmic":
      body = (
        <>
          <Opt label="Pass every">
            <Tabs
              label="Pass every"
              color={c}
              value={String(opts.linesPerTurn)}
              onChange={(v) => setOpts({ linesPerTurn: Number(v) })}
              options={[
                { value: "1", label: "Line" },
                { value: "2", label: "2 lines" },
                { value: "4", label: "4 lines" },
              ]}
            />
          </Opt>
          <Opt label="Mics">
            <Tabs
              label="Mics"
              color={c}
              value={String(opts.mics)}
              onChange={(v) => setOpts({ mics: v === "2" ? 2 : 1 })}
              options={[
                { value: "1", label: "1 mic, teams alternate" },
                { value: "2", label: "1 mic per team" },
              ]}
            />
          </Opt>
          <Button variant="ghost" icon={<IconSparkle />} onClick={shuffle} disabled={players.length < 2}>
            Shuffle teams
          </Button>
        </>
      );
      break;
    case "blind":
      body = (
        <>
          <Opt label="Hide notes">
            <Tabs
              label="Hide notes"
              color={c}
              value={opts.blindScope}
              onChange={(v) => setOpts({ blindScope: v })}
              options={[
                { value: "sections", label: "Random sections" },
                { value: "song", label: "Whole song" },
              ]}
            />
          </Opt>
          <Opt label="Bonus">
            <Tabs
              label="Blind bonus"
              color={c}
              value={String(opts.blindBonus)}
              onChange={(v) => setOpts({ blindBonus: Number(v) })}
              options={[
                { value: "1.5", label: "×1.5" },
                { value: "2", label: "×2" },
              ]}
            />
          </Opt>
          <p className="modes__hint">Lyrics and your pitch trail stay. Hit notes light up after you sing them.</p>
        </>
      );
      break;
    case "race":
      body = (
        <>
          <Opt label="Target">
            <Tabs
              label="Target score"
              color={c}
              value={String(opts.target)}
              onChange={(v) => setOpts({ target: Number(v) })}
              options={[2500, 5000, 7500].map((n) => ({ value: String(n), label: n.toLocaleString("en-US") }))}
            />
          </Opt>
          <Opt label="Play as">
            <Tabs
              label="Play as"
              color={c}
              value={opts.raceTeams ? "teams" : "singers"}
              onChange={(v) => setOpts({ raceTeams: v === "teams" })}
              options={[
                { value: "singers", label: "Singers" },
                { value: "teams", label: "Teams (pass the mic)" },
              ]}
            />
          </Opt>
          <p className="modes__hint">{opts.raceTeams && opts.mics === 1 ? "Teams split one mic, so each sings half: 2,500 is a fair race." : "The song stops the moment someone hits the target."}</p>
        </>
      );
      break;
    case "wheel":
      body = (
        <>
          <div className="modes__toggles">
            <Toggle label="Only songs not sung tonight" checked={opts.wheelFresh} onChange={(v) => setOpts({ wheelFresh: v })} />
            <Toggle label="Wheel picks the singer too" checked={opts.wheelSinger} onChange={(v) => setOpts({ wheelSinger: v })} />
          </div>
          <Button variant="gold" size="lg" onClick={onSpin}>
            Spin the wheel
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
