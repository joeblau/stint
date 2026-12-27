import { toLocal } from "../road";
import { ReplayMotion } from "./motion";
import { penetration, type Branch, type Station, type TrackFrame } from "./spatial";
import { clamp, ease, lerp, movingStartDelay, rad, type Recording } from "./types";

export const dt = 0.2;
export const enum Mode {
  Inactive,
  Racing,
  Stationary,
  Pit,
  Retired,
}
interface Candidate extends Branch {
  cost: number;
  parent: number;
  off: boolean;
}
export class Path {
  readonly mode: Uint8Array;
  readonly base: Float64Array;
  readonly s: Float64Array;
  readonly raw: Float64Array;
  readonly d: Float64Array;
  readonly limit: Float64Array;
  readonly speed: Float64Array;
  readonly line: Float64Array;
  readonly battle: Uint8Array;
  readonly start: number;
  parking?: Station;
  constructor(
    readonly rec: Recording,
    readonly count: number,
    readonly frame: TrackFrame,
  ) {
    this.mode = new Uint8Array(count);
    this.battle = new Uint8Array(count);
    this.s = new Float64Array(count);
    this.base = new Float64Array(count);
    this.raw = new Float64Array(count);
    this.d = new Float64Array(count);
    this.limit = new Float64Array(count);
    this.speed = new Float64Array(count);
    this.line = new Float64Array(count);
    this.start = Math.ceil(movingStartDelay(rec.samples) / dt);
    this.match();
  }
  at(k: number, t = 0): Station {
    if (this.mode[k] === Mode.Retired) return this.parking!;
    const grid = this.mode[k] === Mode.Pit ? this.frame.pit : this.frame.road;
    if (!t || this.mode[k + 1] === Mode.Retired) return grid.at(this.s[k], this.d[k]);
    if ((this.mode[k] === Mode.Pit) !== (this.mode[k + 1] === Mode.Pit)) {
      const a = this.at(k),
        b = this.at(k + 1);
      return { ...a, x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t) };
    }
    return grid.at(pchip(this.s, k, t), pchip(this.d, k, t));
  }
  /** Per-driver Viterbi with a maximum of four road candidates, one pit
   * candidate and the shoulder. Only the winning path survives matching. */
  private match() {
    const { rec, frame, start, count } = this;
    const motion = new ReplayMotion(rec.samples),
      layers: Candidate[][] = [];
    let index = 0;
    for (let k = start; k < count; k++) {
      const time = k * dt,
        pose = motion.sample(time),
        [x, z] = toLocal(frame.track, pose.longitude, pose.latitude);
      while (index + 1 < rec.samples.length && rec.samples[index + 1].time <= time) index++;
      const q = { x, z, heading: pose.heading },
        sample = rec.samples[index];
      const prior = k ? motion.sample(time - dt) : motion.sample(time + dt);
      const spatial = Math.abs(pose.odometer - prior.odometer) / dt;
      const speed = (this.speed[k] =
        sample.speedKPH == null || Math.abs(sample.speedKPH / 3.6 - spatial) > 12
          ? spatial
          : sample.speedKPH / 3.6);
      const pit = !!rec.pitStops?.some((p) => time >= p.entryTime && time <= p.exitTime);
      const main = frame.road.project(q, true),
        best = main[0];
      const lane = frame.pit.project(q)[0];
      const capture = speed * 3.6 > 158 && Math.sqrt(best.d2) <= best.width + 3.15;
      const layer: Candidate[] = [];
      const add = (v: Branch, extra: number, off = false) => {
        const alignment = Math.cos((pose.heading - v.heading) * rad);
        const emission = extra + (off ? 0 : Math.min(100, v.d2 / 16) + (speed > 3 && alignment < 0.55 ? 35 : 0));
        let cost = Infinity,
          parent = 0;
        if (k === start)
          cost = emission + (v.pit && !pit && !(speed < 1 && Math.sqrt(best.d2) > best.width + 6) ? 18 : 0);
        else
          layers[k - 1].forEach((u, j) => {
            const ds = v.pit ? v.s - u.s : frame.delta(v.s, u.s);
            let penalty = Math.min(55, ((ds - speed * dt) / 6) ** 2);
            if (u.pit !== v.pit)
              penalty = v.pit && v.s < 145 ? 2.5 : u.pit && u.s > frame.pit.length - 115 ? 2 : 90;
            else if (Math.abs(v.y - u.y) > 4 && Math.abs(ds) > 30) penalty += 85;
            if (u.off !== off) penalty += 4;
            const next = u.cost + penalty + emission;
            if (next < cost) {
              cost = next;
              parent = j;
            }
          });
        layer.push({ ...v, cost, parent, off });
      };
      for (const v of main) add(v, pit && lane && !capture ? 18 : 0);
      if (lane && !capture && Math.sqrt(lane.d2) <= lane.width + 14)
        add(lane, pit ? 0 : 2 + (Math.abs(best.y - lane.y) > 4 && speed > 28 ? 55 : 0));
      if (speed * 3.6 < 12 && Math.sqrt(best.d2) > best.width + 14) add(best, 2, true);
      layers[k] = layer;
    }
    let winner = 0;
    for (let k = count - 1; k >= start; k--) {
      const layer = layers[k];
      if (k === count - 1)
        layer.forEach((v, j) => {
          if (v.cost < layer[winner].cost) winner = j;
        });
      const v = layer[winner];
      this.mode[k] = v.pit ? Mode.Pit : v.off || this.speed[k] < 0.5 ? Mode.Stationary : Mode.Racing;
      this.base[k] = v.s;
      this.limit[k] = v.limit;
      this.raw[k] = v.d;
      this.line[k] = this.d[k] = clamp(v.pit ? 0 : v.line, -v.limit, v.limit);
      winner = v.parent;
    }
    for (let k = start + 1; k < count; k++) {
      if (this.mode[k] === Mode.Pit || this.mode[k - 1] === Mode.Pit) continue;
      const ds = frame.delta(this.base[k], this.base[k - 1]);
      let step = Math.max(0, ds);
      if (Math.abs(ds) > 28) {
        let a = k - 1;
        while (a > start && k - a < 40 && this.base[a] - this.base[a - 1] < 0.1 && this.mode[a - 1] !== Mode.Pit)
          a--;
        if (ds > 0 && ds / (k - a) < 26) {
          for (let j = a + 1; j < k; j++) this.base[j] = this.base[a] + (ds * (j - a)) / (k - a);
          step = ds / (k - a);
        } else step = Math.min(110, this.speed[k - 1]) * dt;
      }
      this.base[k] = this.base[k - 1] + step;
    }
    this.s.set(this.base);
  }
}

