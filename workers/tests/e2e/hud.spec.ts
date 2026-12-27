import { expect, test } from "./fixture";

const race = "/stint/race/2026/monza?source=demo&driver=LEC&paused=1&t=103.6";
test.use({ viewport: { width: 1366, height: 768 }, reducedMotion: "reduce" });

test("standings select drivers and persist unit, column and favorite order", async ({ page }) => {
  await page.goto(race);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const tower = page.getByTestId("standings-panel");
  await expect(tower).toHaveCSS("width", "245px");
  await expect(page.getByTestId("telemetry-gauge")).toHaveCSS("width", "210px");
  await page.setViewportSize({ width: 760, height: 768 });
  await expect(tower).toHaveCSS("width", "155px");
  await expect(page.getByTestId("telemetry-gauge")).toHaveCSS("width", "170px");
  await page.setViewportSize({ width: 1280, height: 768 });
  await expect(tower.getByRole("listitem")).toHaveCount(22);
  await expect(tower).toBeInViewport();
  await page.getByTestId("driver-HAM").click();
  await expect(page.getByTestId("driver-HAM")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("telemetry-gauge")).toHaveAccessibleName("Lewis Hamilton telemetry");
  await expect(page.getByTestId("telemetry-gauge")).toHaveAccessibleDescription(/kilometers per hour.*RPM.*Gear.*BOOST.*Throttle.*Brake/);
  await expect(button("Speed unit")).toContainText("km/h");
  await button("Speed unit").click();
  await button("Interval").click();
  await expect(tower).toHaveAttribute("data-column", "interval");

  await button("More columns").click();
  const picker = page.getByRole("dialog", { name: "Standings columns" });
  await expect(picker.getByRole("listitem")).toHaveCount(9);
  await button("Add Laps to favorites").click();
  const laps = picker.getByRole("slider", { name: "Reorder Laps" });
  await expect(laps).toHaveAttribute("aria-valuenow", "4");
  await laps.press("ArrowUp");
  await expect(laps).toHaveAttribute("aria-valuenow", "3");
  await laps.dragTo(picker.getByRole("slider", { name: "Reorder Gap" }));
  await expect(laps).toHaveAttribute("aria-valuenow", "1");
  await page.getByTestId("standings-column-row-laps").click();
  await expect(picker).toHaveCount(0);

  await page.reload();
  await expect(button("Speed unit")).toContainText("mph");
  await expect(tower).toHaveAttribute("data-column", "laps");
  const bar = page.getByRole("group", { name: "Timing column" });
  await expect(bar.getByRole("button").first()).toHaveAccessibleName("Laps");
  await button("More columns").click();
  await button("Reset order").click();
  await page.getByTestId("standings-column-row-sectors").click();
  await expect(tower).toHaveAttribute("data-column", "sectors");
  await expect(bar.getByRole("button").first()).toHaveAccessibleName("Gap");
});

test("scrubbing seeks precisely, preserves paused state and resumes a playing race", async ({ page }) => {
  await page.goto(race);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByRole("slider", { name: "Replay position" });
  await expect(input).toBeInViewport();
  await expect(input).toHaveCSS("touch-action", "none");
  const time = async () => Number(await input.inputValue());
  const duration = Number(await input.getAttribute("max"));
  await input.press("ArrowRight");
  await expect.poll(time).toBeCloseTo(108.6);
  await button("Restart replay").click();
  await expect.poll(time).toBe(0);
  for (const rate of ["2×", "4×", "0.5×", "1×"]) {
    await button("Playback speed").click();
    await expect(button("Playback speed")).toHaveText(rate);
  }

  const bounds = (await input.boundingBox())!;
  const drag = async (from: number, to: number) => {
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(bounds.x + bounds.width * from, y);
    await page.mouse.down();
    await expect(button("Play replay")).toBeVisible();
    await page.mouse.move(bounds.x + bounds.width * to, y, { steps: 5 });
    await page.mouse.up();
  };
  await drag(.15, .7);
  await expect.poll(async () => Math.abs(await time() / duration - .7)).toBeLessThan(.03);
  await button("Play replay").click();
  await expect(button("Pause replay")).toBeVisible();
  await drag(.7, .35);
  await expect(button("Pause replay")).toBeVisible();
  await button("Pause replay").click();
  await expect.poll(async () => await time() / duration).toBeLessThan(.5);
});

test("phone standings, map appearance and follow controls fit portrait and landscape", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(race);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const tower = page.getByTestId("standings-panel");
  await expect(tower).toHaveAttribute("data-expanded", "false");
  await expect(tower).toBeInViewport();
  await button("Show standings").click();
  await page.getByTestId("driver-HAM").click();
  await expect(tower).toHaveAttribute("data-expanded", "false");
  await expect(page.getByTestId("telemetry-gauge")).toHaveAccessibleName("Lewis Hamilton telemetry");
  await button("Map appearance").click();
  await button("Tilt map").click();
  await page.keyboard.press("Escape");
  await expect(button("Toggle map tilt")).toHaveAttribute("aria-pressed", "true");
  await button("Follow car").click();
  await button("Zoom out").click();

  await page.setViewportSize({ width: 844, height: 390 });
  await button("Map lighting").click();
  await button("Night").click();
  await expect(button("Night")).toHaveAttribute("aria-pressed", "true");
  await button("Close lighting").click();
  await expect(button("Show standings")).toBeInViewport();
  await expect(page.getByRole("slider", { name: "Replay position" })).toBeInViewport();
});

test("idle controls leave the focus order and wake on pointer input", async ({ page }) => {
  await page.goto(race);
  const toggle = page.getByTestId("hud-auto-hide");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[inert]").filter({ has: toggle })).toHaveCount(1, { timeout: 8_000 });
  await page.mouse.move(550, 310);
  await expect(page.locator("[inert]").filter({ has: toggle })).toHaveCount(0);
  await expect(toggle).toBeInViewport();
});

test("a user gesture starts the 48 kHz worklet and mute leaves transport active", async ({ page }) => {
  await page.addInitScript(() => {
    const Node = window.AudioWorkletNode;
    if (!Node) return;
    window.AudioWorkletNode = class extends Node {
      constructor(...args: ConstructorParameters<typeof Node>) {
        super(...args);
        document.documentElement.dataset.workletRate = String(this.context.sampleRate);
      }
    };
  });
  await page.goto(race);
  const sound = page.getByRole("button", { name: "Race sound", exact: true });
  await page.getByTestId("engine-sound").click();
  await page.getByRole("button", { name: "Play replay" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-worklet-rate", "48000");
  await expect(sound).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("m");
  await expect(sound).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Pause replay" }).click();
  await expect(page.getByRole("button", { name: "Play replay" })).toBeVisible();
});
