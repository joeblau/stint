import { eventCount } from "../events";
import { Field, Flag, Pose } from "../history/binary";
import { POSE_BYTES, TELEMETRY_BYTES } from "../history/wire";
import { sampleRoad, steeringAngles, toGeo, wrapDistance } from "../road";
import type { CarState, Driver, RaceFrame, Track } from "../types";

export type Fix = {
  seq: number;
  number: number;
  time: number;
  lap: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  s: number;
  distance: number;
  gap?: number | string;
  interval?: number | string;
  position?: number;
  speedKPH?: number;
  rpm?: number;
  throttle?: number;
  brake?: number;
  gear?: number;
  drs?: boolean;
};
const header = 16,
  t = header + POSE_BYTES;
export const fixBytes = t + TELEMETRY_BYTES;

export const MAX_GRID_POSITION = 24;
const UINT32_MAX = 0xffffffff;
const INT32_MAX = 0x7fffffff;
const INT8_MAX = 127;

const isFloat32 = (value: number) =>
  typeof value === "number" && Number.isFinite(value) && Number.isFinite(Math.fround(value));
const isUint32 = (value: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= UINT32_MAX;

/** Verify every numeric field fits its binary wire domain without overflow,
 * narrowing to Infinity, truncation, or Int8/Uint32 wraparound. */
export function isValidFix(fix: Fix): boolean {
  if (!fix || typeof fix !== "object") return false;
  if (!Number.isSafeInteger(fix.seq) || fix.seq < 0) return false;
  if (!isUint32(fix.number) || fix.number < 1) return false;
  if (!isUint32(fix.lap) || fix.lap < 1) return false;
  if (
    typeof fix.time !== "number" ||
    !Number.isFinite(fix.time) ||
    fix.time < 0 ||
    fix.time > 86400 ||
    !Number.isSafeInteger(Math.round(fix.time * 1e6))
  )
    return false;
  if (![fix.x, fix.y, fix.z, fix.yaw, fix.s, fix.distance].every(isFloat32)) return false;
  if (fix.distance < 0) return false;
  if (
    fix.position !== undefined &&
    (!Number.isInteger(fix.position) || fix.position < 1 || fix.position > MAX_GRID_POSITION)
  )
    return false;
  if (fix.speedKPH !== undefined && (!isFloat32(fix.speedKPH) || fix.speedKPH < 0)) return false;
  if (fix.throttle !== undefined && (!isFloat32(fix.throttle) || fix.throttle < 0)) return false;
  if (fix.brake !== undefined && (!isFloat32(fix.brake) || fix.brake < 0)) return false;
  if (fix.rpm !== undefined && (!Number.isInteger(fix.rpm) || fix.rpm < 0 || fix.rpm > INT32_MAX)) return false;
  if (fix.gear !== undefined && (!Number.isInteger(fix.gear) || fix.gear < 0 || fix.gear > INT8_MAX)) return false;
  if (fix.drs !== undefined && typeof fix.drs !== "boolean") return false;
  return true;
}

export function validateFix(fix: Fix): void {
  if (!isValidFix(fix)) throw new RangeError("Invalid live fix.");
}

// Wire-v1 reserves negative whole numbers for lapped gaps. Never interpret
// an arbitrary feed string (OUT, PIT, empty) as elapsed seconds.
function encodeGap(value: Fix["gap"]) {
  if (typeof value === "number") return isFloat32(value) && value >= 0 ? value : NaN;
  const laps = value?.trim().match(/^\+?([1-9]\d{0,2})\s*LAPS?$/i);
  return laps ? -Number(laps[1]) : NaN;
}
function decodeGap(value: number) {
  if (!Number.isFinite(value)) return;
  if (value >= 0) return value;
  if (Number.isInteger(value) && value >= -999) return "+" + -value + (value === -1 ? " LAP" : " LAPS");
}

/** uint64-safe sequence ID, driver number and lap precede wire-v1 pose and telemetry records. */
export function encodeFix(fix: Fix) {
  validateFix(fix);
  const b = new DataView(new ArrayBuffer(fixBytes));
  b.setFloat64(0, fix.seq, true);
  b.setUint32(8, fix.number, true);
  b.setUint32(12, fix.lap, true);
  const pose = (offset: number, value: number) => b.setFloat32(header + offset * 4, value, true);
  pose(Pose.mapX, fix.x);
  pose(Pose.mapZ, fix.z);
  pose(Pose.mapYaw, fix.yaw);
  pose(Pose.x, fix.x);
  pose(Pose.y, fix.y);
  pose(Pose.z, fix.z);
  pose(Pose.yaw, fix.yaw);
  pose(Pose.station, fix.s);
  pose(Pose.odometer, fix.distance);
  pose(Pose.progress, fix.distance);
  pose(Pose.gap, encodeGap(fix.gap));
  pose(Pose.interval, encodeGap(fix.interval));
  pose(Pose.flags, Flag.onCircuit);
  b.setFloat64(t + Field.time, Math.round(fix.time * 1e6), true);
  b.setFloat32(t + Field.speed, fix.speedKPH ?? NaN, true);
  b.setFloat32(t + Field.throttle, fix.throttle ?? NaN, true);
  b.setFloat32(t + Field.brake, fix.brake ?? NaN, true);
  b.setInt32(t + Field.rpm, fix.rpm ?? -1, true);
  b.setInt8(t + Field.gear, fix.gear ?? -1);
  b.setInt8(t + Field.drs, fix.drs == null ? -1 : +fix.drs);
  b.setInt8(t + Field.position, fix.position ?? -1);
  return b.buffer;
}
export function decodeFix(buffer: ArrayBuffer): Fix {
  if (buffer.byteLength !== fixBytes) throw Error("Invalid live frame size.");
  const b = new DataView(buffer);
  const pose = (offset: number) => b.getFloat32(header + offset * 4, true);
  const optional = (value: number) => (Number.isFinite(value) && value >= 0 ? value : undefined);
  const rawDrs = b.getInt8(t + Field.drs);
  if (rawDrs !== -1 && rawDrs !== 0 && rawDrs !== 1) throw Error("Invalid live frame.");
  const rawPosition = b.getInt8(t + Field.position);
  if (rawPosition !== -1 && (rawPosition < 1 || rawPosition > MAX_GRID_POSITION)) throw Error("Invalid live frame.");
  const fix: Fix = {
    seq: b.getFloat64(0, true),
    number: b.getUint32(8, true),
    lap: b.getUint32(12, true),
    time: b.getFloat64(t + Field.time, true) / 1e6,
    x: pose(Pose.x),
    y: pose(Pose.y),
    z: pose(Pose.z),
    yaw: pose(Pose.yaw),
    s: pose(Pose.station),
    distance: pose(Pose.odometer),
    gap: decodeGap(pose(Pose.gap)),
    interval: decodeGap(pose(Pose.interval)),
    speedKPH: optional(b.getFloat32(t + Field.speed, true)),
    rpm: optional(b.getInt32(t + Field.rpm, true)),
    throttle: optional(b.getFloat32(t + Field.throttle, true)),
    brake: optional(b.getFloat32(t + Field.brake, true)),
    gear: optional(b.getInt8(t + Field.gear)),
    drs: rawDrs === -1 ? undefined : !!rawDrs,
    position: rawPosition === -1 ? undefined : rawPosition,
  };
  if (!isValidFix(fix)) throw Error("Invalid live frame.");
  return fix;
}

export class Jitter {
  private samples: { at: number; delta: number }[] = [];
  private last?: { time: number; at: number };
  delay = 0.25;
  record(time: number, at: number) {
    const last = this.last;
    if (last && time <= last.time) return;
    this.last = { time, at };
    if (!last) return;
    const delta = Math.abs(at - last.at - (time - last.time));
    this.samples.push({ at, delta });
    while (this.samples.length && this.samples[0].at < at - 30) this.samples.shift();
    const sorted = this.samples.map((s) => s.delta).sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
    this.delay = Math.max(0.25, Math.min(1.5, percentile(0.95) + percentile(0.5)));
  }
}
export const manualDelay = (value: number) =>
  Math.round(Math.max(0, Math.min(120, Number.isFinite(value) ? value : 0)) * 2) / 2;
export const backoff = (attempt: number, random = Math.random) =>
  Math.min(15000, 500 * 2 ** attempt) * (0.8 + 0.4 * random());
export const opacity = (age: number) => 1 - 0.65 * Math.min(1, Math.max(0, (age - 2) / 6));
export const teleport = (a: Fix, b: Fix) =>
  Math.hypot(b.x - a.x, b.z - a.z) > Math.max(55, 150 * (b.time - a.time) + 25);

/** Each driver's feed has its own independent sampling cadence. Keep the
 * predecessor at the window boundary so a rewind has an interpolation bracket. */
export class LiveRing {
  readonly feeds = new Map<number, Fix[]>();
  duration = 0;
  first = Infinity;
  constructor(readonly seconds = 900) {}
  push(fix: Fix) {
    let feed = this.feeds.get(fix.number);
    if (!feed) this.feeds.set(fix.number, (feed = []));
    if (feed.length && fix.time <= feed.at(-1)!.time) return false;
    feed.push(fix);
    this.duration = Math.max(this.duration, fix.time);
    this.first = Math.max(this.duration - this.seconds, Math.min(this.first, fix.time));
    if (feed.length > 1 && feed[1].time < this.first) feed.splice(0, eventCount(feed, this.first) - 1);
    return true;
  }
  window(time: number, span = 10) {
    const frames: Fix[] = [];
    for (const stream of this.feeds.values()) {
      const index = eventCount(stream, time);
      frames.push(...stream.slice(Math.max(0, index - 1), eventCount(stream, time + span) + 1));
    }
    return frames;
  }
  sample(time: number, drivers: Driver[], track: Track): RaceFrame | null {
    const cars: CarState[] = [];
    for (const driver of drivers) {
      const stream = this.feeds.get(driver.number);
      if (!stream) continue;
      const index = eventCount(stream, time),
        a = stream[index - 1],
        b = stream[index];
      if (!a) continue;
      const age = time - a.time;
      const f = b && b.time - a.time <= 2 && !teleport(a, b) ? age / (b.time - a.time) : 0;
      const mix = (key: "x" | "y" | "z" | "distance") => (f ? a[key] + f * (b[key] - a[key]) : a[key]);
      const x = mix("x"),
        z = mix("z"),
        [lon, lat] = toGeo(track, x, z);
      const angle = a.yaw + (f ? f * Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw)) : 0);
      const heading = ((angle * 180) / Math.PI + 360) % 360;
      const s = wrapDistance(
        a.s + (f ? f * (wrapDistance(b.s - a.s + track.length / 2, track.length) - track.length / 2) : 0),
        track.length,
      );
      const road = sampleRoad(track, s);
      const provenance: CarState["provenance"] = {};
      for (const key of ["speedKPH", "gear", "rpm", "throttle", "brake", "drs"] as const)
        if (a[key] != null) provenance[key] = "recorded";
      cars.push({
        driver,
        x,
        y: mix("y"),
        z,
        mapX: x,
        mapZ: z,
        lat,
        lon,
        heading,
        mapHeading: heading,
        pitch: road.pitch,
        roll: road.bank,
        ...steeringAngles(road.curvature),
        s,
        distance: mix("distance"),
        visible: true,
        opacity: opacity(age),
        inPit: false,
        position: a.position ?? drivers.indexOf(driver) + 1,
        lap: a.lap,
        gear: a.gear ?? null,
        speedKPH: a.speedKPH ?? null,
        rpm: a.rpm ?? null,
        throttle: a.throttle ?? null,
        brake: a.brake ?? null,
        drs: a.drs ?? null,
        provenance,
        gap: a.gap ?? null,
        interval: a.interval ?? null,
        lastLap: null,
        bestLap: null,
        sectors: [],
        tyre: null,
        tyreAge: null,
        pitStops: null,
        gridPosition: null,
      });
    }
    if (!cars.length) return null;
    cars.sort((a, b) => a.position - b.position);
    return { time, cars, lap: cars[0].lap };
  }
}
