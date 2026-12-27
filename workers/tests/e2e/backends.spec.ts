import { circuits } from "@stint/replay-core/catalog";
import { test, expect, requestedBackend } from "./fixture";

const demo = "/stint/race/2026/monza?source=demo&driver=16&t=42.125001&paused=1";

test("the globe and full-field map really use the selected backend", async ({ page }, info) => {
  const backend = requestedBackend(info.project.name);
  await page.goto("/stint/calendar?circuit=monza");
  if (backend === "webgpu") expect(await page.evaluate(() => !!Reflect.get(navigator, "gpu"))).toBe(true);
  await expect(page.getByTestId("season-globe")).toHaveAttribute("data-backend", backend);
  await page.goto(demo);
  const map = page.getByTestId("race-map");
  await expect(map).toHaveAttribute("data-scene-ready", "complete");
  await expect(map).toHaveAttribute("data-backend", backend);
  await expect(map).toHaveAttribute("data-car-count", "22");
  await expect(page.getByTestId("standings-panel").getByRole("listitem")).toHaveCount(22);
  await expect(page.getByTestId("telemetry-gauge")).toBeVisible();
  if (backend === "canvas2d") {
    await page.getByTestId("race-view").click();
    await expect(page.getByText(/This device|Showing the circuit map/).first()).toBeVisible();
    await expect(map).toHaveAttribute("data-backend", backend);
  }
});

test("archive circuits all open interactive full-field simulations", async ({ page }, info) => {
  test.setTimeout(300_000);
  const archive = circuits.filter(c => !c.venue);
  expect(archive).toHaveLength(17);
  for (const { id } of archive) await test.step(id, async () => {
    await page.goto(`/stint/race/2026/${id}?source=demo&paused=1`);
    const map = page.getByTestId("race-map");
    await expect(map).toHaveAttribute("data-circuit", id);
    await expect(map).toHaveAttribute("data-scene-ready", "complete");
    await expect(map).toHaveAttribute("data-backend", requestedBackend(info.project.name));
    await expect(map).toHaveAttribute("data-car-count", "22");
    await expect(page.getByTestId("race-view")).toHaveCount(0);
    await page.getByTestId("follow-toggle").click();
    await expect(page.getByTestId("follow-toggle")).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("region", { name: /circuit map/i }).press("w");
    await expect(page.getByTestId("follow-toggle")).toHaveAttribute("aria-pressed", "false");
  });
});

