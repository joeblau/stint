import { dot, plane, recoverSparseFixes, sub } from "./fixes";
import {
  angle,
  clamp,
  meters,
  rad,
  same,
  wrap,
  type GeoPoint,
  type PositionSample,
  type RaceData,
  type Recording,
} from "./types";

export const defaults = {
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
export type Options = Partial<typeof defaults> & { replacementCircuit?: GeoPoint[] };
export interface Issue {
  severity: "warning" | "info";
  code: string;
  driverID?: string;
  message: string;
}
const counters = () => ({
  inputSamples: 0,
  outputSamples: 0,
  invalidSamplesRemoved: 0,
  duplicateTimestampsRemoved: 0,
  offTrackOutliersRemoved: 0,
  teleportSpikesRemoved: 0,
  frozenSamplesRemoved: 0,
  stationarySamplesCollapsed: 0,
  channelsSanitized: 0,
  headingsStabilized: 0,
  unresolvedTeleports: 0,
  largeTimeGaps: 0,
});
export interface DriverReport extends ReturnType<typeof counters> {
  driverID: string;
  totalDistanceMeters: number;
  retiredAtTime?: number;
  dropped: boolean;
  dropReason?: string;
  truncatedFeed: boolean;
}
const text = (v: unknown, limit: number) => (typeof v === "string" ? v.trim().slice(0, limit) : "");
function valid(v: unknown, lo: number, hi: number): v is number {
  return typeof v === "number" && v >= lo && v <= hi;
}
const validPoint = (p: GeoPoint) => !!p && valid(p.latitude, -85, 85) && valid(p.longitude, -180, 180);
const integer = (v: unknown, lo: number, hi: number) => (valid(v, lo, hi) && Number.isInteger(v) ? v : undefined);
const sumDistance = (s: PositionSample[]) => s.reduce((d, p, i) => (i ? d + meters(s[i - 1], p) : d), 0);

function limit<T>(list: T[], cap: number) {
  if (list.length <= cap) return list;
  const stride = Math.ceil(list.length / (cap - 1));
  return list.filter((_, i) => i % stride === 0 || i === list.length - 1);
}
const channels = ["racePosition", "speedKPH", "rpm", "gear", "drs", "throttle", "brake", "gapToLeader"] as const;
const richness = (s: PositionSample) => channels.reduce((v, k) => v + Number(s[k] != null), 0);
function sanitize(s: PositionSample, r: DriverReport): PositionSample {
  const pedal = (v: unknown) => (valid(v, 0, 100) ? (v > 1 ? v / 100 : v) : undefined);
  const racePosition = integer(s.racePosition, 1, 24);
  const result = {
    time: s.time,
    latitude: s.latitude,
    longitude: s.longitude,
    heading: Number.isFinite(s.heading) ? wrap(s.heading) : 0,
    racePosition,
    speedKPH: valid(s.speedKPH, 0, 500) ? s.speedKPH : undefined,
    gear: integer(s.gear, 0, 8),
    rpm: integer(s.rpm, 0, 25000),
    drs: typeof s.drs === "boolean" ? s.drs : undefined,
    throttle: pedal(s.throttle),
    brake: pedal(s.brake),
    gapToLeader: racePosition === 1 ? 0 : valid(s.gapToLeader, 0, 86400) ? s.gapToLeader : undefined,
  };
  if (result.heading !== s.heading) r.channelsSanitized++;
  for (const key of channels) if (s[key] != null && result[key] !== s[key]) r.channelsSanitized++;
  return result;
}
function stopBins(field: PositionSample[][], duration: number) {
  const n = Math.max(1, Math.ceil(duration / 10)),
    stopped = new Uint8Array(n),
    total = new Uint8Array(n);
  for (const s of field)
    for (let k = 0, i = 0; k < n && i < s.length; k++) {
      while (i < s.length && s[i].time < k * 10) i++;
      const start = i;
      while (i + 1 < s.length && s[i + 1].time <= k * 10 + 10) i++;
      if (i <= start) continue;
      total[k]++;
      if (meters(s[start], s[i]) < 5) stopped[k]++;
    }
  return Array.from(total, (v, i) => v >= 2 && stopped[i] * 2 >= v);
}
function repair(s: PositionSample[], r: DriverReport, bins: boolean[], opt: typeof defaults) {
  const speed = opt.maxPlausibleSpeedMPS;
  if (opt.repairFrozenMotionSegments) {
    const skip = new Uint8Array(s.length);
    for (let i = 0; i < s.length - 2;) {
      let j = i + 1,
        fast = (s[i].speedKPH ?? 0) > 15;
      while (j < s.length && meters(s[i], s[j]) < 0.15) {
        fast ||= (s[j].speedKPH ?? 0) > 15;
        j++;
      }
      const dt = s[j - 1].time - s[i].time;
      if (
        j - i >= 3 &&
        j < s.length &&
        dt > 0.4 &&
        dt <= opt.maxRepairableFreezeSeconds &&
        !bins[Math.min(bins.length - 1, Math.floor(s[i].time / 10))]
      ) {
        const jump = meters(s[j - 1], s[j]);
        if (
          (fast || (jump > 20 && jump > speed * 0.85 * (s[j].time - s[j - 1].time))) &&
          meters(s[i], s[j]) <= (speed + 5) * (s[j].time - s[i].time)
        ) {
          skip.fill(1, i + 1, j);
          r.frozenSamplesRemoved += j - i - 1;
        }
      }
      i = j;
    }
    if (r.frozenSamplesRemoved) s = s.filter((_, i) => !skip[i]);
  }
  if (!opt.removeTeleportSpikes || s.length < 3) return s;
  const kept = [s[0]];
  for (let i = 1; i < s.length; i++) {
    const a = kept[kept.length - 1],
      d = meters(a, s[i]);
    if (d > 25 && d > speed * (s[i].time - a.time) + 20) {
      for (let j = i + 1; j < Math.min(i + 5, s.length); j++) {
        if (meters(a, s[j]) > speed * (s[j].time - a.time) + 25) continue;
        r.teleportSpikesRemoved += j - i;
        i = j;
        break;
      }
    }
    kept.push(s[i]);
  }
  return kept;
}
function stabilize(s: PositionSample[], r: DriverReport) {
  function bearing(a: GeoPoint, b: GeoPoint) {
    const x = a.latitude * rad,
      y = b.latitude * rad,
      d = (b.longitude - a.longitude) * rad;
    return wrap(
      Math.atan2(Math.sin(d) * Math.cos(y), Math.cos(x) * Math.sin(y) - Math.sin(x) * Math.cos(y) * Math.cos(d)) /
        rad,
    );
  }
  let held: number | undefined;
  for (let i = 1; i < s.length; i++)
    if (meters(s[i - 1], s[i]) >= 0.5) {
      held = bearing(s[i - 1], s[i]);
      break;
    }
  for (let i = 0; i < s.length; i++) {
    const a = s[Math.max(i - 1, 0)],
      b = s[Math.min(i + 1, s.length - 1)];
    if (meters(a, b) >= 0.5) held = bearing(a, b);
    else if (held !== undefined && Math.abs(angle(held - s[i].heading)) > 10) {
      s[i].heading = held;
      r.headingsStabilized++;
    }
  }
}
function cleanTiming(rec: Recording) {
  const stints = new Map<number, string>();
  for (const v of Array.isArray(rec.stints) ? rec.stints : []) {
    const code = text(v?.compound, 10).toUpperCase();
    if (integer(v?.startLap, 1, 200) && /^[SMHIW]$/.test(code)) stints.set(v.startLap, code);
  }
  const stops: NonNullable<Recording["pitStops"]> = [];
  if (Array.isArray(rec.pitStops))
    for (const v of rec.pitStops
      .filter(
        (v) =>
          integer(v?.lap, 1, 200) &&
          valid(v.entryTime, 0, 86400) &&
          valid(v.exitTime, v.entryTime, 86400) &&
          v.exitTime > v.entryTime,
      )
      .sort((a, b) => a.entryTime - b.entryTime)) {
      if (stops.length && v.entryTime < stops[stops.length - 1].exitTime) continue;
      stops.push({
        lap: v.lap,
        entryTime: v.entryTime,
        exitTime: v.exitTime,
        stationary:
          valid(v.stationary, 0, v.exitTime - v.entryTime) && v.stationary > 0 ? v.stationary : undefined,
      });
    }
  return {
    gridPosition: integer(rec.gridPosition, 1, 24),
    pitStops: stops.length ? stops : undefined,
    stints: stints.size
      ? [...stints].sort(([a], [b]) => a - b).map(([startLap, compound]) => ({ startLap, compound }))
      : undefined,
  };
}

export function rectify(input: unknown, options: Options = {}) {
  const raw = input as RaceData,
    opt = { ...defaults, ...options };
  if (raw?.version !== 1 || !Array.isArray(raw.recordings))
    throw new Error("Invalid replay or unsupported version");
  const source = opt.replacementCircuit ?? raw.circuit;
  if (!Array.isArray(source)) throw new Error("Missing circuit");
  const unique: GeoPoint[] = [];
  for (const p of source)
    if (validPoint(p) && !(unique.length && same(unique[unique.length - 1], p)))
      unique.push({ latitude: p.latitude, longitude: p.longitude });
  const circuit = limit(unique, 20000);
  if (new Set(circuit.map((v) => v.latitude + "," + v.longitude)).size < 3) throw new Error("Invalid circuit");
  const { xy } = plane(circuit[0], true),
    stride = Math.max(1, Math.floor(circuit.length / 160));
  const route = circuit.filter((_, i) => i % stride === 0).map(xy);
  const segments = route.map((a, i) => {
    const v = sub(route[(i + 1) % route.length], a);
    return { a, v, den: Math.max(1e-9, dot(v, v)) };
  });
  const nearby = (fix: GeoPoint) => {
    const p = xy(fix);
    for (const { a, v, den } of segments) {
      const dx = p.x - a.x,
        dy = p.y - a.y,
        t = clamp((dx * v.x + dy * v.y) / den, 0, 1);
      if ((dx - t * v.x) ** 2 + (dy - t * v.y) ** 2 <= opt.maxOffTrackDistanceMeters ** 2) return true;
    }
    return false;
  };
  const issues: Issue[] = [],
    recordings: Recording[] = [],
    byID = new Map<string, Recording>();
  for (const rec of raw.recordings) {
    if (!rec?.driver || !Array.isArray(rec.samples)) continue;
    const d = rec.driver,
      number = clamp(Math.trunc(Number.isFinite(d.number) ? d.number : 0), 0, 999);
    const id = text(d.id, 8) || String(number);
    if (byID.has(id) && byID.get(id)!.samples.length >= rec.samples.length) continue;
    byID.set(id, {
      ...rec,
      driver: {
        id,
        number,
        name: text(d.name, 80) || "Driver " + number,
        team: text(d.team, 80),
        color: typeof d.color === "string" && /^#[0-9a-f]{6}$/i.test(d.color) ? d.color : "#A7A7A7",
      },
    });
  }
  const stages = [...byID.values()].slice(0, 24).map((rec) => {
    const report: DriverReport = {
      ...counters(),
      driverID: rec.driver.id,
      inputSamples: rec.samples.length,
      totalDistanceMeters: 0,
      dropped: false,
      truncatedFeed: false,
    };
    const validSamples: PositionSample[] = [],
      samples: PositionSample[] = [];
    for (const p of rec.samples) {
      if (!validPoint(p) || !valid(p.time, 0, 86400) || (!p.latitude && !p.longitude))
        report.invalidSamplesRemoved++;
      else if (opt.removeOffTrackOutliers && !nearby(p)) report.offTrackOutliersRemoved++;
      else validSamples.push(sanitize(p, report));
    }
    validSamples.sort((a, b) => a.time - b.time);
    for (const p of validSamples) {
      const last = samples[samples.length - 1];
      if (p.time === last?.time) {
        if (richness(p) > richness(last)) samples[samples.length - 1] = p;
        report.duplicateTimestampsRemoved++;
      } else samples.push(p);
    }
    return { rec, report, samples };
  });
  const durations = stages.map((v) => v.samples.at(-1)?.time ?? 0).sort((a, b) => a - b);
  const duration = durations[durations.length >>> 1] ?? 0;
  const bins = stopBins(
    stages.map((v) => v.samples),
    duration,
  );
  const raced = stages.some((v) => sumDistance(v.samples) > 1000);
  for (const { rec, report: r, samples } of stages) {
    const warn = (code: string, message: string) =>
      issues.push({ driverID: r.driverID, code, message, severity: "warning" });
    const recovered = opt.repairFrozenMotionSegments ? recoverSparseFixes(samples, circuit) : samples;
    if (recovered !== samples) warn("sparseFixes", "Reconstructed sparse GPS from wheel speed");
    let s = repair(recovered, r, bins, opt);
    r.totalDistanceMeters = sumDistance(s);
    if (
      s.length < 2 ||
      (raced && opt.dropNeverMovedDrivers && r.totalDistanceMeters < opt.minActiveDistanceMeters)
    ) {
      r.dropped = true;
      r.dropReason = s.length < 2 ? "Insufficient samples" : "Did not move";
      warn("dropped", r.dropReason);
      continue;
    }
    const last = s[s.length - 1];
    let k = s.length - 1;
    while (k && meters(s[k - 1], last) < 3) k--;
    if (
      duration > 300 &&
      last.time - s[k].time >= 180 &&
      bins.slice(Math.floor(s[k].time / 10), Math.floor(last.time / 10) + 1).filter((v) => !v).length >= 12
    )
      r.retiredAtTime = s[k].time;
    if (opt.collapseRedundantStationaryRuns && s.length >= 4) {
      let prev = s[0];
      s = s.filter((v, i) => {
        if (
          i &&
          i + 1 < s.length &&
          v.time - prev.time < 30 &&
          meters(v, prev) < 0.05 &&
          meters(v, s[i + 1]) < 0.05 &&
          channels.every((key) => v[key] === prev[key])
        ) {
          r.stationarySamplesCollapsed++;
          return false;
        }
        prev = v;
        return true;
      });
    }
    if (s[0].time > 0) {
      const { latitude, longitude, heading } = s[0];
      s.unshift({ time: 0, latitude, longitude, heading, speedKPH: null });
      warn("anchor", "Added zero-time anchor");
    }
    if (opt.stabilizeStationaryHeadings) stabilize(s, r);
    s = limit(s, 200000);
    for (let i = 1; i < s.length; i++) {
      const dt = s[i].time - s[i - 1].time;
      if (dt > 10) r.largeTimeGaps++;
      if (meters(s[i - 1], s[i]) > opt.maxPlausibleSpeedMPS * dt + 20) r.unresolvedTeleports++;
    }
    r.truncatedFeed = duration > 600 && last.time < duration * opt.minCoverageFraction;
    if (r.truncatedFeed) warn("truncated", "Limited recording coverage");
    if (r.unresolvedTeleports) warn("jump", "Unresolved GPS discontinuity");
    r.outputSamples = s.length;
    recordings.push({ driver: rec.driver, samples: s, ...cleanTiming(rec) });
  }
  if (!recordings.length) throw new Error("No usable driver recordings");
  const replay: RaceData = {
    version: 1,
    title: text(raw.title, 120) || "Race Replay",
    circuit,
    recordings,
    totalLaps: integer(raw.totalLaps, 1, 200),
    startDate: typeof raw.startDate === "string" || Number.isFinite(raw.startDate) ? raw.startDate : undefined,
    trajectoryVersion: integer(raw.trajectoryVersion, 1, 2),
  };
  const drivers = stages.map((v) => v.report),
    totals = counters();
  for (const key of Object.keys(totals) as (keyof typeof totals)[])
    totals[key] = drivers.reduce((sum, r) => sum + r[key], 0);
  const droppedDrivers = drivers.filter((v) => v.dropped).map((v) => v.driverID);
  const totalModifications =
    raw.recordings.length -
    recordings.length +
    totals.invalidSamplesRemoved +
    totals.duplicateTimestampsRemoved +
    totals.offTrackOutliersRemoved +
    totals.teleportSpikesRemoved +
    totals.frozenSamplesRemoved +
    totals.stationarySamplesCollapsed +
    totals.channelsSanitized +
    totals.headingsStabilized;
  const report = {
    ...totals,
    drivers,
    issues,
    droppedDrivers,
    title: replay.title,
    totalModifications,
    isClean: totalModifications === 0 && !issues.length && source.length === circuit.length,
    inputDrivers: raw.recordings.length,
    outputDrivers: recordings.length,
    circuitPointsBefore: source.length,
    circuitPointsAfter: circuit.length,
    fieldStopWindows: bins.filter((v, i) => v && !bins[i - 1]).length,
    summary: `${recordings.length}/${raw.recordings.length} drivers · ${totals.outputSamples}/${totals.inputSamples} samples · ${totalModifications} repairs`,
  };
  return { replay, report };
}

export function inspectFile(input: unknown, options?: Options) {
  try {
    const decoded = typeof input === "string" ? JSON.parse(input) : input;
    const { report } = rectify(decoded?.replay ?? decoded, options);
    return { status: report.isClean ? "clean" : "rectified", report } as const;
  } catch (error) {
    return { status: "broken", error: String(error) } as const;
  }
}
