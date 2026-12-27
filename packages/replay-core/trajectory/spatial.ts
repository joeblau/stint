import type { Track } from "../types";
import { sampleRoad, wrapDistance } from "../road";
import { clamp, lerp, rad, wrap } from "./types";

export interface Box {
  x: number;
  z: number;
  heading: number;
}
export interface Station extends Box {
  y: number;
  s: number;
  line: number;
  width: number;
  limit: number;
  curvature: number;
}
export interface Branch extends Station {
  d: number;
  d2: number;
  pit: boolean;
  index: number;
}

/** Positive depth on all four axes is required. Touching faces do not overlap. */
export function penetration(a: Box, b: Box, length = 5.6, width = 2) {
  const x = b.x - a.x,
    z = b.z - a.z;
  if (x * x + z * z >= length * length + width * width) return null;
  const c = Math.cos(a.heading * rad),
    s = Math.sin(a.heading * rad);
  const r = Math.cos(b.heading * rad),
    t = Math.sin(b.heading * rad);
  const cos = Math.abs(c * r + s * t),
    sin = Math.abs(s * r - c * t);
  const lon = 0.5 * ((1 + cos) * length + sin * width),
    lat = 0.5 * ((1 + cos) * width + sin * length);
  const along = lon - Math.max(Math.abs(x * s - z * c), Math.abs(x * t - z * r));
  const across = lat - Math.max(Math.abs(x * c + z * s), Math.abs(x * r + z * t));
  return along > 1e-8 && across > 1e-8 ? { along, across } : null;
}

