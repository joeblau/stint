import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POSE_BYTES, type ReplayManifest } from "../../../packages/replay-core/history/wire";
import { buildCatalog } from "../catalog";
import { createDemo } from "../../../packages/replay-core/demo";
import { sampleRoad } from "../../../packages/replay-core/road";
import { auditMotion, swept } from "./ccd";
import { gate, run } from "./ccd-audit";
import { errors, limits } from "../../../packages/replay-core/history/tests/reference";

const track = buildCatalog().tracks.find((t) => t.id === "monza")!;
test("diagnostics identify 20 cm intrusion, 1.10 m kerb incursion and introduced collisions", async () => {
  const lines: string[] = [],
    replay = createDemo(track);
  replay.duration = 0.25;
  const sample = replay.sample.bind(replay);
  replay.sample = (t) => {
    const frame = sample(t)!;
    frame.cars = frame.cars.slice(0, 3).map((car, i) => {
      const s = i === 2 ? 2100 : 50 + 5.4 * i;
      const p = sampleRoad(track, s, i === 2 ? sampleRoad(track, s).halfWidth + 0.14 : 0);
      return {
        ...car,
        x: p.x,
        y: p.y,
        z: p.z,
        mapX: p.x,
        mapZ: p.z,
        s,
        mapHeading: p.heading,
        heading: p.heading,
      };
    });
    return frame;
  };
  const result = await auditMotion(track, replay, 0.25, (line) => lines.push(line));
  expect(result.instantOverlaps).toBeGreaterThan(0);
  expect(result.miamiMotionKerbExcursions).toBeGreaterThan(0);
  expect(lines.some((s) => s.startsWith("[OVERLAP]") && s.includes("along="))).toBeTrue();
  expect(lines.some((s) => s.startsWith("[OFF-TRACK]") && s.includes("bend="))).toBeTrue();
  expect(gate(result, [0, 0, 0, 0])).not.toBeEmpty();
  expect(
    gate({ ...result, miamiMotionCCDOverlaps: result.replayMotionCCDOverlaps + 1 }, [100, 100, 100, 100]),
  ).toContain("Venue adds collisions");
});

test("swept prefilter catches a crossing between separated endpoints", () => {
  const a = { x: -9, z: 0, heading: 90 },
    b = { x: 9, z: 0, heading: 270 };
  expect(swept(a, b, b, a)).toBeTrue();
  expect(swept(a, b, a, b)).toBeFalse();
});

test("15 cm map regression exceeds parity bounds", () => {
  const car = createDemo(track).sample(10)!.cars[0];
  const err = errors(car, {
    id: car.driver.id,
    mapX: car.mapX + 0.15,
    mapZ: car.mapZ,
    mapYaw: (car.mapHeading * Math.PI) / 180,
    venueX: car.x,
    venueY: car.y,
    venueZ: car.z,
    venueYaw: (car.heading * Math.PI) / 180,
    flags: 1,
  });
  expect(err.mapMeters).toBeGreaterThan(limits.mapMeters);
});

test("audit argument validation rejects unsupported steps and unknown flags", async () => {
  expect(await run(["--audit", "--step", "0"])).toBe(2);
  expect(await run(["--audit", "--strict-zero"])).toBe(2);
  expect(await run(["--motion-audit", "--reoptimize", join(import.meta.dir, "fixtures")])).toBe(2);
  await expect(run(["--invalid"])).rejects.toThrow();
});

