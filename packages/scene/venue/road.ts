import type { CarState, Track, Vec3 } from '@stint/replay-core/types';
import { sampleRoad, steeringAngles, wrapDistance } from '@stint/replay-core/road';
import { sustainedStraight } from '@stint/replay-core/skid';

export interface Point {
  x: number;
  y: number;
  z: number;
}
export interface VenueCarPose extends CarState {
  station: number;
  center: Point;
  width: number;
  line: number;
  lane: number;
  rightX: number;
  rightZ: number;
  bank: number;
  bankLift: number;
  straight: boolean;
  kerb: boolean;
  pitLateralAllowance: number;
  chassisLoad: [number, number];
  fittedAcceleration?: number;
  cameraMotion?: [number, number, number, number];
  drawnPosition: Vec3;
  onCircuit: boolean;
}
export type CameraIssue = 'farField' | 'besideTrack' | 'tunnel' | 'underground' | 'deck' | 'overhead';
type Section = Point & {
  station: number;
  t: number;
  width: number;
  lateral: number;
  rx: number;
  rz: number;
  d2: number;
};
type Box = {
  x: number;
  z: number;
  dx: number;
  dz: number;
  halfL: number;
  halfW: number;
  bottom: number;
  top: number;
};
type Input = CarState & { lateralOffset?: number; motionRange?: readonly [number, number] | null };
const rad = Math.PI / 180;
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const smooth = (v: number) => {
  const t = clamp(v, 0, 1);
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const cell = (v: number) => Math.floor(v / 32);
const key = (x: number, z: number) => x + z * 65536;
const distance2 = (a: Point, b: Point) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
const range = (a: number, b: number, n: number) => Math.min(Math.abs(a - b), n - Math.abs(a - b));
const street = new Set(['monaco', 'miami', 'baku', 'singapore', 'lasvegas', 'madrid', 'montreal', 'melbourne']);
const safeWidth = (w: number, h: number) => Math.max(0.5, w - 0.2 - 0.15 * smooth((h - 4) / 2));
const under = (p: Point, b: Box) =>
  Math.abs((p.x - b.x) * b.dx + (p.z - b.z) * b.dz) <= b.halfL &&
  Math.abs((p.x - b.x) * b.dz - (p.z - b.z) * b.dx) <= b.halfW;

export function chassisLoad(car: CarState & Partial<VenueCarPose>, reduced = false): [number, number] {
  const speed = (car.speedKPH ?? 0) / 3.6;
  if (speed <= 1 || reduced || car.onCircuit === false) return [0, 0];
  const load = clamp((speed - 1) / 9, 0, 1);
  const long = car.fittedAcceleration ?? (car.throttle ?? 0) * 12 - (car.brake ?? 0) * 38;
  const rate = car.cameraMotion?.[3] ?? car.yawRate ?? (-Math.tan(car.steering) * speed) / 3.405;
  return [-Math.tanh(long / 32) * load, Math.tanh((rate * speed) / 37) * load];
}

/** Station and pit indices are built once per survey, independently of the GPU. */
export class MiamiRoad {
  readonly street: boolean;
  readonly ceiling: number;
  readonly boxes: Box[] = [];
  readonly pitHalfWidth: number;
  readonly bend: Float64Array;
  private readonly arc: Float64Array;
  private readonly tangentX: Float64Array;
  private readonly tangentZ: Float64Array;
  private readonly deck: Uint8Array;
  private readonly crossover: Uint8Array;
  private readonly tunnel: Uint8Array;
  // Scratch sections live only until the next spatial query. Public poses and
  // clearance results never retain references to a pooled section.
  private readonly sectionsPool: Section[] = [];
  private readonly nearby: Section[] = [];
  private readonly probe = { x: 0, y: 0, z: 0 };
  private readonly pitNeighborhood = new Map<number, number[]>();
  private readonly cells = new Map<number, number[]>();
  private offsets?: Int32Array;
  private stations?: Int32Array;
  private minX = Infinity;
  private minZ = Infinity;
  private width = 0;

  constructor(readonly track: Track) {
    const { points, pit, length } = track,
      n = points.length;
    this.pitHalfWidth = Math.max(2, track.pitWidth / 2);
    this.street = street.has(track.id);
    this.ceiling =
      track.ceiling ?? points.reduce((top, p) => Math.max(top, p.y), -Infinity) + (this.street ? 252 : 432);
    this.tangentX = new Float64Array(n);
    this.tangentZ = new Float64Array(n);
    this.bend = new Float64Array(n);
    this.deck = new Uint8Array(n);
    this.crossover = new Uint8Array(n);
    this.tunnel = new Uint8Array(n);
    const mark = (mask: Uint8Array, from: number, to: number, margin: number) => {
      const a = sampleRoad(track, from).index,
        b = sampleRoad(track, to).index;
      for (let k = -margin; k <= ((b - a + n) % n) + margin; k++) mask[wrapDistance(a + k, n)] = 1;
    };
    for (const span of track.tunnels ?? []) mark(this.tunnel, span.from, span.to, 4);
    for (const span of track.decks ?? []) {
      mark(this.deck, span.from, span.to, 0);
      if (span.lower != null) {
        const margin = Math.ceil((60 * n) / length);
        mark(this.crossover, span.from, span.to, margin);
        mark(this.crossover, span.lower, span.lower, margin);
      }
    }
    function insert(cells: Map<number, number[]>, x: number, z: number, i: number) {
      for (let a = -1; a <= 1; a++)
        for (let b = -1; b <= 1; b++) {
          const k = key(cell(x) + a, cell(z) + b);
          const list = cells.get(k);
          if (!list) cells.set(k, [i]);
          else if (list[list.length - 1] !== i) list.push(i);
        }
    }
    let maxX = -Infinity,
      maxZ = -Infinity;
    points.forEach((p, i) => {
      const station = sampleRoad(track, p.s);
      const yaw = station.heading * rad,
        cos = Math.cos(station.pitch);
      this.tangentX[i] = Math.sin(yaw) * cos;
      this.tangentZ[i] = -Math.cos(yaw) * cos;
      this.bend[i] = station.curvature;
      insert(this.cells, p.x, p.z, i);
      this.minX = Math.min(this.minX, cell(p.x) - 1);
      maxX = Math.max(maxX, cell(p.x) + 1);
      this.minZ = Math.min(this.minZ, cell(p.z) - 1);
      maxZ = Math.max(maxZ, cell(p.z) + 1);
    });
    this.width = maxX - this.minX + 1;
    const count = this.width * (maxZ - this.minZ + 1);
    if (count <= 262144) {
      this.offsets = new Int32Array(count + 1);
      this.stations = new Int32Array(n * 9);
      for (let i = 0; i < count; i++) {
        const ids = this.cells.get(key(this.minX + (i % this.width), this.minZ + Math.floor(i / this.width)));
        if (ids) this.stations.set(ids, this.offsets[i]);
        this.offsets[i + 1] = this.offsets[i] + (ids?.length ?? 0);
      }
      this.cells.clear();
    }
    this.arc = new Float64Array(pit.length);
    for (let i = 0; i + 1 < pit.length; i++) {
      const [x, , z] = pit[i],
        [a, , b] = pit[i + 1];
      this.arc[i + 1] = this.arc[i] + Math.hypot(a - x, b - z);
      insert(this.pitNeighborhood, x, z, i);
      insert(this.pitNeighborhood, a, b, i);
      insert(this.pitNeighborhood, (a + x) / 2, (b + z) / 2, i);
    }
    for (const o of track.overpasses ?? []) {
      if (!o.gltfMeters?.every(Number.isFinite)) continue;
      const [x, y, z] = o.gltfMeters,
        yaw = (o.yawDeg ?? 0) * rad,
        h = y + (o.clearanceM ?? 5.5);
      this.boxes.push({
        x,
        z,
        dx: Math.cos(yaw),
        dz: Math.sin(yaw),
        halfL: (o.spanM ?? 40) / 2 + 0.6,
        halfW: (o.widthM ?? 12) / 2 + 0.6,
        bottom: h - 0.45,
        top: h + (o.deckDepthM ?? 1.6) + 1.7,
      });
    }
    const g = sampleRoad(track, track.gantryS);
    this.boxes.push({
      x: g.x,
      z: g.z,
      dx: Math.cos(g.heading * rad),
      dz: Math.sin(g.heading * rad),
      halfL: g.halfWidth + 6.5,
      halfW: 1.5,
      bottom: g.y + (track.id === 'spafrancorchamps' ? 4.3 : 5.55),
      top: g.y + 8.9,
    });
  }

  pitPoint(arc: number): Point {
    const p = this.track.pit;
    if (p.length < 2) return { x: 0, y: 0, z: 0 };
    let a = 0,
      b = p.length - 1;
    while (b - a > 1) {
      const c = (a + b) >>> 1;
      if (this.arc[c] <= arc) a = c;
      else b = c;
    }
    const t = clamp((arc - this.arc[a]) / Math.max(0.0001, this.arc[b] - this.arc[a]), 0, 1);
    return { x: mix(p[a][0], p[b][0], t), y: mix(p[a][1], p[b][1], t), z: mix(p[a][2], p[b][2], t) };
  }

  pitDirection(arc: number) {
    const a = this.pitPoint(arc - 6),
      b = this.pitPoint(arc + 6);
    const x = b.x - a.x,
      y = b.y - a.y,
      z = b.z - a.z;
    const length = Math.hypot(x, y, z);
    return length > 0.001 ? { x: x / length, y: y / length, z: z / length } : { x: 0, y: 0, z: -1 };
  }

  nearestPit(p: Point) {
    const ids = this.pitNeighborhood.get(key(cell(p.x), cell(p.z)));
    if (!ids) return;
    let d2 = Infinity,
      arc = 0;
    for (const i of ids) {
      const a = this.track.pit[i],
        b = this.track.pit[i + 1];
      const x = p.x - a[0],
        z = p.z - a[2],
        dx = b[0] - a[0],
        dz = b[2] - a[2];
      const t = clamp((x * dx + z * dz) / Math.max(1e-6, dx * dx + dz * dz), 0, 1);
      const d = (x - t * dx) ** 2 + (z - t * dz) ** 2;
      if (d < d2) {
        d2 = d;
        arc = mix(this.arc[i], this.arc[i + 1], t);
      }
    }
    return { ...this.pitPoint(arc), arc, d2 };
  }

  snapToPit(p: Point, limit = 0.45) {
    const lane = this.nearestPit(p);
    if (!lane) return p;
    const d = this.pitDirection(lane.arc),
      norm = Math.max(1e-6, Math.hypot(d.x, d.z));
    const x = -d.z / norm,
      z = d.x / norm;
    const shift = clamp((p.x - lane.x) * x + (p.z - lane.z) * z, -limit, limit);
    return { x: lane.x + shift * x, y: lane.y + 0.012, z: lane.z + shift * z };
  }

  /** The two tangent planes bound a curved road section. Keep both possible
   * branches near crossovers so heading can resolve an ambiguous GPS fix. */
  private sections(p: Point) {
    const x = cell(p.x),
      z = cell(p.z),
      points = this.track.points;
    const found = this.nearby;
    found.length = 0;
    const list = this.stations ?? this.cells.get(key(x, z));
    if (!list) return found;
    const slot = (z - this.minZ) * this.width + x - this.minX;
    if (
      this.offsets &&
      (x < this.minX || x >= this.minX + this.width || slot < 0 || slot + 1 >= this.offsets.length)
    )
      return found;
    const start = this.offsets?.[slot] ?? 0,
      end = this.offsets?.[slot + 1] ?? list.length;
    for (let k = start; k < end; k++) {
      const i = list[k],
        j = (i + 1) % points.length,
        a = points[i],
        b = points[j];
      const from = (p.x - a.x) * this.tangentX[i] + (p.z - a.z) * this.tangentZ[i];
      if (from < 0) continue;
      const to = (p.x - b.x) * this.tangentX[j] + (p.z - b.z) * this.tangentZ[j];
      if (to > 0) continue;
      const t = from / Math.max(0.0001, from - to);
      const x = mix(a.x, b.x, t),
        z = mix(a.z, b.z, t);
      const dx = -mix(this.tangentZ[i], this.tangentZ[j], t),
        dz = mix(this.tangentX[i], this.tangentX[j], t);
      const norm = Math.max(0.0001, Math.hypot(dx, dz)),
        rx = dx / norm,
        rz = dz / norm;
      let section = this.sectionsPool[found.length];
      if (!section) {
        section = { x, y: 0, z, station: i, t, width: 0, rx, rz, lateral: 0, d2: 0 };
        this.sectionsPool.push(section);
      }
      section.x = x;
      section.y = mix(a.y, b.y, t);
      section.z = z;
      section.station = i;
      section.t = t;
      section.rx = rx;
      section.rz = rz;
      section.width = mix(a.halfWidth, b.halfWidth, t);
      section.lateral = (p.x - x) * rx + (p.z - z) * rz;
      section.d2 = (p.x - x) ** 2 + (p.z - z) ** 2;
      found.push(section);
    }
    return found;
  }

  locateFast(car: Input, mainTrackOnly = false): VenueCarPose {
    const speed = (car.speedKPH ?? 0) / 3.6,
      yaw = car.mapHeading * rad;
    const point = { x: car.mapX, y: car.y, z: car.mapZ };
    const fitted = car.motionRange !== null;
    let closest: Section | undefined, directed: Section | undefined;
    for (const s of this.sections(point)) {
      if (!closest || s.d2 < closest.d2) closest = s;
      if (
        this.crossover[s.station] &&
        speed * 3.6 > 10 &&
        s.d2 < (directed?.d2 ?? Infinity) &&
        s.d2 <= (s.width * (fitted ? 3 : 1) + 5) ** 2 &&
        this.tangentX[s.station] * Math.sin(yaw) - this.tangentZ[s.station] * Math.cos(yaw) > 0.85
      )
        directed = s;
    }
    const section = directed ?? closest;
    const i = section?.station ?? 0,
      a = this.track.points[i],
      b = this.track.points[i + 1];
    const s = mix(a.s, b?.s ?? this.track.length, section?.t ?? 0);
    const main = sampleRoad(this.track, s);
    let center: Point = { x: main.x, y: main.y, z: main.z };
    let width = main.halfWidth,
      best = section?.d2 ?? Infinity,
      heading = main.heading * rad,
      pitch = main.pitch;
    let inPit = false;
    const outside = best > width * width && !(speed * 3.6 > 160 && best < (width + 3) ** 2);
    const tunnel = this.track.id === 'yasmarina' && fitted && speed * 3.6 > 10;
    const lane = !mainTrackOnly && (outside || tunnel) && this.nearestPit(point);
    if (lane) {
      const reach = this.pitHalfWidth + (fitted ? 4.8 : 0);
      let use = outside && lane.d2 < Math.min(reach * reach, best);
      const exit = this.pitDirection(lane.arc);
      if (tunnel && Math.abs(lane.y - main.y) > 4 && lane.d2 < reach * reach) {
        const alignment = exit.x * Math.sin(heading) - exit.z * Math.cos(heading);
        const difference = exit.x * Math.sin(yaw) - exit.z * Math.cos(yaw) - Math.cos(yaw - heading);
        if (alignment < 0.82 || Math.abs(difference) > 0.15) use = difference > 0;
      }
      if (use) {
        center = lane;
        width = this.pitHalfWidth;
        inPit = true;
        heading = Math.atan2(exit.x, -exit.z);
        pitch = Math.asin(exit.y);
      }
    }
    const onCircuit =
      car.onCircuit !== false && (inPit || !!directed || best <= (width + (mainTrackOnly ? 12 : 5)) ** 2);
    const rightX = Math.cos(heading),
      rightZ = Math.sin(heading);
    const line = onCircuit ? (point.x - center.x) * rightX + (point.z - center.z) * rightZ : 0;
    if (!onCircuit) center = point;
    else if (!inPit) center = { x: point.x - line * rightX, y: main.y, z: point.z - line * rightZ };
    const blend = clamp((speed - 2) / 8, 0, 1),
      raw = Math.atan2(Math.sin(yaw - heading), Math.cos(yaw - heading));
    const angle = inPit ? clamp(raw, -0.28, 0.28) : raw;
    const confidence = blend * (inPit ? (fitted ? 0.45 : 0) : clamp((1.05 - Math.abs(angle)) / 0.48, 0, 1));
    const roadRate = inPit ? 0 : clamp(speed * main.curvature, -1.9, 1.9);
    const yawRate = mix(roadRate, car.yawRate ?? roadRate, confidence);
    const body =
      heading + angle * confidence * (fitted ? 1 : 0.94) + 0.05 * Math.tanh((speed * yawRate) / 38) * blend;
    const bank = inPit ? 0 : main.bank;
    const result: VenueCarPose = {
      ...car,
      ...steeringAngles(yawRate / Math.max(3, speed)),
      heading: wrapDistance(body / rad, 360),
      pitch,
      roll: bank,
      bank,
      bankLift: 0,
      station: i,
      center,
      onCircuit,
      inPit,
      s,
      rightX,
      rightZ,
      width,
      line,
      yawRate,
      lane: inPit ? 0 : (car.lateralOffset ?? 0),
      pitLateralAllowance: 0.45,
      straight: sustainedStraight(this.track, i),
      kerb: false,
      drawnPosition: [0, 0, 0],
      chassisLoad: [0, 0],
    };
    this.position(result);
    return result;
  }

  private position(p: VenueCarPose) {
    const limit = Math.min(Math.max(0, p.width - 0.96), p.inPit ? p.pitLateralAllowance : Infinity);
    p.lateral = clamp(p.line + p.lane * 1.16, -limit, limit);
    p.x = p.center.x + p.rightX * p.lateral;
    p.z = p.center.z + p.rightZ * p.lateral;
    p.kerb = !p.inPit && Math.abs(p.lateral) > p.width - 1.12;
    if (!p.inPit && p.onCircuit) {
      const a = this.track.points[p.station],
        b = this.track.points[(p.station + 1) % this.track.points.length];
      const t =
        (p.s - a.s) / Math.max(1e-6, (p.station + 1 === this.track.points.length ? this.track.length : b.s) - a.s);
      const left = mix(a.leftY ?? a.y, b.leftY ?? b.y, t),
        right = mix(a.rightY ?? a.y, b.rightY ?? b.y, t);
      p.bankLift = mix(left, right, clamp((p.lateral + p.width) / (2 * Math.max(0.5, p.width)), 0, 1)) - p.center.y;
    }
    p.y = p.center.y + 0.012 + p.bankLift - (p.inPit ? 0 : (Math.abs(p.lateral) / Math.max(1, p.width)) * 0.058);
    p.drawnPosition[0] = p.x;
    p.drawnPosition[1] = p.y;
    p.drawnPosition[2] = p.z;
  }

  applyPitAllowances(cars: VenueCarPose[]) {
    for (const p of cars)
      if (p.inPit && p.onCircuit) {
        for (const other of cars)
          if (
            p !== other &&
            other.onCircuit &&
            other.inPit &&
            distance2(p.center, other.center) < 5625 &&
            Math.abs(p.line - other.line) > 0.85
          ) {
            p.pitLateralAllowance = clamp(p.width - 0.96, 0.45, 2.8);
            this.position(p);
            break;
          }
      }
  }

  place(cars: CarState[]) {
    const poses = cars.map((car) => this.locateFast(car));
    if (poses.some((p) => p.lane))
      for (const p of poses)
        if (p.onCircuit && !p.inPit) {
          let weight = 0;
          for (const q of poses)
            if (p !== q && q.onCircuit && !q.inPit) {
              const d2 = distance2(p.center, q.center);
              if (d2 < 144)
                weight = Math.max(
                  weight,
                  smooth((12 - Math.sqrt(d2)) / 6) * Math.min(1, Math.abs(p.lane - q.lane)),
                );
            }
          p.line *= 1 - 0.94 * weight;
          this.position(p);
        }
    this.applyPitAllowances(poses);
    return poses;
  }

  private surface(s: Section, lateral = s.lateral) {
    const a = this.track.points[s.station],
      b = this.track.points[(s.station + 1) % this.track.points.length];
    const edge = lateral < 0 ? 'leftY' : 'rightY';
    return mix(
      s.y,
      mix(a[edge] ?? a.y, b[edge] ?? b.y, s.t),
      Math.min(1, Math.abs(lateral) / Math.max(0.5, s.width)),
    );
  }

  private branches(p: Point) {
    const sorted = this.sections(p);
    if (sorted.length < 2) return sorted;
    sorted.sort((a, b) => Math.abs(a.lateral) - a.width - Math.abs(b.lateral) + b.width);
    let n = 0;
    next: for (const s of sorted) {
      for (let j = 0; j < n; j++)
        if (range(s.station, sorted[j].station, this.track.points.length) < 40) continue next;
      sorted[n++] = s;
    }
    sorted.length = n;
    return sorted;
  }

  cameraIssue(eye: Point, hint?: number): { issue: CameraIssue; eye: Point } | undefined {
    const { x, y, z } = eye;
    if (!Number.isFinite(x + y + z)) return { issue: 'farField', eye: { x: 0, y: this.ceiling + 6, z: 0 } };
    if (y >= this.ceiling) return;
    if (this.boxes.some((b) => y >= b.bottom && y <= b.top && under(eye, b))) {
      let low = y,
        high = y,
        grew = true;
      while (grew) {
        grew = false;
        for (const b of this.boxes) {
          if (b.bottom > high + 0.1 || b.top < low - 0.1 || !under(eye, b)) continue;
          if (b.bottom < low) {
            low = b.bottom;
            grew = true;
          }
          if (b.top > high) {
            high = b.top;
            grew = true;
          }
        }
      }
      return { issue: 'overhead', eye: { x, y: y - low < high - y ? low - 0.05 : high + 0.05, z } };
    }
    const near = this.branches(eye);
    // Yas Marina's pit exit runs below otherwise ordinary track asphalt.
    // A low eye in its corridor belongs to the pit lane, even where no deck
    // span was authored on the road above.
    if (this.track.id === 'yasmarina') {
      const lane = this.nearestPit(eye);
      if (
        lane &&
        lane.d2 <= (this.pitHalfWidth - 0.3) ** 2 &&
        near.some((s) => s.y - lane.y > 4 && eye.y < s.y - 1.65 && Math.abs(s.lateral) <= s.width)
      ) {
        if (eye.y < lane.y + 0.29) return { issue: 'underground', eye: { x, y: lane.y + 0.3, z } };
        return;
      }
    }
    let below = Infinity,
      over = false;
    for (const s of near) {
      const h = y - this.surface(s);
      if (Math.abs(s.lateral) <= safeWidth(s.width, h) && h >= 0.29) below = Math.min(below, h);
    }
    for (const s of near) {
      const surface = this.surface(s),
        h = y - surface;
      if (Math.abs(s.lateral) > safeWidth(s.width, h)) continue;
      if (this.deck[s.station] && h < 0.29) {
        if (h < -1.65) {
          over = true;
          continue;
        }
        return { issue: 'deck', eye: { x, y: surface + (h > -0.8 ? 0.3 : -1.7), z } };
      }
      const floor = Math.abs(s.lateral) > s.width - 1.5 ? 0.8 : 0.3;
      if (h < floor - 0.01) return { issue: 'underground', eye: { x, y: surface + floor, z } };
      if (h === below && h > 5.3 && this.tunnel[s.station])
        return { issue: 'tunnel', eye: { x, y: surface + 5, z } };
      if (h === below && h >= 4.9 && h < 10.6) return { issue: 'overhead', eye: { x, y: surface + 4.7, z } };
      over = true;
    }
    if (over) return;
    const pit = this.nearestPit(eye);
    if (pit && pit.d2 <= (this.pitHalfWidth - 0.3) ** 2) {
      if (eye.y < pit.y + 0.29) return { issue: 'underground', eye: { x, y: pit.y + 0.3, z } };
      return;
    }
    const s =
      near.find((s) => hint !== undefined && range(s.station, hint, this.track.points.length) < 60) ?? near[0];
    if (!s) return { issue: 'farField', eye: { x, y: this.ceiling + 6, z } };
    const limit = safeWidth(s.width, y - this.surface(s)) - 0.02;
    const lateral = clamp(s.lateral, -limit, limit);
    return {
      issue: 'besideTrack',
      eye: {
        x: x + s.rx * (lateral - s.lateral),
        y: Math.max(y, this.surface(s, lateral) + 0.3),
        z: z + s.rz * (lateral - s.lateral),
      },
    };
  }

  clearCamera(eye: Point, hint?: number) {
    let issue: CameraIssue | undefined;
    for (let pass = 0; pass < 6; pass++) {
      const fix = this.cameraIssue(eye, hint);
      if (!fix) return { eye, issue, inside: false };
      issue ??= fix.issue;
      eye = fix.eye;
    }
    return { eye, issue, inside: !!this.cameraIssue(eye, hint) };
  }

  orbitFloor(p: Point, fallback: number) {
    const near = this.branches(p);
    const branch = near.find((s) => !this.deck[s.station] || p.y >= this.surface(s) - 1.65);
    const pit = this.nearestPit(p);
    if (pit && pit.d2 < this.pitHalfWidth ** 2 && Math.abs(pit.y - p.y) < Math.abs((branch?.y ?? Infinity) - p.y))
      return pit.y;
    return branch ? this.surface(branch) : fallback;
  }

  sightLineClear(eye: Point, target: Point, corridor = 2.2) {
    const steps = Math.max(2, Math.ceil(Math.sqrt(distance2(eye, target)) / 4));
    for (let k = 1; k < steps; k++) {
      const t = k / steps,
        p = this.probe;
      p.x = mix(eye.x, target.x, t);
      p.y = mix(eye.y, target.y, t);
      p.z = mix(eye.z, target.z, t);
      if (p.y >= this.ceiling) continue;
      const s = this.branches(p)[0];
      if (
        !s ||
        Math.abs(s.lateral) > s.width + corridor ||
        (Math.abs(s.lateral) <= s.width && p.y < this.surface(s) + 0.25)
      )
        return false;
    }
    return true;
  }

  kerbCamera(car: CarState, ahead = 17) {
    const i = wrapDistance(sampleRoad(this.track, car.s).index + ahead, this.track.points.length);
    const p = this.track.points[i],
      line = car.lateral ?? 0;
    const side = Math.abs(line) > 1 ? -Math.sign(line) : this.bend[i] >= 0 ? 1 : -1;
    const point = sampleRoad(this.track, p.s, side * (p.halfWidth - 0.35));
    return this.clearCamera({ x: point.x, y: point.y + 1.1, z: point.z }, i).eye;
  }
}

// Film preflight, the replay view and re-entry use the same spatial index.
// A new survey object (including any revision change) creates a fresh index.
const roads = new WeakMap<Track, MiamiRoad>();
export function roadFor(track: Track) {
  let road = roads.get(track);
  if (!road) {
    road = new MiamiRoad(track);
    roads.set(track, road);
  }
  return road;
}
