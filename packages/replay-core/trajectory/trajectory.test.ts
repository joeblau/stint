import { expect, test } from "bun:test";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { sampleRoad, toGeo, toLocal } from "../road";
import { rectify, inspectFile } from "./rectify";
import { ReplayMotion } from "./motion";
import { recoverSparseFixes, playbackPoints } from "./fixes";
import { solveBandedSPD, rtsSmoothArcLength } from "./spline";
import { solveLine, readRacingLine } from "./line";
import { TrackFrame, penetration } from "./spatial";
import { optimize, sideOrder } from "./optimize";
import { angle, type PositionSample, type RaceData } from "./types";

const track = buildCatalog().tracks.find((t) => t.id === "monza")!;
function point(x: number, y = 0) {
  return { latitude: 45 + y / 111320, longitude: 9 + x / (111320 * Math.cos(Math.PI / 4)) };
}
function sample(time: number, x = time * 20): PositionSample {
  return { ...point(x), heading: 90, time, speedKPH: 72 };
}
function race(...series: PositionSample[][]): RaceData {
  return {
    version: 1,
    title: "Fixture",
    circuit: [point(0), point(400), point(400, 300), point(0, 300)],
    recordings: series.map((samples, i) => ({
      driver: { id: "D" + i, number: i, name: "Name", team: "Team", color: "#123456" },
      samples,
    })),
  };
}
const fixes = (n: number) => Array.from({ length: n }, (_, i) => sample(i * 0.2));

test("repair invalid positions, malformed telemetry, duplicates and teleport bursts without mutating the source", () => {
  for (let n = 1; n <= 4; n++) {
    const samples = fixes(25);
    for (let i = 3; i < n + 3; i++) samples[i] = sample(i * 0.2, 300);
    samples.push(sample(4, 1500), {
      ...sample(0.2),
      throttle: 75,
      brake: 200,
      gear: 9,
      heading: -45,
      racePosition: 1,
    });
    const input = race(samples);
    const { replay, report } = rectify(input);
    expect(report.teleportSpikesRemoved).toBe(n);
    expect(report.offTrackOutliersRemoved).toBe(1);
    expect(report.duplicateTimestampsRemoved).toBe(1);
    expect(replay.recordings[0].samples[1]).toMatchObject({
      heading: 315,
      throttle: 0.75,
      brake: undefined,
      gear: undefined,
      gapToLeader: 0,
    });
    expect(samples.at(-1)?.heading).toBe(-45);
    expect(inspectFile(input).status).toBe("rectified");
  }
  expect(inspectFile(race(fixes(5))).status).toBe("clean");
  expect(inspectFile("not JSON").status).toBe("broken");
});

test("frozen GPS repairs respect field stops, heading hold, anchors and terminal retirement", () => {
  const stuck = fixes(10).map((v) => ({ ...v, ...point(0), heading: 0 }));
  const result = rectify(race([...stuck, sample(2)]));
  expect(result.report.frozenSamplesRemoved).toBe(9);
  const hold = [...stuck, sample(11)];
  const red = rectify(race(hold, hold));
  expect(red.report.fieldStopWindows).toBe(1);
  expect(red.report.frozenSamplesRemoved).toBe(0);
  expect(red.report.headingsStabilized).toBeGreaterThan(0);
  const active = Array.from({ length: 401 }, (_, i) => sample(i, i % 400));
  const dnf = active.map((v, i) => (i < 100 ? v : sample(i, 100)));
  const retired = rectify(race(active, active, dnf));
  expect(retired.report.drivers[2].retiredAtTime).toBe(98);
  expect(retired.replay.recordings[2].samples.some((v) => v.time === 130)).toBeTrue();
  const delayed = rectify(race([sample(4), sample(5), sample(6)]));
  const motion = new ReplayMotion(delayed.replay.recordings[0].samples);
  expect(motion.movingStartDelay).toBe(4);
  expect(motion.sample(0).motionRange).toBeNull();
});

