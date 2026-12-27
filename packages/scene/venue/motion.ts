import type { CarState, RaceFrame, Replay, Track, Vec3 } from '@stint/replay-core/types';
import { steeringAngles } from '@stint/replay-core/road';
import { chassisLoad, clamp, MiamiRoad, smooth, type Point, type VenueCarPose } from './road';

const hz = 6,
  passes = 16,
  count = 36,
  rad = Math.PI / 180;
const axes = ['x', 'y', 'z'] as const;
const speed = (car: CarState) => (car.speedKPH ?? 0) / 3.6;
type Bounds = readonly [number, number];
type Key = { p: VenueCarPose; dir: [number, number, number, number]; range: Bounds | null };
type Approach = { start: number; end: number; length: number; initial: number; final: number };
function direction(car: CarState): Key['dir'] {
  const h = car.heading * rad,
    c = Math.cos(car.pitch);
  return [c * Math.sin(h), Math.sin(car.pitch), -c * Math.cos(h), car.yawRate ?? 0];
}
function same(a?: Bounds | null, b?: Bounds | null) {
  return !!a && !!b && a[0] === b[0] && a[1] === b[1];
}

/** Exact separating-axis gap for two horizontal 6.04 × 2.28 m safety envelopes. */
export function clearance(a: CarState, b: CarState) {
  const x = b.x - a.x,
    z = b.z - a.z,
    h = a.heading * rad,
    k = b.heading * rad;
  const ax = Math.sin(h),
    az = -Math.cos(h),
    bx = Math.sin(k),
    bz = -Math.cos(k);
  const along = Math.abs(ax * bx + az * bz),
    across = Math.abs(ax * bz - az * bx);
  return Math.max(
    Math.max(Math.abs(x * ax + z * az), Math.abs(x * bx + z * bz)) - 3.02 * (1 + along) - 1.14 * across,
    Math.max(Math.abs(x * az - z * ax), Math.abs(x * bz - z * bx)) - 1.14 * (1 + along) - 3.02 * across,
  );
}

/** Fade independent spline excursions back to the separated formation. The
 * original fit is immutable across passes, so a neighbour can only reduce it. */
export class ProximityGuard {
  private fade = new Float64Array(0);
  private offsets = new Float64Array(0);
  apply(poses: VenueCarPose[], raw: Float64Array) {
    if (this.fade.length < poses.length) {
      this.fade = new Float64Array(poses.length);
      this.offsets = new Float64Array(poses.length * 3);
    }
    const { fade, offsets } = this;
    fade.fill(1);
    for (let i = 0; i < poses.length; i++)
      for (let d = 0; d < 3; d++) offsets[3 * i + d] = poses[i][axes[d]] - raw[3 * i + d];
    for (let pass = 0; pass < 4; pass++) {
      let changed = false;
      for (let i = 0; i < poses.length; i++) {
        const a = poses[i];
        if (!a.onCircuit) continue;
        for (let j = i + 1; j < poses.length; j++) {
          const b = poses[j];
          if (!b.onCircuit || Math.abs(raw[3 * i + 1] - raw[3 * j + 1]) >= 2.5) continue;
          const r = (raw[3 * i] - raw[3 * j]) ** 2 + (raw[3 * i + 2] - raw[3 * j + 2]) ** 2;
          const f = (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
          if (Math.min(r, f) >= 225) continue;
          let keep = smooth(clearance(a, b) / 1.05);
          if (f < 8.5 ** 2 && Math.sqrt(f) < Math.sqrt(r) - 0.02)
            keep = Math.min(keep, smooth((Math.sqrt(f) - 6.2) / 2.3));
          if (keep < fade[i] - 1e-4 || (keep === 0 && fade[i] > 0)) {
            fade[i] = keep;
            changed = true;
          }
          if (keep < fade[j] - 1e-4 || (keep === 0 && fade[j] > 0)) {
            fade[j] = keep;
            changed = true;
          }
        }
      }
      if (!changed) return;
      for (let i = 0; i < poses.length; i++)
        if (fade[i] < 1) {
          for (let d = 0; d < 3; d++) poses[i][axes[d]] = raw[3 * i + d] + offsets[3 * i + d] * fade[i];
        }
    }
    // A queue can be longer than the four relaxation passes. If the last
    // correction pushed a new pair together, restore only those cars to
    // the raw formation. Each restored pose can enter the queue once.
    const queue: number[] = [];
    const restore = (i: number) => {
      if (!fade[i]) return;
      fade[i] = 0;
      for (let d = 0; d < 3; d++) poses[i][axes[d]] = raw[3 * i + d];
      queue.push(i);
    };
    for (let cursor = 0; cursor < poses.length + queue.length; cursor++) {
      const initial = cursor < poses.length;
      const i = initial ? cursor : queue[cursor - poses.length];
      const a = poses[i];
      if (!a.onCircuit) continue;
      for (let j = initial ? i + 1 : 0; j < poses.length; j++) {
        const b = poses[j];
        if (i === j || !b.onCircuit || Math.abs(raw[3 * i + 1] - raw[3 * j + 1]) >= 2.5) continue;
        if (Math.abs(a.x - b.x) > 6.5 || Math.abs(a.z - b.z) > 6.5 || clearance(a, b) >= 0) continue;
        restore(i);
        restore(j);
      }
    }
  }
}

export function approachArc(a: Approach, time: number) {
  const duration = a.end - a.start,
    t = clamp((time - a.start) / duration, 0, 1),
    s = 1 - t;
  const initial = Math.min(a.initial * duration, 1.5 * a.length),
    final = Math.min(a.final * duration, 1.5 * a.length);
  return smooth(t) * a.length + t * s * (s * initial - t * final);
}

/** Controls live on absolute replay ticks and are keyed by driver ID. A change
 * of classification, skipped draw or reverse seek cannot reorder a spline. */
export class MiamiMotion {
  readonly road: MiamiRoad;
  private readonly grid = new Map<number, Map<string, Key>>();
  private readonly approaches = new Map<number, Map<string, Approach | null>>();
  private readonly controls = new Map<string, Float64Array>();
  private readonly continuous = new Uint8Array(count);
  private readonly guard = new ProximityGuard();
  private raw = new Float64Array(0);
  private segment?: number;
  private revision?: string;
  private readonly bounds: Bounds;
  constructor(
    track: Track,
    private readonly replay: Replay,
    road?: MiamiRoad,
  ) {
    this.road = road ?? new MiamiRoad(track);
    this.bounds = [replay.firstPlaybackTime, replay.duration];
  }

