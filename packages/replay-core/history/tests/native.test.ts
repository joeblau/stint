import { afterEach, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { buildCatalog } from "../../../../tools/web-export/catalog";
import { openHistorical } from "../../../../workers/lib/history";
import type { DecodeReply, DecodeRequest } from "../../../../workers/lib/history/decode";
import { sha256 } from "../../hash";
import { readManifest } from "../../../../workers/lib/history/manifest";
import { dataUrl } from "../../assets";
import { sampleRoad } from "../../road";
import { RaceTiming } from "../../timing";
import type { RaceFrame } from "../../types";
import { decodeChunk, Field, Flag, Pose, STRIDE } from "../binary";
import { sampleChunk } from "../sample";
import {
  chunkIndex, CONTACT_BYTES, DETAIL_BYTES, parseManifest, poseBytes, replayFiles, TELEMETRY_BYTES,
} from "../wire";
import { errors, limits, type Reference } from "./reference";

const directory = resolve(import.meta.dir, "../../../../tools/web-export/replays/fixtures/monza");
const read = (path: string) => Bun.file(resolve(directory, path));
const manifest = await readManifest(await read("manifest.json").bytes(), "monza");
const track = buildCatalog().tracks.find(t => t.id === "monza")!;
const base = dataUrl("replays/monza/");

type Override = (path: string, options: RequestInit | undefined) => Response | Promise<Response> | undefined;
let restore: (() => void) | undefined;
function serve(override?: Override) {
  const requested: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (url, options) => {
    const path = String(url).slice(base.length);
    if (String(url) !== base + path || path.includes("..")) throw new Error("Unexpected URL " + url);
    requested.push(path);
    return override?.(path, options) ?? new Response(await read(path).arrayBuffer());
  }) as typeof fetch);
  restore = () => spy.mockRestore();
  return requested;
}

afterEach(() => {
  restore?.();
  restore = undefined;
});

test("22-car map and venue agree with native checkpoints on reverse seeks and both 30s boundaries", async () => {
  const requested = serve();
  const reference: Reference = await read("reference.json").json();
  const replay = await openHistorical(track);
  try {
    expect(requested).toEqual(["manifest.json", manifest.extras.path]);
    expect(replay.source).toBe("preview");
    expect(replay.duration).toBe(90);
    expect(replay.sample(90)).toBeNull();
    const snapshots = new Map<number, RaceFrame>();
    for (const { timeUs, cars } of reference.frames.toReversed()) {
      const time = timeUs / 1e6;
      await replay.ensure(time);
      const frame = replay.sample(time)!;
      expect(frame.time).toBe(time);
      expect(frame.cars).toHaveLength(22);
      for (const expected of cars) {
        const car = frame.cars.find(c => c.driver.id === expected.id)!;
        for (const [key, value] of Object.entries(errors(car, expected))) {
          expect(value, `${expected.id} at ${time}s ${key}`).toBeLessThanOrEqual(limits[key as keyof typeof limits]);
        }
        // The checked-in Monza source intentionally has no car_data.
        expect(car.provenance.gear).not.toBe("recorded");
        expect(car.provenance.speedKPH).not.toBe("recorded");
        expect(car.provenance.throttle).not.toBe("recorded");
      }
      snapshots.set(time, frame);
    }
    expect(requested[2]).toBe(manifest.chunks[2].path);
    for (const { timeUs } of reference.frames) {
      const time = timeUs / 1e6;
      expect(replay.sample(time)).toEqual(snapshots.get(time)!);
    }
    expect(requested.length).toBe(1 + replayFiles(manifest).length);
  } finally {
    replay.dispose();
  }
  expect(replay.sample(0)).toBeNull();
  await expect(replay.ensure(0)).rejects.toMatchObject({ name: "AbortError" });
});