test("quantized anchors recover using wheel speed and measured lateral offset", () => {
  const samples = Array.from({ length: 61 }, (_, i) => ({
    ...sample(i * 0.2),
    ...point(30 + Math.floor(i / 10) * 40, 3),
  }));
  const restored = recoverSparseFixes(samples, race(samples).circuit);
  expect(restored[25].longitude).toBeCloseTo(point(130).longitude, 8);
  expect(restored[25].latitude).toBeCloseTo(point(130, 3).latitude, 8);
  const p = fixes(12).map((_, i) => ({ x: i * 4, y: i === 4 ? 10 : 0 }));
  playbackPoints(p, fixes(12));
  expect(p[4]).toEqual({ x: 16, y: 0 });
});

test("RTS speed gating and singular band detection", () => {
  const t = [0, 0.2, 0.4, 0.6, 0.8],
    s = [0, 4, 10, 12, 16];
  expect(rtsSmoothArcLength(t, s, [100, 100, 100, 100, 100])).toBe(s);
  const smoothed = rtsSmoothArcLength(
    t,
    s,
    t.map(() => 20),
  );
  expect(Math.abs(smoothed[2] - 8)).toBeLessThan(0.1);
  expect(smoothed[4]).toBe(16);
  expect(solveBandedSPD(new Float64Array(12), new Float64Array(2), new Float64Array(2))).toBeFalse();
});

test("archive round trip preserves cold poses, analytical yaw and monotonic wheel travel", () => {
  const samples = fixes(100).map((v, i) => ({ ...v, ...point(i * 4, Math.sin(i * 0.2) * 2) }));
  for (const optimizedTrajectory of [false, true]) {
    const motion = new ReplayMotion(samples, { optimizedTrajectory });
    const archive = motion.archive(),
      restored = new ReplayMotion(samples, {}, archive);
    let last = 0;
    for (let i = 0; i < 1200; i++) {
      const t = i / 61,
        pose = motion.sample(t);
      expect(pose.odometer).toBeGreaterThanOrEqual(last);
      expect(restored.sample(t)).toEqual(pose);
      last = pose.odometer;
    }
    const yaw = (angle(motion.sample(1.001).heading - motion.sample(0.999).heading) * Math.PI) / 180 / 0.002;
    expect(motion.sample(1).yawRate).toBeCloseTo(yaw, 5);
    const corrupt = () => new ReplayMotion(samples, {}, archive);
    new DataView(archive.runs[0].controls.buffer).setFloat64(0, Infinity, true);
    expect(corrupt).toThrow("Invalid control");
    archive.runs[0].controls = archive.runs[0].controls.subarray(0, 50);
    expect(corrupt).toThrow("length");
    new DataView(archive.distances.buffer).setFloat64(16, 0, true);
    expect(corrupt).toThrow("Non-monotonic");
  }
  const jump = new ReplayMotion([sample(0), sample(0.5, 200)]);
  expect(jump.sample(0.49).longitude).toBeCloseTo(point(0).longitude, 10);
  expect(jump.sample(0.5).longitude).toBeCloseTo(point(200).longitude, 10);
});

test("full Monza map splines match native poses in both directions at all reference times", async () => {
  const data: RaceData = await Bun.file(import.meta.dir + "/../../../apple/races/2026-09-06-monza.json").json();
  const reference: import("../history/tests/reference").Reference = await Bun.file(
    import.meta.dir + "/../../../tools/web-export/replays/fixtures/monza/reference.json",
  ).json();
  for (const rec of data.recordings) {
    const motion = new ReplayMotion(rec.samples, { optimizedTrajectory: true });
    for (const frame of [...reference.frames, ...reference.frames.toReversed()]) {
      const p = motion.sample(frame.timeUs / 1e6),
        [x, z] = toLocal(track, p.longitude, p.latitude);
      const expected = frame.cars.find((c) => c.id === rec.driver.id)!;
      expect(Math.hypot(x - expected.mapX, z - expected.mapZ)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(angle(p.heading - (expected.mapYaw * 180) / Math.PI))).toBeLessThanOrEqual(1);
    }
  }
}, 90000);

