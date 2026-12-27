import { len, plane, sub, dot, playbackPoints, recoverSparseFixes, type Point } from "./fixes";
import { basis, derivative, fit, reflected } from "./spline";
import { angle, clamp, lerp, movingStartDelay, rad, wrap, type GeoPoint, type PositionSample } from "./types";

export interface MotionPose extends GeoPoint {
  heading: number;
  yawRate: number | null;
  odometer: number;
  wheelRoll: number;
  motionRange: [number, number] | null;
}
export interface MotionOptions {
  circuit?: GeoPoint[];
  optimizedTrajectory?: boolean;
  regularSamples?: boolean;
}
export interface MotionArchive {
  distances: Uint8Array;
  runs: { first: number; last: number; controls: Uint8Array }[];
}
interface Run {
  first: number;
  last: number;
  controls: Float64Array;
}
const discontinuity = (d: number, dt: number) => d > Math.max(55, 150 * dt + 25);

function encode(data: Float64Array) {
  const buf = new DataView(new ArrayBuffer(data.length * 8));
  data.forEach((v, i) => buf.setFloat64(i * 8, v, true));
  return new Uint8Array(buf.buffer);
}
function decode(bytes: Uint8Array, count: number) {
  if (bytes.byteLength !== count * 8) throw new Error("Invalid trajectory archive length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = new Float64Array(count);
  for (let i = 0; i < count; i++) values[i] = view.getFloat64(i * 8, true);
  return values;
}

export class ReplayMotion {
  readonly movingStartDelay: number;
  private readonly distances: Float64Array;
  private readonly spans: Int32Array;
  private readonly runs: Run[] = [];
  private readonly east: number;
  private readonly north: number;

  constructor(
    readonly samples: PositionSample[],
    private readonly options: MotionOptions = {},
    archive?: MotionArchive,
  ) {
    if (
      samples.length < 2 ||
      samples.length > 200000 ||
      samples.some(
        (s, i) =>
          !Number.isFinite(s.time) || s.time < 0 || s.time > 86400 || (i > 0 && s.time <= samples[i - 1].time),
      )
    ) {
      throw new Error("Expected increasing replay times");
    }
    this.movingStartDelay = movingStartDelay(samples);
    this.spans = new Int32Array(samples.length).fill(-1);
    const { east, north, xy } = plane(samples[0]);
    this.east = east;
    this.north = north;
    if (archive) {
      const d = (this.distances = decode(archive.distances, samples.length));
      if (d[0] !== 0 || d.some((v, i) => !Number.isFinite(v) || v < d[i - 1]))
        throw new Error("Non-monotonic archive");
      let end = 0;
      for (const { first, last, controls } of archive.runs) {
        if (
          !Number.isInteger(first) ||
          !Number.isInteger(last) ||
          first < end ||
          last <= first ||
          last >= samples.length
        )
          throw new Error("Invalid trajectory span");
        const duration = samples[last].time - samples[first].time;
        if (duration > 2 * (last - first)) throw new Error("Invalid span duration");
        const count = duration < 0.6 || last - first < 3 ? 0 : 1 + Math.max(4, Math.ceil(duration / 0.2));
        const p = decode(controls, count * 4);
        for (let i = 0; i < p.length; i += 4) {
          if (!(
            Math.abs(p[i]) < 40100000 &&
            Math.abs(p[i + 1]) < 20100000 &&
            Math.abs(p[i + 3]) < 10000000 &&
            p[i + 2] >= (i ? p[i - 2] : 0) &&
            p[i + 2] <= d[last] + 0.001
          ))
            throw new Error("Invalid control point");
        }
        this.spans.fill(this.runs.length, first, last);
        this.runs.push({ first, last, controls: p });
        end = last;
      }
      return;
    }
    const optimized = !!options.optimizedTrajectory;
    const source = optimized ? samples : recoverSparseFixes(samples, options.circuit ?? []);
    const points = source.map(xy),
      distances = (this.distances = new Float64Array(samples.length));
    if (!optimized) playbackPoints(points, source);
    let first = -1,
      previous: Point = { x: 0, y: 0 };
    const close = (last: number) => {
      if (first < 0) return;
      this.spans.fill(this.runs.length, first, last);
      const span = source.slice(first, last + 1);
      const controls =
        !options.regularSamples && last - first >= 3 && source[last].time - source[first].time >= 0.6
          ? fit(
              span.map((v) => v.time - span[0].time),
              span.map((_, k) => sub(points[first + k], points[first])),
              span.map((_, k) => distances[first + k] - distances[first]),
              span.map((v) => (v.speedKPH ?? NaN) / 3.6),
              distances[first],
              optimized,
            )
          : new Float64Array();
      this.runs.push({ first, last, controls });
      first = -1;
    };
    for (let i = 0; i < samples.length - 1; i++) {
      const a = source[i],
        b = source[i + 1],
        dt = b.time - a.time,
        v = sub(points[i + 1], points[i]),
        d = len(v);
      distances[i + 1] = distances[i] + d;
      const ratio = d / ((((a.speedKPH ?? 0) + (b.speedKPH ?? 0)) * dt) / 7.2);
      const supported = dt <= 1 || (dt <= 2 && ratio >= 0.5 && ratio <= 1.6);
      if (!supported || d <= 0.001 || discontinuity(d, dt) || (a.speedKPH ?? 2) <= 1 || (b.speedKPH ?? 2) <= 1) {
        close(i);
        continue;
      }
      if (first >= 0 && dot(previous, v) < 0.45 * len(previous) * d) close(i);
      if (first < 0) first = i;
      previous = v;
    }
    close(samples.length - 1);
  }

  archive(): MotionArchive {
    if (this.options.regularSamples) throw new Error("Regular samples do not have fitted spline controls");
    return {
      distances: encode(this.distances),
      runs: this.runs.map(({ first, last, controls }) => ({ first, last, controls: encode(controls) })),
    };
  }

  sample(time: number): MotionPose {
    const s = this.samples;
    let i = 0,
      hi = s.length - 1;
    while (hi > i + 1) {
      const mid = (hi + i) >>> 1;
      if (s[mid].time <= time) i = mid;
      else hi = mid;
    }
    const run = this.runs[this.spans[i]],
      p = run?.controls;
    let latitude: number, longitude: number, heading: number, odometer: number;
    let yawRate: number | null = null,
      motionRange: MotionPose["motionRange"] = null;
    if (p?.length) {
      const origin = s[run.first],
        n = p.length / 4 - 1,
        h = (s[run.last].time - origin.time) / n;
      const u = clamp((time - origin.time) / h, 0, n),
        j = Math.min(n - 1, Math.floor(u));
      const w = basis(u - j),
        dw = derivative(u - j);
      let x = 0,
        y = 0,
        d = 0,
        a = 0,
        yaw = 0;
      for (let k = 0; k < 6; k++) {
        const index = j + k - 2,
          v = reflected(p, index, 3);
        x += w[k] * reflected(p, index, 0);
        y += w[k] * reflected(p, index, 1);
        d += w[k] * reflected(p, index, 2);
        a += w[k] * v;
        yaw += dw[k] * v;
      }
      latitude = origin.latitude + y / this.north;
      longitude = angle(origin.longitude + x / this.east);
      heading = wrap(a / rad);
      odometer = Math.max(0, d);
      yawRate = Math.fround(yaw / h);
      motionRange = [origin.time, s[run.last].time];
    } else {
      const a = s[i],
        b = s[i + 1],
        dt = b.time - a.time;
      let t = clamp((time - a.time) / dt, 0, 1);
      if (!run && t < 1 && discontinuity(this.distances[i + 1] - this.distances[i], dt)) t = 0;
      latitude = lerp(a.latitude, b.latitude, t);
      longitude = angle(a.longitude + angle(b.longitude - a.longitude) * t);
      heading = wrap(a.heading + angle(b.heading - a.heading) * t);
      odometer = lerp(this.distances[i], this.distances[i + 1], t);
      if (run) {
        const rate = (k: number) => {
          const left = s[Math.max(run.first, k - 1)],
            right = s[Math.min(run.last, k + 1)];
          return clamp((angle(right.heading - left.heading) * rad) / (right.time - left.time), -1.9, 1.9);
        };
        yawRate = Math.fround(lerp(rate(i), rate(i + 1), t));
        if (this.options.regularSamples) motionRange = [s[run.first].time, s[run.last].time];
      }
    }
    return {
      latitude,
      longitude,
      heading,
      yawRate,
      odometer,
      wheelRoll: (odometer / 0.359) % (2 * Math.PI),
      motionRange,
    };
  }
}