test("rejects malformed manifests, path traversal, incomplete coverage and altered bytes", async () => {
  const clone = () => structuredClone(manifest);
  const badPath = clone();
  badPath.chunks[0].path = "../escape";
  expect(() => parseManifest(badPath)).toThrow("asset path");
  const gap = clone();
  gap.chunks[1].startUs += 1;
  expect(() => parseManifest(gap)).toThrow("chunk range");
  const clipped = clone();
  clipped.chunks.pop();
  expect(() => parseManifest(clipped)).toThrow("incomplete timeline");
  const different = clone();
  different.title += " stale";
  await expect(readManifest(new TextEncoder().encode(JSON.stringify(different)), "monza")).rejects.toThrow("integrity");
  const badFile = clone();
  badFile.chunks[0].bytes--;
  expect(() => parseManifest(badFile)).toThrow("pose size");
  expect(chunkIndex(manifest.chunks, 29_999_999)).toBe(0);
  expect(chunkIndex(manifest.chunks, 30_000_000)).toBe(1);
  expect(chunkIndex(manifest.chunks, 90_000_000)).toBe(2);
  serve();
  await expect(openHistorical({ ...track, lineSHA256: "0".repeat(64) })).rejects.toThrow("track revision");
});

test("binary reader checks telemetry brackets, numeric pose values and sparse row indices", async () => {
  const { stepUs, padding } = manifest;
  const chunk = manifest.chunks[0];
  const layout = { chunk, stepUs, padding, driverCount: manifest.drivers.length };
  const poses = await read(chunk.path).arrayBuffer();
  const telemetry = await read(chunk.telemetry.path).arrayBuffer();
  const badTelemetry = telemetry.slice(0);
  new DataView(badTelemetry).setUint32(4, 1, true);
  expect(() => decodeChunk(layout, poses, badTelemetry)).toThrow("telemetry");
  const badPoses = poses.slice(0);
  new Float32Array(badPoses)[STRIDE + Pose.x] = NaN;
  expect(() => decodeChunk(layout, badPoses, telemetry)).toThrow("pose");
  if (chunk.detailRows) {
    const index = poseBytes(chunk, stepUs, layout.driverCount, padding);
    if (chunk.contactRows) {
      const badContacts = poses.slice(0);
      new DataView(badContacts).setUint32(index + chunk.detailRows * DETAIL_BYTES, 0xffff_ffff, true);
      expect(() => decodeChunk(layout, badContacts, telemetry)).toThrow("contact index");
    }
    new DataView(poses).setUint32(index, 0, true);
    expect(() => decodeChunk(layout, poses, telemetry)).toThrow("detail index");
  }
});

test("the worker transfers verified views and reports damaged input without terminating", async () => {
  const worker = new Worker(new URL("../../../../workers/lib/history/decode.worker.ts", import.meta.url), { type: "module" });
  const message = (job?: DecodeRequest) => new Promise<DecodeReply | "ready">((resolve, reject) => {
    worker.onerror = event => reject(new Error(event.message));
    worker.onmessage = event => resolve(event.data);
    if (job) worker.postMessage(job, [job.poses, job.telemetry]);
  });
  const chunk = manifest.chunks[0];
  const layout = { chunk, driverCount: manifest.drivers.length, stepUs: manifest.stepUs, padding: manifest.padding };
  try {
    expect(await message()).toBe("ready");
    const damaged = await message({
      id: 1, layout, poses: new ArrayBuffer(chunk.bytes), telemetry: await read(chunk.telemetry.path).arrayBuffer(),
    });
    expect(damaged).toMatchObject({ id: 1, integrityFailed: true });
    const poses = await read(chunk.path).arrayBuffer(), telemetry = await read(chunk.telemetry.path).arrayBuffer();
    const pending = message({ id: 2, layout, poses, telemetry });
    expect(poses.byteLength).toBe(0);
    expect(telemetry.byteLength).toBe(0);
    const verified = await pending;
    if (verified === "ready" || "error" in verified) throw new Error("The decoder did not recover.");
    expect(verified.data.poses.byteLength).toBe(chunk.bytes);
    expect(verified.data.telemetry.byteLength).toBe(chunk.telemetry.bytes);
    expect(!!verified.data.detailIndex).toBe(!!chunk.detailRows);
    expect(!!verified.data.contactIndex).toBe(!!chunk.contactRows);
  } finally {
    worker.terminate();
  }
}, 15_000);

