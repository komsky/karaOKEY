import { test, expect, waitPhase, fastForward, horizontalOverflow, SHORT_SONG, type Page } from "./fixtures";
import { createTournament, reportLeg, type Tournament } from "../src/party/tournament";

/**
 * Party fun: Tournament mode (bracket, head-to-head duels, champion), achievements (results toast,
 * badges) and the end-of-night awards show. Uses the demo mic and the shortest fixture.
 * Screenshots for review go to /mnt/project-files/screens/party2-*.png (EN + PL, 1920x1080).
 */

const SHOTS = process.env.PARTY2_SHOTS ?? "/mnt/project-files/screens";
const SHORT_ID = "Fixture Chór - Mała Chmurka";
const OTHER_ID = "Fixture Band - Neon Kettle";

const SINGERS = [
  { id: "p-ada", name: "Ada", color: "#FF3D8B", difficulty: "easy", channel: 0 },
  { id: "p-bob", name: "Bob", color: "#3DE0FF", difficulty: "easy", channel: 0 },
  { id: "p-cy", name: "Cy", color: "#FFC53D", difficulty: "easy", channel: 0 },
  { id: "p-dee", name: "Dee", color: "#7CF0A9", difficulty: "easy", channel: 0 },
  { id: "p-eli", name: "Eli", color: "#A98BFF", difficulty: "easy", channel: 0 },
  { id: "p-fox", name: "Fox", color: "#FF8A3D", difficulty: "easy", channel: 0 },
];
const OPTS = {
  linesPerTurn: 2,
  mics: 1,
  blindScope: "sections",
  blindBonus: 1.5,
  target: 5000,
  raceTeams: false,
  wheelFresh: true,
  wheelSinger: true,
  tourMics: 1,
  tourSeeding: "random",
  tourPick: "host",
};

type Lang = "en" | "pl";

async function seed(page: Page, lang: Lang, party: Record<string, unknown>) {
  await page.addInitScript(
    ([l, p]) => {
      localStorage.setItem("karaokey.uiLang", l as string);
      if (sessionStorage.getItem("seeded-party")) return;
      sessionStorage.setItem("seeded-party", "1");
      localStorage.setItem("karaokey:party", JSON.stringify({ state: p, version: 0 }));
    },
    [lang, party] as const,
  );
}

