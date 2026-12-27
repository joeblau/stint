import { expect as assertion, test } from "./fixture";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { circuitHash } from "@stint/replay-core/history/native";
import type { Track } from "@stint/replay-core/types";

const expect = assertion.configure({ timeout: 60_000 });

test.use({ viewport: { width: 1366, height: 800 }, reducedMotion: "reduce" });

test("a cancelled and damaged download can resume, play offline and be removed", async ({ page, context, request }) => {
  test.setTimeout(240_000);
  const { dataRoot: root }: { dataRoot: string } = await (await request.get("/stint/shell.json")).json();
  const index = await (await request.get(root + "/replays/index.json")).json();
  const id = ["monza", "monaco"].find(key => index[key] === "preview") ?? "";
  test.skip(!id, "A short Monza or Monaco preview is required.");
  await page.goto("/stint/calendar?circuit=" + id);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 60_000 });
  const card = page.getByRole("region", { name: "Selected circuit" });
  const button = (label: string) => card.getByRole("button", { name: new RegExp(label) });
  await expect(button("Save offline")).toBeVisible();

  // Simulate a full device without consuming disk or changing user quotas.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { estimate: async () => ({ usage: 1, quota: 1 }) },
    });
  });
  await button("Save offline").click();
  await expect(button("Free storage")).toBeVisible();
  await page.evaluate(() => { Reflect.deleteProperty(navigator, "storage"); });

  // Hold the first binary until cancellation, then damage it on the next
  // attempt. Intercept in the page so the actual service worker stays active.
  await page.evaluate(() => {
    const network = window.fetch;
    window.fetch = (async (url, init) => {
      if (init?.cache === "no-store" && String(url).includes("/chunks/")) {
        document.body.dataset.blocked = "true";
        const signal = init.signal!;
        signal.throwIfAborted();
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return network(url, init);
    }) as typeof fetch;
  });
  await button("Resume download").click();
  await page.waitForFunction(() => document.body.dataset.blocked === "true", null, { timeout: 45_000 });
  await button("Cancel download").click();
  await expect(button("Resume download")).toBeVisible();
  await page.reload();
  await expect(button("Resume download")).toBeVisible();
  await page.evaluate(() => {
    const network = window.fetch;
    window.fetch = (async (url, init) => {
      if (init?.cache === "no-store" && String(url).includes("/chunks/")) {
        window.fetch = network;
        const response = await network(url, init);
        const bytes = new Uint8Array(await response.arrayBuffer());
        bytes[0] ^= 1;
        return new Response(bytes);
      }
      return network(url, init);
    }) as typeof fetch;
  });
  await button("Resume download").click();
  await expect(button("integrity check")).toBeVisible();
  await button("Resume download").click();
  await expect(button("Remove offline copy")).toBeVisible({ timeout: 45_000 });

  // Losing a file after a completed save must surface a recoverable draft.
  expect(await page.evaluate(async ({ root, id }) => {
    const manifest = await (await fetch(root + "/replays/" + id + "/manifest.json")).json();
    const hash = manifest.chunks[0].sha256;
    if (await (await caches.open("stint-content-v1")).delete("/stint/_content/" + hash)) return true;
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("stint");
    await (await dir.getDirectoryHandle("content")).removeEntry(hash);
    return true;
  }, { root, id })).toBe(true);
  await page.reload();
  await button("Resume download").click();
  await expect(button("Remove offline copy")).toBeVisible();

  await context.setOffline(true);
  await page.goto("/stint/calendar?circuit=" + id);
  await expect(button("Remove offline copy")).toBeVisible();
  expect(await page.evaluate(async data => {
    const response = await fetch(data + "/audio/Grandstand.wav", { headers: { Range: "bytes=1-15" } });
    return [response.status, (await response.arrayBuffer()).byteLength];
  }, root)).toEqual([206, 15]);
  expect(await page.evaluate(async data => {
    const response = await fetch(data + "/audio/Grandstand.wav", { headers: { Range: "bytes=999999999-" } });
    return response.status;
  }, root)).toEqual(416);
  // Close cameras load their own cockpit, high-detail livery and scenery
  // lazily. Verify these even on headless devices without a WebGL context.
  expect(await page.evaluate(async ({ data, id }) => {
    const venue = await (await fetch(data + "/venues/" + id + "/manifest.json")).json();
    const cars = await (await fetch(data + "/cars/manifest.json")).json();
    const files: { path: string; bytes: number }[] = [...venue.files, ...cars.files];
    const missing: string[] = [];
    for (let i = 0; i < files.length; i += 5) {
      await Promise.all(files.slice(i, i + 5).map(async ({ path, bytes }) => {
        if (path.endsWith(".txt")) return;
        const response = await fetch(data + "/" + path);
        if (!response.ok || (await response.arrayBuffer()).byteLength !== bytes) missing.push(path);
      }));
    }
    return missing;
  }, { data: root, id })).toEqual([]);

  await page.goto("/stint/race/2026/" + id + "?source=preview&t=75&paused=1");
  await expect(page.getByTestId("standings-panel")).toContainText("Opening laps");
  await expect(page.getByRole("slider", { name: "Replay position" })).toHaveValue("75");
  await page.getByRole("button", { name: "Stint calendar" }).click();
  await button("Remove offline copy").click();
  await button("Confirm removal").click();
  await expect(button("Save offline")).toBeVisible();
  expect(await page.evaluate(async () => (await (await caches.open("stint-content-v1")).keys()).length)).toBe(0);

  // A second route was never opened or saved. The shell still supports
  // simulated races on builds that include the local track surveys.
  if (root.startsWith("/")) {
    await page.goto("/stint/race/2026/imola?source=demo&paused=1");
    await expect(page.getByTestId("standings-panel")).toContainText("Demo");
  }
});

