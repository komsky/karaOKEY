import { test, expect, openApp, mainNav, waitPhase, SHORT_SONG } from "./fixtures";

/**
 * Guests join from their phones (web mode: the phone page at /guest.html talks to the host tab over a
 * BroadcastChannel, same rules as the desktop LAN server). Host = 1920x1080 TV, phone = 390x844.
 */
test.describe("guests", () => {
  test("phone joins, requests songs (auto + approval), reacts and votes skip while the host sings", async ({ page }) => {
    test.setTimeout(90_000);
    await openApp(page);
    await mainNav(page, "Party").click();
    const main = page.locator("main");
    await expect(main.getByRole("heading", { name: "Tonight's stage" })).toBeVisible();

    // host opens guest access: QR + URL
    await main.getByRole("button", { name: "Let guests join" }).click();
    const panel = main.getByLabel("Guests", { exact: true });
    await expect(panel.getByRole("img", { name: /QR code for/ })).toBeVisible();
    const url = (await panel.getByTestId("guest-url").textContent())!.trim();
    expect(url).toMatch(/\/guest\.html$/);

    // the phone
    const phone = await page.context().newPage();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(url);
    await phone.getByLabel("Your name").fill("Zoe");
    await phone.getByRole("button", { name: "Join the party" }).click();
    await expect(phone.getByRole("list", { name: "Songs" }).getByText("Rocket Sauce")).toBeVisible();
    await expect(panel.getByRole("list", { name: "Connected guests" })).toContainText("Zoe");

    // search + request: goes straight into the queue, with Zoe as the singer
    await phone.getByRole("searchbox", { name: "Search songs" }).fill(SHORT_SONG.slice(0, 4));
    await expect(phone.getByRole("list", { name: "Songs" }).getByRole("listitem")).toHaveCount(1);
    await phone.getByRole("button", { name: `Add ${SHORT_SONG}` }).click();
    await expect(phone.getByRole("button", { name: `Queued: ${SHORT_SONG}` })).toBeVisible();
    const queueCard = main.locator(".party__panel--queue");
    await expect(queueCard.getByRole("button", { name: new RegExp(`^${SHORT_SONG}, Zoe`) })).toContainText("requested by Zoe");
    await expect(main.getByRole("button", { name: /^Zoe, \w+\. Edit$/ })).toBeVisible();

    // approvals on: the next request waits for the host
    await panel.getByRole("switch", { name: /Approve requests/ }).click();
    await phone.getByRole("searchbox", { name: "Search songs" }).fill("");
    await phone.getByRole("button", { name: "Add Rocket Sauce" }).click();
    await expect(phone.getByRole("button", { name: "Waiting: Rocket Sauce" })).toBeVisible();
    const requests = main.getByRole("group", { name: "Song requests" });
    await expect(requests).toContainText("Zoe wants Rocket Sauce");
    await requests.getByRole("button", { name: "Approve Rocket Sauce for Zoe" }).click();
    await expect(requests).toBeHidden();
    await expect(queueCard.getByRole("button", { name: /^Rocket Sauce, Zoe/ })).toBeVisible();
    await expect(phone.getByRole("button", { name: "Queued: Rocket Sauce" })).toBeVisible();
    await phone.getByRole("tab", { name: /Queue/ }).click();
    await expect(phone.getByRole("list", { name: "Queue" }).getByRole("listitem")).toHaveCount(2);
    await expect(phone.getByRole("list", { name: "Queue" })).toContainText("requested by Zoe");
    await phone.screenshot({ path: "e2e/artifacts/screens/guests-phone.png" });
    await page.screenshot({ path: "e2e/artifacts/screens/guests-host-lobby.png" });

    // sing: the phone sees "now singing", reactions float on the TV, skip votes show up
    await main.getByRole("button", { name: "Start the show" }).click();
    await page.getByRole("button", { name: "Let's sing" }).click();
    await waitPhase(page, "playing", 20_000);
    // the phone opens the sing-along lyrics (e2e/singalong.spec.ts); back to the party view
    await phone.getByRole("region", { name: "Sing along" }).getByRole("button", { name: "Songs & queue" }).click();
    await expect(phone.getByLabel("Now singing")).toContainText(SHORT_SONG);
    await phone.getByRole("button", { name: "On fire" }).click();
    const layer = page.getByTestId("guest-reactions");
    await expect(layer.getByRole("img", { name: "Zoe: On fire" })).toBeVisible();
    await phone.waitForTimeout(250);
    await phone.getByRole("button", { name: "Love it" }).click();
    await expect(layer.getByRole("img", { name: "Zoe: Love it" })).toBeVisible();
    await phone.getByRole("button", { name: "Vote skip" }).click();
    await expect(layer.getByRole("status")).toHaveText("1 guest wants to skip");
    await expect(phone.getByRole("button", { name: /Voted · 1/ })).toBeDisabled();
    await page.screenshot({ path: "e2e/artifacts/screens/guests-host-reactions.png" });
    await phone.getByRole("tab", { name: "Songs" }).click();
    await phone.screenshot({ path: "e2e/artifacts/screens/guests-phone-singing.png" });
  });
});
