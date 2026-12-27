import { circuits } from "@stint/replay-core/catalog";
import { Probe, itinerary, seekTimes, transfer, type Report } from "@stint/scene/bench/probe";
import type { Controls } from "./bench";

export type Harness = { result: Promise<Report> };
const frame = () => new Promise<void>(done => requestAnimationFrame(() => done()));
const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const venue = (id: string) => document.querySelector<HTMLElement>(`[data-venue="${id}"]`);

export function install(read: () => Controls, params: URLSearchParams, signal: AbortSignal) {
  const probe = new Probe();
  const target = params.has("runId") ? "ipad-safari" : params.has("webkit") ? "mac-webkit" : "mac-chromium";
  const durationSeconds = params.has("quick") ? 60 : 300;
  const button = document.createElement("button");
  button.dataset.stintBenchmark = "loading";
  button.style.cssText = "position:fixed;z-index:99999;inset:12px auto auto 12px;padding:14px;background:#111;color:white;border:1px solid #888;border-radius:12px";
  button.textContent = "Measuring initial load…";
  button.disabled = true;
  document.body.append(button);

  async function until(label: string, condition: () => boolean) {
    const deadline = performance.now() + 150_000;
    while (!condition()) {
      signal.throwIfAborted();
      if (performance.now() > deadline) throw new Error("Timed out waiting for " + label);
      if (document.querySelector("dialog[role=alertdialog][open]")) throw new Error("Replay failed while waiting for " + label);
      await frame();
    }
  }

  async function run(): Promise<Report> {
    const map = () => document.querySelector<HTMLElement>('[data-testid="race-map"]');
    await until("interactive 22-car Monza map", () =>
      map()?.dataset.sceneReady === "complete" && map()?.dataset.carCount === "22" &&
      !!document.querySelector("[data-testid=standings-panel] button:not(:disabled)") &&
      read().session?.player.circuit.id === "monza");
    await frame();
    const mapMs = performance.now();
    read().onCamera("chase");
    await until("first chase frame", () => {
      const node = venue("monza");
      return !!node && ["first", "complete"].includes(node.dataset.sceneReady ?? "") &&
        node.dataset.carCount === "22" && node.dataset.lens === "chase";
    });
    await frame();
    const chaseMs = performance.now();
    const backend = venue("monza")?.querySelector("canvas")?.dataset.backend ?? "unknown";
    const cold = { mapMs, chaseMs, ...transfer(), throttled: !!window.__stintColdComplete };
    const wire = await window.__stintColdComplete?.();
    if (wire) { cold.transferBytes = wire.bytes; cold.deferredBytes = wire.deferred; }
    await until("complete Monza venue", () => venue("monza")?.dataset.sceneReady === "complete");
    if (!probe.renderers.size) throw Error("Missing renderer telemetry");
    const { player } = read().session!;
    if (player.replay.source !== "historical") throw Error("Benchmark requires a full Monza historical pack");
    const previous = read().prefs;
    try {
      await new Promise<void>((resolve, reject) => {
        button.textContent = "Start " + durationSeconds + " s benchmark with audio";
        button.disabled = false;
        button.dataset.stintBenchmark = "ready";
        button.onclick = () => {
          button.disabled = true;
          button.dataset.stintBenchmark = "running";
          button.textContent = "Warming up…";
          read().changePrefs({ audio: true, autoHide: false, quality: "auto" });
          void read().audio.unlock().then(() => resolve(), reject);
        };
      });
      player.seek(15);
      if (!player.clock.playing) player.toggle();
      read().patch({ weather: "heavyRain", lighting: "night" });
      await until("running replay", () => player.clock.running);
      await wait(5000);
      button.textContent = "Recording frame and audio timings…";
      probe.start();
      const start = performance.now();
      const cameras = ["chase", "onboard", "trackside", "aerial", "rearQuarter"] as const;
      for (let i = 0; i < cameras.length; i++) {
        signal.throwIfAborted();
        read().onCamera(cameras[i]);
        await wait(Math.max(0, start + (i + 1) * durationSeconds * 1000 / cameras.length - performance.now()));
        if (document.hidden || !player.clock.playing || player.getFrame().cars.length !== 22 ||
            read().session?.camera !== cameras[i]) throw Error("Full-field benchmark interrupted");
      }
      const frames = probe.stop();
      player.toggle();
      read().onCamera("chase");
      button.textContent = "Measuring cached seeks…";
      const seekMs: number[] = [];
      await player.replay.ensure(33);
      await player.replay.ensure(63);
      for (const seconds of seekTimes()) {
        if (!player.replay.sample(seconds)) throw Error("Cached chunk was evicted");
        const before = performance.now();
        player.seek(seconds);
        const us = Math.round(seconds * 1e6);
        await until("seek frame", () => Number(venue("monza")?.dataset.timeUs) === us &&
          Math.round(Number(document.querySelector<HTMLInputElement>('input[aria-label="Replay position"]')?.value) * 1e6) === us);
        await frame();
        seekMs.push(performance.now() - before);
      }
      const memory: Report["memory"] = [];
      for (const [i, id] of itinerary.entries()) {
        button.textContent = `Checking resources · ${id} · ${i}/10`;
        const circuit = circuits.find(c => c.id === id)!;
        await read().navigate({ kind: "race", circuit, camera: "chase", source: "demo", time: 30, paused: true }, false);
        await until(id, () => read().session?.player.circuit.id === id &&
          read().session?.player.replay.source === "demo" && venue(id)?.dataset.sceneReady === "complete");
        await frame();
        await frame();
        const heap = await window.__stintCollectHeap?.() ?? { heapBytes: null, retained: null };
        memory.push({ id, ...heap, ...probe.snapshot() });
      }
      return { version: 1, agent: navigator.userAgent, target, backend, durationSeconds, cold, frames,
        audio: probe.audio, seekMs, memory, gpuPassMs: probe.gpuPassMs() };
    } finally {
      read().changePrefs({ audio: previous.audio, autoHide: previous.autoHide, quality: previous.quality });
    }
  }

  const result = run();
  window.__stintBench = { result };
  signal.addEventListener("abort", () => {
    probe.dispose();
    button.remove();
    delete window.__stintBench;
  }, { once: true });
  void result.then(async report => {
    const runId = params.get("runId");
    if (runId && /^[a-f0-9-]{36}$/.test(runId)) {
      const saved = await fetch("/__stint_bench/" + runId, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report) });
      if (!saved.ok) throw Error("Collector rejected the benchmark report");
    }
    button.textContent = "Benchmark complete · p95 " + report.frames.p95Ms?.toFixed(2) + " ms";
  }).catch(error => {
    button.textContent = "Benchmark stopped · " + error.message;
    button.dataset.stintBenchmark = "failed";
  }).finally(() => probe.dispose());
}
