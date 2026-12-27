import { createHash } from "node:crypto";
import sharp from "sharp";
import { expect, test, requestedBackend, type Page } from "./fixture";
import type { ReplayManifest } from "@stint/replay-core/history/wire";

// Immutable session times, in microseconds. The historical captures include the
// pit branch at Yas Marina, which is absent from a racing-line-only demo.
const scenes = [
  { id: "monza", title: "start", driver: "LEC", time: 0 },
  { id: "monaco", title: "tunnel", driver: "ALB", time: 53_400_000 },
  { id: "spafrancorchamps", title: "eau-rouge", driver: "LEC", time: 18_700_000 },
  { id: "yasmarina", title: "pit-underpass", driver: "LEC", time: 3_501_000_000 },
  { id: "miami", title: "wet", driver: "ANT", time: 45_125_000 },
  { id: "lasvegas", title: "night", driver: "VER", time: 71_250_000 },
];

const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

// Some Monza exports start on the grid without a release signal. Add a known
// test signal to those packs and re-sign the fixture, retaining integrity checks.
async function gridLights(page: Page) {
  const path = "/stint/data/replays/monza/manifest.json";
  const response = await page.request.get(path);
  if (!response.ok()) throw Error("Missing Monza QA fixture");
  const url = new URL(response.url());
  const manifest: ReplayManifest = await response.json();
  const extrasURL = new URL(manifest.extras.path, url).href;
  const extras = await (await page.request.get(extrasURL)).json();
  if (extras.startingRedsUntil) return;
  const body = JSON.stringify({ ...extras, startingRedsUntil: 0.294 });
  await page.route(extrasURL, request => request.fulfill({ body, contentType: "application/json" }));
  manifest.extras = { ...manifest.extras, bytes: Buffer.byteLength(body), sha256: digest(body) };
  manifest.revision = "";
  manifest.revision = digest(JSON.stringify(manifest));
  await page.route(url.href, route => route.fulfill({ json: manifest }));
}

test.use({
  viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, serviceWorkers: "block",
  reducedMotion: "no-preference", timezoneId: "UTC", locale: "en-US",
});
for (const { id, title, driver, time } of scenes) {
  test(`matched frame · ${id} ${title}`, async ({ page }, info) => {
    test.setTimeout(180_000);
    const backend = requestedBackend(info.project.name);
    await page.addInitScript(photorealReplay => localStorage.setItem("stint:preferences:v1",
      JSON.stringify({ quality: "high", photorealReplay, autoHide: false })), backend === "webgpu");
    if (id === "monza") await gridLights(page);
    const params = new URLSearchParams({
      camera: "chase", driver, paused: "1", t: String(time / 1e6), source: id === "monaco" ? "preview" : "historical",
    });
    await page.goto(`/stint/race/2026/${id}?${params}`);
    const venue = page.locator(`[data-venue="${id}"]`);
    await page.locator('[data-venue][data-scene-ready="complete"], [role="alertdialog"][open], [data-testid="race-map"][data-scene-ready="complete"]')
      .first().waitFor({ timeout: 120_000 });
    await expect(venue).toHaveAttribute("data-scene-ready", "complete");
    await expect(venue.locator("canvas")).toHaveAttribute("data-backend", backend);
    await expect(venue).toHaveAttribute("data-lens", "chase");
    await expect(venue).toHaveAttribute("data-clearance", /^(clear|exempt)$/);
    expect(Number(await venue.getAttribute("data-fov"))).toBeGreaterThan(0);
    const cars = Number(await venue.getAttribute("data-car-count"));
    expect(cars).toBeGreaterThan(0);
    if (id === "monza") {
      expect(cars).toBe(22);
      await expect(page.getByRole("img", { name: "Starting lights red" }).locator("i")).toHaveCount(5);
    }
    if (id === "monaco" || id === "miami") {
      await page.getByRole("button", { name: "Track weather" }).click();
      const rain = page.getByRole("button", { name: /Heavy rain/i });
      await rain.click();
      await expect(rain).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
    }
    if (id === "lasvegas") {
      const lighting = page.getByRole("button", { name: "Map lighting" });
      await lighting.click();
      await page.getByRole("button", { name: "Night" }).click();
      await expect(lighting).toHaveAttribute("aria-description", "Night");
      await page.keyboard.press("Escape");
    }
    await expect(page.getByTestId("driver-" + driver)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Play replay", exact: true })).toHaveAttribute("aria-busy", "false");
    const slider = page.getByRole("slider", { name: "Replay position" });
    expect(Math.round(Number(await slider.inputValue()) * 1e6)).toBe(time);
    // Exclude HUD, loading notices and live clocks, keeping scene composition intact.
    await page.addStyleTag({ content: "body * {visibility:hidden!important} [data-venue], [data-venue] canvas {visibility:visible!important}" });
    // Wait for the paused frame with the new lighting/weather to reach the
    // compositor. A paint callback alone can precede GPU submission completion.
    await venue.locator("canvas").evaluate(async (canvas: HTMLCanvasElement) => {
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await frame();
      if (canvas.dataset.backend === "webgpu") {
        const context = canvas.getContext("webgpu") as unknown as {
          getConfiguration(): { device: { queue: { onSubmittedWorkDone(): Promise<void> } } };
        };
        await context.getConfiguration().device.queue.onSubmittedWorkDone();
      } else canvas.getContext("webgl2")!.finish();
      await frame();
    });
    const pausedTime = await page.locator('input[aria-label="Replay position"]').inputValue();
    expect(Math.round(Number(pausedTime) * 1e6)).toBe(time);
    const png = await page.screenshot({ animations: "disabled" });
    const luma = await sharp(png).greyscale().raw().toBuffer();
    const histogram = new Uint32Array(16);
    for (const value of luma) histogram[value >> 4]++;
    expect(histogram.filter(n => n > luma.length / 1000).length).toBeGreaterThan(2);
    // Overcast daylight has no solar disc. A white road and bodywork indicate
    // the meter clipped the wet-surface reflections before the display transform.
    if (id === "miami") expect(histogram[15] / luma.length).toBeLessThan(.08);
    if (id === "monaco") {
      // This patch covers the right rear slick in the fixed ALB chase shot.
      // A roof leaking outdoor IBL into the car drives its mean above 210.
      const slick = await sharp(png).extract({ left: 727, top: 460, width: 27, height: 54 })
        .greyscale().raw().toBuffer();
      expect(slick.reduce((sum, value) => sum + value, 0) / slick.length).toBeLessThan(150);
    }
    expect(png).toMatchSnapshot(`${id}-${title}.png`, { threshold: 0.15, maxDiffPixelRatio: 0.015 });
  });
}