  private range(car: CarState) {
    const bounds = (car as CarState & { motionRange?: Bounds | null }).motionRange;
    return bounds === undefined ? this.bounds : bounds;
  }

  private sample(id: string, t: number) {
    if (t < this.bounds[0] || t > this.bounds[1]) return;
    return this.replay.sample(t)?.cars.find((c) => c.driver.id === id);
  }

  private bracket(id: string, main: VenueCarPose, clock: number, sign: number, bounds: Bounds) {
    const origin = sign < 0 ? Math.ceil(clock) : Math.floor(clock);
    for (let i = 1; i <= 6; i++) {
      const tick = origin + i * sign;
      const car = this.sample(id, tick / hz);
      if (!car || !same(bounds, this.range(car))) return;
      const p = this.road.locateFast(car);
      if (!p.onCircuit) return;
      if (p.inPit) continue;
      const d = p.s - main.s,
        lap = this.road.track.length;
      return { tick, progress: sign * (d - lap * Math.round(d / lap)) };
    }
  }

  private approach(id: string, second: number, fork: Vec3): Approach | null {
    const road = this.road,
      d = road.pitDirection(0);
    const plane = (p: Point) => (p.x - fork[0]) * d.x + (p.y - fork[1]) * d.y + (p.z - fork[2]) * d.z;
    for (let end = second; end <= second + 10; end++) {
      const sample = this.sample(id, end);
      if (!sample) continue;
      const exit = road.locateFast(sample);
      const lane = exit.inPit && road.nearestPit(exit.center);
      if (!lane || lane.arc < 110) continue;
      if (end <= second || lane.arc >= 165) break;
      let next = exit;
      for (let k = end - 1; k >= end - 10; k--) {
        const sample = this.sample(id, k);
        if (!sample) break;
        const prev = road.locateFast(sample);
        if (!prev.onCircuit) break;
        const a = plane(prev),
          b = plane(next);
        if (a <= 0 && b > 0) {
          const t = -a / (b - a),
            start = k + t,
            average = lane.arc / (end - start);
          const distance = Math.hypot(
            prev.x + (next.x - prev.x) * t - fork[0],
            prev.y + (next.y - prev.y) * t - fork[1],
            prev.z + (next.z - prev.z) * t - fork[2],
          );
          if (distance > prev.width || average < 7 || average > 43 || speed(prev) <= 4 || speed(exit) <= 4) break;
          return { start, end, length: lane.arc, initial: speed(prev), final: speed(exit) };
        }
        next = prev;
      }
      break;
    }
    return null;
  }

