import type { Driver, Film } from "../types";

/** Version 1 of the output produced by tools/web-export/replays. All times
 * here are session-relative integer microseconds. UI and extras use seconds. */
export interface ReplayFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface ReplayChunk extends ReplayFile {
  startUs: number;
  endUs: number;
  telemetry: ReplayFile;
  /** Optional 100 Hz spans inserted where 10 Hz loses motion detail. */
  detailRows?: number;
  /** Native proximity corrections can switch between 100 Hz samples. */
  contactRows?: number;
}

export interface ReplayManifest {
  version: 1;
  circuitId: string;
  year: number;
  title: string;
  source: "historical" | "preview";
  revision: string;
  durationUs: number;
  firstPlaybackUs: number;
  stepUs: number;
  padding: number;
  length: number;
  totalLaps?: number;
  sessionKey?: number;
  startDate?: string;
  trajectoryVersion: number;
  lineSHA256: string;
  roadSHA256: string;
  replaySHA256: string;
  drivers: Driver[];
  chunks: ReplayChunk[];
  extras: ReplayFile;
  audio: ReplayFile[];
  film?: Film & { circuit: string };
  circuitSHA256?: string;
  motionSHA256?: string;
  downloadedAt?: string;
  rectificationSummary?: string;
  streams?: string[];
  /** Derived locally. Never trust a value supplied by a manifest. */
  verified?: boolean;
}

export const POSE_BYTES = 16 * 4;
export const DETAIL_STEPS = 10;
// A base row index followed by nine interior 10 ms poses. Reuse the two
// endpoints from the 100 ms grid to make boundaries exact and seekable.
export const DETAIL_BYTES = 4 + (DETAIL_STEPS - 1) * POSE_BYTES;
// A detail substep index followed by nine native 1 ms (x, z) pairs.
export const CONTACT_STEPS = 10;
export const CONTACT_BYTES = 4 + (CONTACT_STEPS - 1) * 2 * 4;
export const TELEMETRY_BYTES = 28;
export const US = 1_000_000;
export const MAX_TIME_US = 86_400 * US;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

export function poseBytes(chunk: Pick<ReplayChunk, "startUs" | "endUs">, stepUs: number, drivers: number, padding = 1) {
  // Both ends are inclusive, with adjacent controls for cubic sampling and the telemetry estimator.
  return (Math.ceil((chunk.endUs - chunk.startUs) / stepUs) + 2 * padding + 1) * drivers * POSE_BYTES;
}

export function replayFiles(manifest: ReplayManifest): ReplayFile[] {
  return [
    manifest.extras,
    ...manifest.chunks.flatMap(chunk => [chunk, chunk.telemetry]),
    ...manifest.audio
  ];
}

