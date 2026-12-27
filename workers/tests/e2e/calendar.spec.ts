import { test, expect } from "./fixture";

test.use({ viewport: { width: 1366, height: 800 }, reducedMotion: "reduce" });

test("a calendar date, a schedule row and the globe share one selection", async ({ page }) => {
  await page.goto("/stint/calendar?circuit=monza");
  const card = page.getByRole("region", { name: "Selected circuit" });
  const grid = page.getByRole("region", { name: "Month calendar" });
  await expect(card.getByRole("heading")).toHaveText("Monza");
  await expect(page.getByTestId("calendar-race-monza")).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("region", { name: "Choose a circuit" }).getByRole("listitem")).toHaveCount(23);
  await grid.getByRole("button", { name: "Spain, 13 September 2026" }).click();
  await expect(card.getByRole("heading")).toHaveText("Madrid");
  await expect(page.getByRole("button", { name: "Fly over Madrid", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/circuit=madrid/);

  await page.getByTestId("calendar-race-mexicocity").click();
  await expect(grid.getByRole("button", { name: "Mexico, 31 October 2026" })).toHaveAttribute("aria-pressed", "true");
  await grid.getByRole("button", { name: "Next month" }).click();
  await expect(grid.getByRole("button", { name: "Mexico, 1 November 2026" })).toHaveAttribute("aria-pressed", "true");
  await card.getByRole("button", { name: "Next circuit" }).click();
  await expect(card.getByRole("heading")).toHaveText("Interlagos");
  await expect(page.getByTestId("calendar-race-interlagos")).toHaveAttribute("aria-current", "true");
});

test("the circuit library finds an archive circuit by keyboard and opens its demo", async ({ page }) => {
  await page.goto("/stint/calendar?circuit=monza");
  await page.getByRole("button", { name: "Find a circuit" }).click();
  const search = page.getByRole("searchbox", { name: "Search circuits" });
  await expect(search).toBeFocused();
  await expect(page.getByRole("region", { name: "Choose a circuit" }).getByRole("listitem")).toHaveCount(40);
  await search.fill("unmapped circuit");
  await expect(page.getByText("No matching circuits")).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await search.fill("nurburgring");
  await search.press("Enter");
  const card = page.getByRole("region", { name: "Selected circuit" });
  await expect(card.getByRole("heading")).toHaveText("Nürburgring");
  await expect(card.getByText("Simulation")).toBeVisible();
  const library = page.getByRole("combobox", { name: "Browse circuits" });
  await library.selectOption("season");
  await expect(card.getByRole("heading")).toHaveText("Monza");
  await library.selectOption("all");
  await page.getByTestId("calendar-race-nurburgring").click();
  await card.getByRole("button", { name: "Open race" }).click();
  await expect(page).toHaveURL(/\/stint\/race\/2026\/nurburgring\?.*source=demo/);
});

test("opening a simulation overrides the catalog source for just that circuit", async ({ page }) => {
  await page.route("**/replays/index.json", route =>
    route.fulfill({ json: { monza: "historical", madrid: "preview" } }));
  await page.goto("/stint/calendar?circuit=monza");
  const card = page.getByRole("region", { name: "Selected circuit" });
  const picker = card.getByRole("combobox", { name: "Replay source" });
  await expect(picker).toHaveValue("historical");
  await picker.selectOption("demo");
  await card.getByRole("button", { name: "Next circuit" }).click();
  await expect(picker).toHaveValue("preview");
  await card.getByRole("button", { name: "Previous circuit" }).click();
  await expect(picker).toHaveValue("demo");
  await card.getByRole("button", { name: "Open race" }).click();
  await expect(page).toHaveURL(/\/stint\/race\/2026\/monza\?.*source=demo/);
});

test("phone schedule closes on selection and fits a landscape viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/stint/calendar");
  const open = page.getByRole("button", { name: "Schedule", exact: true });
  const drawer = page.getByRole("dialog", { name: "Race schedule" });
  await open.click();
  await drawer.getByTestId("calendar-race-miami").click();
  await expect(drawer).toBeHidden();
  const card = page.getByRole("region", { name: "Selected circuit" });
  await expect(card.getByRole("heading")).toHaveText("Miami");
  await page.getByRole("button", { name: "Globe guide and credits" }).click();
  const guide = page.getByRole("dialog", { name: "Globe guide" });
  await expect(guide.getByText("From Suzuka")).toBeVisible();
  await expect(guide.getByRole("link", { name: "Globe credits" })).toHaveAttribute("href", /globe\/credits\.txt$/);
  await guide.getByRole("button", { name: "Close guide" }).click();
  await expect(guide).toBeHidden();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(card.getByRole("button", { name: "Open race" })).toBeInViewport({ ratio: 1 });
  await open.click();
  await expect(drawer.getByTestId("calendar-race-miami")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.setViewportSize({ width: 568, height: 320 });
  await expect(page.getByRole("button", { name: "Fly over Miami", exact: true })).toBeInViewport({ ratio: 1 });
  await expect(card.getByRole("button", { name: "Open race" })).toBeInViewport({ ratio: 1 });
});

