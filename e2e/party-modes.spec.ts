import { test, expect, openApp, mainNav, waitPhase, fastForward, snap, SHORT_SONG, type Page } from "./fixtures";

/**
 * Party modes: picker, Pass the Mic (teams, one mic), Blind round, First to N, Song wheel, and the
 * night leaderboard's per-mode stats + team totals. Party state is seeded through localStorage
 * (the zustand persist key "karaokey:party") so each test starts from a known night.
 */

const SINGERS = [
  { id: "p-ada", name: "Ada", color: "#FF3D8B", difficulty: "easy", channel: 0 },
  { id: "p-bob", name: "Bob", color: "#3DE0FF", difficulty: "easy", channel: 0 },
  { id: "p-cy", name: "Cy", color: "#FFC53D", difficulty: "easy", channel: 0 },
  { id: "p-dee", name: "Dee", color: "#7CF0A9", difficulty: "easy", channel: 0 },
];
const OPTS = { linesPerTurn: 2, mics: 1, blindScope: "sections", blindBonus: 1.5, target: 5000, raceTeams: false, wheelFresh: true, wheelSinger: true };

type Seed = { mode?: string; opts?: Partial<typeof OPTS>; players?: typeof SINGERS; teamOf?: Record<string, string>; history?: unknown[] };

/** Seed the party store once per test (a reload keeps whatever the app saved since). */
async function seedParty(page: Page, seed: Seed) {
  const state = {
    players: seed.players ?? SINGERS,
    queue: [],
    history: seed.history ?? [],
    mode: seed.mode ?? "classic",
    opts: { ...OPTS, ...(seed.opts ?? {}) },
    teamOf: seed.teamOf ?? {},
  };
  await page.addInitScript((s) => {
    if (sessionStorage.getItem("seeded-party")) return;
    sessionStorage.setItem("seeded-party", "1");
    localStorage.setItem("karaokey:party", JSON.stringify({ state: s, version: 0 }));
  }, state);
}

async function openParty(page: Page) {
  await openApp(page);
  await mainNav(page, "Party").click();
  await expect(page.locator("main").getByRole("heading", { name: "Tonight's stage" })).toBeVisible();
}

async function queueSong(page: Page, title: string) {
  const main = page.locator("main");
  await main.getByRole("button", { name: "Add songs" }).click();
  const picker = page.getByRole("dialog", { name: "Add songs to the queue" });
  await picker.getByRole("button", { name: new RegExp(title) }).click();
  await picker.getByRole("button", { name: "Done" }).click();
  await expect(picker).toBeHidden();
}

const modeCard = (page: Page, name: RegExp) => page.getByRole("radiogroup", { name: "Tonight's game" }).getByRole("radio", { name });

/** sing until the results screen, skipping most of the song */
async function finishSong(page: Page) {
  await fastForward(page, 1.5);
  const cont = page.getByRole("button", { name: /Continue/ });
  await expect(cont).toBeVisible({ timeout: 30_000 });
  await cont.click();
  await expect(page.getByRole("heading", { level: 1, name: "How the night is going" })).toBeVisible();
}

