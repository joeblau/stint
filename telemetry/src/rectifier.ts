import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export interface Driver {
  id: string;
  name: string;
  number: number;
  color: string;
  team?: string | null;
}

export interface TyreStint {
  startLap: number;
  compound: string;
}

export interface PitStop {
  lap: number;
  entryTime: number;
  exitTime: number;
  stationary?: number | null;
}

export interface PositionSample {
  time: number;
  latitude: number;
  longitude: number;
  heading: number;
  speedKPH?: number | null;
  racePosition?: number | null;
  gapToLeader?: number | null;
  throttle?: number | null;
  brake?: number | null;
  drs?: boolean | null;
  gear?: number | null;
  rpm?: number | null;
}

export interface DriverRecording {
  driver: Driver;
  samples: PositionSample[];
  gridPosition?: number | null;
  stints?: TyreStint[] | null;
  pitStops?: PitStop[] | null;
}

export interface RaceReplay {
  version: number;
  title: string;
  circuit: GeoPoint[];
  recordings: DriverRecording[];
  totalLaps?: number | null;
  startDate?: string | number | null;
}

export interface SavedRaceReplay {
  version: number;
  circuitID: string;
  year: number;
  sessionKey: number;
  downloadedAt: string | number;
  replay: RaceReplay;
}

export interface RectifierOptions {
  maxPlausibleSpeedMPS?: number;
  maxOffTrackDistanceMeters?: number;
  maxRepairableFreezeSeconds?: number;
  minActiveDistanceMeters?: number;
  minCoverageFraction?: number;
  dropNeverMovedDrivers?: boolean;
  removeTeleportSpikes?: boolean;
  removeOffTrackOutliers?: boolean;
  repairFrozenMotionSegments?: boolean;
  collapseRedundantStationaryRuns?: boolean;
  stabilizeStationaryHeadings?: boolean;
  replacementCircuit?: GeoPoint[];
}

export type IssueSeverity = "info" | "warning" | "error";

export interface RectifierIssue {
  severity: IssueSeverity;
  code: string;
  driverID: string | null;
  message: string;
}

export interface DriverRectificationReport {
  driverID: string;
  inputSamples: number;
  outputSamples: number;
  totalDistanceMeters: number;
  invalidSamplesRemoved: number;
  duplicateTimestampsRemoved: number;
  offTrackOutliersRemoved: number;
  teleportSpikesRemoved: number;
  frozenSamplesRemoved: number;
  stationarySamplesCollapsed: number;
  channelsSanitized: number;
  headingsStabilized: number;
  unresolvedTeleports: number;
  largeTimeGaps: number;
  dropped: boolean;
  dropReason: string | null;
  retiredAtTime: number | null;
  truncatedFeed: boolean;
}

export interface RectificationReport {
  title: string;
  inputDrivers: number;
  outputDrivers: number;
  droppedDrivers: string[];
  inputSamples: number;
  outputSamples: number;
  invalidSamplesRemoved: number;
  duplicateTimestampsRemoved: number;
  offTrackOutliersRemoved: number;
  teleportSpikesRemoved: number;
  frozenSamplesRemoved: number;
  stationarySamplesCollapsed: number;
  channelsSanitized: number;
  headingsStabilized: number;
  unresolvedTeleports: number;
  largeTimeGaps: number;
  fieldStopWindows: number;
  circuitPointsBefore: number;
  circuitPointsAfter: number;
  totalModifications: number;
  isClean: boolean;
  drivers: DriverRectificationReport[];
  issues: RectifierIssue[];
}

export interface FileAuditResult {
  path: string;
  status: "clean" | "rectified" | "broken";
  envelope: "SavedRaceReplay" | "RaceReplay" | null;
  error: string | null;
  report: RectificationReport | null;
  quarantinedTo?: string;
}

const DEFAULT_OPTIONS: Required<Omit<RectifierOptions, "replacementCircuit">> = {
  maxPlausibleSpeedMPS: 120,
  maxOffTrackDistanceMeters: 500,
  maxRepairableFreezeSeconds: 12,
  minActiveDistanceMeters: 50,
  minCoverageFraction: 0.1,
  dropNeverMovedDrivers: true,
  removeTeleportSpikes: true,
  removeOffTrackOutliers: true,
  repairFrozenMotionSegments: true,
  collapseRedundantStationaryRuns: true,
  stabilizeStationaryHeadings: true,
};

const DEG_TO_RAD = Math.PI / 180;
const WGS84_A = 6_378_137.0;
const WGS84_E2 = 0.0066943799901413165;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const VALID_COMPOUNDS = new Set(["S", "M", "H", "I", "W"]);

function isValidGeoPoint(p: unknown): p is GeoPoint {
  if (!p || typeof p !== "object") return false;
  const { latitude, longitude } = p as Record<string, unknown>;
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 85 &&
    Math.abs(longitude) <= 180
  );
}