test("local preview and locked .stintpack can be imported without uploading private files", async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const root: string = (await (await request.get("/stint/shell.json")).json()).dataRoot;
  const track: Track = JSON.parse(await readFile(resolve("workers/public/data/tracks/monza.json"), "utf-8"));
  const fixture = info.outputPath("2025-monza.stintpack");
  await mkdir(fixture, { recursive: true });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const circuit = track.points.map(({ x, z }) => ({
    latitude: track.origin.lat - z / track.origin.latMetersPerDeg,
    longitude: track.origin.lon + x / track.origin.lonMetersPerDeg,
  }));
  const driver = { name: "Lando Norris", id: "NOR", team: "McLaren", number: 1, color: "#FF8800" };
  const samples = circuit.slice(0, 41).map((p, i) => ({ ...p, time: i / 10, heading: 6, racePosition: 1 }));
  const native = { sessionKey: 1, version: 1, year: 2025, downloadedAt: 789004800, circuitID: "monza" };
  const replay = JSON.stringify({ ...native, replay: { version: 1, title: "Private session", trajectoryVersion: 2,
    startDate: 789004800, circuit, recordings: [{ driver, samples }] } });
  await writeFile(join(fixture, "replay.json"), replay);
  await writeFile(join(fixture, "extras.json"), "{}");
  await writeFile(join(fixture, "motion.bin"), "stale native motion");
  await writeFile(join(fixture, "manifest.json"), JSON.stringify({
    ...native, circuitSHA256: await circuitHash(circuit), locked: true, raceName: "Private session",
    replaySHA256: digest(replay), extrasSHA256: digest("{}"), audioChecksums: {}, motionSHA256: digest("original"),
    trajectoryVersion: 2, roadSHA256: track.roadSHA256, lineSHA256: track.lineSHA256,
  }));
  await page.goto("/stint/calendar");
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 60_000 });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Data & Storage" }).click();
  const dashboard = page.getByRole("region", { name: "Offline and storage" });
  const choose = (path: string) => dashboard.locator("input[type=file]").setInputFiles(path);
  const privateRequests: string[] = [];
  page.context().on("request", req => {
    if (req.serviceWorker() && req.url().includes("replays/2025-monza/")) privateRequests.push(req.url());
  });
  await choose(resolve("tools/web-export/replays/fixtures/monza"));
  await expect(dashboard).toContainText("preview · ");
  // Hold a public scene request so cancellation happens after confirmation.
  await page.evaluate(() => {
    const network = window.fetch;
    window.fetch = (async (url, init) => {
      if (String(url).endsWith("/venues/monza/manifest.json") && init?.signal) {
        window.fetch = network;
        const signal = init.signal;
        document.body.dataset.importBlocked = "true";
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return network(url, init);
    }) as typeof fetch;
  });
  await dashboard.getByRole("button", { name: "Import replay" }).click();
  await page.waitForFunction(() => document.body.dataset.importBlocked === "true");
  await expect(dashboard.getByRole("progressbar", { name: "Import progress" })).toBeVisible();
  await dashboard.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dashboard.getByRole("button", { name: "Choose replay folder" })).toBeEnabled();
  await expect(dashboard.getByRole("alert")).toHaveCount(0);
  await choose(resolve("tools/web-export/replays/fixtures"));
  await dashboard.getByRole("button", { name: "Import replay" }).click();
  await expect(dashboard.getByRole("button", { name: "Open race" })).toHaveCount(1);
  await choose(fixture);
  await expect(dashboard).toContainText("Private session");
  await dashboard.getByRole("checkbox", { name: /verify the original motion.bin/ }).check();
  await dashboard.getByRole("button", { name: "Import replay" }).click();
  await expect(dashboard.getByRole("alert")).toContainText("motion.bin failed its integrity check");
  await choose(fixture);
  await dashboard.getByRole("button", { name: "Import replay" }).click();
  await expect(dashboard.getByRole("button", { name: "Open race" })).toHaveCount(2);
  const status = await page.evaluate(async root => {
    const url = root + "/replays/2025-monza/";
    const response = await fetch(url + "manifest.json");
    const manifest = await response.json();
    const chunk = manifest.chunks[0];
    const key = "/stint/_content/" + chunk.sha256;
    if (!await (await caches.open("stint-content-v1")).delete(key)) {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("stint");
      await (await dir.getDirectoryHandle("content")).removeEntry(chunk.sha256);
    }
    return (await fetch(url + chunk.path, { cache: "reload" })).status;
  }, root);
  expect(status).toBe(409);
  expect(privateRequests).toEqual([]);
  await dashboard.getByRole("button", { name: "Clear all offline storage" }).click();
  await dashboard.getByRole("button", { name: "Confirm removal" }).click();
  await expect(dashboard).toContainText("No saved circuits");
});
