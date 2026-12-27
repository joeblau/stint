import { sha256 } from "../hash";
import type { GeoPoint, RaceData } from "../trajectory/types";
import { MAX_FILE_BYTES, MAX_MANIFEST_BYTES } from "./wire";

export interface NativeManifest {
  version: number;
  circuitID: string;
  year: number;
  sessionKey: number;
  raceName: string;
  downloadedAt: number | string;
  locked: boolean;
  circuitSHA256: string;
  replaySHA256: string;
  extrasSHA256: string;
  audioChecksums: Record<string, string>;
  rawReplaySHA256?: string;
  motionSHA256?: string;
  includedStreams?: string[];
  rectificationSummary?: string;
  trajectoryVersion?: number;
  roadSHA256?: string;
  lineSHA256?: string;
}

export interface SavedRace {
  circuitID: string;
  year: number;
  sessionKey?: number;
  downloadedAt?: string | number;
  replay: RaceData;
}

export interface HistoricalInput {
  saved: unknown;
  extras: unknown;
  audio?: Record<string, ArrayBuffer>;
}

/** Foundation's reference epoch is 2001-01-01, not the Unix epoch. */
export function appleDate(value: unknown) {
  const ms = typeof value === "number" ? (value + 978_307_200) * 1000 :
    typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) throw new Error("Invalid native replay date.");
  return new Date(ms).toISOString();
}

export function circuitHash(points: GeoPoint[]) {
  if (!Array.isArray(points) || !points.length || points.length > 2_000_000) throw new Error("Invalid circuit.");
  const data = new DataView(new ArrayBuffer(8 + 16 * points.length));
  data.setBigUint64(0, BigInt(points.length), true);
  points.forEach(({ latitude, longitude }, i) => {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error("Invalid circuit coordinates.");
    data.setFloat64(8 + 16 * i, latitude === 0 ? 0 : latitude, true);
    data.setFloat64(16 + 16 * i, longitude === 0 ? 0 : longitude, true);
  });
  return sha256(new Uint8Array(data.buffer));
}

export function safeAudioName(name: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,200}$/.test(name) || name.includes("..")) {
    throw new Error("Unsafe audio filename.");
  }
  return name;
}

const validHash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export async function nativeManifest(file?: Blob) {
  if (!file || !file.size || file.size > MAX_MANIFEST_BYTES) throw new Error("Invalid native manifest size.");
  const value: NativeManifest = JSON.parse(await file.text());
  if (value?.version !== 1 || value.locked !== true || !validHash(value.circuitSHA256) ||
      !validHash(value.replaySHA256) || !validHash(value.extrasSHA256) ||
      !Number.isInteger(value.year) || value.year < 1950 || value.year > 2100 ||
      !Number.isSafeInteger(value.sessionKey) || !/^[a-z0-9-]+$/.test(value.circuitID) ||
      typeof value.raceName !== "string" || !value.raceName ||
      !value.audioChecksums || typeof value.audioChecksums !== "object" || Array.isArray(value.audioChecksums)) {
    throw new Error("Invalid or unlocked .stintpack manifest.");
  }
  appleDate(value.downloadedAt);
  if (Object.keys(value.audioChecksums).length > 40) throw new Error("Too many local radio clips.");
  for (const [name, hash] of Object.entries(value.audioChecksums)) {
    safeAudioName(name);
    if (!validHash(hash)) throw new Error("Invalid audio checksum.");
  }
  return value;
}

export async function verifyNative(files: Map<string, Blob>, strictMotion = false) {
  const manifest = await nativeManifest(files.get("manifest.json"));
  async function checked(path: string, expected: string, limit = 512 * 1024 * 1024) {
    const file = files.get(path);
    if (!file || !file.size || file.size > limit) throw new Error("Missing or incomplete " + path + ".");
    const data = await file.arrayBuffer();
    if (await sha256(new Uint8Array(data)) !== expected) throw new Error(path + " failed its integrity check.");
    return data;
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const replay = await checked("replay.json", manifest.replaySHA256);
  const saved: SavedRace = JSON.parse(decoder.decode(replay));
  if (saved.circuitID !== manifest.circuitID || saved.year !== manifest.year ||
      saved.sessionKey !== manifest.sessionKey || !saved.replay ||
      await circuitHash(saved.replay.circuit) !== manifest.circuitSHA256) {
    throw new Error("Circuit geometry or replay metadata failed its integrity check.");
  }
  appleDate(saved.downloadedAt);
  if (saved.replay.startDate != null) appleDate(saved.replay.startDate);
  const extras = JSON.parse(decoder.decode(await checked("extras.json", manifest.extrasSHA256, MAX_FILE_BYTES)));
  const raw = manifest.rawReplaySHA256 != null ? await checked("raw_replay.json", manifest.rawReplaySHA256) : undefined;
  if (strictMotion && manifest.motionSHA256 != null) await checked("motion.bin", manifest.motionSHA256);
  const audio: Record<string, ArrayBuffer> = Object.create(null);
  for (const [name, hash] of Object.entries(manifest.audioChecksums)) {
    audio[name] = await checked("audio/" + name, hash, MAX_FILE_BYTES);
  }
  return { manifest, saved, extras, audio, bronze: raw ?? replay };
}