async function shot(page: Page, name: string) {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/party2-${name}.png` });
  expect(await horizontalOverflow(page), `horizontal overflow on ${name}`).toEqual([]);
}

async function openParty(page: Page) {
  await page.goto("/?demo");
  await expect(page.locator("[data-song-id]").first()).toBeVisible({ timeout: 20_000 });
  await page.getByRole("navigation").getByRole("button", { name: /^(Party|Impreza)$/ }).click();
}

/** sing until the results screen, skipping most of the song, then continue */
async function singAndContinue(page: Page, onResults?: () => Promise<void>) {
  await waitPhase(page, "playing", 25_000);
  await fastForward(page, 1.5);
  const cont = page.locator(".krs-continue");
  await expect(cont).toBeVisible({ timeout: 30_000 });
  if (onResults) await onResults();
  await expect(cont).toHaveClass(/krs-ready/, { timeout: 15_000 });
  await cont.click();
}

const EVENING = new Date(2026, 11, 5, 21, 0).getTime();
const perf = (id: string, total: number, extra: Record<string, unknown> = {}) => {
  const p = SINGERS.find((s) => s.id === id)!;
  return { playerId: id, name: p.name, color: p.color, total, maxCombo: 4, ...extra };
};

/**
 * A 6-singer night that has reached the final: byes, quarter- and semi-finals played, the final's
 * first leg sung. History matches the bracket, plus a duet with guest cheers and a hard song.
 */
function finalNight() {
  const seeds = ["p-ada", "p-bob", "p-cy", "p-dee", "p-eli", "p-fox"];
  let t: Tournament = createTournament(seeds, { mics: 1, seeding: "random", pick: "host", id: "tshots", now: EVENING });
  const history: Record<string, unknown>[] = [
    { id: "h0", songId: OTHER_ID, title: "Two Lanterns", artist: "Fixture Duo", at: EVENING - 3_600_000, mode: "classic", sing: "duet", lang: "English", hardness: 38, reactions: 14, perfs: [perf("p-cy", 6200, { golden: { hit: 3, total: 3 } }), perf("p-eli", 5900)] },
    { id: "h1", songId: OTHER_ID, title: "Rocket Sauce", artist: "Fixture Crew", at: EVENING - 3_000_000, mode: "classic", sing: "solo", lang: "English", hardness: 71, perfs: [perf("p-fox", 3100)] },
  ];
  let n = 2;
  const leg = (matchId: string, id: string, total: number, title = "Neon Kettle") => {
    t = reportLeg(t, matchId, id, { total, line: 0.6 });
    history.push({ id: `h${n}`, songId: OTHER_ID, title, artist: "Fixture Band", at: EVENING + n * 300_000, mode: "tournament", sing: "solo", lang: "English", hardness: 45, match: matchId, perfs: [perf(id, total, { golden: { hit: 2, total: 4 } })] });
    n++;
  };
  leg("r0m1", "p-dee", 5400);
  leg("r0m1", "p-eli", 6100);
  leg("r0m3", "p-cy", 7200);
  leg("r0m3", "p-fox", 6900);
  leg("r1m0", "p-ada", 6600);
  leg("r1m0", "p-eli", 6000);
  leg("r1m1", "p-bob", 5200);
  leg("r1m1", "p-cy", 7700);
  t = { ...t, matches: t.matches.map((m) => (m.id === "r2m0" ? { ...m, songId: SHORT_ID } : m)) };
  leg("r2m0", "p-ada", 4000, "Mała Chmurka");
  return { tournament: t, history };
}

test.describe("tournament, achievements, awards", () => {
  test("@slow 4-singer tournament on one mic: bracket, duels, champion, awards show", async ({ page }) => {
    test.setTimeout(300_000);
    await seed(page, "en", { players: SINGERS.slice(0, 4), queue: [], history: [], mode: "tournament", opts: OPTS, teamOf: {} });
    await openParty(page);
    const card = page.getByRole("radiogroup", { name: "Tonight's game" }).getByRole("radio", { name: /^Tournament/ });
    await expect(card).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radiogroup", { name: "Seeding" })).toBeVisible();
    await page.getByRole("radiogroup", { name: "Mics" }).last().getByRole("radio", { name: "1 mic, take turns" }).click();

    await page.locator("main").getByRole("button", { name: "Start the tournament" }).click();
    const bracket = page.getByTestId("tournament");
    await expect(bracket).toBeVisible();
    await expect(bracket.locator(".bm")).toHaveCount(3);
    await expect(page.locator("main h1")).toHaveText("Semi-final");

    let legs = 0;
    for (let guard = 0; guard < 8; guard++) {
      const duel = page.getByTestId("next-duel");
      if (!(await duel.isVisible())) break;
      const final = (await page.locator("main h1").textContent()) === "Final";
      if (await duel.getByRole("button", { name: "Spin for a song" }).isVisible()) {
        if (final) {
          // the final's song comes from the wheel
          await duel.getByRole("button", { name: "Spin for a song" }).click();
          const wheel = page.getByRole("dialog", { name: "Song wheel" });
          await wheel.getByRole("button", { name: "Spin!" }).click();
          await wheel.getByRole("button", { name: "Sing it" }).click({ timeout: 15_000 });
          await expect(wheel).toBeHidden();
        } else {
          await duel.getByRole("button", { name: "Host picks" }).click();
          await page.getByRole("dialog", { name: "Pick the song for this duel" }).getByRole("button", { name: new RegExp(SHORT_SONG) }).click();
        }
      }
      await expect(duel.locator(".duel__title")).toBeVisible();
      const second = await duel.getByText(/Score to beat/).isVisible();
      if (legs === 0) await shot(page, "bracket-start-en");
      await duel.getByRole("button", { name: "Let's duel!" }).click();
      if (second && legs === 1) {
        await waitPhase(page, "playing", 25_000);
        await expect(page.locator(".pl-beat")).toContainText("To beat");
        await expect(page.locator(".pl-chip")).toContainText(/Semi-final: .+ vs .+/);
        await page.waitForTimeout(2500);
        await shot(page, "duel-sing-en");
      }
      await singAndContinue(page, async () => {
        if (legs === 0) {
          const toast = page.getByTestId("achievement-toast");
          await expect(toast).toContainText("First song", { timeout: 8000 });
          await page.waitForTimeout(400);
          await shot(page, "results-toast-en");
        }
      });
      legs++;
      await expect(bracket).toBeVisible();
      if (legs === 2) {
        await expect(page.getByTestId("duel-result")).toContainText(/goes through!/);
        await shot(page, "bracket-semi-done-en");
      }
    }
    expect(legs).toBe(6);

    // champion celebration
    const champ = page.getByTestId("champion");
    await expect(champ).toBeVisible();
    await expect(champ).toContainText("Tournament champion");
    await expect(champ).toContainText("2 duels won");
    await shot(page, "champion-en");
    const state = await page.evaluate(() => JSON.parse(localStorage.getItem("karaokey:party") ?? "{}").state);
    expect(state.tournament.championId).toBeTruthy();
    expect(state.history).toHaveLength(6);
    expect(state.history.every((h: { mode: string; match?: string }) => h.mode === "tournament" && h.match)).toBe(true);
    const crowned = state.history[5];
    expect(crowned.champion).toBe(state.tournament.championId);
    expect(crowned.unlocks.map((u: { id: string }) => u.id)).toContain("champion");
    const all = await page.evaluate(() => JSON.parse(localStorage.getItem("karaokey:achievements") ?? "{}").state.byName);
    expect(Object.keys(all).sort()).toEqual(["ada", "bob", "cy", "dee"]);

    // end the night -> awards show -> podium -> board
    await champ.getByRole("button", { name: "End the night" }).click();
    const show = page.getByTestId("awards-show");
    await expect(show).toBeVisible();
    await expect(show.locator(".award")).toBeVisible();
    let cards = 0;
    while (await show.locator(".award").isVisible()) {
      cards++;
      await page.keyboard.press("Enter");
      expect(cards).toBeLessThan(8);
    }
    expect(cards).toBeGreaterThanOrEqual(2); // at least golden/brave/... + MVP
    await expect(show.getByTestId("awards-podium")).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(show.locator('.award[data-award="mvp"]')).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(show).toBeHidden();
    await expect(page.locator("main h1")).toHaveText("Tonight's champions");
    await expect(page.locator(".podium .achs").first()).toBeVisible();
  });

  for (const lang of ["en", "pl"] as const) {
    test(`@slow screens ${lang}: lobby, 6-singer bracket with byes, final leg, toast, champion, awards`, async ({ page }) => {
      test.setTimeout(150_000);
      const night = finalNight();
      await seed(page, lang, { players: SINGERS, queue: [], history: night.history, mode: "tournament", opts: { ...OPTS, tourSeeding: "scores" }, teamOf: {}, tournament: night.tournament });
      await page.addInitScript(() => {
        if (localStorage.getItem("karaokey:achievements")) return;
        localStorage.setItem("karaokey:achievements", JSON.stringify({ state: { byName: { ada: { first: 1, owl: 1, marathon: 1 }, bob: { first: 1, golden: 1 } } }, version: 0 }));
      });
      await openParty(page);
      const tr = lang === "pl";
      await page.locator("main h1").scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await shot(page, `lobby-${lang}`);

      await page.locator("main").getByRole("button", { name: tr ? "Drabinka" : "The bracket" }).click();
      const bracket = page.getByTestId("tournament");
      await expect(bracket).toBeVisible();
      await expect(page.locator("main h1")).toHaveText(tr ? "Finał" : "Final");
      await expect(bracket.locator(".bm__p.is-empty")).toHaveCount(2); // seeds 7 and 8 are byes
      await expect(bracket.getByTestId("next-duel")).toContainText(tr ? /Do pobicia: 4\s?000/ : "Score to beat: 4,000");
      await page.mouse.move(0, 0);
      await shot(page, `bracket-final-${lang}`);

      await bracket.getByRole("button", { name: tr ? "Do boju!" : "Let's duel!" }).click();
      await waitPhase(page, "playing", 25_000);
      await expect(page.locator(".pl-beat")).toBeVisible();
      await page.waitForTimeout(3000);
      await shot(page, `final-sing-${lang}`);
      await singAndContinue(page, async () => {
        await expect(page.getByTestId("achievement-toast")).toBeVisible({ timeout: 8000 });
        await page.waitForTimeout(300);
        await shot(page, `results-toast-${lang}`);
      });

      const champ = page.getByTestId("champion");
      await expect(champ).toBeVisible();
      await page.waitForTimeout(800);
      await shot(page, `champion-${lang}`);
      await champ.getByRole("button", { name: tr ? "Drabinka" : "The bracket" }).click();
      await expect(champ).toBeHidden();
      await page.mouse.move(0, 0);
      await shot(page, `bracket-done-${lang}`);

      await bracket.getByRole("button", { name: tr ? "Kończymy imprezę" : "End the night" }).click();
      const show = page.getByTestId("awards-show");
      await expect(show).toBeVisible();
      const seen: string[] = [];
      while (await show.locator(".award").isVisible()) {
        const id = (await show.locator(".award").getAttribute("data-award")) ?? "";
        seen.push(id);
        await page.waitForTimeout(2300); // let the reveal finish
        await shot(page, `award-${id}-${lang}`);
        await page.keyboard.press("Enter");
      }
      expect(seen).toEqual(["brave", "improved", "golden", "duet", "crowd", "mvp"]);
      await page.waitForTimeout(1800);
      await shot(page, `awards-podium-${lang}`);
      await page.keyboard.press("Escape");
      await expect(show).toBeHidden();
      await page.mouse.move(0, 0);
      await shot(page, `board-${lang}`);
    });
  }
});