export function metersBetween(a: GeoPoint, b: GeoPoint): number {
  const lat1 = a.latitude * DEG_TO_RAD;
  const lat2 = b.latitude * DEG_TO_RAD;
  const dLat = lat2 - lat1;
  let dLonDeg = b.longitude - a.longitude;
  if (dLonDeg > 180) dLonDeg -= 360;
  else if (dLonDeg < -180) dLonDeg += 360;
  const dLon = dLonDeg * DEG_TO_RAD;
  const midLat = 0.5 * (lat1 + lat2);
  const sinLat = Math.sin(midLat);
  const denom = 1.0 - WGS84_E2 * sinLat * sinLat;
  const sqrtD = Math.sqrt(denom);
  const rn = WGS84_A / sqrtD;
  const rm = (WGS84_A * (1.0 - WGS84_E2)) / (denom * sqrtD);
  const dy = dLat * rm;
  const dx = dLon * rn * Math.cos(midLat);
  return Math.hypot(dx, dy);
}

function bearingDeg(a: GeoPoint, b: GeoPoint): number {
  const lat1 = a.latitude * DEG_TO_RAD;
  const lat2 = b.latitude * DEG_TO_RAD;
  const dLon = (b.longitude - a.longitude) * DEG_TO_RAD;
  const deg = (Math.atan2(Math.sin(dLon) * Math.cos(lat2), Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon)) * 180) / Math.PI;
  const normalized = ((deg % 360) + 360) % 360;
  return normalized >= 360 ? 0 : normalized;
}

function totalDistance(samples: PositionSample[]): number {
  let total = 0;
  for (let i = 1; i < samples.length; i++) total += metersBetween(samples[i - 1], samples[i]);
  return total;
}

function cleanDriverID(raw: unknown, num: number): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length > 0) return trimmed.slice(0, 8);
  return String(Math.max(0, Math.min(999, Math.trunc(num || 0))));
}

function cleanDriver(raw: Driver): Driver {
  const num = Number.isInteger(raw.number) ? Math.max(0, Math.min(999, raw.number)) : 0;
  const id = cleanDriverID(raw.id, num);
  const nameTrim = typeof raw.name === "string" ? raw.name.trim() : "";
  const name = nameTrim.length > 0 ? nameTrim.slice(0, 80) : `Driver ${num}`;
  const color = typeof raw.color === "string" && HEX_COLOR.test(raw.color) ? raw.color : "#A7A7A7";
  const cleaned: Driver = { id, name, number: num, color };
  if (typeof raw.team === "string" && raw.team.trim().length > 0) cleaned.team = raw.team;
  return cleaned;
}

function cleanStints(stints: TyreStint[] | null | undefined): TyreStint[] | undefined {
  if (!Array.isArray(stints) || stints.length === 0) return undefined;
  const byLap = new Map<number, string>();
  for (const s of stints) {
    if (!s || !Number.isInteger(s.startLap) || s.startLap < 1 || typeof s.compound !== "string") continue;
    const comp = s.compound.toUpperCase();
    if (!VALID_COMPOUNDS.has(comp)) continue;
    byLap.set(s.startLap, comp);
  }
  const sorted = [...byLap.entries()].sort((a, b) => a[0] - b[0]).map(([startLap, compound]) => ({ startLap, compound }));
  return sorted.length > 0 ? sorted : undefined;
}