  private placed(frame: RaceFrame) {
    const { road } = this,
      { id, pit } = road.track,
      time = frame.time;
    const poses = road.place(frame.cars);
    if (id === 'zandvoort' || id === 'budapest') {
      for (let i = 0; i < poses.length; i++) {
        const p = poses[i],
          car = frame.cars[i],
          bounds = this.range(car);
        if (!bounds || !p.inPit || speed(p) <= 15) continue;
        const main = road.locateFast(car, true);
        if (!main.onCircuit) continue;
        const a = this.bracket(p.driver.id, main, time * hz, -1, bounds),
          b = this.bracket(p.driver.id, main, time * hz, 1, bounds);
        if (!a || !b || b.tick - a.tick > 7 || a.progress < 0 || b.progress < 0) continue;
        const expected = (speed(p) * (b.tick - a.tick)) / hz,
          progress = a.progress + b.progress;
        if (progress > 0.4 * expected && progress < 1.65 * expected) poses[i] = main;
      }
    }
    if (id !== 'spafrancorchamps' || !pit.length) return poses;
    const second = Math.floor(time),
      fork = pit[0];
    if (this.approaches.size > 60)
      for (const k of this.approaches.keys()) if (Math.abs(k - second) >= 15) this.approaches.delete(k);
    for (const p of poses) {
      if (!p.onCircuit || (p.x - fork[0]) ** 2 + (p.y - fork[1]) ** 2 + (p.z - fork[2]) ** 2 >= 150 ** 2) continue;
      const cache = this.approaches.get(second) ?? new Map<string, Approach | null>();
      this.approaches.set(second, cache);
      if (!cache.has(p.driver.id)) cache.set(p.driver.id, this.approach(p.driver.id, second, fork));
      const ramp = cache.get(p.driver.id);
      if (!ramp || time < ramp.start || time >= ramp.end) continue;
      const arc = approachArc(ramp, time),
        d = road.pitDirection(arc),
        h = Math.atan2(d.x, -d.z);
      const a = road.pitDirection(arc - 2),
        b = road.pitDirection(arc + 2);
      const curvature = ((b.x - a.x) * Math.cos(h) + (b.z - a.z) * Math.sin(h)) / 4;
      p.center = road.pitPoint(arc);
      Object.assign(p, p.center, steeringAngles(curvature), {
        y: p.center.y + 0.012,
        width: road.pitHalfWidth,
        line: 0,
        lane: 0,
        lateral: 0,
        bank: 0,
        bankLift: 0,
        roll: 0,
        kerb: false,
        inPit: true,
        straight: false,
        drs: false,
        rightX: Math.cos(h),
        rightZ: Math.sin(h),
        heading: h / rad,
        pitch: Math.asin(d.y),
        yawRate: curvature * speed(p),
      });
    }
    return poses;
  }

  private window(i: number) {
    if (i === this.segment) return;
    const start = i - 17,
      end = i + 18;
    for (const k of this.grid.keys()) if (k < start || k > end) this.grid.delete(k);
    for (let k = start; k <= end; k++) {
      if (this.grid.has(k) || k / hz < this.bounds[0] || k / hz > this.bounds[1]) continue;
      const frame = this.replay.sample(k / hz);
      if (!frame) continue;
      const keys = new Map<string, Key>();
      for (const p of this.placed(frame)) {
        keys.set(p.driver.id, { p, dir: direction(p), range: p.onCircuit ? this.range(p) : null });
      }
      this.grid.set(k, keys);
    }
    this.segment = i;
    for (const driver of this.replay.drivers) {
      const id = driver.id;
      const v = this.controls.get(id) ?? new Float64Array(3 * count);
      this.controls.set(id, v);
      for (let k = 0; k < count; k++) {
        const key = this.grid.get(start + k)?.get(id);
        this.continuous[k] = Number(
          same(key?.range, this.grid.get(start + k - 1)?.get(id)?.range) &&
            same(key?.range, this.grid.get(start + k + 1)?.get(id)?.range),
        );
        v[3 * k] = key?.p.x ?? 0;
        v[3 * k + 1] = (key?.p.y ?? 0) - (key?.p.bankLift ?? 0);
        v[3 * k + 2] = key?.p.z ?? 0;
      }
      // Read the previous pass's left neighbour before overwriting the center.
      for (let pass = 1; pass <= passes; pass++) {
        let x = v[3 * pass - 3],
          y = v[3 * pass - 2],
          z = v[3 * pass - 1];
        for (let k = pass; k < count - pass; k++) {
          const j = 3 * k,
            mx = v[j],
            my = v[j + 1],
            mz = v[j + 2];
          if (this.continuous[k]) {
            const dx = x + v[j + 3] - 2 * mx,
              dy = y + v[j + 4] - 2 * my,
              dz = z + v[j + 5] - 2 * mz;
            const mag = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (mag > 46 / 36) {
              const weight = 0.44 * (1 - 46 / (36 * mag));
              v[j] += dx * weight;
              v[j + 1] += dy * weight;
              v[j + 2] += dz * weight;
            }
          }
          x = mx;
          y = my;
          z = mz;
        }
      }
    }
  }

