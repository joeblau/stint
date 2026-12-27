import { expect, test } from "bun:test";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { MiamiRoad } from "../../scene/venue/road";
import { planClearance } from "../../../workers/lib/offline/clearance";
import { displace, settle } from "../../../workers/lib/offline/settle";
import { sampleRoad, toGeo } from "../road";
import { createDemo } from "../demo";
import type { RaceFrame } from "../types";
import { penetration } from "./spatial";

const track = buildCatalog().tracks.find((t) => t.id === "monza")!;
const road = new MiamiRoad(track);
const demo = createDemo(track);
const templates = demo.sample(5)!.cars.slice(0, 2);
demo.dispose();

function car(i: number, s: number, d: number) {
  const { x, y, z, heading } = sampleRoad(track, s, d);
  const [lon, lat] = toGeo(track, x, z);
  return {
    ...templates[i],
    x,
    y,
    z,
    lat,
    lon,
    s,
    mapX: x,
    mapZ: z,
    heading,
    mapHeading: heading,
    speedKPH: null,
    onCircuit: true,
    visible: true,
  };
}

test("a stationary shoulder fix stays fixed while the moving car clears its projected chassis", () => {
  const station = 4650; // Straight, clear of the pit apron.
  const shoulder = car(0, station, sampleRoad(track, station).halfWidth + 2);
  const frame = (time: number): RaceFrame => {
    const s = station + 30 * (time - 4);
    return { time, lap: 1, cars: [{ ...shoulder }, car(1, s, sampleRoad(track, s).halfWidth - 0.15)] };
  };
  const raw = road.place(frame(4).cars);
  expect(raw.every((p) => p.onCircuit && !p.inPit)).toBeTrue();
  expect(penetration(raw[0], raw[1])).not.toBeNull();
  const apply = planClearance(track, road, frame, 8);
  let peak = 0,
    step = 0,
    previous = 0,
    overlaps = 0;
  const check = (t: number) => {
    const { cars } = frame(t);
    const { mapX, mapZ } = cars[1];
    apply(cars, t);
    const poses = road.place(cars);
    if (penetration(poses[0], poses[1])) overlaps++;
    expect(cars[0]).toEqual(shoulder);
    return Math.hypot(cars[1].mapX - mapX, cars[1].mapZ - mapZ);
  };
  const midpoint = check(4);
  for (let k = 0; k <= 960; k++) {
    const d = check(k / 120);
    step = Math.max(step, Math.abs(d - previous));
    peak = Math.max(peak, d);
    previous = d;
  }
  expect(peak).toBeGreaterThan(2.4);
  expect(peak).toBeLessThanOrEqual(3.201);
  expect(step).toBeLessThan(3.21 / 120);
  expect(overlaps).toBe(0);
  expect(check(4)).toBeCloseTo(midpoint, 8);
});

test("the queue solver resolves a rear-end intrusion without flipping lanes or breaking the brake ramp", () => {
  const frame = (time: number): RaceFrame => {
    const s = 120 + 20 * time;
    const gap = 5.2 + Math.min(4, (time - 4) ** 2);
    return { time, lap: 1, cars: [car(0, s, 0), car(1, s + gap, 0)] };
  };
  const run = () => {
    const shifts = new Map<number, Float64Array>();
    for (let k = 180; k <= 300; k++) shifts.set(k, new Float64Array(2));
    const forward = settle(track, road, frame, 8, shifts, 2, 60, 2.4);
    return { shifts, forward };
  };
  const { shifts, forward } = run();
  expect(run().forward).toEqual(forward);
  expect(forward.get(240)![0]).toBeLessThan(0);
  expect(forward.get(240)![1]).toBeGreaterThan(0);
  let peak = 0,
    step = 0,
    overlaps = 0,
    sideways = 0;
  for (let k = 0; k <= 480; k++) {
    const { cars } = frame(k / 60);
    cars.forEach((c, i) => {
      const d = shifts.get(k)?.[i] ?? 0,
        u = forward.get(k)?.[i] ?? 0;
      peak = Math.max(peak, Math.abs(u));
      step = Math.max(step, Math.abs(u - (forward.get(k - 1)?.[i] ?? 0)));
      sideways = Math.max(sideways, Math.abs(d));
      displace(c, track, road, d, u);
    });
    const poses = road.place(cars);
    if (penetration(poses[0], poses[1])) overlaps++;
  }
  expect(sideways).toBe(0);
  expect(overlaps).toBe(0);
  expect(peak).toBeLessThanOrEqual(6.65);
  expect(step).toBeLessThanOrEqual(5.501 / 60);
});