function cleanPitStops(stops: PitStop[] | null | undefined): PitStop[] | undefined {
  if (!Array.isArray(stops) || stops.length === 0) return undefined;
  const valid = stops
    .filter(
      (s) =>
        s &&
        Number.isInteger(s.lap) &&
        s.lap >= 1 &&
        typeof s.entryTime === "number" &&
        typeof s.exitTime === "number" &&
        Number.isFinite(s.entryTime) &&
        Number.isFinite(s.exitTime) &&
        s.entryTime >= 0 &&
        s.exitTime > s.entryTime &&
        s.exitTime <= 86_400
    )
    .sort((a, b) => a.entryTime - b.entryTime);
  const out: PitStop[] = [];
  for (const stop of valid) {
    if (out.length > 0 && stop.entryTime < out[out.length - 1].exitTime) continue;
    const laneTime = stop.exitTime - stop.entryTime;
    const cleaned: PitStop = { lap: stop.lap, entryTime: stop.entryTime, exitTime: stop.exitTime };
    if (typeof stop.stationary === "number" && Number.isFinite(stop.stationary) && stop.stationary > 0 && stop.stationary <= laneTime) {
      cleaned.stationary = stop.stationary;
    }
    out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeSample(raw: PositionSample): { sample: PositionSample; changes: number } {
  let changes = 0;
  let heading = raw.heading;
  if (typeof heading !== "number" || !Number.isFinite(heading)) {
    heading = 0;
    changes++;
  } else if (heading < 0 || heading >= 360) {
    heading = ((heading % 360) + 360) % 360;
    if (heading >= 360) heading = 0;
    changes++;
  }

  let speedKPH = raw.speedKPH ?? undefined;
  if (speedKPH !== undefined && (typeof speedKPH !== "number" || !Number.isFinite(speedKPH) || speedKPH < 0 || speedKPH > 500)) {
    speedKPH = undefined;
    changes++;
  }

  const cleanPedal = (v: number | null | undefined): number | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      changes++;
      return undefined;
    }
    if (v <= 1) return v;
    if (v <= 100) {
      changes++;
      return v / 100;
    }
    changes++;
    return undefined;
  };
  const throttle = cleanPedal(raw.throttle);
  const brake = cleanPedal(raw.brake);

  let gear = raw.gear ?? undefined;
  if (gear !== undefined && (!Number.isInteger(gear) || gear < 0 || gear > 8)) {
    gear = undefined;
    changes++;
  }

  let rpm = raw.rpm ?? undefined;
  if (rpm !== undefined && (!Number.isInteger(rpm) || rpm < 0 || rpm > 25_000)) {
    rpm = undefined;
    changes++;
  }

  let racePosition = raw.racePosition ?? undefined;
  if (racePosition !== undefined && (!Number.isInteger(racePosition) || racePosition < 1 || racePosition > 24)) {
    racePosition = undefined;
    changes++;
  }

  let gapToLeader = raw.gapToLeader ?? undefined;
  if (racePosition === 1 && gapToLeader !== undefined && gapToLeader !== 0) {
    gapToLeader = 0;
    changes++;
  } else if (gapToLeader !== undefined && (typeof gapToLeader !== "number" || !Number.isFinite(gapToLeader) || gapToLeader < 0 || gapToLeader > 86_400)) {
    gapToLeader = undefined;
    changes++;
  }

  const drs = typeof raw.drs === "boolean" ? raw.drs : undefined;
  const sample: PositionSample = {
    time: raw.time,
    latitude: raw.latitude,
    longitude: raw.longitude,
    heading,
  };
  if (speedKPH !== undefined) sample.speedKPH = speedKPH;
  if (racePosition !== undefined) sample.racePosition = racePosition;
  if (gapToLeader !== undefined) sample.gapToLeader = gapToLeader;
  if (throttle !== undefined) sample.throttle = throttle;
  if (brake !== undefined) sample.brake = brake;
  if (drs !== undefined) sample.drs = drs;
  if (gear !== undefined) sample.gear = gear;
  if (rpm !== undefined) sample.rpm = rpm;
  return { sample, changes };
}

function richness(s: PositionSample): number {
  let score = 0;
  if (s.speedKPH != null) score++;
  if (s.racePosition != null) score++;
  if (s.throttle != null) score++;
  if (s.brake != null) score++;
  if (s.gear != null) score++;
  if (s.rpm != null) score++;
  return score;
}

function removeTeleportBursts(samples: PositionSample[], maxSpeedMPS: number): { samples: PositionSample[]; removed: number } {
  if (samples.length < 3) return { samples, removed: 0 };
  const kept: PositionSample[] = [samples[0]];
  let removed = 0;
  let i = 1;
  const maxBurst = 4;

  while (i < samples.length) {
    const anchor = kept[kept.length - 1];
    const dt = samples[i].time - anchor.time;
    const dm = metersBetween(anchor, samples[i]);
    if (dt > 0 && dm > 25 && dm > maxSpeedMPS * dt + 20) {
      let rejoin = -1;
      const limit = Math.min(samples.length - 1, i + maxBurst);
      for (let j = i + 1; j <= limit; j++) {
        const spanDT = samples[j].time - anchor.time;
        const spanDM = metersBetween(anchor, samples[j]);
        if (spanDT > 0 && spanDM <= maxSpeedMPS * spanDT + 25) {
          rejoin = j;
          break;
        }
      }
      if (rejoin !== -1) {
        removed += rejoin - i;
        i = rejoin;
        continue;
      }
    }
    kept.push(samples[i]);
    i++;
  }
  return { samples: kept, removed };
}

function computeFieldStopBins(allSamples: PositionSample[][], duration: number): boolean[] {
  if (allSamples.length < 2 || duration <= 10) return [];
  const binSize = 10;
  const binCount = Math.max(1, Math.ceil(duration / binSize));
  const stoppedVotes = new Int32Array(binCount);
  const totalVotes = new Int32Array(binCount);

  for (const samples of allSamples) {
    if (samples.length < 2) continue;
    let sampleIdx = 0;
    for (let binIdx = 0; binIdx < binCount; binIdx++) {
      const t0 = binIdx * binSize;
      const t1 = t0 + binSize;
      while (sampleIdx + 1 < samples.length && samples[sampleIdx].time < t0) sampleIdx++;
      if (samples[sampleIdx].time >= t1) continue;
      let endIdx = sampleIdx;
      while (endIdx + 1 < samples.length && samples[endIdx + 1].time <= t1) endIdx++;
      if (endIdx > sampleIdx) {
        totalVotes[binIdx]++;
        if (metersBetween(samples[sampleIdx], samples[endIdx]) < 5) stoppedVotes[binIdx]++;
      }
    }
  }
  const bins: boolean[] = [];
  for (let b = 0; b < binCount; b++) {
    bins.push(totalVotes[b] >= 2 && stoppedVotes[b] / totalVotes[b] >= 0.5);
  }
  return bins;
}

