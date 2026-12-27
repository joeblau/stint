import { describe, expect, test } from "bun:test";
import { Intervals, itinerary, passLabel, seekTimes, type Report } from "@stint/scene/bench/probe";
import { evaluate } from "./check-budgets";

function fixture(): Report {
  return {
    version: 1, target: "mac-chromium", backend: "webgpu", agent: "unit fixture", durationSeconds: 300,
    cold: { throttled: true, mapMs: 4000, chaseMs: 8000, transferBytes: 5242879, deferredBytes: 4500000,
      meshoptMs: 4, ktx2Ms: null, compileMs: 500 },
    frames: { count: 18000, p50Ms: 16.7, p95Ms: 18, maxMs: 50, hitches: 0 },
    seekMs: Array(20).fill(99), gpuPassMs: {}, audio: { quanta: 112500, maxUs: 1499, p95Us: 625, underruns: 0 },
    memory: itinerary.map(id => ({ id, geometries: 400, textures: 42, renderTargets: 5, computeBuffers: 13,
      uniformBuffers: 200, pipelines: 60, renderers: 1, drawCalls: 120, triangles: 700000, bytes: 1e8, heapBytes: 1e8,
      retained: { ImageBitmap: 0, AbortController: 2, ResizeObserver: 1, AudioBuffer: 0 } })),
  };
}

describe("benchmark release gates", () => {
  test("timer labels support depth-only shadows, display and colour passes", () => {
    expect(passLabel({ depthTexture: { name: "" } }, "cars")).toBe("shadow");
    expect(passLabel({ texture: { name: "ssr" } })).toBe("ssr");
    expect(passLabel(null)).toBe("display");
    expect(passLabel({})).toBe("offscreen");
  });
  test("pacing ring handles a wrap, 50 ms is within the hitch budget", () => {
    const frames = new Intervals();
    for (let i = 0; i <= 30_005; i++) frames.push(i * 16);
    frames.push(30_005 * 16 + 50);
    frames.push(30_005 * 16 + 101);
    expect(frames.stats()).toEqual({ count: 30000, p50Ms: 16, p95Ms: 16, maxMs: 51, hitches: 1 });
  });
  test("seeks alternate cached chunks at reproducible microsecond timestamps", () => {
    const times = seekTimes();
    expect(times).toEqual(seekTimes());
    expect(new Set(times).size).toBe(20);
    times.forEach((v, i) => expect(Math.floor(v / 30)).toBe(i % 2 ? 1 : 2));
  });
  test("thresholds are inclusive for timings and exclusive for transfer, worklet and seek", () => {
    const data = fixture();
    expect(evaluate(data).failures).toEqual([]);
    data.cold.transferBytes++;
    data.audio.maxUs = 1500;
    data.seekMs[0] = data.seekMs[1] = 100;
    expect(evaluate(data).failures).toHaveLength(3);
  });
  test("missing measurements and partial runs cannot pass a release check", () => {
    const data = fixture();
    data.audio.maxUs = null;
    data.durationSeconds = 60;
    data.memory.pop();
    data.seekMs.pop();
    data.frames.p95Ms = null;
    expect(evaluate(data).failures).toHaveLength(5);
  });
  test("10-switch growth and reference regression guard", () => {
    const data = fixture(), base = fixture();
    data.memory.at(-1)!.textures++;
    data.memory.at(-1)!.retained!.ImageBitmap++;
    data.memory.at(-1)!.heapBytes = 111000000;
    base.frames.p95Ms = 16;
    expect(evaluate(data, base).failures).toEqual(["textures growth", "Heap growth (%)", "ImageBitmap growth"]);
    expect(evaluate(data, base).regressions).toEqual(["Frame p95 (ms)"]);
  });
  test("iPad uses a separate frame threshold", () => {
    const data = fixture();
    data.target = "ipad-safari";
    data.frames.p95Ms = 34;
    data.frames.count = 9000;
    expect(evaluate(data).failures).toEqual([]);
    data.frames.p95Ms = 34.1;
    expect(evaluate(data).failures).toEqual(["Frame p95 (ms)"]);
  });
});