test.describe("party modes", () => {
  test("mode picker: big cards, keyboard selectable, options per mode, persisted", async ({ page }) => {
    await seedParty(page, {});
    await openParty(page);
    const cards = page.getByRole("radiogroup", { name: "Tonight's game" }).getByRole("radio");
    await expect(cards).toHaveCount(6);
    await expect(modeCard(page, /^Classic/)).toHaveAttribute("aria-checked", "true");

    // keyboard: focus Classic, arrow right to Pass the Mic, Enter selects
    await modeCard(page, /^Classic/).focus();
    await page.keyboard.press("ArrowRight");
    await expect(modeCard(page, /^Pass the Mic/)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(modeCard(page, /^Pass the Mic/)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("main")).toContainText("Party mode · Pass the Mic");

    // teams appear in the singers panel, auto-balanced; move Bob to Team Magenta
    const magenta = page.getByRole("group", { name: "Team Magenta" });
    const cyan = page.getByRole("group", { name: "Team Cyan" });
    await expect(magenta).toContainText("Ada");
    await expect(cyan).toContainText("Bob");
    await page.getByRole("button", { name: "Move Bob to Team Magenta" }).click();
    await expect(magenta).toContainText("Bob");
    await expect(magenta).toContainText("Ada"); // moving one singer never reshuffles the others
    await expect(cyan).not.toContainText("Bob");
    await page.getByRole("radiogroup", { name: "Pass every" }).getByRole("radio", { name: "Line", exact: true }).click();
    await page.locator("main h1").scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await snap(page, "party-passmic-lobby");

    // other modes show their own options
    await modeCard(page, /^Blind Round/).click();
    await expect(page.getByRole("radiogroup", { name: "Hide notes" })).toBeVisible();
    await modeCard(page, /^First to 5,000/).click();
    await page.getByRole("radiogroup", { name: "Target score" }).getByRole("radio", { name: "7,500" }).click();
    await expect(modeCard(page, /^First to 7,500/)).toHaveAttribute("aria-checked", "true");
    await modeCard(page, /^Song Wheel/).click();
    await expect(page.getByRole("switch", { name: /Only songs not sung tonight/ })).toBeVisible();
    await snap(page, "party-wheel-lobby");

    // persisted across a reload
    await page.reload();
    await mainNav(page, "Party").click();
    await expect(modeCard(page, /^Song Wheel/)).toHaveAttribute("aria-checked", "true");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("karaokey:party") ?? "{}").state);
    expect(saved.mode).toBe("wheel");
    expect(saved.opts.target).toBe(7500);
    expect(saved.teamOf["p-bob"]).toBe("A");
  });

  test("@slow pass the mic: one mic, teams alternate, banner before each switch, team scores", async ({ page }) => {
    test.setTimeout(150_000);
    await seedParty(page, { mode: "passmic", opts: { linesPerTurn: 1, mics: 1 } });
    await openParty(page);
    await queueSong(page, SHORT_SONG);
    await page.locator("main").getByRole("button", { name: "Start the show" }).click();
    await expect(page.getByText("Pass the Mic", { exact: true })).toBeVisible();
    await expect(page.locator(".lineup")).toContainText("First on the mic: Ada");
    await snap(page, "party-passmic-nextup");
    await page.getByRole("button", { name: "Let's sing" }).click();

    await waitPhase(page, "playing", 20_000);
    const teams = page.getByRole("group", { name: "Team scores" });
    await expect(teams).toBeVisible();
    await expect(teams).toContainText("Team Magenta");
    await expect(teams).toContainText("On the mic: Ada");
    const banner = page.locator(".pl-pass");
    await expect(banner).toContainText(/Pass the mic to\s*Bob!/, { timeout: 30_000 });
    await snap(page, "party-passmic-banner");
    // after the switch Bob holds it and Cyan is singing
    await expect(page.locator(".pl-team.is-singing")).toHaveAttribute("data-team", "B", { timeout: 10_000 });
    await expect(teams).toContainText("On the mic: Bob");
    await snap(page, "party-passmic-sing");

    await finishSong(page);
    await expect(page.locator(".roundbanner")).toContainText(/takes the round|A draw!/);
    await expect(page.getByRole("group", { name: "Team totals" }).or(page.locator(".teamboard"))).toBeVisible();
    await expect(page.locator(".teamboard")).toContainText("Team Cyan");
    await expect(page.locator(".modestats")).toContainText("Pass the Mic");
    await snap(page, "party-passmic-board");
    const h = await page.evaluate(() => JSON.parse(localStorage.getItem("karaokey:party") ?? "{}").state.history);
    expect(h).toHaveLength(1);
    expect(h[0].mode).toBe("passmic");
    expect(h[0].perfs.map((p: { name: string }) => p.name).sort()).toEqual(expect.arrayContaining(["Ada", "Bob"]));
    expect(h[0].teams.A + h[0].teams.B).toBeGreaterThan(0);
  });

  test("@slow blind round: notes hidden in the stage, bonus on the board", async ({ page }) => {
    test.setTimeout(120_000);
    await seedParty(page, { mode: "blind", opts: { blindScope: "song", blindBonus: 2 }, players: SINGERS.slice(0, 1) });
    await openParty(page);
    await queueSong(page, SHORT_SONG);
    await page.locator("main").getByRole("button", { name: "Start the show" }).click();
    await expect(page.locator(".rulesline")).toContainText("No notes the whole song");
    await page.getByRole("button", { name: "Let's sing" }).click();
    await waitPhase(page, "playing", 20_000);
    await expect(page.locator(".pl-blind")).toContainText("Notes hidden");
    await expect(page.locator(".pl-chip")).toHaveText("Blind round ×2");
    expect(await page.evaluate(() => (window as unknown as { __kstEngine: { hideNotes: unknown } }).__kstEngine.hideNotes)).toBe(true);
    await page.waitForTimeout(4000);
    await snap(page, "party-blind-sing");
    await finishSong(page);
    await expect(page.locator(".roundbanner")).toContainText("Blind bonus ×2");
    const h = await page.evaluate(() => JSON.parse(localStorage.getItem("karaokey:party") ?? "{}").state.history[0]);
    expect(h.mode).toBe("blind");
    expect(h.perfs[0].total).toBeGreaterThanOrEqual(h.perfs[0].raw);
  });

  test("@slow first to N: the song stops at the target with a victory card", async ({ page }) => {
    test.setTimeout(120_000);
    await seedParty(page, { mode: "race", opts: { target: 600 }, players: SINGERS.slice(0, 1) });
    await openParty(page);
    await queueSong(page, SHORT_SONG);
    await page.locator("main").getByRole("button", { name: "Start the show" }).click();
    await expect(page.locator(".rulesline")).toContainText("stops the moment someone reaches 600");
    await page.getByRole("button", { name: "Let's sing" }).click();
    await waitPhase(page, "playing", 20_000);
    await expect(page.getByRole("group", { name: "Race to 600" })).toBeVisible();
    await snap(page, "party-race-sing");
    const win = page.getByRole("alert").filter({ hasText: "wins the race" });
    await expect(win).toBeVisible({ timeout: 40_000 });
    await expect(win).toContainText("Ada");
    await waitPhase(page, /outro|done/, 5_000);
    await snap(page, "party-race-victory");
    const cont = page.getByRole("button", { name: /Continue/ });
    await expect(cont).toBeVisible({ timeout: 15_000 });
    await cont.click();
    await expect(page.locator(".roundbanner")).toContainText("Ada won the race to 600!");
  });

  test("song wheel: spins, picks a fresh song and a singer, queues it", async ({ page }) => {
    test.setTimeout(60_000);
    await seedParty(page, { mode: "wheel", players: SINGERS.slice(0, 3) });
    await openParty(page);
    await page.locator("main").getByRole("button", { name: "Start the show" }).click();
    const wheel = page.getByRole("dialog", { name: "Song wheel" });
    await expect(wheel).toBeVisible();
    await expect(wheel).toContainText("4 songs on the wheel");
    await snap(page, "party-wheel-idle");
    await wheel.getByRole("button", { name: "Spin!" }).click();
    await expect(wheel.locator(".wheel")).toHaveAttribute("data-phase", "spinning");
    await page.waitForTimeout(1800);
    await snap(page, "party-wheel-spinning");
    const sing = wheel.getByRole("button", { name: "Sing it" });
    await expect(sing).toBeEnabled({ timeout: 15_000 });
    await expect(sing).toBeFocused();
    const title = (await wheel.locator(".wheel__title").textContent())!.trim();
    const who = (await wheel.locator(".wheel__who").getAttribute("data-singer"))!;
    expect(["Ada", "Bob", "Cy"]).toContain(who);
    await snap(page, "party-wheel-landed");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.locator(".nextup__singers")).toContainText(who);
  });

  test("night leaderboard: per-mode stats and team totals", async ({ page }) => {
    const perf = (p: (typeof SINGERS)[number], total: number, team?: string) => ({ playerId: p.id, name: p.name, color: p.color, total, maxCombo: 3, team });
    const [ada, bob, cy, dee] = SINGERS;
    const at = Date.now();
    await seedParty(page, {
      mode: "passmic",
      history: [
        { id: "h1", songId: "x1", title: "Neon Kettle", artist: "Fixture Band", at, mode: "classic", perfs: [perf(ada, 7420)] },
        { id: "h2", songId: "x2", title: "Rocket Sauce", artist: "Fixture Crew", at, mode: "blind", blindBonus: 1.5, perfs: [{ ...perf(bob, 8100), raw: 6400 }] },
        { id: "h3", songId: "x3", title: "Two Lanterns", artist: "Fixture Duo", at, mode: "race", target: 5000, winner: { name: "Cy", color: cy.color }, perfs: [perf(cy, 5040), perf(dee, 4310)] },
        {
          id: "h4",
          songId: "x4",
          title: "Mała Chmurka",
          artist: "Fixture Chór",
          at,
          mode: "passmic",
          teams: { A: 3900, B: 3350 },
          perfs: [perf(ada, 2100, "A"), perf(cy, 1800, "A"), perf(bob, 1900, "B"), perf(dee, 1450, "B")],
        },
      ],
    });
    await openParty(page);
    await expect(page.getByLabel("Team totals").first()).toContainText("3,900");
    await page.locator("main").getByRole("button", { name: "Leaderboard", exact: true }).click();
    await expect(page.locator(".roundbanner")).toContainText("Team Magenta takes the round");
    const tb = page.locator(".teamboard");
    await expect(tb).toContainText("3,900");
    await expect(tb).toContainText("1 of 1 round won");
    const ms = page.getByLabel("Modes played tonight");
    for (const m of ["Classic", "Pass the Mic", "Blind Round", "First to N"]) await expect(ms).toContainText(m);
    await expect(ms).toContainText("Bob 8,100");
    await snap(page, "party-leaderboard-modes");
  });
});