function isFieldStopped(time: number, bins: boolean[]): boolean {
  if (bins.length === 0) return false;
  const idx = Math.max(0, Math.min(bins.length - 1, Math.floor(time / 10)));
  return bins[idx];
}

function countWindows(bins: boolean[]): number {
  let count = 0;
  let active = false;
  for (const b of bins) {
    if (b && !active) {
      count++;
      active = true;
    } else if (!b) {
      active = false;
    }
  }
  return count;
}

function repairFrozenMotion(
  samples: PositionSample[],
  maxFreezeSeconds: number,
  maxSpeedMPS: number,
  fieldStopBins: boolean[]
): { samples: PositionSample[]; removed: number } {
  if (samples.length < 4) return { samples, removed: 0 };
  const keep = new Uint8Array(samples.length).fill(1);
  let removed = 0;
  let i = 0;

  while (i < samples.length - 2) {
    let j = i + 1;
    while (j < samples.length && metersBetween(samples[i], samples[j]) < 0.15) j++;
    const runEnd = j - 1;
    if (runEnd - i >= 2 && j < samples.length) {
      const freezeDuration = samples[runEnd].time - samples[i].time;
      if (freezeDuration > 0.4 && freezeDuration <= maxFreezeSeconds && !isFieldStopped(samples[i].time, fieldStopBins)) {
        const catchupDT = samples[j].time - samples[runEnd].time;
        const catchupDM = metersBetween(samples[runEnd], samples[j]);
        const totalDT = samples[j].time - samples[i].time;
        const totalDM = metersBetween(samples[i], samples[j]);
        let fastReported = false;
        for (let k = i; k <= runEnd; k++) {
          if ((samples[k].speedKPH ?? 0) > 15) {
            fastReported = true;
            break;
          }
        }
        const snapped = catchupDT > 0 && catchupDM > 20 && catchupDM / catchupDT > maxSpeedMPS * 0.85;
        const plausibleSpan = totalDT > 0 && totalDM / totalDT <= maxSpeedMPS + 5;
        if ((fastReported || snapped) && plausibleSpan) {
          for (let k = i + 1; k <= runEnd; k++) {
            keep[k] = 0;
            removed++;
          }
        }
      }
    }
    i = Math.max(i + 1, j);
  }
  if (removed === 0) return { samples, removed: 0 };
  const result: PositionSample[] = [];
  for (let idx = 0; idx < samples.length; idx++) if (keep[idx]) result.push(samples[idx]);
  return { samples: result, removed };
}

function detectRetirement(samples: PositionSample[], fieldStopBins: boolean[], referenceDuration: number): number | null {
  if (samples.length < 2 || referenceDuration <= 300 || fieldStopBins.length === 0) return null;
  const last = samples[samples.length - 1];
  let idx = samples.length - 1;
  while (idx > 0 && metersBetween(samples[idx - 1], last) < 3.0) idx--;
  const stopStart = samples[idx].time;
  if (last.time - stopStart < 180) return null;
  const startBin = Math.max(0, Math.floor(stopStart / 10));
  const endBin = Math.min(fieldStopBins.length - 1, Math.floor(last.time / 10));
  let racingBins = 0;
  for (let b = startBin; b <= endBin; b++) if (!fieldStopBins[b]) racingBins++;
  return racingBins >= 12 ? stopStart : null;
}

function collapseStationaryRuns(samples: PositionSample[]): { samples: PositionSample[]; collapsed: number } {
  if (samples.length < 4) return { samples, collapsed: 0 };
  const out: PositionSample[] = [samples[0]];
  let collapsed = 0;
  for (let i = 1; i < samples.length - 1; i++) {
    const prev = out[out.length - 1];
    const cur = samples[i];
    const next = samples[i + 1];
    const sameSpot = metersBetween(prev, cur) < 0.05 && metersBetween(cur, next) < 0.05;
    const sameMeta =
      cur.racePosition === prev.racePosition &&
      cur.speedKPH === prev.speedKPH &&
      cur.gear === prev.gear &&
      cur.drs === prev.drs &&
      cur.rpm === prev.rpm &&
      cur.throttle === prev.throttle &&
      cur.brake === prev.brake;
    const periodicAnchor = cur.time - prev.time >= 30;
    if (sameSpot && sameMeta && !periodicAnchor) collapsed++;
    else out.push(cur);
  }
  out.push(samples[samples.length - 1]);
  return { samples: out, collapsed };
}

function stabilizeHeadings(samples: PositionSample[]): { samples: PositionSample[]; stabilized: number } {
  if (samples.length < 2) return { samples, stabilized: 0 };
  const out = samples.slice();
  let stabilized = 0;
  let lastValid: number | null = null;
  for (let i = 0; i < samples.length - 1; i++) {
    if (metersBetween(samples[i], samples[i + 1]) >= 0.5) {
      lastValid = bearingDeg(samples[i], samples[i + 1]);
      break;
    }
  }
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i];
    const prev = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(samples.length - 1, i + 1)];
    const moveDist = metersBetween(prev, next);
    let target = cur.heading;
    if (moveDist >= 0.5) {
      target = bearingDeg(prev, next);
      lastValid = target;
    } else if (lastValid !== null) {
      target = lastValid;
    }
    const diff = Math.abs((((target - cur.heading + 540) % 360) + 360) % 360 - 180);
    if (moveDist < 0.5 && diff > 10) {
      out[i] = { ...cur, heading: target };
      stabilized++;
    }
  }
  return { samples: out, stabilized };
}

