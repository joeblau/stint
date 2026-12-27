import { sampleRoad } from '@stint/replay-core/road';
import type { Track } from '@stint/replay-core/types';
import { radians } from './camera';

export type Coordinate = [x: number, z: number];
export interface Station {
  x: number;
  z: number;
  s: number;
  halfWidth: number;
  line: number;
  /** Unit vector pointing toward the driver's right. */
  rx: number;
  rz: number;
  leftKerb: boolean;
  rightKerb: boolean;
}

export interface Surface {
  course: Station[];
  pit: Station[];
  boxes: Coordinate[][];
}

const surfaces = new WeakMap<Track, Surface>();

function strip(track: Track, pit: boolean): Station[] {
  const points = pit
    ? track.pit.map(([x, , z]) => ({
        x,
        z,
        halfWidth: track.pitWidth / 2,
        line: 0,
        s: 0,
      }))
    : track.points;
  const count = points.length;
  if (count < 2) return [];
  const rows = points.map((p, i) => {
    const prev = points[pit ? Math.max(0, i - 1) : (i + count - 1) % count];
    const next = points[pit ? Math.min(count - 1, i + 1) : (i + 1) % count];
    const dx = next.x - prev.x,
      dz = next.z - prev.z;
    const length = Math.hypot(dx, dz) || 1;
    if (pit && i) p.s = prev.s + Math.hypot(p.x - prev.x, p.z - prev.z);
    const active = (side: 'left' | 'right') =>
      !pit && !!track.kerbs?.some((k) => p.s >= k.from && p.s <= k.to && k.side === side);
    return {
      x: p.x,
      z: p.z,
      s: p.s,
      halfWidth: p.halfWidth,
      line: p.line,
      rx: -dz / length,
      rz: dx / length,
      leftKerb: active('left'),
      rightKerb: active('right'),
    };
  });
  // A dedicated seam lets station numbers increase continuously on every triangle.
  if (!pit) rows.push({ ...rows[0], s: track.length });
  return rows;
}

/** Match the surveyed box centers and native Permanent_Track_StartGrid paint sizes. */
function boxes(track: Track) {
  const paint: Coordinate[][] = [];
  for (const slot of track.gridSlots ?? []) {
    const road = sampleRoad(track, slot.s, slot.lateralM);
    const cos = Math.cos(road.roadHeading * radians);
    const sin = Math.sin(road.roadHeading * radians);
    const position = (x: number, z: number): Coordinate => [
      road.x + cos * x - sin * z,
      road.z + sin * x + cos * z,
    ];
    function rectangle(x: number, z: number, width: number, length: number) {
      const a = width / 2,
        b = length / 2;
      paint.push([
        position(x - a, z - b),
        position(x + a, z - b),
        position(x + a, z + b),
        position(x - a, z + b),
      ]);
    }
    rectangle(0, -2.1, 2.3, 0.22);
    rectangle(-1.05, 0, 0.16, 4.2);
    rectangle(1.05, 0, 0.16, 4.2);
  }
  return paint;
}

export function surface(track: Track): Surface {
  let survey = surfaces.get(track);
  if (!survey) {
    survey = { course: strip(track, false), pit: strip(track, true), boxes: boxes(track) };
    surfaces.set(track, survey);
  }
  return survey;
}