/** For t == endUs, select the new chunk, except at the very end of the race. */
export function chunkIndex(chunks: ReplayChunk[], t: number) {
  let lo = 0, hi = chunks.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (chunks[mid].startUs <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

function check(valid: unknown, part: string): asserts valid {
  if (!valid) throw new Error(`Invalid replay manifest (${part}).`);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function triple(value: unknown) {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function checkFilm(film: unknown, circuitId: string, firstPlaybackUs: number, durationUs: number): asserts film is Film {
  const firstPlaybackTime = firstPlaybackUs / US;
  const duration = durationUs / US;
  check(object(film) && film.circuit === circuitId && text(film.title, 128) &&
    typeof film.start === "number" && Number.isFinite(film.start) &&
    film.start >= firstPlaybackTime && film.start + 30 <= duration &&
    text(film.hero, 8) && Array.isArray(film.omitted) &&
    film.omitted.every((id: unknown) => text(id, 8)) &&
    triple(film.firstEye) && triple(film.secondEye) && Number.isFinite(film.longLens) &&
    typeof film.broadcast === "boolean" && Number.isFinite(film.ceiling) &&
    Number.isFinite(film.orbit), "film");
}

function checkFile(value: unknown, used: Set<string>): asserts value is ReplayFile {
  check(object(value) && text(value.path, 256) &&
    value.path.split("/").every(segment => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(segment)) &&
    !used.has(value.path), "asset path");
  check(integer(value.bytes, 1, MAX_FILE_BYTES) && digest(value.sha256), value.path);
  used.add(value.path);
}

/** Validate before constructing URLs or allocating buffers from a manifest. */
export function parseManifest(raw: unknown, circuitId?: string): ReplayManifest {
  check(object(raw) && raw.version === 1, "unsupported version");
  check(text(raw.circuitId, 48) && /^[a-z0-9-]+$/.test(raw.circuitId) &&
    (!circuitId || raw.circuitId === circuitId) && integer(raw.year, 1950, 2100), "race");
  check(raw.circuitSHA256 === undefined || digest(raw.circuitSHA256), "circuit lock");
  check(raw.motionSHA256 === undefined || digest(raw.motionSHA256), "motion lock");
  check(raw.downloadedAt === undefined || (text(raw.downloadedAt, 64) && Number.isFinite(Date.parse(raw.downloadedAt))), "download date");
  check(raw.rectificationSummary === undefined || text(raw.rectificationSummary, 4096), "rectification summary");
  check(raw.streams === undefined || (Array.isArray(raw.streams) && raw.streams.every(s => text(s, 64))), "stream list");
  check(raw.source === "historical" || raw.source === "preview", "source");
  check(text(raw.title, 256) && digest(raw.revision) && digest(raw.replaySHA256), "revision");
  check(integer(raw.durationUs, 1, MAX_TIME_US) && integer(raw.firstPlaybackUs, 0, raw.durationUs)
    && raw.stepUs === 100_000 && raw.padding === 11, "clock");
  check(raw.trajectoryVersion === 2 && digest(raw.lineSHA256) && digest(raw.roadSHA256) &&
    typeof raw.length === "number" && Number.isFinite(raw.length) && raw.length > 0, "survey");
  check(raw.totalLaps === undefined || integer(raw.totalLaps, 1, 200), "laps");
  check(raw.sessionKey === undefined || integer(raw.sessionKey, 1, Number.MAX_SAFE_INTEGER), "session");
  check(raw.startDate === undefined || (text(raw.startDate, 64) &&
    Number.isFinite(Date.parse(raw.startDate))), "start date");
  check(Array.isArray(raw.drivers) && integer(raw.drivers.length, 1, 24), "driver count");
  const identifiers = new Set<string>();
  const numbers = new Set<number>();
  for (const driver of raw.drivers as unknown[]) {
    check(object(driver) && text(driver.id, 8) && /^[A-Z0-9_]+$/.test(driver.id) &&
      !identifiers.has(driver.id) && text(driver.name, 128) &&
      integer(driver.number, 0, 999) && !numbers.has(driver.number) && text(driver.color, 7) &&
      /^#[0-9a-f]{6}$/i.test(driver.color) && typeof driver.team === "string", "driver");
    identifiers.add(driver.id);
    numbers.add(driver.number);
  }
  const paths = new Set(["manifest.json"]);
  checkFile(raw.extras, paths);
  check(Array.isArray(raw.audio) && raw.audio.length <= 40, "audio");
  for (const file of raw.audio as unknown[]) {
    checkFile(file, paths);
    check(/^audio\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(mp3|m4a|aac|ogg|wav|opus)$/i.test(file.path) &&
      !file.path.includes(".."), "audio path");
  }
  if (raw.film !== undefined) checkFilm(raw.film, raw.circuitId, raw.firstPlaybackUs, raw.durationUs);
  check(Array.isArray(raw.chunks) && raw.chunks.length > 0, "chunks");
  let end = 0;
  for (const part of raw.chunks as unknown[]) {
    check(object(part) && end < raw.durationUs && part.startUs === end &&
      part.endUs === Math.min(end + 30 * US, raw.durationUs), "chunk range");
    checkFile(part, paths);
    checkFile(part.telemetry, paths);
    const base = poseBytes({ startUs: end, endUs: part.endUs }, raw.stepUs, raw.drivers.length, raw.padding);
    const maxDetails = Math.ceil((part.endUs - end) / raw.stepUs) * raw.drivers.length;
    check(part.detailRows === undefined || integer(part.detailRows, 0, maxDetails), "detail count");
    const details = part.detailRows ?? 0;
    check(part.contactRows === undefined || integer(part.contactRows, 0, details * DETAIL_STEPS), "contact count");
    check(part.bytes === base + details * DETAIL_BYTES + (part.contactRows ?? 0) * CONTACT_BYTES, "pose size");
    const table = 4 * (raw.drivers.length + 1);
    check(part.telemetry.bytes >= table + 2 * raw.drivers.length * TELEMETRY_BYTES &&
      (part.telemetry.bytes - table) % TELEMETRY_BYTES === 0, "telemetry size");
    end = part.endUs;
  }
  check(end === raw.durationUs, "incomplete timeline");
  return raw as unknown as ReplayManifest;
}


export function replayKey(id: string, year = 2026) {
  if (!integer(year, 1950, 2100) || !/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error("Invalid replay identity.");
  return year === 2026 ? id : year + "-" + id;
}

export function replayIdentity(key: string) {
  const match = /^(?:(\d{4})-)?([a-z0-9][a-z0-9-]*)$/.exec(key);
  if (!match) throw new Error("Invalid replay identity.");
  const year = Number(match[1] ?? 2026), id = match[2];
  if (replayKey(id, year) !== key) throw new Error("Noncanonical replay identity.");
  return { year, id };
}