test("binary racing line, box-constrained periodic QP and all-road retirement clearance", async () => {
  const bytes = await Bun.file(
    import.meta.dir + "/../../../unreal/StintUE5/Content/FilmRoads/MonzaLine.bin",
  ).bytes();
  const line = readRacingLine(bytes, track.points.length);
  expect(line[1].offset).toBeCloseTo(track.points[1].line, 3);
  expect(() => readRacingLine(bytes.subarray(1), track.points.length)).toThrow();
  const qp = solveLine([0.01, 0.01, 0.01, 0.01], [-1, -1, -1, -1], [1, 1, 1, 1], 4);
  expect(Array.from(qp)).toEqual([1, 1, 1, 1]);
  const frame = new TrackFrame(track);
  for (const s of [0, 1000, 4000]) {
    const parked = frame.parking(s, false, []);
    expect(frame.road.project(parked, true).every((v) => Math.sqrt(v.d2) - v.width > 13.5)).toBeTrue();
    expect(frame.pit.project(parked, true).every((v) => Math.sqrt(v.d2) - v.width > 8.5)).toBeTrue();
  }
});

test("oriented SAT detects 20cm intrusion, rejects touching edges, and breaks the weakest ordering cycle", () => {
  const a = { x: 0, z: 0, heading: 0 };
  expect(penetration(a, { ...a, z: 5.4 })?.along).toBeCloseTo(0.2);
  expect(penetration(a, { ...a, x: 2 })).toBeNull();
  expect(penetration(a, { ...a, x: 3, heading: 90 })).not.toBeNull();
  const edges = [
    [0, 1, 3],
    [1, 2, 2],
    [2, 0, 1],
  ].map(([left, right, confidence]) => ({ left, right, confidence, separation: 0, weight: 1 }));
  expect(sideOrder([2, 0, 1], edges)).toEqual([0, 1, 2]);
});

test("staggered grid optimization is deterministic, idempotent and keeps cars apart at 60 Hz", () => {
  const same = fixes(51).map((v) => {
    const q = sampleRoad(track, Math.max(0, v.time - 1) * 30);
    const [longitude, latitude] = toGeo(track, q.x, q.z);
    return { ...v, latitude, longitude, heading: q.heading, speedKPH: v.time <= 1 ? 0 : 108 };
  });
  const input = race(same, same, same);
  const result = optimize(input, track);
  expect(optimize(input, track)).toEqual(result);
  expect(optimize(result, track)).toBe(result);
  const curves = result.recordings.map((v) => new ReplayMotion(v.samples, { optimizedTrajectory: true }));
  for (let k = 0; k <= 600; k++) {
    const poses = curves.map((m) => {
      const q = m.sample(k / 60),
        [x, z] = toLocal(track, q.longitude, q.latitude);
      return { x, z, heading: q.heading };
    });
    for (let i = 1; i < poses.length; i++)
      for (let j = 0; j < i; j++) expect(penetration(poses[i], poses[j]), "Overlap at " + k / 60).toBeNull();
  }
});

test("a jam late in a recording cannot move a clean approach hundreds of metres backwards", () => {
  // A corrupt feed coalesces ten drivers into one coordinate after second 24.
  // The solver must leave their earlier 8 m gaps intact, even if all six
  // refinement rounds exhaust their iteration budget on the later pile-up.
  const series = Array.from({ length: 10 }, (_, i) =>
    Array.from({ length: 151 }, (_, k) => {
      const time = k * 0.2;
      const spacing = 8 * Math.min(1, Math.max(0, (24 - time) / 10));
      const q = sampleRoad(track, 4200 + time * 30 - i * spacing);
      const [longitude, latitude] = toGeo(track, q.x, q.z);
      return { latitude, longitude, heading: q.heading, time };
    }),
  );
  const result = optimize(race(...series), track);
  const frame = new TrackFrame(track);
  result.recordings.forEach((r, i) => {
    const pose = new ReplayMotion(r.samples, { optimizedTrajectory: true }).sample(10);
    const [x, z] = toLocal(track, pose.longitude, pose.latitude);
    const station = frame.road.project({ x, z, heading: pose.heading }, true)[0];
    expect(Math.abs(frame.delta(station.s, 4500 - i * 8))).toBeLessThan(0.25);
  });
});
