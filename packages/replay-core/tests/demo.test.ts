import { expect, test } from "bun:test";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { circuits, grid } from "../catalog";
import { createDemo } from "../demo";
import { sampleRoad, steeringAngles, toGeo, toLocal } from "../road";

const { tracks } = buildCatalog();

test("all 40 demos preserve the native grid, gaps, lap times and timing seam", () => {
  expect(tracks).toHaveLength(40);
  for (const track of tracks) {
    const circuit = circuits.find(c => c.id === track.id)!;
    const replay = createDemo(track);
    expect(replay.duration).toBe(3 * circuit.lapTime);
    expect(replay.drivers).toHaveLength(22);
    const start = replay.sample(0)!;
    const end = replay.sample(replay.duration)!;
    const lap = replay.sample(circuit.lapTime)!;
    expect(lap.lap).toBe(2);
    expect(lap.cars[0].lastLap).toBeCloseTo(circuit.lapTime, 6);
    expect(lap.cars[1].lastLap).toBeNull();
    expect(end.lap).toBe(3);
    expect(end.cars[0].completedLaps).toBe(3);
    expect(start.cars[0].s).toBeCloseTo(track.timingS, 5);
    for (const [i, car] of start.cars.entries()) {
      expect(car.driver).toEqual(grid[i]);
      expect(car.position).toBe(i + 1);
      expect(car.gap).toBeCloseTo(i * circuit.lapTime * 0.026, 8);
      expect(car.tyre).toBe(["M", "S", "H"][i % 3]);
      expect(car.distance).toBe(0);
      expect(lap.cars[i].x).toBeCloseTo(car.x, 6);
      expect(lap.cars[i].z).toBeCloseTo(car.z, 6);
      expect(end.cars[i].distance).toBeCloseTo(3 * lap.cars[i].distance, 5);
    }
    const after = replay.sample(circuit.lapTime + 0.026 * circuit.lapTime + 1e-6)!;
    expect(after.cars[1].lastLap).toBeCloseTo(circuit.lapTime, 6);
    expect(after.cars[1].tyreAge).toBe(2);
    replay.dispose();
  }
}, 30_000);

test("Monza reproduces motion, wheel and telemetry state on cold seeks", async () => {
  const track = tracks.find(t => t.id === "monza")!;
  const replay = createDemo(track);
  await replay.ensure(0);
  const times = [0, 4, 8.3, 11.801, 12.006, 29.9, 30, 30.1, 60, 84.999, 85, 85.001, 90, 255];
  const frames = times.map(t => replay.sample(t));
  for (let i = times.length - 1; i >= 0; i--) expect(replay.sample(times[i])).toEqual(frames[i]);
  expect(replay.sample(-1)).toEqual(frames[0]);
  expect(replay.sample(300)).toEqual(frames[frames.length - 1]);
  const leader = frames[0]!.cars[0];
  const follower = replay.sample(0.026 * 85)!.cars[1];
  expect(follower.x).toBeCloseTo(leader.x, 6);
  expect(follower.z).toBeCloseTo(leader.z, 6);
  const all = frames.flatMap(frame => frame!.cars);
  expect(all.some(c => c.brake! > 0.9)).toBeTrue();
  expect(all.some(c => c.throttle === 1)).toBeTrue();
  expect(all.some(c => c.drs)).toBeTrue();
  expect(all.every(c => c.drs === (c.throttle! > 0.98 && c.speedKPH! > 260))).toBeTrue();
  expect(all.every(c => c.rpm! >= 4000 && c.rpm! <= 15000 && c.gear! >= 1 && c.gear! <= 8)).toBeTrue();
  expect(all.every(c => Object.values(c.provenance).every(v => v === "simulated"))).toBeTrue();
});

