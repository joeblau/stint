import type { CarState, RaceFrame, Track } from "@stint/replay-core/types";
import { sampleRoad, toGeo } from "@stint/replay-core/road";
import { penetration } from "@stint/replay-core/trajectory/spatial";
import { clamp, ease, rad } from "@stint/replay-core/trajectory/types";
import type { MiamiRoad } from "../../../packages/scene/venue/road";

interface Pose {
  x: number;
  z: number;
  heading: number;
  s: number;
  line: number;
  width: number;
  rightX: number;
  rightZ: number;
}

/** Apply one interpolated correction to a fresh session sample. The raw
 * coordinates and the final road placement have different edge limits. */
export function displace(car: CarState, track: Track, road: MiamiRoad, d: number, u: number) {
  if ((!d && !u) || !car.visible) return;
  const p = road.locateFast(car);
  if (!p.onCircuit || p.inPit || Math.abs(p.line) > p.width) return;
  const q = shifted(track, { ...p, x: car.mapX, z: car.mapZ }, d, u, true);
  car.mapX = car.x = q.x;
  car.mapZ = car.z = q.z;
  [car.lon, car.lat] = toGeo(track, q.x, q.z);
}

function shifted(track: Track, p: Pose, d: number, u: number, raw = false) {
  if (Math.abs(p.line) > p.width) return p;
  const edge = p.width - 0.98;
  const side = clamp(d, Math.min(0, -edge - p.line), Math.max(0, edge - p.line));
  if (!u) {
    // A shoulder car can be drawn at the kerb despite its map fix being
    // metres outside it. Use the change in the clamped position for SAT.
    const projected =
      clamp(p.line + side, -edge - 0.02, edge + 0.02) - clamp(p.line, -edge - 0.02, edge + 0.02);
    const shift = raw ? side : projected;
    return { x: p.x + p.rightX * shift, z: p.z + p.rightZ * shift, heading: p.heading };
  }
  // Advance around the bend, carrying the chassis angle relative to the
  // road. A translation along the old tangent would cut across the edge.
  const center = sampleRoad(track, p.s + u);
  const a = center.heading * rad;
  const bound = raw
    ? Math.max(Math.abs(p.line), center.halfWidth - 0.98)
    : Math.max(0, center.halfWidth - 0.96);
  const offset = clamp(p.line + side, -bound, bound);
  const delta = Math.atan2(p.rightZ, p.rightX) / rad;
  return {
    x: center.x + Math.cos(a) * offset,
    z: center.z + Math.sin(a) * offset,
    heading: p.heading + center.heading - delta,
  };
}

interface Pair {
  i: number;
  j: number;
  a: Pose;
  b: Pose;
}
interface Slot {
  tick: number;
  pairs: Pair[];
}

/** Resolve residual contacts in small groups after fitting. A car can
 * yield longitudinally when the adjacent lane is occupied, and the next
 * sweep checks its new position against the entire nearby group. */
