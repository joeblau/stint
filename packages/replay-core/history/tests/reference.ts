import { Flag } from "../binary";
import type { CarState } from "../../types";

/** Swift's reference.json contains independent, fresh native lookups. */
export interface Reference {
  frames: {
    timeUs: number;
    cars: {
      id: string; mapX: number; mapZ: number; mapYaw: number;
      venueX: number; venueY: number; venueZ: number; venueYaw: number;
      racePosition?: number; gear?: number; drs?: boolean; rpm?: number;
      speedKPH?: number; throttle?: number; brake?: number; flags: number;
    }[];
  }[];
}

export const limits = {
  mapMeters: .1, venueMeters: .1, mapDegrees: 1, venueDegrees: 1,
  position: 0, inPit: 0, onCircuit: 0, visible: 0, gear: 0, drs: 0,
  // Analog channels can differ by a rounding unit after timestamp quantization.
  rpm: 1, speedKPH: .01, throttle: .001, brake: .001,
} as const;

function headingError(actual: number, expected: number) {
  return Math.abs((actual - expected * 180 / Math.PI + 540) % 360 - 180);
}

export function errors(car: CarState, expected: Reference["frames"][number]["cars"][number]) {
  function analog(field: "speedKPH" | "throttle" | "brake" | "rpm") {
    const value = expected[field];
    if (value == null) return 0;
    const actual = car[field];
    return actual == null || car.provenance[field] !== "recorded" ? Infinity : Math.abs(actual - value);
  }
  return {
    mapMeters: Math.hypot(car.mapX - expected.mapX, car.mapZ - expected.mapZ),
    venueMeters: Math.hypot(car.x - expected.venueX, car.y - expected.venueY, car.z - expected.venueZ),
    mapDegrees: headingError(car.mapHeading, expected.mapYaw),
    venueDegrees: headingError(car.heading, expected.venueYaw),
    position: Number(car.position !== (expected.racePosition ?? 0)),
    inPit: Number(car.inPit !== Boolean(expected.flags & Flag.inPit)),
    onCircuit: Number(car.onCircuit !== Boolean(expected.flags & Flag.onCircuit)),
    visible: Number(car.visible !== !(expected.flags & Flag.delayed)),
    gear: Number(expected.gear != null && (car.gear !== expected.gear || car.provenance.gear !== "recorded")),
    drs: Number(expected.drs != null && (car.drs !== expected.drs || car.provenance.drs !== "recorded")),
    speedKPH: analog("speedKPH"), throttle: analog("throttle"), brake: analog("brake"), rpm: analog("rpm"),
  };
}
