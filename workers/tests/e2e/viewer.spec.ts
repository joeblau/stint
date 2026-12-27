import { expect, test, type Page, disableGPU } from "./fixture";

const race = "/stint/race/2026/monza?source=demo&driver=16&t=42.125&paused=1";
const position = (page: Page) => page.getByRole("slider", { name: "Replay position" });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const waitForScene = (page: Page) => page.getByText(/^Loading (circuit|venue)…$/).waitFor({ state: "hidden" });

test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 800 } });

test("the app entry, Mac download and calendar remain reachable under the base path", async ({ page }) => {
  const response = await page.goto("/stint");
  expect(response?.ok()).toBe(true);
  await expect(page.getByTestId("open-calendar-race")).toBeVisible();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await button(page, "Settings").click();
  await settings.getByRole("button", { name: "Controls" }).click();
  await settings.getByRole("link", { name: "Get Stint for Mac" }).click();
  await expect(page.getByRole("link", { name: /Download for Mac/ })).toHaveAttribute("href", /Stint-macOS.zip$/);
  await expect(page.locator("canvas")).toHaveCount(0);
  await page.getByRole("link", { name: "Open in browser" }).click();
  await expect(page.getByRole("region", { name: "Selected circuit" })).toBeVisible();
});

test("calendar round trips, history and copied links remember a paused moment", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(link: string) { sessionStorage.setItem("copied-link", link); },
    } });
  });
  await page.goto(race);
  await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
  await expect(position(page)).toHaveValue("42.125");
  await page.getByTestId("driver-HAM").click();
  await page.getByTestId("follow-toggle").click();
  await position(page).press("Shift+ArrowRight");
  await expect(position(page)).toHaveValue("72.125");
  await expect(page).toHaveURL(/driver=ID%3AHAM.*follow=1.*t=72.125.*paused=1/);
  await button(page, "Copy replay link").click();
  await expect(page.getByText("Replay link copied")).toBeVisible();
  const share = new URL(await page.evaluate(() => sessionStorage.getItem("copied-link")!));
  expect(share.pathname).toBe("/stint/race/2026/monza");
  expect(Object.fromEntries(share.searchParams)).toMatchObject({
    source: "demo", driver: "ID:HAM", follow: "1", t: "72.125", paused: "1",
  });
  await button(page, "Calendar").click();
  await expect(page.getByTestId("open-calendar-race")).toBeVisible();
  await page.goBack();
  await expect(position(page)).toHaveValue("72.125");
  await expect(page.getByTestId("driver-HAM")).toHaveAttribute("aria-pressed", "true");
  await page.goForward();
  await page.getByTestId("open-calendar-race").click();
  await expect(position(page)).toHaveValue("72.125");
  await expect(button(page, "Play replay")).toBeVisible();
  await page.reload();
  await expect(position(page)).toHaveValue("72.125");
  await expect(page.getByTestId("driver-HAM")).toHaveAttribute("aria-pressed", "true");
});

test("a circuit switches between the map and the same live Three.js canvas", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(race);
  await expect(page.getByTestId("race-map")).toBeVisible();
  await waitForScene(page);
  const map = page.getByTestId("race-map");
  await expect(map).toHaveAttribute("data-scene-ready", "complete");
  const supported = await map.getAttribute("data-backend") !== "canvas2d";
  await page.getByTestId("race-view").click();
  if (!supported) {
    await expect(page.getByTestId("race-map")).toBeVisible();
    await expect(position(page)).toHaveValue("42.125");
    return;
  }
  const venue = page.locator("[data-venue=monza]");
  await expect(venue).toHaveAttribute("data-lens", "chase");
  await waitForScene(page);
  await expect(venue.locator("canvas")).toHaveCount(1);
  await venue.locator("canvas").evaluate(canvas => canvas.setAttribute("data-first-canvas", "true"));
  for (const [label, key] of [
    ["Onboard", "onboard"], ["Trackside", "trackside"], ["Aerial", "aerial"], ["Rear quarter", "rearQuarter"], ["Free orbit", "orbit"],
  ]) {
    await page.getByTestId("camera-menu").click();
    await page.getByRole("dialog", { name: "Camera" }).getByRole("button", { name: label }).click();
    await expect(venue).toHaveAttribute("data-lens", key);
    await expect(venue.locator("canvas")).toHaveAttribute("data-first-canvas", "true");
    await expect(position(page)).toHaveValue("42.125");
    await expect(page).toHaveURL(new RegExp("camera=" + key));
  }
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("race-map")).toBeVisible();
  await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
  await expect(position(page)).toHaveValue("42.125");
  await expect(button(page, "Play replay")).toBeVisible();
});