test("apex interpolation respects kerb clearance and uses the map tangent for slip", () => {
  const endUs = 300_000;
  const chunk = { ...manifest.chunks[0], endUs };
  const packed = {
    ...manifest, padding: 1, stepUs: 100_000, durationUs: endUs,
    chunks: [chunk], drivers: [manifest.drivers[0]],
  };
  const telemetry = new DataView(new ArrayBuffer(8 + 2 * TELEMETRY_BYTES));
  telemetry.setUint32(4, 2, true);
  telemetry.setFloat64(8 + TELEMETRY_BYTES, endUs, true);
  const poses = new Float32Array(6 * STRIDE);
  const timing = new RaceTiming({});
  const road = sampleRoad(track, track.points[25].s);
  const rightX = Math.cos(road.heading * Math.PI / 180), rightZ = Math.sin(road.heading * Math.PI / 180);
  const at = (us: number) => sampleChunk(track, packed, timing, chunk, { poses, telemetry }, us).cars[0];
  const clearance = (us: number) => {
    const car = at(us);
    return road.halfWidth - ((car.x - road.x) * rightX + (car.z - road.z) * rightZ);
  };
  function fill(margin: number, pit = false) {
    for (let n = 0; n < 6; n++) {
      const row = n * STRIDE;
      // Two legal apex keys bracket an unconstrained 6.25 cm cubic overshoot.
      const offset = road.halfWidth - margin - (n === 2 || n === 3 ? 0 : .5);
      poses[row + Pose.station] = 25;
      poses[row + Pose.mapX] = road.x;
      poses[row + Pose.mapZ] = road.z;
      poses[row + Pose.x] = road.x + offset * rightX;
      poses[row + Pose.z] = road.z + offset * rightZ;
      poses[row + Pose.mapYaw] = n * .1;
      poses[row + Pose.yaw] = -n * .1;
      poses[row + Pose.flags] = Flag.onCircuit | Flag.continuous | (pit ? Flag.inPit : 0);
    }
  }
  fill(.98);
  expect(at(150_000).yawRate).toBeCloseTo(1, 4);
  expect(clearance(150_000)).toBeGreaterThanOrEqual(.96);
  expect(at(100_000).x).toBe(poses[2 * STRIDE + Pose.x]);
  expect(at(200_000).z).toBe(poses[3 * STRIDE + Pose.z]);
  fill(.98, true);
  expect(clearance(150_000)).toBeCloseTo(.98 - .0625, 3);
  fill(.9); // Don't cover up a violation recorded in the source.
  expect(clearance(150_000)).toBeCloseTo(.9 - .0625, 3);
});

