import { deltaLon, loop, scales, type GeoPoint } from "./circuitRoute";

type XY = [number, number];
const knot = (a: XY, b: XY) => Math.max(.001, Math.sqrt(Math.hypot(a[0]-b[0], a[1]-b[1])));
function mix(a: XY, b: XY, t: number): XY {
  return [a[0]+(b[0]-a[0])*t, a[1]+(b[1]-a[1])*t];
}

/** Closed centripetal Catmull–Rom in local meters, using Barry–Goldman interpolation. */
export function smoothed(anchors: readonly GeoPoint[], spacing = 2) {
  if (!Number.isFinite(spacing) || spacing <= 0) throw new RangeError("Invalid spacing");
  const points = loop(anchors), origin = points[0], n = points.length;
  const { east, north } = scales(origin.lat);
  const plane = points.map<XY>(p => [deltaLon(p.lon - origin.lon)*east, (p.lat-origin.lat)*north]);
  const dense: GeoPoint[] = [];
  for (let i=0; i<n; i++) {
    const a = plane[(i+n-1)%n], b = plane[i], c = plane[(i+1)%n], d = plane[(i+2)%n];
    const ab = knot(a,b), bc = knot(b,c), cd = knot(c,d);
    const steps = Math.max(1, Math.ceil(bc*bc/spacing));
    if (dense.length + steps > 1_000_000) throw new RangeError("Circuit exceeds spline limit");
    for (let j = 0; j < steps; j++) {
      const t = bc*j/steps;
      const middle = mix(b,c,t/bc);
      const left = mix(mix(a,b,1+t/ab), middle, (ab+t)/(ab+bc));
      const right = mix(middle, mix(c,d,(t-bc)/cd), t/(bc+cd));
      const [x,y] = mix(left,right,t/bc);
      dense.push({ lat: origin.lat + y/north, lon: deltaLon(origin.lon + x/east) });
    }
  }
  dense.push(dense[0]);
  return dense;
}
export const CircuitSpline = { smoothed };