  private fit(p: VenueCarPose, time: number, i: number) {
    const id = p.driver.id,
      v = this.controls.get(id),
      range = this.range(p);
    if (!p.onCircuit || !range || !v) return;
    const margin = Math.min(time - range[0], range[1] - time) * hz;
    if (margin <= 2) return;
    const a = this.grid.get(i - 1)?.get(id),
      b = this.grid.get(i)?.get(id),
      c = this.grid.get(i + 1)?.get(id),
      d = this.grid.get(i + 2)?.get(id);
    if (
      !a ||
      !b ||
      !c ||
      !d ||
      !same(a.range, range) ||
      !same(b.range, range) ||
      !same(c.range, range) ||
      !same(d.range, range)
    )
      return;
    const t = time * hz - i,
      s = 1 - t;
    let blend = Math.min(1, (margin - 2) / 2);
    if (!same(range, this.grid.get(i - 2)?.get(id)?.range)) blend = Math.min(blend, t);
    if (!same(range, this.grid.get(i + 3)?.get(id)?.range)) blend = Math.min(blend, s);
    const w = smooth(blend),
      u0 = s * s * s,
      u1 = 4 - 6 * t * t + 3 * t * t * t,
      u2 = 4 - 6 * s * s + 3 * s * s * s,
      u3 = t * t * t;
    for (let k = 0; k < 3; k++) {
      const j = 3 * passes + k;
      const ideal = (u0 * v[j] + u1 * v[j + 3] + u2 * v[j + 6] + u3 * v[j + 9]) / 6 + (k === 1 ? p.bankLift : 0);
      p[axes[k]] += w * (ideal - p[axes[k]]);
    }
    if (p.inPit) Object.assign(p, this.road.snapToPit(p, p.pitLateralAllowance));
    else {
      const shift = (p.x - p.center.x) * p.rightX + (p.z - p.center.z) * p.rightZ;
      const limit = Math.max(0, p.width - 0.98),
        excess = shift - clamp(shift, -limit, limit);
      p.x -= p.rightX * excess;
      p.z -= p.rightZ * excess;
    }
    const accel =
      ((speed(b.p) - speed(a.p)) * s * s +
        (speed(c.p) - speed(b.p)) * (1 + 2 * s * t) +
        (speed(d.p) - speed(c.p)) * t * t) *
      3;
    const pedals = (p.throttle ?? 0) * 12 - (p.brake ?? 0) * 38;
    p.fittedAcceleration = pedals + (clamp(accel, -54, 19) - pedals) * w;
    const axis = (p.cameraMotion = direction(p));
    for (let k = 0; k < 4; k++)
      axis[k] += w * ((a.dir[k] * u0 + b.dir[k] * u1 + c.dir[k] * u2 + d.dir[k] * u3) / 6 - axis[k]);
  }

  evaluate(frame: RaceFrame, reducedMotion = false): VenueCarPose[] {
    if (this.revision !== this.replay.revision) {
      this.segment = undefined;
      this.grid.clear();
      this.approaches.clear();
      this.revision = this.replay.revision;
    }
    // Swift exports already include the 6 Hz guard. Re-projecting them from
    // map coordinates would discard sub-frame corrections in the wire stream.
    const native = this.replay.nativeMotion;
    const poses = native
      ? frame.cars.map((car) => {
          const p = this.road.locateFast(car);
          return {
            ...p,
            ...car,
            drawnPosition: p.drawnPosition,
            onCircuit: car.onCircuit ?? true,
            bank: car.roll,
            bankLift: car.inPit ? 0 : p.bankLift,
          };
        })
      : this.placed(frame);
    if (!native) {
      const tick = Math.floor(frame.time * hz);
      this.window(tick);
      if (this.raw.length < poses.length * 3) this.raw = new Float64Array(poses.length * 3);
      for (let j = 0; j < poses.length; j++) {
        const p = poses[j];
        this.raw[3 * j] = p.x;
        this.raw[3 * j + 1] = p.y;
        this.raw[3 * j + 2] = p.z;
        this.fit(p, frame.time, tick);
      }
      this.guard.apply(poses, this.raw);
    }
    for (const p of poses) {
      p.drawnPosition[0] = p.x;
      p.drawnPosition[1] = p.y;
      p.drawnPosition[2] = p.z;
      p.chassisLoad = chassisLoad(p, reducedMotion);
      // Retain stable indices through projection, fitting and the SAT guard.
      // The venue filters invisible poses without mutating map or HUD data.
      const start = this.replay.delayedStarters?.[p.driver.id];
      if (start !== undefined && frame.time < start) p.visible = false;
    }
    return poses;
  }
}
