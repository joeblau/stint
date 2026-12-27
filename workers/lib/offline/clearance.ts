import type { CarState, RaceFrame, Track } from "@stint/replay-core/types";
import { displace, settle } from "./settle";
import { penetration } from "@stint/replay-core/trajectory/spatial";
import { clamp, ease } from "@stint/replay-core/trajectory/types";
import type { MiamiRoad, VenueCarPose } from "../../../packages/scene/venue/road";

const hz = 60;
const reach = 2.4;
type Encounter = {
  i: number;
  j: number;
  first: number;
  end: number;
  side: number;
  da: number;
  db: number;
  reverseA: number;
  reverseB: number;
};

/** Accumulate maxima for either passing side without retaining the poses
 * of an entire race. Keep a single side choice through each encounter. */
function include(e: Encounter, a: VenueCarPose, b: VenueCarPose, tick: number, across: number) {
  e.end = tick;
  e.side += b.line - a.line;
  for (const sign of [1, -1]) {
    const gap = sign * (b.line - a.line);
    const needed = Math.max(0, across + Math.abs(gap) - gap + 0.12);
    const roomA = clamp(a.width - 0.98 + sign * a.line, 0, reach);
    const roomB = clamp(b.width - 0.98 - sign * b.line, 0, reach);
    const da = Math.min(roomA, Math.max(needed * 0.5, needed - roomB));
    const db = Math.min(roomB, Math.max(needed * 0.5, needed - roomA));
    if (sign > 0) {
      e.da = Math.max(da, e.da);
      e.db = Math.max(db, e.db);
    } else {
      e.reverseA = Math.max(da, e.reverseA);
      e.reverseB = Math.max(db, e.reverseB);
    }
  }
}

/** Sparse lateral corrections for freshly fitted sessions only. Plan each
 * encounter once, so reverse seeks, chunk halos and different sample rates
 * use the same passing side. The source recording stays immutable. */
export function planClearance(
  track: Track,
  road: MiamiRoad,
  frame: (time: number) => RaceFrame,
  duration: number,
) {
  const shifts = new Map<number, Float64Array>();
  const n = frame(0).cars.length;
  const at = (tick: number, i: number) => shifts.get(tick)?.[i] ?? 0;

  let forward: Map<number, Float64Array> | undefined;
  function apply(cars: CarState[], time: number) {
    const tick = Math.floor(time * hz),
      u = time * hz - tick;
    if (!shifts.has(tick) && !shifts.has(tick + 1)) return;
    cars.forEach((car, i) => {
      const d = at(tick, i) * (1 - u) + at(tick + 1, i) * u;
      const shift = (forward?.get(tick)?.[i] ?? 0) * (1 - u) + (forward?.get(tick + 1)?.[i] ?? 0) * u;
      displace(car, track, road, d, shift);
    });
  }

  // Use a swept neighbourhood for candidate discovery. Only sample a
  // sub-tick when endpoint separation admits an encounter.
  const last = Math.ceil(hz * duration);
  for (let pass = 0; pass < 4; pass++) {
    const pending = new Map<number, Encounter>();
    const episodes: Encounter[] = [];
    function read(tick: number) {
      const t = Math.min(duration, tick / hz);
      const cars = frame(t).cars;
      if (pass) apply(cars, t);
      return cars;
    }
    let prev = read(0);
    let previous = 0;
    for (let start = 0; start < last; start += 6) {
      if (pass && !shifts.has(start) && !shifts.has(start + 6)) continue;
      if (previous !== start) prev = read(start);
      const end = Math.min(last, start + 6),
        next = read(end);
      previous = end;
      const sub = new Map<number, CarState[]>([
        [start, prev],
        [end, next],
      ]);
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) {
          if (!next[i].visible || !next[j].visible) continue;
          const dx = prev[i].x - prev[j].x,
            dz = prev[i].z - prev[j].z;
          const vx = next[i].x - next[j].x - dx,
            vz = next[i].z - next[j].z - dz;
          const u = clamp(-(dx * vx + dz * vz) / Math.max(1e-6, vx * vx + vz * vz), 0, 1);
          if ((dx + vx * u) ** 2 + (dz + vz * u) ** 2 > 8 ** 2) continue;
          for (let tick = start; tick < end || (end === last && tick === end); tick++) {
            if (!sub.has(tick)) sub.set(tick, read(tick));
            const cars = sub.get(tick)!;
            if (!cars[i].visible || !cars[j].visible) continue;
            const a = road.locateFast(cars[i]),
              b = road.locateFast(cars[j]);
            if (
              !a.onCircuit ||
              !b.onCircuit ||
              a.inPit ||
              b.inPit ||
              Math.abs(a.y - b.y) >= 2.5 ||
              a.rightX * b.rightX + a.rightZ * b.rightZ < 0.7
            )
              continue;
            const hit = penetration(a, b, 5.78, 2.12);
            if (!hit) continue;
            const key = i * n + j;
            let e = pending.get(key);
            if (!e || tick - e.end > hz / 3) {
              e = { i, j, first: tick, end: tick, side: 0, da: 0, db: 0, reverseA: 0, reverseB: 0 };
              pending.set(key, e);
              episodes.push(e);
            }
            include(e, a, b, tick, hit.across);
          }
        }
      prev = next;
    }
    if (!episodes.length) break;
    for (const e of episodes) {
      const { i, j, first, end } = e;
      const side = e.side < 0 ? -1 : 1;
      const da = side > 0 ? e.da : e.reverseA;
      const db = side > 0 ? e.db : e.reverseB;
      // Smoothstep's peak derivative is 1.5. Use a longer ramp for a
      // larger correction to keep lateral velocity below 3.2 metres/s.
      const ramp = Math.ceil(hz * Math.max(0.35, (1.5 * Math.max(da, db)) / 3.2));
      for (let k = Math.max(0, first - ramp); k <= Math.min(last, end + ramp); k++) {
        const w = ease(1 - Math.max(first - k, k - end, 0) / ramp);
        let row = shifts.get(k);
        if (!row) shifts.set(k, (row = new Float64Array(n)));
        row[i] = clamp(row[i] - w * side * da, -reach, reach);
        row[j] = clamp(row[j] + w * side * db, -reach, reach);
      }
    }
    // When encounters overlap, their superposed envelopes can exceed
    // the lane-change rate. Reduce peaks from both sides, keeping the
    // zero endpoints and preventing abrupt sign changes.
    const ticks = [...shifts.keys()].sort((a, b) => a - b);
    for (const k of ticks) {
      const row = shifts.get(k)!;
      const cars = frame(Math.min(duration, k / hz)).cars;
      for (let i = 0; i < n; i++) {
        if (!row[i]) continue;
        const p = road.locateFast(cars[i]);
        const edge = p.width - 0.98;
        row[i] =
          !p.visible || !p.onCircuit || p.inPit
            ? 0
            : clamp(row[i], Math.min(0, -edge - p.line), Math.max(0, edge - p.line));
      }
    }
    const limit = 3.2 / hz;
    for (const sign of [1, -1]) {
      if (sign < 0) ticks.reverse();
      for (const k of ticks) {
        const row = shifts.get(k)!;
        const prev = shifts.get(k - sign);
        if (!prev) continue;
        for (let i = 0; i < n; i++) {
          row[i] =
            prev[i] * row[i] < 0
              ? 0
              : clamp(row[i], Math.min(0, prev[i]) - limit, Math.max(0, prev[i]) + limit);
        }
      }
    }
  }
  forward = settle(track, road, frame, duration, shifts, n, hz, reach);
  return apply;
}
