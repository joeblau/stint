import { expect, test } from "bun:test";
import { RaceTiming, parseTiming, type RaceTimingData, type TimingInput } from "../timing";

function car(id: string, position: number, gap?: number): TimingInput {
  return {
    driver: { id, name: id, number: position, color: "#112233", team: "Example" },
    x: 0, y: 0, z: 0, s: 0, distance: 0, heading: 0, pitch: 0, roll: 0, steering: 0,
    mapX: 0, mapZ: 0, mapHeading: 0, lon: 0, lat: 0, visible: true, opacity: 1, inPit: false,
    position, gap, speedKPH: 0, gear: null, rpm: null, throttle: null, brake: null, drs: null,
    provenance: {},
  };
}

const data: RaceTimingData = {
  A: {
    crossings: [[0, 0], [1, 20], [2, 40], [3, 60], [4, 80], [5, 100], [6, 120]],
    gridPosition: 4, movingStartDelay: 0,
    stints: [{ startLap: 1, compound: "M" }, { startLap: 3, compound: "H" }],
    pitStops: [{ lap: 2, entryTime: 100, exitTime: 120, stationary: 2.4 }],
  },
  B: {
    crossings: [[0, 5], [1, 26], [2, 46], [3, 66], [4, 85], [5, 105], [6, 124]],
    movingStartDelay: 5, stints: [], pitStops: [],
  },
};
const order = [car("A", 1), car("B", 2, 4.3)];

test("scrubbing never reveals a future sector, PB, tyre change or result", () => {
  const timing = new RaceTiming(data);
  const end = timing.rows(124, order);
  expect(end[1].lastLap).toBe(58);
  expect(end[1].bestLapColor).toBe("best");
  expect(end[0].bestLapColor).toBe("normal");
  expect(end[1].sectorColors).toEqual(["best", "best", "best"]);
  const early = timing.rows(19, order);
  expect(early[1].bestLap).toBeNull();
  expect(early[0].lastLap).toBeNull();
  expect(early[0].sectors).toEqual([null, null, null]);
  expect(early[0].pitStatus).toBeNull();
  expect(early[0].tyre).toBe("M");
  const mid = timing.rows(70, order);
  expect(mid[0].completedLaps).toBe(1);
  expect(mid[0].lap).toBe(2);
  expect(mid[0].bestLap).toBe(60);
  expect(mid[0].lastLapColor).toBe("best");
  expect(mid[1].lastLapColor).toBe("personal");
  expect(mid[1].sectorColors).toEqual(["personal", "best", "best"]);
  expect(mid[1].tyre).toBeNull();
  expect(timing.rows(124, order)).toEqual(end);
});

test("native pit lane, out and stationary times change exactly at boundaries", () => {
  const timing = new RaceTiming(data);
  const before = timing.rows(99.999, order)[0];
  expect(before.pitStatus).toBeNull();
  expect(before.tyreAge).toBe(2);
  expect(before.gridPosition! - before.position).toBe(3);
  expect(timing.rows(100, order)[0].pitStatus).toBe("in");
  expect(timing.rows(117, order)[0].lastStop).toBeUndefined();
  const out = timing.rows(120, order)[0];
  expect(out.pitStatus).toBe("out");
  expect(out.tyre).toBe("H");
  expect(out.tyreAge).toBe(1);
  const stopped = timing.rows(165, order)[0];
  expect(stopped.pitStatus).toBe("stopped");
  expect(stopped.pitStops).toBe(1);
  expect(stopped.lastStop).toBe(2.4);
});

test("session records include drivers outside the visible classification", () => {
  const timing = new RaceTiming(data);
  const [row] = timing.rows(124, [order[0]]);
  expect(row.bestLapColor).toBe("normal");
  expect(row.sectorColors).toEqual(["personal", "best", "personal"]);
  expect(timing.rows(123, [order[0]])[0].bestLapColor).toBe("best");
});

test("late starters become visible at the exact recorded time", () => {
  const timing = new RaceTiming({ B: { ...data.B, movingStartDelay: 4.392148 } });
  expect(timing.hasStarted("B", 4.392147)).toBeFalse();
  expect(timing.hasStarted("B", 4.392148)).toBeTrue();
  expect(timing.hasStarted("A", 10)).toBeUndefined();
});

test("lapped gaps, provided intervals and missing values remain distinguishable", () => {
  const timing = new RaceTiming(data);
  const drivers = [...order, { ...car("C", 3, 6), interval: 2.3 }, car("D", 4, -1),
    car("E", 5, -3), car("F", 6, NaN)];
  const rows = timing.rows(30, drivers);
  expect(rows.map(r => r.gap)).toEqual([0, 4.3, 6, "+1 LAP", "+3 LAPS", null]);
  expect(rows.map(r => r.interval)).toEqual([null, 4.3, 2.3, null, null, null]);
  expect(rows[2].gridPosition).toBeNull();
  expect(rows[2].pitStops).toBeNull();
});

test("a partial first lap counts without inventing split times", () => {
  const timing = new RaceTiming({ A: { ...data.A, crossings: [[2, 4], [3, 23], [4, 42]] } });
  const row = timing.rows(25, order)[0];
  expect(row.lastLap).toBeNull();
  expect(row.completedLaps).toBe(1);
  expect(row.sectors).toEqual([null, null, 19]);
});

test("rejects malformed timing metadata before reading a single frame", () => {
  expect(() => parseTiming(null)).toThrow();
  for (const bad of [
    { crossings: [[2, 3], [1, 8]] }, { crossings: [[1, 3], [2, 2]] }, { crossings: [[3, Infinity]] },
    { stints: [{ startLap: 2, compound: "X" }] }, { gridPosition: 25 }, { movingStartDelay: -1 },
    { pitStops: [{ lap: 2, entryTime: 150, exitTime: 130 }] },
    { pitStops: [{ lap: 2, entryTime: 110, exitTime: 120, stationary: 20 }] },
  ]) expect(() => new RaceTiming({ A: { ...data.A, ...bad } })).toThrow();
});
