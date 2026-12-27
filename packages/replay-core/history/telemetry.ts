import type { CarState } from "../types";
import { Field } from "./binary";
import { TELEMETRY_BYTES as ROW, US } from "./wire";

interface Bracket {
  a: number;
  b: number;
  fraction: number;
  elapsedUs: number;
}

function bracket(data: DataView, first: number, last: number, timeUs: number): Bracket {
  let lo = first, hi = last;
  while (lo + ROW < hi) {
    const mid = lo + ROW * Math.floor((hi - lo) / (2 * ROW));
    if (data.getFloat64(mid, true) <= timeUs) lo = mid;
    else hi = mid;
  }
  const startUs = data.getFloat64(lo, true);
  const elapsedUs = data.getFloat64(hi, true) - startUs;
  return { a: lo, b: hi, fraction: Math.min(1, Math.max(0, (timeUs - startUs) / elapsedUs)), elapsedUs };
}

function value(data: DataView, { a, b, fraction }: Bracket, field: number): number | null {
  const left = data.getFloat32(a + field, true), right = data.getFloat32(b + field, true);
  // DriverRecording requires both speeds even at a boundary. Pedal values
  // recorded at the boundary survive a missing value on the other side.
  if (field === Field.speed && (!Number.isFinite(left) || !Number.isFinite(right))) return null;
  const x = fraction === 0 ? left : fraction === 1 ? right : left + (right - left) * fraction;
  return Number.isFinite(x) ? x : null;
}

// Match the native estimator's gear thresholds and calibration. Estimates
// apply only to presentation. They never change driver position or timing.
const bands = [0, 70, 105, 140, 175, 215, 255, 300, 360];

function estimatedGear(speed: number) {
  let gear = 1;
  while (gear < 8 && speed >= bands[gear]) gear++;
  return gear;
}

function estimatedRPM(speed: number, gear: number) {
  if (speed <= 1) return 4000;
  const f = (speed - bands[gear - 1]) / (bands[gear] - bands[gear - 1]);
  return Math.round(9500 + Math.min(1, Math.max(0, f)) * 3000);
}

type Measurements = Pick<CarState, "speedKPH" | "gear" | "rpm" | "throttle" | "brake" | "drs" | "position" | "provenance">;

/** Use the actual source timestamps for gear changes, DRS, positions and
 * sensor interpolation, independent of the uniform GPU pose grid. */
export function telemetryAt(
  data: DataView, count: number, index: number, timeUs: number,
  deriveSpeed: (t: number, lastSampleUs: number) => number | null,
): Measurements {
  const base = 4 * (count + 1);
  const first = base + data.getUint32(index * 4, true) * ROW;
  const last = base + (data.getUint32((index + 1) * 4, true) - 1) * ROW;
  const lastUs = data.getFloat64(last, true);
  const span = bracket(data, first, last, timeUs);
  const { a, b, fraction } = span;
  const row = fraction === 1 ? b : a;

  const position = data.getInt8(row + Field.position);
  const gear = data.getInt8(row + Field.gear);
  const drs = data.getInt8(row + Field.drs);
  let rpm = data.getInt32(row + Field.rpm, true);
  const left = data.getInt32(a + Field.rpm, true), right = data.getInt32(b + Field.rpm, true);
  if (left > 0 && right > 0 && span.elapsedUs <= US &&
      data.getInt8(a + Field.gear) === data.getInt8(b + Field.gear)) {
    const delta = (right - left) * fraction;
    rpm = left + Math.sign(delta) * Math.round(Math.abs(delta));
  }

  const speed = value(data, span, Field.speed);
  const throttle = value(data, span, Field.throttle);
  const brake = value(data, span, Field.brake);
  const speedKPH = speed ?? deriveSpeed(timeUs, lastUs);
  const gearBand = speedKPH === null ? null : estimatedGear(speedKPH);
  let acceleration: number | null = null;
  if (throttle === null || brake === null) {
    const speedAt = (t: number) => value(data, bracket(data, first, last, t), Field.speed) ?? deriveSpeed(t, lastUs);
    const before = speedAt(timeUs - 600_000), after = speedAt(timeUs + 600_000);
    if (before !== null && after !== null) acceleration = (after - before) / (3.6 * 1.2);
  }
  const throttleValue = throttle ?? (acceleration === null ? null : acceleration > .4 ? Math.min(1, acceleration / 6) : 0);
  const brakeValue = brake ?? (acceleration === null ? null : acceleration < -.4 ? Math.min(1, -acceleration / 8) : 0);
  const drsValue = drs >= 0 ? drs === 1 : speedKPH !== null && throttleValue !== null
    ? throttleValue > .98 && speedKPH > 260 : null;
  return {
    speedKPH,
    position: position < 0 ? 0 : position,
    rpm: rpm >= 0 ? rpm : gearBand !== null && speedKPH !== null ? estimatedRPM(speedKPH, gearBand) : null,
    gear: gear >= 0 ? gear : gearBand,
    drs: drsValue,
    throttle: throttleValue,
    brake: brakeValue,
    provenance: {
      speedKPH: speed !== null ? "recorded" : speedKPH === null ? "unknown" : "derived",
      gear: gear >= 0 ? "recorded" : gearBand === null ? "unknown" : "estimated",
      rpm: rpm >= 0 ? "recorded" : gearBand === null ? "unknown" : "estimated",
      throttle: throttle !== null ? "recorded" : throttleValue === null ? "unknown" : "estimated",
      brake: brake !== null ? "recorded" : brakeValue === null ? "unknown" : "estimated",
      drs: drs >= 0 ? "recorded" : drsValue === null ? "unknown" : "estimated",
    },
  };
}
