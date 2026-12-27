import type { Circuit, Lighting } from "./types";

const starts = new WeakMap<Circuit, number>();
const radians = Math.PI / 180;
const { sin, cos } = Math;

/** A date is local to the event even when the viewer is on a different continent. */
export function raceStart(circuit: Circuit): number {
  const cached = starts.get(circuit);
  if (cached !== undefined) return cached;
  const [y, m, d] = (circuit.endDate || circuit.referenceDate || "2026-09-07").split("-").map(Number);
  const clock = Date.UTC(y, m - 1, d, circuit.startHour ?? 15);
  let utc = clock;
  if (circuit.timeZone && (circuit.endDate || circuit.referenceDate)) {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: circuit.timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
      year: "numeric", month: "numeric", day: "numeric",
    });
    for (let i = 0; i < 2; i++) {
      const part = Object.fromEntries(fmt.formatToParts(utc).map(p => [p.type, Number(p.value)]));
      utc += clock - Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
    }
  } else utc -= Math.round(circuit.lon / 15) * 3600000;
  starts.set(circuit, utc);
  return utc;
}

/** Native RaceLighting solar model, plus compass azimuth for directional shadows. */
export function solarAngles(circuit: Circuit, elapsedSeconds: number, startDate?: string) {
  const source = startDate ? Date.parse(startDate) : NaN;
  const time = (Number.isFinite(source) ? source : raceStart(circuit)) + elapsedSeconds * 1000;
  const year = new Date(time).getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const gamma = Math.PI * 2 * (time - yearStart - 43200000) / (Date.UTC(year + 1, 0, 1) - yearStart);
  const equation = 229.18 * (0.000075 + 0.001868 * cos(gamma) - 0.032077 * sin(gamma)
    - 0.014615 * cos(2 * gamma) - 0.040849 * sin(2 * gamma));
  const decl = 0.006918 - 0.399912 * cos(gamma) + 0.070257 * sin(gamma)
    - 0.006758 * cos(2 * gamma) + 0.000907 * sin(2 * gamma)
    - 0.002697 * cos(3 * gamma) + 0.00148 * sin(3 * gamma);
  const angle = ((time % 86400000 / 60000 + equation) / 4 + circuit.lon - 180) * radians;
  const lat = circuit.lat * radians;
  const altitude = sin(lat) * sin(decl) + cos(lat) * cos(decl) * cos(angle);
  return {
    azimuth: (Math.atan2(sin(angle), cos(angle) * sin(lat) - Math.tan(decl) * cos(lat)) / radians + 180) % 360,
    elevation: Math.asin(Math.max(-1, Math.min(1, altitude))) / radians,
  };
}

export function daylight(circuit: Circuit, time: number, lighting: Lighting, startDate?: string): number {
  if (lighting !== "raceTime") return lighting === "day" ? 1 : 0;
  const t = Math.min(1, Math.max(0, (solarAngles(circuit, time, startDate).elevation + 6) / 11));
  return t * t * (3 - 2 * t);
}

const minutes = new WeakMap<Circuit, { minute: number; start?: string; day: boolean; label: string }>();
function localMinute(circuit: Circuit, seconds: number, startDate?: string) {
  const minute = Math.floor(seconds / 60);
  const cached = minutes.get(circuit);
  if (cached && cached.minute === minute && cached.start === startDate) return cached;
  const start = startDate ? Date.parse(startDate) : NaN;
  const time = (Number.isFinite(start) ? start : raceStart(circuit)) + minute * 60_000;
  const useZone = circuit.timeZone && (circuit.endDate || circuit.referenceDate || Number.isFinite(start));
  const clock = useZone ? new Intl.DateTimeFormat("en-GB", {
    timeZone: circuit.timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  }).format(time) : new Date(time + Math.round(circuit.lon / 15) * 3600000).toISOString().slice(11,16);
  const mode = circuit.startHour == null && !Number.isFinite(start) ? "Demo" : "Race";
  const day = solarAngles(circuit, minute * 60, startDate).elevation > -0.833;
  const entry = { minute, start: startDate, day, label: mode + " time · " + clock + " local" };
  minutes.set(circuit, entry);
  return entry;
}
export function lightingIsDay(circuit: Circuit, time: number, lighting: Lighting = "raceTime", startDate?: string) {
  return lighting === "raceTime" ? localMinute(circuit, time, startDate).day : lighting === "day";
}
export function lightingTimeLabel(circuit: Circuit, time: number, startDate?: string) {
  return localMinute(circuit, time, startDate).label;
}