export function rectifyReplay(raw: RaceReplay, opts: RectifierOptions = {}): { replay: RaceReplay; report: RectificationReport } {
  const options = { ...DEFAULT_OPTIONS, ...opts };
  if (!raw || typeof raw !== "object" || raw.version !== 1) {
    throw new Error(`Unsupported or missing replay version (${raw?.version}).`);
  }
  if (!Array.isArray(raw.circuit) || !Array.isArray(raw.recordings)) {
    throw new Error("Replay is missing required circuit or recordings array.");
  }

  const issues: RectifierIssue[] = [];
  const srcCircuit = options.replacementCircuit ?? raw.circuit;
  let cleanedCircuit: GeoPoint[] = [];
  for (const p of srcCircuit) {
    if (!isValidGeoPoint(p)) continue;
    const prev = cleanedCircuit[cleanedCircuit.length - 1];
    if (!prev || prev.latitude !== p.latitude || prev.longitude !== p.longitude) {
      cleanedCircuit.push({ latitude: p.latitude, longitude: p.longitude });
    }
  }
  if (cleanedCircuit.length > 20_000) {
    const step = Math.max(1, Math.ceil(cleanedCircuit.length / 19_999));
    const sampled: GeoPoint[] = [];
    for (let i = 0; i < cleanedCircuit.length; i += step) sampled.push(cleanedCircuit[i]);
    const last = cleanedCircuit[cleanedCircuit.length - 1];
    if (sampled[sampled.length - 1] !== last) sampled.push(last);
    cleanedCircuit = sampled;
  }
  if (cleanedCircuit.length < 3) throw new Error("Circuit has fewer than 3 valid coordinate points.");
  if (cleanedCircuit.length !== raw.circuit.length) {
    issues.push({
      severity: "info",
      code: "circuit-cleaned",
      driverID: null,
      message: `Circuit geometry updated from ${raw.circuit.length} to ${cleanedCircuit.length} points.`,
    });
  }

  // Tangent plane for fast off-track outlier check.
  const refLat = cleanedCircuit[0].latitude;
  const refLon = cleanedCircuit[0].longitude;
  const refRad = refLat * DEG_TO_RAD;
  const refSin = Math.sin(refRad);
  const refDenom = 1 - WGS84_E2 * refSin * refSin;
  const refSqrt = Math.sqrt(refDenom);
  const latScale = ((WGS84_A * (1 - WGS84_E2)) / (refDenom * refSqrt)) * DEG_TO_RAD;
  const lonScale = (WGS84_A / refSqrt) * Math.cos(refRad) * DEG_TO_RAD;
  const cStride = Math.max(1, Math.floor(cleanedCircuit.length / 160));
  const circuitXY: Array<[number, number]> = [];
  let cMinX = Infinity,
    cMinY = Infinity,
    cMaxX = -Infinity,
    cMaxY = -Infinity;
  for (let i = 0; i < cleanedCircuit.length; i += cStride) {
    const x = (cleanedCircuit[i].longitude - refLon) * lonScale;
    const y = (cleanedCircuit[i].latitude - refLat) * latScale;
    circuitXY.push([x, y]);
    if (x < cMinX) cMinX = x;
    if (x > cMaxX) cMaxX = x;
    if (y < cMinY) cMinY = y;
    if (y > cMaxY) cMaxY = y;
  }
  const pad = options.maxOffTrackDistanceMeters;
  const maxOffTrackSq = pad * pad;
  const isOffTrack = (p: GeoPoint): boolean => {
    const x = (p.longitude - refLon) * lonScale;
    const y = (p.latitude - refLat) * latScale;
    if (x < cMinX - pad || x > cMaxX + pad || y < cMinY - pad || y > cMaxY + pad) return true;
    const n = circuitXY.length;
    if (n < 2) return false;
    for (let i = 0; i < n; i++) {
      const [ax, ay] = circuitXY[i];
      const [bx, by] = circuitXY[(i + 1) % n];
      const abx = bx - ax;
      const aby = by - ay;
      const lenSq = abx * abx + aby * aby;
      const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((x - ax) * abx + (y - ay) * aby) / lenSq)) : 0;
      const ex = x - (ax + abx * t);
      const ey = y - (ay + aby * t);
      if (ex * ex + ey * ey <= maxOffTrackSq) return false;
    }
    return true;
  };

  // Deduplicate drivers by ID.
  const byID = new Map<string, DriverRecording>();
  const order: string[] = [];
  for (const rec of raw.recordings) {
    if (!rec || !rec.driver || !Array.isArray(rec.samples)) continue;
    const id = cleanDriverID(rec.driver.id, rec.driver.number);
    const existing = byID.get(id);
    if (existing) {
      if (rec.samples.length > existing.samples.length) byID.set(id, rec);
      issues.push({ severity: "warning", code: "duplicate-driver", driverID: id, message: `Duplicate driver ID ${id}; kept more complete recording.` });
    } else {
      order.push(id);
      byID.set(id, rec);
    }
  }
  const ordered = order.slice(0, 24).map((id) => byID.get(id)!);
  if (ordered.length === 0) throw new Error("Replay contains no valid driver recordings.");

  // Stage 1: per-driver sanitization.
  const stages = ordered.map((rec) => {
    const driver = cleanDriver(rec.driver);
    let invalidRemoved = 0;
    let offTrackRemoved = 0;
    let channelsSanitized = 0;
    const valid: PositionSample[] = [];
    for (const s of rec.samples) {
      if (
        !s ||
        typeof s.time !== "number" ||
        !Number.isFinite(s.time) ||
        s.time < 0 ||
        s.time > 86_400 ||
        !isValidGeoPoint(s) ||
        (s.latitude === 0 && s.longitude === 0)
      ) {
        invalidRemoved++;
        continue;
      }
      if (options.removeOffTrackOutliers && isOffTrack(s)) {
        offTrackRemoved++;
        continue;
      }
      const { sample, changes } = sanitizeSample(s);
      channelsSanitized += changes;
      valid.push(sample);
    }
    valid.sort((a, b) => a.time - b.time);
    const deduped: PositionSample[] = [];
    let duplicateTimestampsRemoved = 0;
    for (const s of valid) {
      const prev = deduped[deduped.length - 1];
      if (prev && s.time <= prev.time) {
        duplicateTimestampsRemoved++;
        if (richness(s) > richness(prev)) deduped[deduped.length - 1] = s;
      } else {
        deduped.push(s);
      }
    }
    return {
      driver,
      recording: rec,
      samples: deduped,
      inputCount: rec.samples.length,
      invalidRemoved,
      duplicateTimestampsRemoved,
      offTrackRemoved,
      channelsSanitized,
      totalDistance: totalDistance(deduped),
      maxTime: deduped.length > 0 ? deduped[deduped.length - 1].time : 0,
    };
  });

  const maxFieldDist = Math.max(0, ...stages.map((s) => s.totalDistance));
  const fieldRaced = maxFieldDist > 1_000;
  const sortedMax = stages.map((s) => s.maxTime).sort((a, b) => a - b);
  const referenceDuration = sortedMax.length > 0 ? sortedMax[Math.floor(sortedMax.length / 2)] : 0;
  const fieldStopBins = computeFieldStopBins(
    stages.map((s) => s.samples),
    referenceDuration
  );

  // Stage 2: spikes, freezes, stuck drivers, stationary collapse, headings.
  const finalRecordings: DriverRecording[] = [];
  const driverReports: DriverRectificationReport[] = [];
  const droppedDrivers: string[] = [];

  for (const stage of stages) {
    const drvID = stage.driver.id;
    let samples = stage.samples;
    if (samples.length < 2) {
      droppedDrivers.push(drvID);
      issues.push({ severity: "warning", code: "driver-dropped-empty", driverID: drvID, message: `Dropped ${drvID}: fewer than 2 valid samples remaining.` });
      driverReports.push({
        driverID: drvID,
        inputSamples: stage.inputCount,
        outputSamples: 0,
        totalDistanceMeters: stage.totalDistance,
        invalidSamplesRemoved: stage.invalidRemoved,
        duplicateTimestampsRemoved: stage.duplicateTimestampsRemoved,
        offTrackOutliersRemoved: stage.offTrackRemoved,
        teleportSpikesRemoved: 0,
        frozenSamplesRemoved: 0,
        stationarySamplesCollapsed: 0,
        channelsSanitized: stage.channelsSanitized,
        headingsStabilized: 0,
        unresolvedTeleports: 0,
        largeTimeGaps: 0,
        dropped: true,
        dropReason: "fewer-than-2-valid-samples",
        retiredAtTime: null,
        truncatedFeed: true,
      });
      continue;
    }

    let frozenSamplesRemoved = 0;
    if (options.repairFrozenMotionSegments) {
      const r = repairFrozenMotion(samples, options.maxRepairableFreezeSeconds, options.maxPlausibleSpeedMPS, fieldStopBins);
      samples = r.samples;
      frozenSamplesRemoved = r.removed;
    }

    let teleportSpikesRemoved = 0;
    if (options.removeTeleportSpikes) {
      const r = removeTeleportBursts(samples, options.maxPlausibleSpeedMPS);
      samples = r.samples;
      teleportSpikesRemoved = r.removed;
    }

    const cleanedDist = totalDistance(samples);
    if (options.dropNeverMovedDrivers && fieldRaced && cleanedDist < options.minActiveDistanceMeters) {
      droppedDrivers.push(drvID);
      issues.push({
        severity: "warning",
        code: "driver-dropped-stuck",
        driverID: drvID,
        message: `Dropped ${drvID}: car never moved (${Math.round(cleanedDist)} m while field raced).`,
      });
      driverReports.push({
        driverID: drvID,
        inputSamples: stage.inputCount,
        outputSamples: 0,
        totalDistanceMeters: cleanedDist,
        invalidSamplesRemoved: stage.invalidRemoved,
        duplicateTimestampsRemoved: stage.duplicateTimestampsRemoved,
        offTrackOutliersRemoved: stage.offTrackRemoved,
        teleportSpikesRemoved,
        frozenSamplesRemoved,
        stationarySamplesCollapsed: 0,
        channelsSanitized: stage.channelsSanitized,
        headingsStabilized: 0,
        unresolvedTeleports: 0,
        largeTimeGaps: 0,
        dropped: true,
        dropReason: "never-moved-stuck-car",
        retiredAtTime: 0,
        truncatedFeed: false,
      });
      continue;
    }

    const retiredAt = detectRetirement(samples, fieldStopBins, referenceDuration);

    let stationaryCollapsed = 0;
    if (options.collapseRedundantStationaryRuns) {
      const r = collapseStationaryRuns(samples);
      samples = r.samples;
      stationaryCollapsed = r.collapsed;
    }

    if (samples[0].time > 0) {
      const first = samples[0];
      samples = [{ time: 0, latitude: first.latitude, longitude: first.longitude, heading: first.heading }, ...samples];
    }

    let headingsStabilized = 0;
    if (options.stabilizeStationaryHeadings) {
      const r = stabilizeHeadings(samples);
      samples = r.samples;
      headingsStabilized = r.stabilized;
    }

    let unresolvedTeleports = 0;
    let largeTimeGaps = 0;
    for (let i = 1; i < samples.length; i++) {
      const dt = samples[i].time - samples[i - 1].time;
      if (dt > 10) largeTimeGaps++;
      const dm = metersBetween(samples[i - 1], samples[i]);
      if (dt > 0 && dm > 25 && dm / dt > options.maxPlausibleSpeedMPS) unresolvedTeleports++;
    }

    const span = samples[samples.length - 1].time - samples[0].time;
    const truncated = referenceDuration > 600 && span < referenceDuration * options.minCoverageFraction;
    if (truncated) {
      issues.push({
        severity: "warning",
        code: "truncated-feed",
        driverID: drvID,
        message: `${drvID} covers only ${Math.round(span)} s of ${Math.round(referenceDuration)} s session.`,
      });
    }
    if (retiredAt !== null) {
      issues.push({
        severity: "info",
        code: "driver-retired-or-stuck",
        driverID: drvID,
        message: `${drvID} stopped permanently at t=${Math.round(retiredAt)} s.`,
      });
    }

    const recOut: DriverRecording = { driver: stage.driver, samples };
    if (Number.isInteger(stage.recording.gridPosition) && stage.recording.gridPosition! >= 1 && stage.recording.gridPosition! <= 24) {
      recOut.gridPosition = stage.recording.gridPosition;
    }
    const stints = cleanStints(stage.recording.stints);
    if (stints) recOut.stints = stints;
    const stops = cleanPitStops(stage.recording.pitStops);
    if (stops) recOut.pitStops = stops;

    finalRecordings.push(recOut);
    driverReports.push({
      driverID: drvID,
      inputSamples: stage.inputCount,
      outputSamples: samples.length,
      totalDistanceMeters: Math.round(cleanedDist * 10) / 10,
      invalidSamplesRemoved: stage.invalidRemoved,
      duplicateTimestampsRemoved: stage.duplicateTimestampsRemoved,
      offTrackOutliersRemoved: stage.offTrackRemoved,
      teleportSpikesRemoved,
      frozenSamplesRemoved,
      stationarySamplesCollapsed: stationaryCollapsed,
      channelsSanitized: stage.channelsSanitized,
      headingsStabilized,
      unresolvedTeleports,
      largeTimeGaps,
      dropped: false,
      dropReason: null,
      retiredAtTime: retiredAt,
      truncatedFeed: truncated,
    });
  }

  if (finalRecordings.length === 0) throw new Error("No usable driver recordings remained after rectification.");

  const titleTrim = typeof raw.title === "string" ? raw.title.trim() : "";
  const title = titleTrim.length > 0 ? titleTrim.slice(0, 120) : "Race Replay";
  const replayOut: RaceReplay = { version: 1, title, circuit: cleanedCircuit, recordings: finalRecordings };
  if (Number.isInteger(raw.totalLaps) && raw.totalLaps! >= 1 && raw.totalLaps! <= 200) replayOut.totalLaps = raw.totalLaps;
  if (raw.startDate !== undefined && raw.startDate !== null) replayOut.startDate = raw.startDate;

  const sum = (fn: (d: DriverRectificationReport) => number) => driverReports.reduce((acc, d) => acc + fn(d), 0);
  const invalidSamplesRemoved = sum((d) => d.invalidSamplesRemoved);
  const duplicateTimestampsRemoved = sum((d) => d.duplicateTimestampsRemoved);
  const offTrackOutliersRemoved = sum((d) => d.offTrackOutliersRemoved);
  const teleportSpikesRemoved = sum((d) => d.teleportSpikesRemoved);
  const frozenSamplesRemoved = sum((d) => d.frozenSamplesRemoved);
  const stationarySamplesCollapsed = sum((d) => d.stationarySamplesCollapsed);
  const channelsSanitized = sum((d) => d.channelsSanitized);
  const headingsStabilized = sum((d) => d.headingsStabilized);
  const totalModifications =
    droppedDrivers.length +
    invalidSamplesRemoved +
    duplicateTimestampsRemoved +
    offTrackOutliersRemoved +
    teleportSpikesRemoved +
    frozenSamplesRemoved +
    stationarySamplesCollapsed +
    channelsSanitized +
    headingsStabilized;

  const report: RectificationReport = {
    title: replayOut.title,
    inputDrivers: raw.recordings.length,
    outputDrivers: finalRecordings.length,
    droppedDrivers,
    inputSamples: sum((d) => d.inputSamples),
    outputSamples: sum((d) => d.outputSamples),
    invalidSamplesRemoved,
    duplicateTimestampsRemoved,
    offTrackOutliersRemoved,
    teleportSpikesRemoved,
    frozenSamplesRemoved,
    stationarySamplesCollapsed,
    channelsSanitized,
    headingsStabilized,
    unresolvedTeleports: sum((d) => d.unresolvedTeleports),
    largeTimeGaps: sum((d) => d.largeTimeGaps),
    fieldStopWindows: countWindows(fieldStopBins),
    circuitPointsBefore: raw.circuit.length,
    circuitPointsAfter: cleanedCircuit.length,
    totalModifications,
    isClean: totalModifications === 0 && issues.every((iss) => iss.severity === "info"),
    drivers: driverReports,
    issues,
  };

  return { replay: replayOut, report };
}

