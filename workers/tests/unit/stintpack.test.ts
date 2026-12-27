import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appleDate, circuitHash, safeAudioName, verifyNative } from "@stint/replay-core/history/native";
import { parseManifest, replayIdentity, replayKey } from "@stint/replay-core/history/wire";
import { encodePoses, encodeTelemetry } from "@stint/replay-core/history/encode";
import { decodeChunk } from "@stint/replay-core/history/binary";
import monza from "../../../tools/web-export/replays/fixtures/monza/manifest.json";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { readManifest } from "../../lib/history/manifest";
import type { Folder } from "../../lib/offline/folder";
import { inspectImport } from "../../lib/offline";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const points = [{ latitude: -0, longitude: -0 }, { latitude: 34.125, longitude: -121.5 }];
test("Foundation reference dates accept numeric and ISO-8601 values", () => {
  expect(Date.parse(appleDate(0))).toBe(978307200000);
  expect(appleDate(.125)).toBe("2001-01-01T00:00:00.125Z");
  expect(appleDate("2025-01-01T00:00:00+04:00")).toBe("2024-12-31T20:00:00.000Z");
  expect(() => appleDate(NaN)).toThrow();
});

test("Swift circuitHash uses LE UInt64 count, LE doubles, canonical zero", async () => {
  const bytes = Buffer.alloc(40);
  bytes.writeBigUInt64LE(2n, 0);
  bytes.writeDoubleLE(34.125, 24);
  bytes.writeDoubleLE(-121.5, 32);
  expect(await circuitHash(points)).toBe(createHash("sha256").update(bytes).digest("hex"));
});

async function native() {
  const race = { year: 2024, sessionKey: 42, circuitID: "monza", version: 1, downloadedAt: 0 };
  const replay = JSON.stringify({ ...race, replay: { circuit: points, startDate: 123 } });
  const manifest = { ...race, raceName: "Session", locked: true, circuitSHA256: await circuitHash(points),
    replaySHA256: hash(replay), rawReplaySHA256: hash("raw"), extrasSHA256: hash("{}"),
    motionSHA256: hash("binary plist"), audioChecksums: { "clip.mp3": hash("audio") } };
  return new Map(Object.entries({
    "replay.json": replay, "raw_replay.json": "raw", "extras.json": "{}", "audio/clip.mp3": "audio",
    "motion.bin": "binary plist", "manifest.json": JSON.stringify(manifest),
  }).map(([key, text]) => [key, new Blob([text])]));
}

test("verify every locked native stream, ignoring stale derived motion only on refresh", async () => {
  const files = await native();
  expect((await verifyNative(files, true)).saved.year).toBe(2024);
  for (const name of ["replay.json", "raw_replay.json", "extras.json", "audio/clip.mp3", "motion.bin"]) {
    const tampered = new Map(files).set(name, new Blob(["changed"]));
    await expect(verifyNative(tampered, true)).rejects.toThrow("integrity check");
  }
  files.delete("motion.bin");
  expect((await verifyNative(files)).saved.circuitID).toBe("monza");
  for (const name of ["../clip", "x/y", "a\\b", "clip\0.mp3", "x..y"]) expect(() => safeAudioName(name)).toThrow();
  const lock = JSON.parse(await files.get("manifest.json")!.text());
  for (const patch of [{ locked: false }, { version: 2 }, { circuitSHA256: hash("other") },
    { audioChecksums: { "../a.mp3": hash("x") } }, { sessionKey: 88 }]) {
    files.set("manifest.json", new Blob([JSON.stringify({ ...lock, ...patch })]));
    await expect(verifyNative(files)).rejects.toThrow();
  }
});

test("season keys preserve original paths and accept calendar years only", () => {
  expect(replayKey("monza")).toBe("monza");
  for (const year of [1950, 2020, 2026, 2035, 2100]) {
    expect(parseManifest({ ...monza, year }).year).toBe(year);
    expect(replayIdentity(replayKey("monza", year))).toEqual({ year, id: "monza" });
  }
  for (const year of [1949, 2101, 2026.1, "2026"]) expect(() => parseManifest({ ...monza, year })).toThrow();
});