test("all demo poses stay continuous over hairpins and the timing line", () => {
  for (const track of tracks) {
    const replay = createDemo(track);
    let maxSlip = 0, maxTurn = 0, maxSpeed = 0, minSpeed = Infinity;
    let speedError = 0;
    // Offsets span 54.6% of a lap. Following every driver for one gap
    // at the start and halfway mark covers the full curve at 60 Hz.
    const lap = replay.duration / 3;
    for (const start of [0, lap / 2]) {
      let previous = replay.sample(start)!.cars;
      for (let i = 1; i <= Math.ceil(lap * 0.026 * 60); i++) {
        const cars = replay.sample(start + i / 60)!.cars;
        for (const [j, car] of cars.entries()) {
          const before = previous[j];
          const bearing = Math.atan2(car.x - before.x, before.z - car.z) * 180 / Math.PI;
          maxSlip = Math.max(maxSlip, Math.abs((bearing - car.heading + 540) % 360 - 180));
          maxTurn = Math.max(maxTurn, Math.abs((car.heading - before.heading + 540) % 360 - 180));
          maxSpeed = Math.max(maxSpeed, car.speedKPH!);
          minSpeed = Math.min(minSpeed, car.speedKPH!);
          const displacement = Math.hypot(car.x - before.x, car.y - before.y, car.z - before.z);
          const speed = displacement * 60 * 3.6;
          speedError = Math.max(speedError, Math.abs(speed - (car.speedKPH! + before.speedKPH!) / 2));
          if (!(car.distance > before.distance && Number.isFinite(car.steering + car.pitch + car.roll + car.y))) {
            throw new Error("Invalid demo pose at " + track.id + " tick " + i);
          }
        }
        previous = cars;
      }
    }
    expect(speedError).toBeLessThan(1.5);
    expect(maxSlip).toBeLessThan(2.5);
    expect(maxTurn).toBeLessThan(5);
    expect(maxSpeed).toBeLessThan(380);
    expect(minSpeed).toBeGreaterThan(20);
  }
}, 60_000);

test("survey samples round-trip local coordinates and interpolate across the seam", () => {
  for (const track of tracks) {
    const first = sampleRoad(track, 0);
    expect(sampleRoad(track, track.length)).toEqual(first);
    expect(sampleRoad(track, -track.length)).toEqual(first);
    const last = sampleRoad(track, -0.01);
    expect(Math.hypot(last.x - first.x, last.z - first.z)).toBeLessThan(0.03);
    const right = sampleRoad(track, track.length / 2, 2);
    const mid = sampleRoad(track, track.length / 2);
    expect(Math.hypot(right.x - mid.x, right.z - mid.z)).toBeCloseTo(2, 6);
    const [lon, lat] = toGeo(track, right.x, right.z);
    const [x, z] = toLocal(track, lon, lat);
    expect(x).toBeCloseTo(right.x, 6);
    expect(z).toBeCloseTo(right.z, 6);
    for (const point of track.points.filter((_, i) => i % 37 === 0)) {
      const bank = sampleRoad(track, point.s, point.halfWidth);
      expect(bank.y).toBeCloseTo(point.rightY ?? point.y, 5);
      const line = sampleRoad(track, point.s, "line");
      expect(Math.abs(line.lateral)).toBeLessThanOrEqual(Math.max(0, line.halfWidth - 1.30));
    }
  }
});

test("Ackermann steering agrees with the native 20 m radius example", () => {
  const right = steeringAngles(1 / 20);
  expect(right.frontLeft).toBeCloseTo(-Math.atan(2.85 / (20 + 0.93)), 6);
  expect(right.frontRight).toBeCloseTo(-Math.atan(2.85 / (20 - 0.93)), 6);
  const left = steeringAngles(-1 / 20);
  expect(right.frontLeft).toBeCloseTo(-left.frontRight, 6);
  expect(right.frontRight).toBeLessThan(right.frontLeft);
  expect(steeringAngles(0)).toEqual({ steering: 0, frontLeft: 0, frontRight: 0 });
  expect(Math.abs(steeringAngles(1000).frontRight)).toBeLessThanOrEqual(35 * Math.PI / 180);
});