test("strict mode fails a historical overlap tolerated by native bounds, including year-prefixed packs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stint-strict-"));
  try {
    const root = join(dir, "exports"),
      race = join(root, "2025-monza");
    await cp(join(import.meta.dir, "fixtures", "monza"), race, { recursive: true });
    await Bun.write(join(root, "index.json"), JSON.stringify({ "2025-monza": "preview" }));
    const manifest = join(race, "manifest.json");
    const data: ReplayManifest = await Bun.file(manifest).json();
    const chunk = data.chunks[0],
      path = join(race, chunk.path);
    const bytes = await Bun.file(path).bytes();
    const first = (data.padding ?? 1) * data.drivers.length * POSE_BYTES;
    // Overlay the two starting boxes in a private copy. Re-sign the checksums
    // so that verification reaches the motion gate.
    bytes.copyWithin(first + POSE_BYTES, first, first + POSE_BYTES);
    await Bun.write(path, bytes);
    chunk.sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    data.year = 2025;
    data.revision = "";
    data.revision = new Bun.CryptoHasher("sha256").update(JSON.stringify(data)).digest("hex");
    await Bun.write(manifest, JSON.stringify(data));
    const report = join(dir, "results.json");
    const args = ["--motion-audit", "--circuit", "monza", "--report", report, root];
    expect(await run([...args, "--strict-zero"])).toBe(1);
    const [row] = await Bun.file(report).json();
    expect(row.path).toBe(race);
    expect(row.error).toContain("instantOverlaps");
    expect(row.venue3DAudit.instantOverlaps).toBeGreaterThan(0);
    expect(gate(row.venue3DAudit, [31, 95, 89, 22])).toBeEmpty();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);

test("fresh fits ease into the same passing lane on forward and reverse seeks", async () => {
  const { session } = await import("../../../workers/lib/offline/portable");
  const { ReplayMotion } = await import("../../../packages/replay-core/trajectory/motion");
  const { RaceTiming } = await import("../../../packages/replay-core/timing");
  const { toGeo } = await import("../../../packages/replay-core/road");
  const demo = createDemo(track);
  const recordings = demo
    .sample(0)!
    .cars.slice(0, 2)
    .map(({ driver }, i) => ({
      driver,
      samples: Array.from({ length: 41 }, (_, k) => {
        const time = k / 5;
        const p = sampleRoad(track, 50 + time * 30 + (time - 4) * (i ? 4 : -4));
        const [longitude, latitude] = toGeo(track, p.x, p.z);
        return { time, longitude, latitude, heading: p.heading };
      }),
    }));
  const data = { version: 1, title: "Passing", circuit: [], recordings, trajectoryVersion: 2 };
  const motions = recordings.map(({ samples }) => new ReplayMotion(samples, { optimizedTrajectory: true }));
  const raw = session(data, track, new RaceTiming({}), motions, 8).replay;
  const fitted = session(data, track, new RaceTiming({}), motions, 8, true).replay;
  const legacy = raw.sample(4)!.cars;
  expect(Math.hypot(legacy[0].x - legacy[1].x, legacy[0].z - legacy[1].z)).toBeLessThan(0.1);
  const pass = fitted.sample(4)!;
  const shift = (time: number) => {
    const a = raw.sample(time)!.cars[0],
      b = fitted.sample(time)!.cars[0];
    const yaw = (a.heading * Math.PI) / 180;
    return (b.x - a.x) * Math.cos(yaw) + (b.z - a.z) * Math.sin(yaw);
  };
  const side = Math.sign(shift(4));
  let prev = shift(0);
  expect(prev).toBe(0);
  for (let k = 1; k <= 960; k++) {
    const d = shift(k / 120);
    expect(d * side).toBeGreaterThanOrEqual(0);
    expect(Math.abs(d)).toBeLessThanOrEqual(2.401);
    expect(Math.abs(d - prev)).toBeLessThanOrEqual(3.21 / 120);
    prev = d;
  }
  expect(prev).toBe(0);
  expect(fitted.sample(4)).toEqual(pass);
  expect(raw.sample(4)!.cars).toEqual(legacy);
  expect(await auditMotion(track, fitted)).toMatchObject({
    instantOverlaps: 0,
    replayMotionCCDOverlaps: 0,
    miamiMotionCCDOverlaps: 0,
  });
  demo.dispose();
});