export function settle(
  track: Track,
  road: MiamiRoad,
  frame: (time: number) => RaceFrame,
  duration: number,
  shifts: Map<number, Float64Array>,
  n: number,
  hz: number,
  reach: number,
) {
  const longitudinal = new Map<number, Float64Array>();
  const last = Math.ceil(duration * hz);
  if (!shifts.size) return longitudinal;
  // Restrict coupled adjustment to the first solver's encounter windows,
  // with time for a gentle brake onset and recovery on both sides.
  const active = new Set<number>();
  for (const [k, row] of shifts) {
    const raw = frame(Math.min(duration, k / hz)).cars;
    const poses = raw.map((car, i) => {
      if (!car.visible) return null;
      if (row[i]) displace(car, track, road, row[i], 0);
      return road.locateFast(car);
    });
    let hit = false;
    for (let i = 0; !hit && i < n; i++) {
      const a = poses[i];
      if (!a?.onCircuit || a.inPit) continue;
      for (let j = i + 1; j < n; j++) {
        const b = poses[j];
        if (b?.onCircuit && !b.inPit && Math.abs(a.y - b.y) < 2.5 && penetration(a, b, 5.69, 2.045)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) for (let j = Math.max(0, k - 2 * hz); j <= Math.min(last, k + 2 * hz); j++) active.add(j);
  }
  const ticks = [...active].sort((a, b) => a - b);
  const slots: Slot[] = [];
  for (const k of ticks) {
    if (!shifts.has(k)) shifts.set(k, new Float64Array(n));
    longitudinal.set(k, new Float64Array(n));
    const raw = frame(Math.min(duration, k / hz)).cars;
    const cars = raw.map((c) => (c.visible ? road.locateFast(c) : null));
    const pairs: Pair[] = [];
    for (let i = 0; i < n; i++) {
      const a = cars[i];
      if (!a?.onCircuit || a.inPit) continue;
      for (let j = i + 1; j < n; j++) {
        const b = cars[j];
        if (
          !b?.onCircuit ||
          b.inPit ||
          Math.abs(a.y - b.y) >= 2.5 ||
          (a.x - b.x) ** 2 + (a.z - b.z) ** 2 > 16 ** 2 ||
          a.rightX * b.rightX + a.rightZ * b.rightZ < 0.7
        )
          continue;
        const state = (p: Pose): Pose => ({
          x: p.x,
          z: p.z,
          heading: p.heading,
          s: p.s,
          line: p.line,
          width: p.width,
          rightX: p.rightX,
          rightZ: p.rightZ,
        });
        pairs.push({ i, j, a: state(a), b: state(b) });
      }
    }
    if (pairs.length) slots.push({ tick: k, pairs });
  }
  const alongReach = 6.65;
  const soloReach = Math.max(reach, 3.2);
  // Spread changes over time before rechecking the fitted boxes. Cubic
  // smoothstep has a maximum derivative of 1.5 on the unit interval.
  function change(k: number, i: number, amount: number, along: boolean) {
    if (Math.abs(amount) < 1e-6) return;
    const values = along ? longitudinal : shifts;
    const bound = along ? alongReach : soloReach;
    const span = Math.ceil(hz * Math.max(along ? 1.15 : 0.5, (1.5 * Math.abs(amount)) / (along ? 5.5 : 3.2)));
    for (let j = -span + 1; j < span; j++) {
      const row = values.get(k + j);
      if (row) row[i] = clamp(row[i] + amount * ease(1 - Math.abs(j) / span), -bound, bound);
    }
  }
  for (let pass = 0; pass < 32; pass++) {
    let errors = 0;
    for (const { tick: k, pairs } of slots) {
      const d = shifts.get(k)!,
        u = longitudinal.get(k)!;
      for (const { i, j, a, b } of pairs) {
        const l = shifted(track, a, d[i], u[i]),
          r = shifted(track, b, d[j], u[j]);
        const hit = penetration(l, r, 5.69, 2.045);
        if (!hit) continue;
        errors++;
        const dx = r.x - l.x,
          dz = r.z - l.z;
        const across = dx * (a.rightX + b.rightX) + dz * (a.rightZ + b.rightZ);
        const along = dx * (a.rightZ + b.rightZ) - dz * (a.rightX + b.rightX);
        const sign = across < 0 ? -1 : 1;
        const capI =
          Math.abs(a.line) > a.width
            ? 0
            : Math.max(
                0,
                Math.min(
                  (Math.abs(b.line) > b.width ? soloReach : reach) + sign * d[i],
                  a.width - 0.98 + sign * (a.line + d[i]),
                ),
              );
        const capJ =
          Math.abs(b.line) > b.width
            ? 0
            : Math.max(
                0,
                Math.min(
                  (Math.abs(a.line) > a.width ? soloReach : reach) - sign * d[j],
                  b.width - 0.98 - sign * (b.line + d[j]),
                ),
              );
        const forward = along < 0 ? -1 : 1;
        const lonI = Math.abs(a.line) > a.width ? 0 : alongReach + forward * u[i],
          lonJ = Math.abs(b.line) > b.width ? 0 : alongReach - forward * u[j];
        // Prefer the current passing side. Where several cars compete
        // for one gap, periodically try braking instead of fighting the
        // same lateral constraint on successive sweeps.
        const fore =
          (capI + capJ < hit.across ||
            hit.along * (pass < 5 ? 2 : 1.1) < hit.across ||
            (pass >= 6 && pass % 3 === 0)) &&
          lonI + lonJ >= hit.along;
        const left = fore ? lonI : capI,
          right = fore ? lonJ : capJ;
        const amount = Math.min(left + right, (fore ? hit.along : hit.across) + 0.025);
        const share = clamp(0.5 * amount, amount - right, left);
        const direction = fore ? forward : sign;
        change(k, i, -direction * share, fore);
        change(k, j, direction * (amount - share), fore);
      }
    }
    if (!errors) break;
    slots.reverse();
    if (pass > 0) {
      for (const slot of slots) slot.pairs.reverse();
    }
    // Project the merged corrections onto the two velocity limits in
    // both directions so braking waves neither jump nor drift over time.
    for (const values of [longitudinal, shifts]) {
      const speed = (values === longitudinal ? 5.5 : 3.2) / hz;
      for (const dir of [1, -1]) {
        if (dir < 0) ticks.reverse();
        for (const k of ticks) {
          const row = values.get(k)!;
          const prev = values.get(k - dir);
          if (!prev && (k === 0 || k === last)) continue;
          for (let i = 0; i < n; i++) {
            const p = prev?.[i] ?? 0;
            row[i] = row[i] * p < 0 ? 0 : clamp(row[i], Math.min(0, p) - speed, Math.max(0, p) + speed);
          }
        }
      }
      ticks.reverse();
    }
  }
  return longitudinal;
}
