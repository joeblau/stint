import { expect, test } from "./fixture";
import type { RaceExtras } from "@stint/replay-core/events";
import type { ReplayManifest } from "@stint/replay-core/history/wire";

test.use({ reducedMotion: "reduce", serviceWorkers: "block" });

test("weather presets work on a phone without inventing demo readings or calls", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/stint/race/2026/monza?source=demo&paused=1");
  const weather = page.getByRole("dialog", { name: "Track weather" });
  await page.getByRole("button", { name: "Track weather" }).click();
  await expect(weather).toContainText("No weather readings");
  await expect(page.getByTestId("weather-source-badge")).toHaveText("SIMULATED");
  await page.getByTestId("weather-override-clear").click();
  await expect(page.getByTestId("weather-overlay")).toHaveCount(0);
  await page.getByTestId("weather-override-overcast").click();
  await expect(page.getByTestId("weather-condition-summary")).toContainText("Overcast");
  await expect(page.getByTestId("weather-overlay")).toHaveCSS("pointer-events", "none");
  await expect(page.getByTestId("weather-overlay")).toHaveAttribute("aria-hidden", "true");
  await page.getByTestId("weather-override-rain").click();
  await expect(page.getByTestId("weather-condition-summary")).toContainText("45%");
  const rain = weather.getByRole("button", { name: "Heavy Rain" });
  await rain.click();
  await expect(rain).toHaveAttribute("aria-pressed", "true");
  await expect(weather).toContainText("Manual override");
  await expect(weather).toContainText("100%");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(weather).toBeInViewport({ ratio: 1 });
  await weather.getByRole("button", { name: "Live Pack" }).click();
  await expect(weather).toContainText("No weather readings");
  await page.keyboard.press("Escape");
  await expect(weather).toBeHidden();
  await page.getByRole("button", { name: "Team radio" }).click();
  await expect(page.getByRole("dialog", { name: "Team radio" })).toContainText("This replay has no team radio.");
});

test("historical flags, overtakes, radio and results follow the replay clock", async ({ page, request }) => {
  const root = "/stint/data/replays/";
  const index = await request.get(root + "index.json");
  test.skip(!index.ok() || (await index.json()).monza !== "historical", "Requires the optional Monza replay.");
  const manifest: ReplayManifest = await (await request.get(root + "monza/manifest.json")).json();
  const extras: RaceExtras = await (await request.get(root + "monza/" + manifest.extras.path)).json();
  const red = extras.raceControl?.find(event => event.message.startsWith("RED FLAG - RACE SUSPENDED"));
  test.skip(!red || !extras.overtakes?.length, "Requires a full Monza pack with race control.");

  const requests: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/replays/monza/audio/")) requests.push(req.url());
  });
  await page.addInitScript(() => {
    // Exercise the verified download path without playing the recording.
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      this.disconnect();
      start.apply(this, args);
      document.documentElement.dataset.radio = "ready";
    };
  });
  await page.goto(`/stint/race/2026/monza?source=historical&paused=1&t=${red!.time + 1}`);
  const banner = page.getByTestId("race-control-banner");
  await expect(banner).toHaveAttribute("data-flag", "red");
  await banner.click();
  const control = page.getByRole("dialog", { name: "Race control" });
  await expect(control).toContainText(red!.message);
  await control.getByRole("button", { name: "Pack Lock" }).click();
  await expect(control).not.toContainText("Final classification");
  await control.getByRole("button", { name: "Overtakes" }).click();
  await control.getByRole("button", { name: / passes / }).last().click();
  await expect(control).toBeHidden();
  const position = page.getByRole("slider", { name: "Replay position" });
  await expect.poll(async () => Number(await position.inputValue())).toBeCloseTo(extras.overtakes[0].time, 5);
  await expect(banner).not.toHaveAttribute("data-flag", "red");

  const radio = page.getByRole("dialog", { name: "Team radio" });
  const openRadio = page.getByRole("button", { name: "Team radio", exact: true });
  if (extras.teamRadio?.length) {
    await openRadio.click();
    await expect(radio).toContainText("No radio calls yet.");
    await page.keyboard.press("Escape");
  }
  await position.press("End");
  await expect.poll(async () => Number(await position.inputValue())).toBeCloseTo(manifest.durationUs / 1e6, 5);
  if (extras.classifications?.length) {
    await page.getByRole("button", { name: "Race control", exact: true }).click();
    await control.getByRole("button", { name: "Pack Lock" }).click();
    await expect(control.getByRole("table", { name: "Final classification" })).toBeVisible();
    await page.keyboard.press("Escape");
  }
  if (manifest.audio.length) {
    await openRadio.click();
    const play = radio.getByRole("button", { name: /^Play .* radio$/ }).first();
    await expect(play).toBeEnabled();
    expect(requests).toHaveLength(0);
    // A response with the correct size but the wrong digest must never reach the player.
    await page.route("**/replays/monza/audio/*", route => {
      const file = manifest.audio.find(item => route.request().url().endsWith(item.path));
      if (!file) throw new Error("Unknown radio clip");
      return route.fulfill({ status: 200, body: Buffer.alloc(file.bytes) });
    }, { times: 2 }); // Reject the cache entry and the one automatic network retry.
    await play.click();
    await expect(radio.getByRole("alert")).toContainText("Couldn’t play");
    await expect(page.locator("html")).not.toHaveAttribute("data-radio", "ready");
    expect(requests).toHaveLength(2);
    await play.click();
    await expect(page.locator("html")).toHaveAttribute("data-radio", "ready");
    await expect(radio.getByRole("alert")).toHaveCount(0);
    await expect(radio.getByText("LIVE", { exact: true }).first()).toBeVisible();
    expect(requests).toHaveLength(3);
    await radio.getByRole("button", { name: /^Stop .* radio$/ }).click();
    await expect(play).toBeEnabled();
  }
});
