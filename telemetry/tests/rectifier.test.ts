import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  rectifyDirectory,
  rectifyFile,
  rectifyReplay,
  type GeoPoint,
  type PositionSample,
  type RaceReplay,
} from "../src/rectifier";

const CIRCUIT: GeoPoint[] = [
  { latitude: 45.615, longitude: 9.28 },
  { latitude: 45.63, longitude: 9.28 },
  { latitude: 45.63, longitude: 9.284 },
  { latitude: 45.615, longitude: 9.284 },
  { latitude: 45.615, longitude: 9.28 },
];

function movingSamples(count: number, stepSeconds = 1, mps = 45): PositionSample[] {
  const degPerM = 1 / 111_132;
  return Array.from({ length: count }, (_, i) => ({
    time: i * stepSeconds,
    latitude: Math.min(45.63, 45.615 + i * stepSeconds * mps * degPerM),
    longitude: 9.28,
    heading: 0,
    speedKPH: mps * 3.6,
    racePosition: 1,
    gapToLeader: 0,
    throttle: 0.9,
    brake: 0,
    drs: false,
    gear: 5,
    rpm: 11_000,
  }));
}

describe("Replay rectifier", () => {
  test("drops stuck/DNS car that never moved while keeping active racers", () => {
    const raw: RaceReplay = {
      version: 1,
      title: "Test GP",
      circuit: CIRCUIT,
      recordings: [
        { driver: { id: "VER", name: "Verstappen", number: 1, color: "#3671C6" }, samples: movingSamples(40) },
        {
          driver: { id: "DNS", name: "Stuck Car", number: 99, color: "#FF0000" },
          samples: Array.from({ length: 40 }, (_, i) => ({ time: i, latitude: 45.615, longitude: 9.28, heading: 0, speedKPH: 0 })),
        },
      ],
    };
    const { replay, report } = rectifyReplay(raw);
    expect(replay.recordings.map((r) => r.driver.id)).toEqual(["VER"]);
    expect(report.droppedDrivers).toEqual(["DNS"]);
  });

  test("removes isolated teleport spikes, Null Island dropouts, and off-track outliers", () => {
    const samples = movingSamples(30);
    samples[5] = { ...samples[5], latitude: 0, longitude: 0 };
    samples[10] = { ...samples[10], longitude: samples[10].longitude + 0.0045 };
    samples[20] = { ...samples[20], latitude: 46.2, longitude: 9.9 };
    const raw: RaceReplay = {
      version: 1,
      title: "Spikes GP",
      circuit: CIRCUIT,
      recordings: [{ driver: { id: "LEC", name: "Leclerc", number: 16, color: "#E80020" }, samples }],
    };
    const { replay, report } = rectifyReplay(raw);
    expect(report.invalidSamplesRemoved).toBe(1);
    expect(report.offTrackOutliersRemoved).toBe(1);
    expect(report.teleportSpikesRemoved).toBe(1);
    expect(report.unresolvedTeleports).toBe(0);
    expect(replay.recordings[0].samples.length).toBe(27);
  });

  test("repairs mid-motion GPS freeze bursts without touching field-wide red flags", () => {
    const a = movingSamples(40, 1, 40);
    const b = movingSamples(40, 1, 40);
    for (let k = 13; k <= 15; k++) {
      a[k] = { ...a[k], latitude: a[12].latitude, longitude: a[12].longitude, speedKPH: 144 };
    }
    const raw: RaceReplay = {
      version: 1,
      title: "Freeze GP",
      circuit: CIRCUIT,
      recordings: [
        { driver: { id: "NOR", name: "Norris", number: 4, color: "#FF8000" }, samples: a },
        { driver: { id: "PIA", name: "Piastri", number: 81, color: "#FF8000" }, samples: b },
      ],
    };
    const { report } = rectifyReplay(raw);
    expect(report.frozenSamplesRemoved).toBe(3);
    expect(report.unresolvedTeleports).toBe(0);
  });

  test("identifies and quarantines broken files while rectifying valid ones in a directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stint-rectify-ts-"));
    try {
      await writeFile(join(dir, "broken.json"), "{not-valid-json");
      await writeFile(join(dir, "empty.json"), "");
      const valid: RaceReplay = {
        version: 1,
        title: "Monza",
        circuit: CIRCUIT,
        recordings: [
          { driver: { id: "HAM", name: "Hamilton", number: 44, color: "invalid" }, samples: movingSamples(35) },
          {
            driver: { id: "OUT", name: "Dead", number: 77, color: "#111111" },
            samples: Array.from({ length: 35 }, (_, i) => ({ time: i, latitude: 45.615, longitude: 9.28, heading: 0 })),
          },
        ],
      };
      await writeFile(join(dir, "monza.json"), JSON.stringify(valid));
      const results = await rectifyDirectory(dir, { inPlace: true, quarantineBroken: true });
      expect(results.filter((r) => r.status === "broken").length).toBe(2);
      expect(existsSync(join(dir, "_broken", "broken.json"))).toBe(true);
      expect(existsSync(join(dir, "_broken", "empty.json"))).toBe(true);
      const monza = results.find((r) => r.path.endsWith("monza.json"))!;
      expect(monza.status).toBe("rectified");
      expect(monza.report?.droppedDrivers).toEqual(["OUT"]);

      const reaudit = await rectifyFile(join(dir, "monza.json"));
      expect(reaudit.status).toBe("clean");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("audits real Monza 2026 replay cleanly without dropping active starters", async () => {
    const monzaPath = join(import.meta.dir, "../../apple/races/2026-09-06-monza.json");
    if (!existsSync(monzaPath)) return;
    const res = await rectifyFile(monzaPath);
    expect(res.status).toBe("rectified");
    expect(res.report!.outputDrivers).toBe(22);
    expect(res.report!.fieldStopWindows).toBeGreaterThan(0);
    expect(res.report!.stationarySamplesCollapsed).toBeGreaterThan(10_000);
  });
});
