import type { GeoPoint, RaceData } from "./trajectory/types";
import { parseTiming } from "./timing";

const finite = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;
const integer = (n: number, min: number, max: number) => Number.isInteger(n) && finite(n,min,max);
const point = (p: GeoPoint) => p && finite(p.latitude,-85,85) && finite(p.longitude,-180,180);
const label = (s: string, n: number) => typeof s === "string" && !!s.trim() && s.length <= n;

/** Validate a decoded native version-1 replay before allocating any trajectory buffers. */
export function validateReplay(value: unknown): RaceData {
  const race = value as RaceData;
  if (race?.version !== 1 || !label(race.title,120)) throw Error("Expected a titled version 1 replay.");
  if (!Array.isArray(race.circuit) || !integer(race.circuit.length,3,20000) || !race.circuit.every(point))
    throw Error("Invalid circuit coordinates.");
  if (!Array.isArray(race.recordings) || !integer(race.recordings.length,1,24) ||
      (race.totalLaps != null && !integer(race.totalLaps,1,200))) throw Error("Invalid field or lap count.");
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const r of race.recordings) {
    const d = r?.driver;
    if (!d || !label(d.id,8) || ids.has(d.id) || !label(d.name,80) || !integer(d.number,0,999) ||
        numbers.has(d.number) || typeof d.color !== "string" || !/^#[a-f0-9]{6}$/i.test(d.color) ||
        (d.team != null && typeof d.team !== "string")) throw Error("Invalid or duplicate driver.");
    ids.add(d.id);
    numbers.add(d.number);
    if (!Array.isArray(r.samples) || !integer(r.samples.length,2,200000) || r.samples[0]?.time !== 0)
      throw Error("Expected 2–200,000 samples starting at zero for " + d.id);
    parseTiming({ [d.id]: { gridPosition: r.gridPosition, crossings: [], movingStartDelay: 0,
      stints: r.stints ?? [], pitStops: r.pitStops ?? [] } });
    let last = -1;
    for (const s of r.samples) {
      if (!point(s) || !finite(s.time,0,86400) || s.time <= last || !finite(s.heading,0,360) || s.heading >= 360 ||
          (s.speedKPH != null && !finite(s.speedKPH,0,500)) || (s.gear != null && !integer(s.gear,0,8)) ||
          (s.rpm != null && !integer(s.rpm,0,25000)) || (s.drs != null && typeof s.drs !== "boolean") ||
          (s.throttle != null && !finite(s.throttle,0,1)) || (s.brake != null && !finite(s.brake,0,1)) ||
          (s.racePosition != null && !integer(s.racePosition,1,24)) ||
          (s.gapToLeader != null && !finite(s.gapToLeader,0,86400))) throw Error("Invalid sample for " + d.id);
      last = s.time;
    }
  }
  return race;
}
