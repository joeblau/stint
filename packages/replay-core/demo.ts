import { powerUnits, unitFor } from "./powerUnit";
import { circuits, grid } from "./catalog";
import { sampleRoad, steeringAngles, toGeo, wrapDistance } from "./road";
import { RaceTiming, type RaceTimingData, type TimingInput } from "./timing";
import type { Driver, RaceFrame, Replay, Track } from "./types";

const laps = 3;
const channels = {
  speedKPH: "simulated", gear: "simulated", rpm: "simulated",
  throttle: "simulated", brake: "simulated", drs: "simulated",
} as const;

// RPM per km/h from PowerUnit.demoRatios on the native viewer.
const ratios = {
  mercedes: [120, 89, 71, 60, 50.6, 44.7, 38.6, 34.4],
  ferrari: [120, 92, 75, 63, 52.4, 45.2, 39.4, 34.9],
  redBullFord: [116, 96, 77, 64, 53.6, 46, 40, 35.7],
  honda: [121, 88, 70, 58, 49.1, 43.1, 38.4, 34.7],
  audi: [129, 96, 77, 63, 52.6, 45.1, 39.5, 35.1],
};

function gearbox(driver: Driver) {
  return ratios[powerUnits[unitFor(driver.team)]];
}

function segment(values: Float64Array, value: number) {
  let low = 0, high = values.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (values[mid] <= value) low = mid;
    else high = mid;
  }
  return low;
}

/** Distances use the actual racing path. A meter on the inside of a hairpin
 * covers more than a meter of the road's centerline in station coordinates. */
class RacingPath {
  private readonly distance: Float64Array;
  private readonly origin: number;
  private readonly controls: { x: number; z: number }[];
  readonly length: number;

  constructor(private readonly track: Track) {
    const path = track.points.map((point) => sampleRoad(track, point.s, "line"));
    const d = this.distance = new Float64Array(path.length + 1);
    for (let i = 0; i < path.length; i++) {
      const a = path[i], b = path[(i + 1) % path.length];
      d[i + 1] = d[i] + Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    }
    this.length = d[path.length];
    if (!(this.length > 0)) throw new Error("Missing racing path");
    this.origin = this.distanceAt(track.timingS);
    // Equal arc-length controls keep the shape continuous even where the
    // inner edge of a hairpin has much tighter spacing than the outer edge.
    const count = Math.ceil(this.length / 1.75);
    const original = Array.from({ length: count }, (_, i) => this.station(this.length * i / count));
    let points: { x: number; z: number }[] = original;
    // Filter small input ripples that would otherwise be amplified by camera
    // motion. The lateral movement budget shrinks near asphalt edges.
    // Preserve the canonical survey groove on venues with measured line data.
    const passes = track.lineSHA256 ? 8 : 10;
    for (let pass = 0; pass < passes; pass++) {
      points = points.map((point, i) => {
        const a = points[(i + count - 1) % count], b = points[(i + 1) % count], center = original[i];
        const dx = (a.x + 2 * point.x + b.x) / 4 - center.x;
        const dz = (a.z + 2 * point.z + b.z) / 4 - center.z;
        const room = Math.min(1.6, Math.max(0.1, center.halfWidth - Math.abs(center.line) - 1.18));
        const taper = 1 / Math.sqrt(1 + (dx * dx + dz * dz) / (room * room));
        return { x: center.x + taper * dx, z: center.z + taper * dz };
      });
    }
    this.controls = points;
  }

  private distanceAt(station: number) {
    const { index, fraction } = sampleRoad(this.track, station);
    const d = this.distance;
    return d[index] + fraction * (d[index + 1] - d[index]);
  }

  sectorEnd(sector: number) {
    const station = this.track.timingS + sector * this.track.length / 3;
    return wrapDistance(this.distanceAt(station) - this.origin, this.length);
  }

  private station(distance: number) {
    const d = this.distance;
    const target = wrapDistance(distance + this.origin, this.length);
    const i = segment(d, target);
    const f = (target - d[i]) / Math.max(1e-6, d[i + 1] - d[i]);
    const a = this.track.points[i].s;
    const b = this.track.points[i + 1]?.s ?? this.track.length;
    return sampleRoad(this.track, a + (b - a) * f, "line");
  }

