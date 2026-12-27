import { chromium, webkit } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { handles, type HeapSample, type Report } from "@stint/scene/bench/probe";
import { evaluate } from "./check-budgets";
import { installWorkletTrace } from "./worklet-trace";

const quick = process.argv.includes("--quick");
const safari = process.argv.includes("--webkit");
const browser = safari ? await webkit.launch() : await chromium.launch({
  channel: "chromium", args: ["--enable-unsafe-webgpu", ...(process.platform === "darwin" ? ["--use-angle=metal", "--ignore-gpu-blocklist"] : []), "--enable-precise-memory-info"],
});
const url = new URL("/stint/race/2026/monza", process.env.STINT_BASE_URL || "http://127.0.0.1:20000");
url.search = "source=historical&paused=1&bench=1&onboardingCompleted=1";
if (quick) url.searchParams.set("quick", "1");
if (safari) url.searchParams.set("webkit", "1");
if (process.env.STINT_PIPELINE_STATS === "1") url.searchParams.set("pipelineStats", "1");
const failures: string[] = [];
try {
  const page = await browser.newPage({
    deviceScaleFactor: 2, viewport: { width: 1440, height: 900 }, serviceWorkers: "block",
  });
  page.on("pageerror", error => {
    failures.push(error.message);
    console.error(error);
  });
  page.on("console", message => {
    if (message.text().startsWith("Stint benchmark · ")) console.log(message.text());
    if (message.type() === "error") {
      failures.push(message.text());
      console.error(message.text());
    }
    if (message.type() === "warning" && message.text().startsWith("Stint")) console.warn(message.text());
  });
  await page.addInitScript(() => {
    const watch = new MutationObserver(() => {
      const button = document.querySelector("[data-stint-benchmark]");
      if (!button) return;
      watch.disconnect();
      const report = () => console.info("Stint benchmark · " + button.textContent);
      report();
      new MutationObserver(report).observe(button, { childList: true, characterData: true, subtree: true });
    });
    watch.observe(document, { childList: true, subtree: true });
  });
  let finishTrace: Awaited<ReturnType<typeof installWorkletTrace>> | undefined;
  if (!safari) {
    const cdp = await page.context().newCDPSession(page);
    finishTrace = await installWorkletTrace(page,cdp);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, downloadThroughput: 20_000_000 / 8, uploadThroughput: -1, latency: 50,
    });
    const requests = new Map<string, { bytes: number; deferred: boolean }>();
    cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
      if (/^https?:/.test(request.url)) requests.set(requestId, {
        bytes: 0, deferred: /\/(surroundings|stands|city|forest)[-.]/.test(request.url),
      });
    });
    cdp.on("Network.dataReceived", ({ requestId, encodedDataLength }) => {
      const record = requests.get(requestId);
      if (record) record.bytes += encodedDataLength;
    });
    cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
      const record = requests.get(requestId);
      if (record) record.bytes = encodedDataLength;
    });
    await page.exposeFunction("__stintColdComplete", async () => {
      let bytes = 0, deferred = 0;
      for (const record of requests.values()) {
        if (record.deferred) deferred += record.bytes;
        else bytes += record.bytes;
      }
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false, downloadThroughput: -1, uploadThroughput: -1, latency: 0,
      });
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
      console.log("First frame drawn, starting stress test");
      return { bytes, deferred };
    });
    await page.exposeFunction("__stintCollectHeap", async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      const heapBytes = (await cdp.send("Runtime.getHeapUsage")).usedSize;
      const retained = {} as NonNullable<HeapSample["retained"]>;
      // Query live instances without keeping strong references between snapshots.
      const objectGroup = "stint-memory";
      try {
        for (const kind of handles) {
          const proto = await cdp.send("Runtime.evaluate", { expression: kind + ".prototype", objectGroup });
          if (!proto.result.objectId) throw Error("Missing prototype " + kind);
          const { objects } = await cdp.send("Runtime.queryObjects", {
            prototypeObjectId: proto.result.objectId, objectGroup,
          });
          const count = await cdp.send("Runtime.callFunctionOn", {
            objectId: objects.objectId!, functionDeclaration: "function () { return this.length; }", returnByValue: true,
          });
          retained[kind] = Number(count.result.value);
        }
      } finally {
        await cdp.send("Runtime.releaseObjectGroup", { objectGroup });
      }
      return { heapBytes, retained };
    });
  }
  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const status = page.locator('[data-stint-benchmark="ready"], [data-stint-benchmark="failed"]');
  await status.waitFor({ timeout: 300_000 });
  if (await status.isEnabled()) await status.click();
  const report = await page.evaluate(() =>
    (window as unknown as { __stintBench: { result: Promise<Report> } }).__stintBench.result).catch(async error => {
    if (!page.isClosed()) console.error(await page.evaluate(() => ({
      hidden: document.hidden,
      lens: document.querySelector<HTMLElement>("[data-venue]")?.dataset.lens,
      cars: document.querySelector<HTMLElement>("[data-venue]")?.dataset.carCount,
      time: document.querySelector<HTMLInputElement>('input[aria-label="Replay position"]')?.value,
      paused: !!document.querySelector('button[aria-label="Play"]'),
    })));
    throw error;
  });
  await finishTrace?.(report);
  const filename = `build/bench/${new Date().toISOString().replaceAll(":", "-")}-${report.target}.json`;
  mkdirSync("build/bench", { recursive: true });
  await Bun.write(filename, JSON.stringify(report, null, 2) + "\n");
  console.log(filename);
  const result = evaluate(report, undefined, quick);
  await Bun.write(filename.slice(0, -5) + ".md", result.markdown + "\n");
  console.log(result.markdown);
  if (failures.length) console.error(failures.length + " browser errors");
  if (failures.length || result.failures.length) process.exitCode = 1;
} finally {
  await browser.close();
}