export async function loadCircuitGeoJSON(geojsonPath: string): Promise<GeoPoint[]> {
  const doc = JSON.parse(await readFile(geojsonPath, "utf8"));
  const coords = doc?.features?.[0]?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 3) throw new Error(`Invalid circuit GeoJSON: ${geojsonPath}`);
  return coords.map((c: number[]) => ({ latitude: c[1], longitude: c[0] }));
}

export async function rectifyFile(
  filePath: string,
  opts: RectifierOptions & { writePath?: string; inPlace?: boolean; quarantineBroken?: boolean } = {}
): Promise<FileAuditResult> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (err) {
    return { path: filePath, status: "broken", envelope: null, error: `Unreadable file: ${(err as Error).message}`, report: null };
  }
  if (text.trim().length === 0) {
    return await handleBroken(filePath, null, "File is empty (0 bytes).", opts.quarantineBroken);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return await handleBroken(filePath, null, `Corrupt JSON: ${(err as Error).message}`, opts.quarantineBroken);
  }
  if (!parsed || typeof parsed !== "object") {
    return await handleBroken(filePath, null, "Root JSON value is not an object.", opts.quarantineBroken);
  }
  const obj = parsed as Record<string, unknown>;
  const isSaved = obj.replay && typeof obj.replay === "object" && typeof obj.circuitID === "string";
  const envelope: "SavedRaceReplay" | "RaceReplay" = isSaved ? "SavedRaceReplay" : "RaceReplay";

  try {
    const rawReplay = (isSaved ? obj.replay : obj) as RaceReplay;
    const { replay, report } = rectifyReplay(rawReplay, opts);
    const outPayload = isSaved ? { ...(obj as unknown as SavedRaceReplay), replay } : replay;
    const dest = opts.writePath ?? (opts.inPlace && !report.isClean ? filePath : undefined);
    if (dest) {
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, JSON.stringify(outPayload));
    }
    return { path: filePath, status: report.isClean ? "clean" : "rectified", envelope, error: null, report };
  } catch (err) {
    return await handleBroken(filePath, envelope, (err as Error).message, opts.quarantineBroken);
  }
}

async function handleBroken(
  filePath: string,
  envelope: "SavedRaceReplay" | "RaceReplay" | null,
  error: string,
  quarantine?: boolean
): Promise<FileAuditResult> {
  if (quarantine) {
    const quarantineDir = join(dirname(filePath), "_broken");
    await mkdir(quarantineDir, { recursive: true });
    const dest = join(quarantineDir, basename(filePath));
    await rename(filePath, dest);
    return { path: filePath, status: "broken", envelope, error, report: null, quarantinedTo: dest };
  }
  return { path: filePath, status: "broken", envelope, error, report: null };
}

export async function rectifyDirectory(
  dirPath: string,
  opts: RectifierOptions & { inPlace?: boolean; quarantineBroken?: boolean } = {}
): Promise<FileAuditResult[]> {
  const entries = (await readdir(dirPath)).filter((f) => extname(f).toLowerCase() === ".json").sort();
  const results: FileAuditResult[] = [];
  for (const name of entries) {
    results.push(await rectifyFile(join(dirPath, name), opts));
  }
  return results;
}