  at(distance: number) {
    const pose = this.station(distance);
    // Uniform periodic B-spline. Heading follows the analytic tangent rather
    // than snapping to segment bearings when a car crosses a station.
    const points = this.controls, n = points.length;
    const u = wrapDistance(distance, this.length) / this.length * n;
    const i = Math.min(n - 1, Math.floor(u)), t = u - i, r = 1 - t;
    const a = points[(i + n - 1) % n], b = points[i], c = points[(i + 1) % n], d = points[(i + 2) % n];
    const w0 = r * r * r / 6, w3 = t * t * t / 6;
    const w1 = (4 - 6 * t * t + 3 * t * t * t) / 6, w2 = 1 - w0 - w1 - w3;
    const x = a.x * w0 + b.x * w1 + c.x * w2 + d.x * w3;
    const z = a.z * w0 + b.z * w1 + c.z * w2 + d.z * w3;
    // Project the small smoothing correction back onto the banked surface.
    const road = pose.roadHeading * Math.PI / 180, cos = Math.cos(road), sin = Math.sin(road);
    const right = (x - pose.x) * cos + (z - pose.z) * sin;
    const forward = (x - pose.x) * sin - (z - pose.z) * cos;
    pose.y += right * Math.tan(pose.bank) + forward * Math.tan(pose.pitch);
    pose.lateral += right;
    pose.x = x;
    pose.z = z;
    const dx = (b.x - a.x) * r * r + (c.x - b.x) * (1 + 2 * t * r) + (d.x - c.x) * t * t;
    const dz = (b.z - a.z) * r * r + (c.z - b.z) * (1 + 2 * t * r) + (d.z - c.z) * t * t;
    pose.heading = wrapDistance(Math.atan2(dx, -dz) * 180 / Math.PI, 360);
    const ddx = (a.x - 2 * b.x + c.x) * r + (b.x - 2 * c.x + d.x) * t;
    const ddz = (a.z - 2 * b.z + c.z) * r + (b.z - 2 * c.z + d.z) * t;
    const speed = Math.max(1e-5, Math.hypot(dx, dz));
    pose.curvature = 4 * (dx * ddz - dz * ddx) / (speed ** 3);
    return pose;
  }
}

/** A single repeating speed profile for the whole simulated field. The
 * solver follows DemoLap.swift and respects braking across the start line. */
class DemoLap {
  private readonly speeds: Float64Array;
  private readonly times: Float64Array;
  private readonly distances: Float64Array;
  private readonly step: number;

  constructor(readonly path: RacingPath, readonly duration: number) {
    const count = Math.max(3, Math.floor(path.length / 1.75));
    const step = this.step = path.length / count;
    const speeds = this.speeds = new Float64Array(count + 1);
    const times = this.times = new Float64Array(count + 1);
    // Smoothing shortens tight bends. Integrate speed over the filtered
    // three-dimensional curve so the wheels and telemetry match its motion.
    const d = this.distances = new Float64Array(count + 1);
    const start = path.at(0);
    let previous = start;
    for (let i = 0; i <= count; i++) {
      const distance = i * step;
      const p = i === 0 || i === count ? start : path.at(distance);
      if (i) d[i] = d[i - 1] + Math.hypot(p.x - previous.x, p.y - previous.y, p.z - previous.z);
      if (i === count) break;
      previous = p;
      const a = path.at(distance - 16), b = path.at(distance + 16);
      const entering = Math.atan2(p.x - a.x, a.z - p.z);
      const leaving = Math.atan2(b.x - p.x, p.z - b.z);
      const turn = Math.abs(wrapDistance(leaving - entering + Math.PI, Math.PI * 2) - Math.PI);
      const curvature = Math.max(0.001, turn / 16, Math.abs(p.curvature) * 0.8);
      speeds[i] = Math.min(87, Math.max(9, Math.sqrt(35 / curvature)));
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < count; i++) {
        const j = (i + count - 1) % count;
        const previous = speeds[j];
        const acceleration = Math.max(3, 15 - previous * 0.14);
        speeds[i] = Math.min(speeds[i], Math.sqrt(previous ** 2 + 2 * acceleration * (d[j + 1] - d[j])));
      }
      for (let i = count - 1; i >= 0; i--) {
        const next = speeds[(i + 1) % count];
        speeds[i] = Math.min(speeds[i], Math.sqrt(next ** 2 + 2 * 32 * (d[i + 1] - d[i])));
      }
    }
    speeds[count] = speeds[0];
    for (let i = 0; i < count; i++) times[i + 1] = times[i] + 2 * (d[i + 1] - d[i]) / (speeds[i] + speeds[i + 1]);
    const scale = times[count] / duration;
    for (let i = 0; i <= count; i++) {
      speeds[i] *= scale;
      times[i] /= scale;
    }
    times[count] = duration;
  }

  /** Exact quadratic interpolation within each constant-acceleration step. */
  at(time: number) {
    const t = wrapDistance(time, this.duration);
    const i = segment(this.times, t);
    const dt = t - this.times[i];
    const start = this.speeds[i];
    const acceleration = (this.speeds[i + 1] - start) / (this.times[i + 1] - this.times[i]);
    const speed = start + acceleration * dt;
    const effort = acceleration + 0.0013 * speed * speed;
    const d = this.distances;
    const displacement = dt * (speed + start) / 2;
    const distance = (i + displacement / (d[i + 1] - d[i])) * this.step;
    return {
      phase: t / this.duration, speed, distance,
      odometer: Math.floor(time / this.duration) * d[d.length - 1] + d[i] + displacement,
      throttle: Math.min(1, Math.max(0, effort / 10)),
      brake: Math.min(1, Math.max(0, -effort / 28)),
    };
  }

  private timeAt(distance: number) {
    const i = Math.min(this.speeds.length - 2, Math.floor(distance / this.step));
    const displacement = (distance / this.step - i) * (this.distances[i + 1] - this.distances[i]);
    const v0 = this.speeds[i];
    const a = (this.speeds[i + 1] - v0) / (this.times[i + 1] - this.times[i]);
    return this.times[i] + 2 * displacement / (v0 + Math.sqrt(v0 * v0 + 2 * a * displacement));
  }

  /** Precompute the 30 Hz shift decisions with a warmup lap. Hysteresis
   * then gives the same gear after scrubbing as in continuous playback. */
  gears(ratios: number[]) {
    const count = Math.round(this.duration * 30);
    const table = new Uint8Array(count);
    let gear = 1;
    for (let i = 0; i < 2 * count; i++) {
      const kph = this.at((i % count) / 30).speed * 3.6;
      while (gear < ratios.length && kph * ratios[gear - 1] >= 11800) gear++;
      while (gear > 1 && kph * ratios[gear - 2] < 10600) gear--;
      table[i % count] = gear;
    }
    return table;
  }

  timing() {
    const sectorOffsets = [0, this.timeAt(this.path.sectorEnd(1)), this.timeAt(this.path.sectorEnd(2))];
    const drivers: RaceTimingData = {};
    for (const [i, driver] of grid.entries()) {
      const gap = gapFor(i, this.duration);
      const crossings: [number, number][] = [];
      for (let boundary = 0; boundary <= 3 * laps; boundary++) {
        const time = gap + Math.floor(boundary / 3) * this.duration + sectorOffsets[boundary % 3];
        if (time <= laps * this.duration) crossings.push([boundary, time]);
      }
      drivers[driver.id] = {
        crossings, gridPosition: i + 1, movingStartDelay: 0, pitStops: [],
        stints: [{ startLap: 1, compound: ["M", "S", "H"][i % 3] }],
      };
    }
    return new RaceTiming(drivers);
  }
}