test("millisecond contact rows preserve native endpoints through the clipped last interval", () => {
  const stepUs = 100_000, endUs = 92_500;
  const part = manifest.chunks[0];
  const grid = poseBytes({ startUs: 0, endUs }, stepUs, 1);
  const chunk = {
    ...part, endUs, detailRows: 1, contactRows: 2, bytes: grid + DETAIL_BYTES + 2 * CONTACT_BYTES,
    telemetry: { ...part.telemetry, bytes: 8 + 2 * TELEMETRY_BYTES },
  };
  const packed = { ...manifest, padding: 1, stepUs, durationUs: endUs, chunks: [chunk], drivers: [manifest.drivers[0]] };
  const sensors = new DataView(new ArrayBuffer(chunk.telemetry.bytes));
  sensors.setUint32(4, 2, true);
  sensors.setFloat64(8 + TELEMETRY_BYTES, endUs, true);
  sensors.setInt8(8 + Field.position, 1);
  sensors.setInt8(8 + TELEMETRY_BYTES + Field.position, 1);
  const poses = new DataView(new ArrayBuffer(chunk.bytes));
  poses.setUint32(grid, 1, true); // The only non-padding interval.
  for (const field of [Pose.mapYaw, Pose.yaw]) {
    poses.setFloat32((STRIDE + field) * 4, 359 * Math.PI / 180, true);
    poses.setFloat32(grid + 4 + field * 4, Math.PI / 180, true);
  }
  poses.setFloat32((2 * STRIDE + Pose.x) * 4, 5, true);
  for (const [i, step] of [4, 9].entries()) {
    const offset = grid + DETAIL_BYTES + i * CONTACT_BYTES;
    poses.setUint32(offset, step, true);
    for (let j = 1; j < 10; j++) {
      poses.setFloat32(offset + 4 + 8 * (j - 1), j, true);
      poses.setFloat32(offset + 8 + 8 * (j - 1), -j, true);
    }
  }
  const decode = () => decodeChunk({ chunk, stepUs, driverCount: 1 }, poses.buffer, sensors.buffer);
  const data = decode(), timing = new RaceTiming({});
  const at = (us: number) => sampleChunk(track, packed, timing, chunk, data, us).cars[0];
  for (const degrees of [at(5000).mapHeading, at(5000).heading]) {
    expect(Math.min(degrees, 360 - degrees)).toBeLessThan(.001);
  }
  expect(at(40_000).x).toBe(0);
  expect(at(41_500)).toMatchObject({ x: 1.5, z: -1.5, mapX: 0 });
  expect(at(50_000).x).toBe(0);
  expect(at(92_250).x).toBe(3.5);
  expect(at(endUs).x).toBe(5);
  poses.setUint32(grid + DETAIL_BYTES + CONTACT_BYTES, 4, true);
  expect(decode).toThrow("contact index");
});

test("damaged cached manifests and events get one clean reload each", async () => {
  const reads: string[] = [];
  serve((path, options) => {
    reads.push(path + " " + options?.cache);
    if (options?.cache === "reload") return;
    if (path === "manifest.json") return Response.json({ ...manifest, title: "Stale" });
    if (path === manifest.extras.path) return new Response("stale");
  });
  const replay = await openHistorical(track);
  replay.dispose();
  expect(reads).toEqual([
    "manifest.json default", "manifest.json reload",
    manifest.extras.path + " default", manifest.extras.path + " reload",
  ]);
});

test("paired steering samples straddling the prefetch threshold share one chunk download", async () => {
  const requested = serve();
  const replay = await openHistorical(track);
  try {
    await replay.ensure(0);
    const next = manifest.chunks[1];
    replay.sample(21.99);
    expect(requested).not.toContain(next.path);
    for (const t of [21.83, 21.88, 21.93, 21.98, 22.03, 22.08, 22.13, 22.18]) {
      replay.sample(t);
      replay.sample(t - 0.18);
      replay.sample(t + 0.18);
    }
    await replay.ensure(30);
    expect(replay.sample(30)?.time).toBe(30);
    for (const file of [next.path, next.telemetry.path]) {
      expect(requested.filter(path => path === file)).toHaveLength(1);
    }
  } finally {
    replay.dispose();
  }
});

test("paused frame sampling cannot cancel a foreground seek or start a competing prefetch", async () => {
  const requested = serve();
  const replay = await openHistorical(track);
  try {
    await replay.ensure(0);
    const distant = replay.ensure(63);
    // The old frame is still drawn while the seek resolves. It would
    // ordinarily trigger speculative downloads for 30–60 seconds.
    expect(replay.sample(29)?.time).toBe(29);
    await distant;
    expect(requested).not.toContain(manifest.chunks[1].path);
    const reverse = replay.ensure(33);
    for (const time of [79.98, 79.8, 80.16]) expect(replay.sample(time)?.time).toBe(time);
    await reverse;
    expect(replay.sample(33)?.time).toBe(33);
  } finally {
    replay.dispose();
  }
});

