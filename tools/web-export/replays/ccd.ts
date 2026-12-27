import type { Replay, Track } from "../../../packages/replay-core/types";
import { sampleRoad } from "../../../packages/replay-core/road";
import { penetration, type Box } from "../../../packages/replay-core/trajectory/spatial";
import { angle, rad } from "../../../packages/replay-core/trajectory/types";
import { MiamiRoad, type VenueCarPose } from "../../../packages/scene/venue/road";
import { MiamiMotion } from "../../../packages/scene/venue/motion";

export interface Venue3DAudit {
  instantOverlaps: number;
  replayMotionCCDOverlaps: number;
  miamiMotionCCDOverlaps: number;
  miamiMotionKerbExcursions: number;
  miamiMotionOnLineFraction: number;
  miamiMotionMeanLineErrorMeters: number;
}
const distance = (a: Box, b: Box) => Math.hypot(a.x - b.x, a.z - b.z);
export function swept(a: Box, b: Box, c: Box, d: Box) {
  return (
    Math.min(distance(a, b), distance(c, d)) <= Math.hypot(5.6, 2) + 0.6 * (distance(a, c) + distance(b, d)) + 1.5
  );
}
function near(prev: VenueCarPose[], current: VenueCarPose[]) {
  const prior = new Map(prev.map((p) => [p.driver.id, p]));
  for (let i = 0; i < current.length; i++)
    for (let j = i + 1; j < current.length; j++) {
      const a = current[i],
        b = current[j],
        c = prior.get(a.driver.id),
        d = prior.get(b.driver.id);
      if (!c || !d || swept(a, b, c, d)) return true;
    }
  return false;
}
function details(car: VenueCarPose) {
  const lat = (car.x - car.center.x) * car.rightX + (car.z - car.center.z) * car.rightZ;
  return `${car.driver.id} station=${car.station} lat=${lat.toFixed(3)} hw=${car.width.toFixed(2)} speed=${(car.speedKPH ?? 0).toFixed(1)} yaw=${car.heading.toFixed(2)} roadYaw=${(Math.atan2(car.rightZ, car.rightX) / rad).toFixed(2)}`;
}

export async function auditMotion(
  track: Track,
  replay: Replay,
  step = 0.25,
  diagnostic?: (line: string) => void,
  motion = true,
) {
  if (!(step > 0) || !Number.isFinite(step) || !(replay.duration > 0)) throw new Error("Invalid audit time range");
  const road = new MiamiRoad(track),
    guard = new MiamiMotion(track, replay, road);
  const report: Venue3DAudit = {
    instantOverlaps: 0,
    replayMotionCCDOverlaps: 0,
    miamiMotionCCDOverlaps: 0,
    miamiMotionKerbExcursions: 0,
    miamiMotionOnLineFraction: 0,
    miamiMotionMeanLineErrorMeters: 0,
  };
  let solo = 0,
    onLine = 0,
    errorSum = 0,
    warnings = 0,
    hits = 0;
  const ticks = Math.ceil(replay.duration / step),
    subdivisions = Math.max(4, Math.ceil(step * 60));
  function collisions(field: VenueCarPose[], time: number, stack: string, stop = false) {
    let count = 0;
    for (let i = 0; i < field.length; i++)
      for (let j = i + 1; j < field.length; j++) {
        const a = field[i],
          b = field[j];
        if (Math.abs(a.y - b.y) >= 2.5 || !penetration(a, b)) continue;
        count++;
        if (diagnostic && ++hits <= 20) {
          const x = b.x - a.x,
            z = b.z - a.z;
          const along = x * Math.sin(a.heading * rad) - z * Math.cos(a.heading * rad);
          const across = x * Math.cos(a.heading * rad) + z * Math.sin(a.heading * rad);
          diagnostic(
            `[OVERLAP] ${stack} t=${time.toFixed(4)} ${details(a)} / ${details(b)} along=${along.toFixed(3)} across=${across.toFixed(3)} dist=${distance(a, b).toFixed(3)} dAng=${angle(a.heading - b.heading).toFixed(2)}`,
          );
        }
        if (stop) return 1;
      }
    return count;
  }
  const active = (v: VenueCarPose) => v.visible && v.onCircuit;
  function assess(field: VenueCarPose[], time: number) {
    for (const p of field) {
      if (p.inPit || !p.onCircuit || (p.speedKPH ?? 0) <= 6 || Math.abs(p.line) > p.width + 5) continue;
      const lat = (p.x - p.center.x) * p.rightX + (p.z - p.center.z) * p.rightZ;
      const main = sampleRoad(track, p.s);
      if (Math.max(Math.abs(lat), Math.abs(p.line)) > p.width - 0.96 + 1e-6) {
        const pit = road.nearestPit(p);
        if (!pit || Math.abs(pit.y - p.y) >= 3.5 || pit.d2 > (road.pitHalfWidth + 4.5) ** 2) {
          report.miamiMotionKerbExcursions++;
          if (diagnostic && ++warnings <= 12)
            diagnostic(`[OFF-TRACK] t=${time.toFixed(4)} ${details(p)} bend=${main.curvature.toFixed(6)}`);
        }
      }
      if (field.some((q) => q !== p && !q.inPit && Math.abs(q.y - p.y) < 2.5 && distance(p, q) < 18)) continue;
      const err = Math.abs(p.line - main.line);
      solo++;
      errorSum += err;
      if (err <= 0.35) onLine++;
    }
  }
  let prevTime = 0,
    prevMap: VenueCarPose[] = [],
    prevVenue: VenueCarPose[] = [];
  for (let i = 0; i <= ticks; i++) {
    const time = Math.min(replay.duration, i * step);
    let frame = replay.sample(time);
    if (!frame) {
      await replay.ensure(time);
      frame = replay.sample(time);
    }
    if (!frame?.cars.length) throw new Error(`Missing ${track.id} frame at ${time}`);
    const map = road.place(frame.cars).filter(active),
      venue = guard.evaluate(frame).filter(active);
    const instant = collisions(map, time, "map");
    report.instantOverlaps += instant;
    report.replayMotionCCDOverlaps += instant;
    report.miamiMotionCCDOverlaps += collisions(venue, time, "venue");
    assess(venue, time);
    if (motion && i) {
      let checkMap = near(prevMap, map),
        checkVenue = near(prevVenue, venue);
      for (let j = 1; j < subdivisions && (checkMap || checkVenue); j++) {
        const t = prevTime + ((time - prevTime) * j) / subdivisions;
        const sub = replay.sample(t);
        if (!sub) throw new Error(`Missing ${track.id} sub-frame at ${t}`);
        if (checkMap && collisions(road.place(sub.cars).filter(active), t, "map", true)) {
          report.replayMotionCCDOverlaps++;
          checkMap = false;
        }
        if (checkVenue && collisions(guard.evaluate(sub).filter(active), t, "venue", true)) {
          report.miamiMotionCCDOverlaps++;
          checkVenue = false;
        }
      }
    }
    prevTime = time;
    prevMap = map;
    prevVenue = venue;
  }
  report.miamiMotionMeanLineErrorMeters = solo ? errorSum / solo : 0;
  report.miamiMotionOnLineFraction = solo ? onLine / solo : 0;
  return report;
}