test("play pauses behind settings, and a changed preference survives a reload", async ({ page }) => {
  await page.goto(race);
  await expect(position(page)).toHaveValue("42.125");
  await waitForScene(page);
  await button(page, "Play replay").click();
  await expect.poll(async () => Number(await position(page).inputValue())).toBeGreaterThan(42.125);
  await button(page, "Settings").click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  const paused = await page.locator('input[aria-label="Replay position"]').inputValue();
  await dialog.getByRole("combobox", { name: "Speed" }).selectOption("mph");
  await dialog.getByRole("switch", { name: "Reduce motion" }).click();
  await dialog.getByRole("button", { name: "Credits" }).click();
  await dialog.getByText("Software and type", { exact: true }).click();
  await expect(dialog.getByText(/Three.js/i).first()).toBeVisible();
  expect(await page.locator('input[aria-label="Replay position"]').inputValue()).toBe(paused);
  await page.keyboard.press("Escape");
  await expect.poll(async () => Number(await position(page).inputValue())).toBeGreaterThan(Number(paused));
  await button(page, "Pause replay").click();
  await page.reload();
  await expect(page.getByTestId("telemetry-speed-unit")).toContainText("mph");
  await expect(page.locator("main")).toHaveAttribute("data-reduced", "true");
});

test("a damaged replay can be dismissed, retried or replaced with a labeled simulation", async ({ page }) => {
  await page.route("**/replays/miami/manifest.json", route => route.fulfill({ json: {} }));
  await page.goto("/stint/race/2026/miami?source=historical");
  const problem = page.getByRole("alertdialog", { name: "Replay unavailable" });
  await expect(problem).toBeVisible();
  await problem.getByRole("button", { name: "Retry" }).click();
  await expect(problem).toBeVisible();
  await problem.getByRole("button", { name: "Open simulation" }).click();
  await expect(page.getByTestId("standings-panel")).toContainText("Demo");
  await expect(page.getByTestId("race-map")).toHaveAttribute("data-circuit", "miami");
  await expect(page).toHaveURL(/miami\?source=demo/);
});

test("canceling a pending load cannot replace the calendar with a late result", async ({ page }) => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/tracks/madrid.json", async route => {
    await blocked;
    await route.continue().catch(() => {});
  });
  await page.goto("/stint/calendar?circuit=madrid");
  await page.getByTestId("open-calendar-race").click();
  await button(page, "Cancel").click();
  release();
  await expect(page.getByRole("region", { name: "Selected circuit" }).getByRole("heading")).toHaveText("Madrid");
  await button(page, "Next circuit").click();
  await expect(page.getByRole("region", { name: "Selected circuit" }).getByRole("heading")).toHaveText("Baku");
  await expect(page.locator("main")).toHaveAttribute("data-mode", "calendar");
});

test("the calendar and telemetry remain usable without WebGL", async ({ page }) => {
  await page.addInitScript(disableGPU, true);
  await page.goto("/stint/calendar?circuit=monza");
  await page.getByTestId("open-calendar-race").click();
  await expect(page.getByTestId("race-map")).toBeVisible();
  await page.getByTestId("driver-LEC").click();
  await expect(page.getByTestId("telemetry-gauge")).toHaveAccessibleName(/^Charles Leclerc telemetry$/i);
  await page.getByTestId("race-view").click();
  await expect(page.getByText(/This device|Showing the circuit map/).first()).toBeVisible();
  await expect(page.getByTestId("race-map")).toBeVisible();
  await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
});

test("a direct race skips globe downloads and the clock advances while the first venue loads", async ({ page }, info) => {
  test.skip(info.project.name !== "chromium-webgpu", "One GPU backend is enough to exercise the delayed response");
  const globe: string[] = [];
  page.on("request", request => { if (request.url().includes("/globe/")) globe.push(request.url()); });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/venues/monza/manifest.json", async route => {
    await hold;
    await route.continue();
  });
  try {
    await page.goto(race);
    await expect(page.getByTestId("race-map")).toHaveAttribute("data-scene-ready", "complete");
    expect(globe).toEqual([]);
    await button(page, "Play replay").click();
    await page.getByTestId("race-view").click();
    await expect(page.locator("[data-venue=monza]")).toBeVisible();
    const start = Number(await position(page).inputValue());
    await expect.poll(async () => Number(await position(page).inputValue())).toBeGreaterThan(start + 0.25);
  } finally {
    release();
  }
  await expect(page.locator("[data-venue=monza]")).toHaveAttribute("data-scene-ready", "complete", { timeout: 45_000 });
  await expect(button(page, "Pause replay")).toBeVisible();
});
