// Standalone macOS integration test. Only local archives and --check are used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { season } from "../../../packages/replay-core/catalog";

const root = resolve(import.meta.dir, "../../..");
mkdirSync(join(root, "build"), { recursive: true });
const scratch = mkdtempSync(join(root, "build/web-ingest-test-"));
const library = join(scratch, "library");
const output = join(scratch, "browser");
const packPath = "Replays/2026-monaco.stintpack";
const pack = join(library, packPath);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { flag: "wx" });

function run(script: string, args: string[], failure?: RegExp) {
  assert.ok(!args.includes("--download"));
  const result = spawnSync("/bin/bash", [resolve(import.meta.dir, script), ...args],
    { cwd: scratch, encoding: "utf8" });
  if (result.error) throw result.error;
  const log = result.stdout + result.stderr;
  if (failure) {
    assert.equal(result.status, 1, log);
    assert.match(log, failure);
  } else {
    assert.equal(result.status, 0, log);
  }
  return log;
}

function ingest(id: string, dir: string, args: string[], failure?: RegExp) {
  return run("ingest.sh", ["--circuit", id, "--stint-dir", dir, ...args], failure);
}

// Same one-driver source as OpenF1DownloadTests.swift. Its timing fixture
// reuses the single measured lap as both the race start and the alignment lap.
function archive(name: string, broken: boolean) {
  const source = join(scratch, name);
  const session = join(source, "11299");
  mkdirSync(session, { recursive: true });
  write(join(source, "sessions.json"), [{
    session_key: 11299, session_name: "Race", year: 2026, circuit_short_name: "Monte Carlo",
    date_start: "2026-06-07T13:00:00Z", date_end: "2026-06-07T15:00:00Z", is_cancelled: false,
  }]);
  write(join(session, "drivers.json"), [{
    driver_number: 16, full_name: "Charles Leclerc", name_acronym: "LEC", team_colour: "E80020", team_name: "Ferrari",
  }]);
  write(join(session, "laps.json"), [1, 2].map(lap_number => ({
    driver_number: 16, lap_number, date_start: "2026-06-07T13:04:37.816Z", lap_duration: 78.553, is_pit_out_lap: false,
  })));
  write(join(session, "position.json"), [{ driver_number: 16, date: "2026-06-07T13:00:00Z", position: 1 }]);
  write(join(session, "intervals.json"), []);
  write(join(session, "stints.json"), []);
  const locations = read(join(root, "apple/StintTests/Fixtures/openf1-monaco-lap.json"));
  write(join(session, "location-16.json"), broken ? locations.slice(0, 20) : locations);
  write(join(session, "car_data-16.json"), [{
    date: "2026-06-07T13:04:37.900Z", speed: 200, throttle: 100, brake: 0, drs: 8, n_gear: 6, rpm: 11500,
  }]);
  return source;
}

try {
  const source = archive("source", false);
  ingest("monaco", library, [], /Usage:/);
  ingest("invalid", library, ["--check"], /single 2026 circuit/);
  ingest("monaco", root, ["--check"], /private staging library/);
  run("ingest.sh", ["--check", "--circuit", "monaco", "--export", join(root, "build/web-library")], /new export folder/);
  ingest("monaco", library, ["--archive", source, "--export", join(library, "public")], /new export folder/);
  ingest("monza", library, ["--archive", source], /no race replay/);
  ingest("monaco", library, ["--archive", archive("truncated", true)], /no complete, usable/);
  assert.ok(!existsSync(pack));
  for (const { id } of season) {
    // The resource and hash preflight must succeed for every calibrated venue.
    ingest(id, library, ["--check"], /Race pack bundle not found/);
  }
  ingest("monaco", library, ["--archive", source, "--export", output]);
  const manifest = read(join(pack, "manifest.json"));
  assert.equal(manifest.locked, true);
  assert.equal(manifest.sessionKey, 11299);
  assert.equal(manifest.trajectoryVersion, 2);
  assert.deepEqual(manifest.audioChecksums, {});
  assert.equal(read(join(output, "index.json")).monaco, "historical");
  assert.ok(!existsSync(join(library, "OpenF1")));
  assert.ok(!existsSync(join(output, "monaco/raw_replay.json")));
  run("../replays/export.sh", ["--check", "--out", output]);
  ingest("monaco", library, ["--check"]);
  assert.match(ingest("monaco", library, ["--archive", join(scratch, "missing")]), /Using existing pack/);
  ingest("monaco", library, ["--check", "--export", output], /new export folder/);
  assert.deepEqual(read(join(pack, "manifest.json")), manifest);

  for (const [changed, error] of [["road", /trajectory version/], ["raw", /checksum mismatch/]] as const) {
    const bad = join(scratch, changed, packPath);
    mkdirSync(bad, { recursive: true });
    for (const file of readdirSync(pack, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const destination = join(bad, file.name);
      if (changed === "road" && file.name === "manifest.json") write(destination, { ...manifest, roadSHA256: "0".repeat(64) });
      else if (changed === "raw" && file.name === "raw_replay.json") write(destination, {});
      else copyFileSync(join(pack, file.name), destination);
    }
    ingest("monaco", join(scratch, changed), ["--check"], error);
  }
  console.log("Verified 23 surveys, offline Monaco ingestion, coverage, lock integrity, reuse and browser export.");
} finally {
  rmSync(scratch, { recursive: true });
}