test.describe("iPad gestures", () => {
  test.use({ hasTouch: true, viewport: { width: 1180, height: 820 } });
  test("two-finger pinch breaks follow without seeking or deselecting", async ({ page, context, browserName }) => {
    await page.goto(demo + "&follow=1");
    const toggle = page.getByTestId("follow-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("race-map")).toHaveAttribute("data-scene-ready", "complete");
    if (browserName === "chromium") {
      const cdp = await context.newCDPSession(page);
      const fingers = (spread: number) => [-1, 1].map((sign, id) => ({ x: 600 + spread * sign, y: 420, id }));
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(30) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(95) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
    } else {
      // WebKit's desktop runner only exposes a single Playwright touch point.
      await page.getByRole("region", { name: /circuit map/i }).evaluate(map => {
        for (const [type, scale] of [["gesturestart", 1], ["gesturechange", 1.6]] as const) {
          const event = new MouseEvent(type, { clientX: 600, clientY: 420, cancelable: true });
          Object.assign(event, { scale });
          map.dispatchEvent(event);
        }
      });
    }
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("42.125001");
  });
});

test("an unusable WebGPU canvas opens the 3D replay on a fresh WebGL2 canvas", async ({ page }, info) => {
  test.skip(info.project.name !== "chromium-webgpu", "Requires an initially available WebGPU adapter");
  test.setTimeout(150_000);
  await page.addInitScript(() => {
    const prototype = Reflect.get(window, "GPUCanvasContext").prototype;
    const configure = prototype.configure;
    prototype.configure = function (this: { canvas: HTMLCanvasElement | OffscreenCanvas }, options: unknown) {
      if (this.canvas instanceof HTMLCanvasElement && this.canvas.hasAttribute("data-world-stage")) {
        Reflect.set(window, "failedStageCanvas", this.canvas);
        throw new DOMException("The presentation surface is unavailable.", "OperationError");
      }
      return configure.call(this, options);
    };
  });
  await page.goto(demo + "&camera=chase");
  const venue = page.locator("[data-venue=monza]");
  await expect(venue).toHaveAttribute("data-scene-ready", "complete", { timeout: 120_000 });
  const canvas = venue.locator("canvas[data-world-stage]");
  await expect(canvas).toHaveAttribute("data-backend", "webgl2");
  expect(await canvas.evaluate(element => {
    const failed = Reflect.get(window, "failedStageCanvas");
    return failed instanceof HTMLCanvasElement && !failed.isConnected && failed !== element;
  })).toBe(true);
  await expect(venue).toHaveAttribute("data-car-count", "22");
  await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("42.125001");
});

test("unexpected device loss rebuilds once then falls back without disturbing the clock", async ({ page }, info) => {
  const backend = requestedBackend(info.project.name);
  test.skip(typeof backend !== "string" || backend === "canvas2d", "Explicit GPU backend only");
  test.setTimeout(180_000);
  await page.goto(demo + "&camera=chase");
  const venue = page.locator("[data-venue=monza]");
  const canvas = venue.locator("canvas");
  const lose = async (expectedBackend: string | RegExp) => {
    await expect(venue).toHaveAttribute("data-scene-ready", "complete", { timeout: 80_000 });
    await expect(canvas).toHaveAttribute("data-backend", expectedBackend);
    await canvas.evaluate((element: HTMLCanvasElement) => {
      element.dataset.lost = "1";
      if (element.dataset.backend === "webgpu")
        (window as unknown as { loseTestGPU(): void }).loseTestGPU();
      else element.getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext();
    });
  };
  await lose(backend);
  await expect(canvas).not.toHaveAttribute("data-lost", "1");
  await lose("webgl2");
  await expect(page.getByTestId("race-map")).toHaveAttribute("data-scene-ready", "complete");
  await expect(page.getByText(/Graphics were interrupted|Showing the circuit map/).first()).toBeVisible();
  await expect(page.getByTestId("driver-LEC")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("42.125001");
});

test("circuit film exits to chase after thirty seconds of replay time", async ({ page }, info) => {
  test.skip(requestedBackend(info.project.name) === "canvas2d", "3D only");
  test.setTimeout(150_000);
  await page.goto(demo + "&camera=chase");
  const venue = page.locator("[data-venue=monza]");
  await expect(venue).toHaveAttribute("data-scene-ready", "complete", { timeout: 90_000 });
  const speed = page.getByRole("button", { name: "Playback speed" });
  await speed.click();
  await speed.click();
  await page.getByRole("button", { name: "Play circuit film" }).click();
  await expect(venue).toHaveAttribute("data-lens", "film");
  const time = async () => Number(await page.getByRole("slider", { name: "Replay position" }).inputValue());
  const start = await time();
  await expect(venue).toHaveAttribute("data-lens", "chase", { timeout: 55_000 });
  expect(await time() - start).toBeGreaterThan(27);
});

test("reduced motion suppresses film and adjacent-round jet", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/stint/calendar?circuit=monza");
  await page.getByTestId("calendar-race-madrid").click();
  await expect(page.getByTestId("calendar-jet")).toBeHidden();
  if (requestedBackend(info.project.name) === "canvas2d") return;
  await page.goto(demo + "&camera=film");
  await expect(page.locator("[data-venue=monza]")).toHaveAttribute("data-lens", "chase");
  await expect(page.getByRole("button", { name: "Play circuit film" })).toHaveCount(0);
});