test("scrubbing and looping the flyover preserve the paused race position", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/stint/race/2026/monza?source=demo&flyover=1&t=30");
  const controls = page.getByRole("group", { name: "Circuit flyover" });
  const slider = controls.getByRole("slider", { name: "Flyover progress" });
  const pause = controls.getByRole("button", { name: "Pause flyover" });
  const loop = controls.getByRole("button", { name: "Loop flyover" });
  await pause.click();
  await slider.press("Home");
  await slider.press("ArrowRight");
  await expect(slider).toHaveValue("5");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  const max = Number(await slider.getAttribute("max"));
  const bounds = (await slider.boundingBox())!;
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await expect.poll(async () => Number(await slider.inputValue()) / max).toBeCloseTo(.5, 1);
  await expect(controls.getByRole("button", { name: "Play flyover" })).toBeVisible();
  await slider.press("Space");
  await expect(pause).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(controls).toBeInViewport({ ratio: 1 });
  await slider.press("Escape");
  await expect(controls).toBeHidden();
  await expect(page.getByRole("button", { name: "Play replay" })).toBeVisible();
  await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("30");
});

test("adjacent rounds start a flight and allow redirect", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/stint/calendar?circuit=monza&forceFlight=1");
  await page.getByTestId("calendar-race-madrid").click();
  await expect(page.getByTestId("calendar-jet")).toHaveJSProperty("hidden", false);
  await page.getByTestId("calendar-race-baku").click();
  await expect(page.getByTestId("calendar-race-baku")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("calendar-jet")).toHaveJSProperty("hidden", false);
});

test("keyboard search normalizes city accents and keyboard takeover ends flyover", async ({ page }) => {
  await page.goto("/stint/calendar?circuit=monza");
  await page.getByRole("button", { name: "Find a circuit" }).click();
  const search = page.getByRole("searchbox", { name: "Search circuits" });
  await search.fill("sao paulo");
  await search.press("Enter");
  await expect(page.getByRole("region", { name: "Selected circuit" }).getByRole("heading")).toHaveText("Interlagos");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/stint/race/2026/interlagos?source=demo&flyover=1&t=30");
  const flight = page.getByRole("group", { name: "Circuit flyover" });
  await expect(flight).toBeVisible();
  await expect(page.getByTestId("race-map")).toHaveAttribute("data-scene-ready", "complete");
  await page.getByRole("region", { name: /circuit map/i }).press("w");
  await expect(flight).toBeHidden();
  await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("30");
});

test("a selected pin starts the local tour and manual input takes over on the same canvas", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/stint/calendar?circuit=monza");
  const globe = page.getByTestId("season-globe");
  await expect(globe).toHaveAttribute("data-backend", /webgpu|webgl2|canvas2d/);
  const original = await globe.locator("[data-surface] canvas").first().elementHandle();
  await page.getByTestId("venue-monza").click();
  const tour = page.getByRole("group", { name: "Circuit flyover" });
  await expect(tour).toBeVisible();
  await tour.getByRole("button", { name: "Pause flyover" }).click();
  const slider = tour.getByRole("slider");
  await slider.press("Home");
  await slider.press("Shift+ArrowRight");
  await expect(slider).toHaveValue("30");
  await page.mouse.move(710, 390);
  await page.mouse.wheel(0, -150);
  await expect(tour).toBeHidden();
  await expect(page).toHaveURL(/\/stint\/calendar/);
  expect(await original?.evaluate(node => node.isConnected)).toBe(true);
  await page.getByTestId("entire-globe").click();
  await expect(page.getByRole("region", { name: "Selected circuit" })).toHaveCount(0);
});

test("calendar and race share the same GPU canvas through both transitions", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/stint/calendar?circuit=monza");
  const globe = page.getByTestId("season-globe");
  await expect(globe).toHaveAttribute("data-backend", /webgpu|webgl2|canvas2d/);
  const backend = await globe.getAttribute("data-backend");
  test.skip(backend === "canvas2d", "Software fallback uses its own 2D canvases.");
  const stage = "canvas[data-world-stage]";
  const canvas = await globe.locator(stage).elementHandle();
  expect(canvas).toBeTruthy();
  const source = page.getByRole("combobox", { name: "Replay source" });
  if (await source.count()) await source.selectOption("demo");
  await page.getByTestId("open-calendar-race").click();
  await expect(page.getByTestId("race-map")).toHaveAttribute("data-backend", backend!);
  await expect(globe).toHaveCount(0);
  await expect(page.locator(stage)).toHaveCount(1);
  expect(await canvas!.evaluate(node => node === document.querySelector("canvas[data-world-stage]"))).toBe(true);
  await page.getByRole("button", { name: "Stint calendar" }).click();
  await expect(globe).toHaveAttribute("data-backend", backend!);
  await expect(page.getByTestId("race-map")).toHaveCount(0);
  await expect(globe.locator(stage)).toHaveCount(1);
  expect(await canvas!.evaluate(node => node === document.querySelector("canvas[data-world-stage]"))).toBe(true);
});