test("the worker rebuilds native motion for a private opening-laps pack without a network or IndexedDB", async () => {
  const track = buildCatalog().tracks.find(c => c.id === "monza")!;
  const circuit = track.points.map(({ x, z }) => ({
    latitude: track.origin.lat - z / track.origin.latMetersPerDeg,
    longitude: track.origin.lon + x / track.origin.lonMetersPerDeg,
  }));
  const samples = circuit.slice(0, 41).map((p, i) => ({ ...p, time: i / 10, heading: 6, racePosition: 1 }));
  const native = { version: 1, year: 2025, circuitID: "monza", sessionKey: 1, downloadedAt: 0 };
  const replay = JSON.stringify({ ...native, replay: { version: 1, title: "Private session", trajectoryVersion: 2,
    startDate: 1, circuit, recordings: [{ driver: monza.drivers[0], samples }] } });
  const manifest = JSON.stringify({ ...native, circuitSHA256: await circuitHash(circuit), locked: true,
    raceName: "Private session", replaySHA256: hash(replay), extrasSHA256: hash("{}"), audioChecksums: {},
    motionSHA256: hash("original plist"), trajectoryVersion: 2, roadSHA256: track.roadSHA256, lineSHA256: track.lineSHA256 });
  const files = new Map(Object.entries({
    "manifest.json": manifest, "replay.json": replay, "extras.json": "{}", "motion.bin": "stale plist",
    "unlisted.txt": "never included",
  }).map(([name, body]) => [name, Object.defineProperty(new File([body], name), "webkitRelativePath", {
    value: "2025-monza.stintpack/" + name,
  })]));
  const selection = await inspectImport([...files.values()]);
  expect(selection.hasMotionLock).toBeTrue();
  expect(selection.files).toBe(4);
  const worker = new Worker(new URL("./stintpack.fixture.ts", import.meta.url));
  try {
    const stages: string[] = [];
    const result = await new Promise<Folder>((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error));
        else if (data.stage) stages.push(data.stage);
        else resolve(data);
      };
      worker.onerror = e => reject(new Error(e.message));
      worker.postMessage({ track: JSON.stringify(track), input: { files, preview: true } });
    });
    expect(stages).toContain("Preparing driver motion");
    expect(stages).toContain("Encoding replay");
    const value = await readManifest(result.manifestBytes, "monza");
    expect(value.source).toBe("preview");
    expect(value.downloadedAt).toBe(appleDate(0));
    expect(value.startDate).toBe(appleDate(1));
    expect(result.files.has("motion.bin")).toBeFalse();
    expect(result.files.has("unlisted.txt")).toBeFalse();
    const chunk = value.chunks[0];
    const decoded = decodeChunk({ chunk, stepUs: value.stepUs, padding: value.padding, driverCount: 1 },
      await result.files.get(chunk.path)!.arrayBuffer(), await result.files.get(chunk.telemetry.path)!.arrayBuffer());
    expect(decoded).toBeDefined();
  } finally {
    worker.terminate();
  }
}, 15_000);

test("adaptive 100 Hz and 1 kHz trailers round-trip through the production decoder", () => {
  const sample = (us: number) => {
    const p = new Float32Array(16);
    p[3] = us < 45_000 ? 0 : .9;
    return [p];
  };
  const result = encodePoses(0, 100_000, 100_000, sample);
  expect(result.detailRows).toBe(1);
  expect(result.contactRows).toBeGreaterThan(0);
  const telemetry = encodeTelemetry([{ driver: monza.drivers[0], samples: [0, .1].map(time => ({
    time, heading: 0, latitude: 0, longitude: 0,
  })) }], 0, 100_000);
  const chunk = { ...monza.chunks[0], endUs: 100_000, detailRows: result.detailRows, contactRows: result.contactRows,
    bytes: result.bytes.length, telemetry: { ...monza.chunks[0].telemetry, bytes: telemetry.length } };
  const decoded = decodeChunk({ driverCount: 1, stepUs: 100_000, padding: 11, chunk }, result.bytes.buffer, telemetry.buffer);
  expect(decoded.detailIndex?.[11]).toBe(1);
  expect(decoded.contactIndex?.[4]).toBeGreaterThan(0);
});
