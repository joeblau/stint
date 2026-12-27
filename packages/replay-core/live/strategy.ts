import type { DriverClassification } from "../events";
import type { RaceTimingData } from "../timing";
import type { CarState } from "../types";

/** Low-frequency updates remain independent of the pose ring. A stop may
 * be published on exit, after its entry poses have already been delivered. */
export type Strategy = {
  driverID: string;
  gridPosition?: number;
  stints: { startLap: number; compound: string; age: number }[];
  pitStops: RaceTimingData[string]["pitStops"];
  results: (DriverClassification & { time: number })[];
};

export function applyStrategy(car: CarState, time: number, strategy: Strategy) {
  car.gridPosition = strategy.gridPosition ?? null;
  const stint = strategy.stints.findLast((s) => s.startLap <= car.lap);
  if (stint) {
    car.tyre = stint.compound;
    car.tyreAge = stint.age + car.lap - stint.startLap + 1;
  }
  car.pitStops = 0;
  for (const stop of strategy.pitStops) {
    if (time < stop.entryTime) break;
    if (time < stop.exitTime) {
      car.inPit = true;
      car.pitStatus = "in";
      break;
    }
    car.pitStops++;
    car.lastStop = stop.stationary ?? stop.exitTime - stop.entryTime;
    car.pitStatus = time - stop.exitTime < 45 ? "out" : "stopped";
  }
}
