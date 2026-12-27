import { expect, test } from "./fixture";

type ResourceStats = {
  geometries: number;
  textures: number;
  renderTargets: number;
  activeListeners: number;
  fleets: number;
};

test("12 map and venue round trips retain the same fleet and release transient GPU resources", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "chromium-webgpu", "WebGPU resource accounting");
  test.setTimeout(300_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() =>
    localStorage.setItem("stint:preferences:v1", JSON.stringify({ autoHide: false, quality: "low" })),
  );
  const cars: string[] = [];
  page.on("request", (request) => {
    if (/\/cars\/.*\.(glb|ktx2|webp|png)$/.test(request.url())) cars.push(request.url());
  });
  await page.goto("/stint/race/2026/monza?source=demo&paused=1&driver=16&t=42.125001");
  const map = page.getByTestId("race-map");
  const venue = page.locator("[data-venue=monza]");
  const canvas = page.locator("canvas[data-backend=webgpu]");
  const slider = page.getByRole("slider", { name: "Replay position" });
  const complete = async () => {
    await expect(map).toHaveAttribute("data-scene-ready", "complete", { timeout: 45_000 });
    await expect(map).toHaveAttribute("data-backend", "webgpu");
    await expect(map).toHaveAttribute("data-car-count", "22");
    // Allow post-upload invalidations to reach the presented frame.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
  };
  await complete();
  await canvas.evaluate((el) => el.setAttribute("data-soak", "original"));
  const samples: ResourceStats[] = [];
  for (let cycle = 1; cycle <= 12; cycle++)
    await test.step("Round trip " + cycle, async () => {
      await page.keyboard.press("c");
      await expect(venue).toHaveAttribute("data-scene-ready", "complete", { timeout: 80_000 });
      await expect(venue).toHaveAttribute("data-lens", "chase");
      await expect(canvas).toHaveAttribute("data-soak", "original");
      await expect(slider).toHaveValue("42.125001");
      await page.keyboard.press("Escape");
      await complete();
      await expect(canvas).toHaveAttribute("data-soak", "original");
      await expect(slider).toHaveValue("42.125001");
      await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
      const stats = await page.evaluate(() =>
        (
          window as Window & { __stintViewport?: { getResourceStats(): ResourceStats } }
        ).__stintViewport!.getResourceStats(),
      );
      expect(stats.fleets).toBe(1);
      samples.push(stats);
    });
  await info.attach("resource-stats", { body: JSON.stringify(samples), contentType: "application/json" });
  for (const name of ["geometries", "textures", "renderTargets", "activeListeners"] as const) {
    expect(samples[11][name], name).toBeLessThanOrEqual(samples[1][name]);
  }
  expect(cars.length).toBeGreaterThan(0);
  expect(new Set(cars).size).toBe(cars.length);
});

test("C cycles the five broadcast lenses and returns to the paused map", async ({ page }, info) => {
  test.skip(info.project.name !== "chromium-webgpu", "Requires a venue renderer");
  test.setTimeout(120_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/stint/race/2026/monza?source=demo&paused=1&driver=16&t=42.125001");
  const map = page.getByTestId("race-map");
  const venue = page.locator("[data-venue=monza]");
  await expect(map).toHaveAttribute("data-scene-ready", "complete", { timeout: 45_000 });
  for (const lens of ["chase", "onboard", "trackside", "aerial", "rearQuarter"]) {
    await page.keyboard.press("c");
    await expect(venue).toHaveAttribute("data-lens", lens);
    await expect(venue).toHaveAttribute("data-scene-ready", "complete", { timeout: 60_000 });
  }
  await page.keyboard.press("c");
  await expect(map).toHaveAttribute("data-scene-ready", "complete", { timeout: 45_000 });
  await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("42.125001");
  await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
});
