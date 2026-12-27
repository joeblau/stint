import { strict as assert } from "node:assert";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { season } from "../../../packages/replay-core/catalog";
import { parseExtras } from "../../../packages/replay-core/events";
import { decodeChunk, type DecodedChunk } from "../../../packages/replay-core/history/binary";
import {
  parseManifest, replayIdentity, poseBytes, POSE_BYTES, TELEMETRY_BYTES, type ReplayFile
} from "../../../packages/replay-core/history/wire";
import { parseTiming } from "../../../packages/replay-core/timing";

const root = resolve(import.meta.dir, "../../..");

function hash(bytes: ArrayBuffer) {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Telemetry samples are sparse and driver-major. Check that the shared
 * records, including whichever two bracket a direct seek, are identical. */
function compareTelemetry(previous: DataView, next: DataView, count: number) {
  const start = (view: DataView, i: number) => 4 * (count + 1) + TELEMETRY_BYTES * view.getUint32(4 * i, true);
  for (let i = 0; i < count; i++) {
    const a = start(next, i);
    const end = start(previous, i + 1);
    let offset = start(previous, i);
    while (offset < end && previous.getFloat64(offset, true) < next.getFloat64(a, true)) {
      offset += TELEMETRY_BYTES;
    }
    const bytes = end - offset;
    assert(bytes >= 2 * TELEMETRY_BYTES && a + bytes <= start(next, i + 1), "Missing telemetry bracket");
    assert(Buffer.from(previous.buffer, offset, bytes).equals(new Uint8Array(next.buffer, a, bytes)),
      "Telemetry changed across a chunk boundary");
  }
}

async function auditRace(directory: string, id: string, source: unknown) {
  const sourceFile = Bun.file(join(directory, "manifest.json"));
  const text = await sourceFile.text();
  const manifest = parseManifest(JSON.parse(text), id);
  assert.equal(manifest.source, source, "Index source differs from the manifest");
  const stem = id[0].toUpperCase() + id.slice(1);
  const survey = join(root, "unreal/StintUE5/Content", id === "spafrancorchamps" ? "SpaSurvey" : "FilmRoads");
  const surveyHash = async (name: string) => hash(await Bun.file(join(survey, stem + name + ".bin")).arrayBuffer());
  assert.equal(manifest.roadSHA256, await surveyHash("Road"), "Road mismatch");
  assert.equal(manifest.lineSHA256, await surveyHash("Line"), "Racing line mismatch");
  const files = new Set(["manifest.json", "reference.json"]);
  let bytes = 0, peakAssetBytes = 0;
  async function checked(file: ReplayFile) {
    const data = await Bun.file(join(directory, file.path)).arrayBuffer();
    assert.equal(data.byteLength, file.bytes, file.path + " size mismatch");
    assert.equal(hash(data), file.sha256, file.path + " checksum mismatch");
    bytes += data.byteLength;
    peakAssetBytes = Math.max(peakAssetBytes, data.byteLength);
    files.add(file.path);
    return data;
  }
  const raw = JSON.parse(new TextDecoder().decode(await checked(manifest.extras)));
  const extras = parseExtras(raw);
  const timing = parseTiming(raw.timing);
  assert.deepEqual(Object.keys(timing).sort(), manifest.drivers.map(driver => driver.id).sort(), "Timing field mismatch");
  assert(raw.teamRadio.every((clip: object) => !("remoteURL" in clip)), "Unexpected remote radio link");
  const radio = new Set(extras.teamRadio.flatMap(clip => clip.localAudioFilename ? ["audio/" + clip.localAudioFilename] : []));
  assert.deepEqual(radio, new Set(manifest.audio.map(file => file.path)), "Radio inventory mismatch");
  for (const audio of manifest.audio) await checked(audio);

  const driverCount = manifest.drivers.length;
  const { stepUs, padding = 1 } = manifest;
  const overlap = (2 * padding + 1) * driverCount * POSE_BYTES;
  let prior: DecodedChunk | undefined;
  let priorGridBytes = 0;
  for (const chunk of manifest.chunks) {
    const [positions, controls] = await Promise.all([checked(chunk), checked(chunk.telemetry)]);
    const data = decodeChunk({ chunk, stepUs, padding, driverCount }, positions, controls);
    if (prior) {
      const previous = Buffer.from(prior.poses.buffer, priorGridBytes - overlap, overlap);
      assert(previous.equals(new Uint8Array(positions, 0, overlap)), "Poses differ at " + chunk.startUs + " µs");
      compareTelemetry(prior.telemetry, data.telemetry, driverCount);
    }
    prior = data;
    priorGridBytes = poseBytes(chunk, stepUs, driverCount, padding);
  }
  // A public directory must never accidentally expose the native archives.
  async function checkFiles(prefix = "") {
    for (const file of await readdir(join(directory, prefix), { withFileTypes: true })) {
      const name = prefix + file.name;
      if (file.isDirectory()) await checkFiles(name + "/");
      else assert(file.isFile() && files.has(name), "Unlisted file " + name);
    }
  }
  await checkFiles();
  // Retain the native encoder's number formatting when hashing its canonical bytes.
  const content = text.replace('"revision":"' + manifest.revision + '"', '"revision":""');
  const revision = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  assert.equal(revision, manifest.revision, "Replay metadata checksum mismatch");
  const first = manifest.chunks[0];
  const firstIntervalBytes = sourceFile.size + manifest.extras.bytes + first.bytes + first.telemetry.bytes;
  return {
    bytes, chunks: manifest.chunks.length, radio: radio.size, films: Number(!!manifest.film),
    peakAssetBytes, firstIntervalBytes,
  };
}

/** Read the exported directory with the actual browser validators. The optional
 * season check prevents silent success against a partial set of local packs. */
export async function audit(directory: string, requireSeason = false) {
  directory = resolve(directory);
  const index = await Bun.file(join(directory, "index.json")).json() as Record<string, string>;
  const ids = Object.keys(index).sort();
  assert(ids.length > 0, "Replay index is empty");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name === "index.json") continue;
    assert(entry.isDirectory() && ids.includes(entry.name), "Unlisted replay entry " + entry.name);
  }
  const known = season.map(c => c.id).sort();
  if (requireSeason) assert.deepEqual(ids, known, "Incomplete season");
  const totals = { races: ids.length, chunks: 0, bytes: 0, radio: 0, films: 0, peakAssetBytes: 0, maxFirstIntervalBytes: 0 };
  for (const id of ids) {
    const identity = replayIdentity(id);
    assert(known.includes(identity.id), "Unknown circuit " + id);
    try {
      const result = await auditRace(join(directory, id), identity.id, index[id]);
      totals.bytes += result.bytes;
      totals.chunks += result.chunks;
      totals.radio += result.radio;
      totals.films += result.films;
      totals.peakAssetBytes = Math.max(totals.peakAssetBytes, result.peakAssetBytes);
      totals.maxFirstIntervalBytes = Math.max(totals.maxFirstIntervalBytes, result.firstIntervalBytes);
    } catch (error) {
      throw new Error("Replay audit failed for " + id, { cause: error });
    }
  }
  return totals;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const directory = args.find(arg => arg !== "--season") ?? join(root, "workers/public/data/replays");
  console.log(await audit(directory, args.includes("--season")));
}