const cell = (x: number, z: number) => Math.floor(x / 32) + 65536 * Math.floor(z / 32);
type Row = { x: number; y: number; z: number; s: number; halfWidth: number };
class Grid {
  readonly length: number;
  private readonly offsets = new Map<number, number>();
  private readonly start: Uint32Array;
  private readonly ids: Uint32Array;
  private readonly lut: Uint32Array;
  private readonly width: Float64Array;
  constructor(
    readonly rows: Row[],
    readonly track?: Track,
  ) {
    const n = rows.length;
    this.length = track?.length ?? rows.at(-1)?.s ?? 0;
    this.width = new Float64Array(n);
    const lists: number[][] = [];
    rows.forEach((p, i) => {
      let width = p.halfWidth;
      if (track) for (let k = -3; k <= 3; k++) width = Math.min(width, rows[(i + k + n) % n].halfWidth);
      this.width[i] = width;
      if (!track && i + 1 === n) return;
      const b = rows[(i + 1) % n];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - p.x, b.z - p.z) / 24));
      for (let k = 0; k <= steps; k++) {
        const id = cell(lerp(p.x, b.x, k / steps), lerp(p.z, b.z, k / steps));
        for (let dx = -1; dx <= 1; dx++)
          for (let dz = -1; dz <= 1; dz++) {
            const key = id + dx + dz * 65536;
            if (!this.offsets.has(key)) {
              this.offsets.set(key, lists.length);
              lists.push([]);
            }
            const list = lists[this.offsets.get(key)!];
            if (list[list.length - 1] !== i) list.push(i);
          }
      }
    });
    this.start = new Uint32Array(lists.length + 1);
    lists.forEach((list, i) => (this.start[i + 1] = this.start[i] + list.length));
    this.ids = new Uint32Array(this.start[lists.length]);
    lists.forEach((list, i) => this.ids.set(list, this.start[i]));
    this.lut = new Uint32Array(Math.ceil(this.length) + 1);
    for (let i = 0, j = 0; i < this.lut.length; i++) {
      while (j + 1 < n && rows[j + 1].s <= i) j++;
      this.lut[i] = j;
    }
  }
  at(station: number, d = 0): Station {
    const s = this.track ? wrapDistance(station, this.length) : clamp(station, 0, this.length);
    let i = this.lut[Math.floor(s)];
    while (i + 1 < this.rows.length && this.rows[i + 1].s <= s) i++;
    if (this.track) {
      const p = sampleRoad(this.track, s, d);
      const limit = Math.max(
        0,
        Math.min(this.width[i], this.width[(i + 1) % this.width.length]) -
          1.36 -
          Math.min(0.42, Math.abs(p.curvature) * 4.8),
      );
      return { ...p, width: p.halfWidth, limit };
    }
    i = Math.min(i, this.rows.length - 2);
    const a = this.rows[i],
      b = this.rows[i + 1],
      t = clamp((s - a.s) / Math.max(1e-6, b.s - a.s), 0, 1);
    const yaw = Math.atan2(b.x - a.x, a.z - b.z);
    return {
      x: lerp(a.x, b.x, t) + d * Math.cos(yaw),
      z: lerp(a.z, b.z, t) + d * Math.sin(yaw),
      y: lerp(a.y, b.y, t),
      heading: wrap(yaw / rad),
      s,
      line: 0,
      width: a.halfWidth,
      curvature: 0,
      limit: clamp(a.halfWidth - 0.98, 0, 2.8),
    };
  }
  project(q: Box, all = false) {
    const id = this.offsets.get(cell(q.x, q.z)),
      n = this.rows.length;
    const candidates: { i: number; s: number; d2: number }[] = [];
    if (id === undefined && !all) return [];
    const start = id === undefined ? 0 : this.start[id],
      end = id === undefined ? n - Number(!this.track) : this.start[id + 1];
    const sep = Math.min(35, Math.max(6, n / 12));
    for (let k = start; k < end; k++) {
      const i = id === undefined ? k : this.ids[k],
        a = this.rows[i],
        b = this.rows[(i + 1) % n];
      const dx = b.x - a.x,
        dz = b.z - a.z,
        vx = q.x - a.x,
        vz = q.z - a.z;
      const t = clamp((dx * vx + dz * vz) / Math.max(1e-8, dx * dx + dz * dz), 0, 1);
      const d2 = (vx - dx * t) ** 2 + (vz - dz * t) ** 2;
      if (!all && d2 > 32 * 32) continue;
      const near = candidates.find((v) => Math.abs(i - v.i) < sep || (this.track && Math.abs(i - v.i) > n - sep));
      if (near && near.d2 <= d2) continue;
      const s = lerp(a.s, i + 1 === n ? this.length : b.s, t);
      if (near) {
        near.i = i;
        near.d2 = d2;
        near.s = s;
      } else candidates.push({ i, s, d2 });
    }
    return candidates
      .sort((a, b) => a.d2 - b.d2)
      .slice(0, this.track ? 4 : 1)
      .map(({ i, s, d2 }): Branch => {
        const p = this.at(s),
          yaw = p.heading * rad;
        const d = (q.x - p.x) * Math.cos(yaw) + (q.z - p.z) * Math.sin(yaw);
        return { ...p, d, d2, index: i, pit: !this.track };
      });
  }
}
export class TrackFrame {
  readonly road: Grid;
  readonly pit: Grid;
  constructor(readonly track: Track) {
    this.road = new Grid(track.points, track);
    let s = 0;
    this.pit = new Grid(
      track.pit.map(([x, y, z], i) => {
        if (i) s += Math.hypot(x - track.pit[i - 1][0], z - track.pit[i - 1][2]);
        return { x, y, z, s, halfWidth: track.pitWidth / 2 };
      }),
    );
  }
  delta(a: number, b: number) {
    const d = a - b;
    return d - Math.round(d / this.track.length) * this.track.length;
  }
  parking(station: number, early: boolean, occupied: Box[]) {
    for (let offset = early ? 60 : 14; offset <= (early ? 240 : 130); offset += 4) {
      for (const side of [-1, 1]) {
        const p = this.road.at(station, side * (offset + this.road.at(station).width));
        if (
          this.road.project(p).some((q) => Math.sqrt(q.d2) - q.width <= 13.5) ||
          this.pit.project(p).some((q) => Math.sqrt(q.d2) - q.width <= 8.5) ||
          occupied.some((q) => penetration(p, q, 6.65, 2.75))
        )
          continue;
        return p;
      }
    }
    throw new Error("No clear retirement shoulder");
  }
}