export function pchip(v: Float64Array, k: number, t: number) {
  const m = v[k + 1] - v[k];
  const slope = (a: number) => (a * m <= 0 ? 0 : (2 * a * m) / (a + m));
  const u = k ? slope(v[k] - v[k - 1]) : m;
  const w = k + 2 < v.length ? slope(v[k + 2] - v[k + 1]) : m;
  return v[k] + t * (u + t * (3 * m - 2 * u - w + t * (u + w - 2 * m)));
}

export function formation(paths: Path[], frame: TrackFrame) {
  const n = paths[0].count,
    active = new Uint32Array(n + 1);
  let launch = n - 1;
  for (let k = n - 1; k >= 0; k--) {
    const moving = (v: number) => paths.filter((p) => p.mode[k] === Mode.Racing && p.speed[k] > v).length;
    active[k] = active[k + 1] + Number(moving(8) >= 0.45 * paths.length);
    if (moving(5) >= 0.3 * paths.length) launch = k;
  }
  const parked: Station[] = [];
  for (const p of paths) {
    let k = n - 1;
    while (k > p.start && p.speed[k] < 2) k--;
    const early = p.rec.samples.at(-1)!.time < (n - 1) * dt - 45;
    if ((active[k] * dt >= 45 || early) && k + 1 < n) {
      p.parking = frame.parking(p.s[k], early, parked);
      parked.push(p.parking);
      p.mode.fill(Mode.Retired, k + 1);
    }
  }
  const grid = paths
    .filter((p) => p.start <= 30 && p.mode[p.start] === Mode.Stationary)
    .sort(
      (a, b) =>
        (a.rec.gridPosition ?? a.rec.samples[0].racePosition ?? 25) -
        (b.rec.gridPosition ?? b.rec.samples[0].racePosition ?? 25),
    );
  if (
    grid.length < 2 ||
    !grid.some((p, i) => grid.slice(0, i).some((q) => penetration(p.at(p.start), q.at(q.start), 6.65, 2.75)))
  )
    return launch;
  const pole = grid[0].s[grid[0].start],
    placed: Station[] = [];
  const stagger = Math.min(2, Math.max(0.55 * 2.75, 0.55 * grid[0].limit[grid[0].start]));
  grid.forEach((p, i) => {
    const lateral = (i % 2 ? -1 : 1) * stagger;
    let slot = pole - i * 8;
    for (
      let step = 0;
      step < 10 && placed.some((q) => penetration(frame.road.at(slot, lateral), q, 6.65, 2.75));
      step++
    )
      slot--;
    placed.push(frame.road.at(slot, lateral));
    const shift = frame.delta(slot, p.s[p.start]),
      seconds = Math.max(6, Math.abs(shift) / 2.5);
    for (let k = p.start; k < n && (k - launch) * dt < seconds; k++) {
      const weight = 1 - ease(Math.max(0, ((k - launch) * dt) / seconds));
      p.base[k] = p.s[k] += weight * shift;
      p.d[k] = clamp(lerp(p.line[k], lateral, weight), -p.limit[k], p.limit[k]);
      p.battle[k] = 1;
    }
  });
  return launch;
}