function gapFor(index: number, lapTime: number) {
  return index * 0.026 * lapTime;
}

export function createDemo(track: Track): Replay {
  const circuit = circuits.find((c) => c.id === track.id);
  if (!circuit) throw new Error("Unknown demo circuit");
  const path = new RacingPath(track);
  const lap = new DemoLap(path, circuit.lapTime);
  const timing = lap.timing();
  const duration = laps * lap.duration;
  const shifts = new Map<number[], Uint8Array>();
  const entries = grid.map((driver, i) => {
    const gap = gapFor(i, lap.duration);
    const ratios = gearbox(driver);
    if (!shifts.has(ratios)) shifts.set(ratios, lap.gears(ratios));
    return { driver, gap, start: lap.at(-gap).odometer, ratios, gears: shifts.get(ratios)! };
  });

  function sample(seconds: number): RaceFrame {
    const time = Number.isFinite(seconds) ? Math.min(duration, Math.max(0, seconds)) : 0;
    const field = entries.map(({ driver, gap, start, ratios, gears }, i): TimingInput => {
      const state = lap.at(time - gap);
      const pose = path.at(state.distance);
      const [lon, lat] = toGeo(track, pose.x, pose.z);
      const gear = gears[Math.min(gears.length - 1, Math.floor(state.phase * gears.length))];
      const speedKPH = state.speed * 3.6;
      return {
        driver, position: i + 1, gap, interval: i === 0 ? null : gapFor(1, lap.duration),
        x: pose.x, y: pose.y, z: pose.z, heading: pose.heading, pitch: pose.pitch, roll: pose.bank,
        mapX: pose.x, mapZ: pose.z, mapHeading: pose.heading, lon, lat,
        ...steeringAngles(pose.curvature), yawRate: pose.curvature * state.speed, lateral: pose.lateral,
        s: pose.s, distance: state.odometer - start, inPit: false, visible: true, opacity: 1, onCircuit: true,
        speedKPH, gear, rpm: Math.max(4000, Math.round(speedKPH * ratios[gear - 1])),
        throttle: state.throttle, brake: state.brake, drs: state.throttle > 0.98 && speedKPH > 260,
        provenance: channels,
      };
    });
    const cars = timing.rows(time, field);
    for (const car of cars) {
      if (car.lap > laps) {
        car.lap = laps;
        car.tyreAge = laps;
      }
    }
    return { time, lap: cars[0].lap, cars };
  }

  return {
    source: "demo", duration, firstPlaybackTime: 0, totalLaps: laps, drivers: grid,
    sample, ensure: async () => {}, dispose() {},
  };
}