test("prefetch is cancellable until a foreground request adopts it", async () => {
  const { path } = manifest.chunks[1];
  const signals: AbortSignal[] = [];
  const requested = serve((file, options) => {
    if (file !== path) return;
    signals.push(options!.signal!);
    if (signals.length === 1) {
      const signal = signals[0];
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
  });
  const replay = await openHistorical(track);
  try {
    await replay.ensure(0);
    replay.sample(20);
    expect(requested).not.toContain(path);
    replay.sample(29);
    expect(signals).toHaveLength(1);
    replay.sample(1);
    expect(signals[0].aborted).toBeTrue();
    replay.sample(29.99);
    const promoted = replay.ensure(30);
    replay.sample(1);
    expect(signals[1].aborted).toBeFalse();
    expect(replay.ensure(33)).toBe(promoted);
    await promoted;
    expect(replay.sample(30)?.time).toBe(30);
    expect(requested.filter(p => p === path)).toHaveLength(2);
  } finally {
    replay.dispose();
  }
});

test("seeking through a long replay evicts the least recently viewed chunk", async () => {
  // Reuse a verified pair of files under seven distinct chunk paths.
  const part = manifest.chunks[0];
  const chunks = Array.from({ length: 7 }, (_, i) => ({
    ...part, path: `pose-${i}`, startUs: i * part.endUs, endUs: (i + 1) * part.endUs,
    telemetry: { ...part.telemetry, path: `telemetry-${i}` },
  }));
  const longer = { ...manifest, revision: "", chunks, durationUs: 7 * part.endUs };
  longer.revision = await sha256(new TextEncoder().encode(JSON.stringify(longer)));
  const pose = await read(part.path).arrayBuffer(), telemetry = await read(part.telemetry.path).arrayBuffer();
  const requested = serve(path => {
    if (path === "manifest.json") return Response.json(longer);
    if (path.startsWith("pose-")) return new Response(pose);
    if (path.startsWith("telemetry-")) return new Response(telemetry);
  });
  const replay = await openHistorical(track);
  try {
    for (const i of [0, 1, 2, 3, 4, 5, 0, 6]) {
      await replay.ensure(i * 30);
      expect(replay.sample(i * 30)?.time).toBe(i * 30);
    }
    expect(replay.sample(0)?.time).toBe(0);
    expect(replay.sample(30)).toBeNull();
    await replay.ensure(30);
    expect(requested.filter(p => p === "pose-0")).toHaveLength(1);
    expect(requested.filter(p => p === "pose-1")).toHaveLength(2);
  } finally {
    replay.dispose();
  }
});

test("same-chunk seeks coalesce, distant seeks abort both files, disposal cancels pending work", async () => {
  const signals: AbortSignal[] = [];
  const first = manifest.chunks[0];
  const requested = serve((path, init) => {
    if (path !== first.path && path !== first.telemetry.path) return;
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const aborter = new AbortController();
  const replay = await openHistorical(track, aborter.signal);
  const one = replay.ensure(5);
  expect(replay.ensure(9)).toBe(one);
  const distant = replay.ensure(72);
  await expect(one).rejects.toMatchObject({ name: "AbortError" });
  await distant;
  expect(requested.filter(p => p === first.path)).toHaveLength(1);
  expect(signals.every(s => s.aborted)).toBeTrue();
  expect(replay.sample(72)?.time).toBe(72);
  const pending = replay.ensure(9);
  aborter.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(replay.sample(72)).toBeNull();
});

test("damaged chunks never enter cache, and a later retry restores playback", async () => {
  const chunk = manifest.chunks[1];
  let damaged = true;
  const requested = serve(path => {
    if (damaged && path === chunk.path) return new Response(new Uint8Array(chunk.bytes));
  });
  const replay = await openHistorical(track);
  try {
    await replay.ensure(1);
    const playing = replay.sample(1);
    await expect(replay.ensure(32)).rejects.toThrow("integrity");
    expect(requested.filter(path => path === chunk.path)).toHaveLength(2);
    expect(replay.sample(32)).toBeNull();
    expect(replay.sample(1)).toEqual(playing);
    damaged = false;
    await replay.ensure(32);
    expect(replay.sample(32)?.time).toBe(32);
  } finally {
    replay.dispose();
  }
});

test("SHA-256 respects a view's byte offset", async () => {
  const bytes = new TextEncoder().encode("-abc-");
  expect(await sha256(bytes.subarray(1, 4))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
