#!/usr/bin/env bun
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { buildCatalog } from "../catalog";
import { createDemo } from "../../../packages/replay-core/demo";
import { replayIdentity } from "../../../packages/replay-core/history/wire";
import { readRacingLine } from "../../../packages/replay-core/trajectory/line";
import type { Replay, Track } from "../../../packages/replay-core/types";
import { auditMotion, type Venue3DAudit } from "./ccd";
import { fromChunks, fromRaw } from "./ccd-input";
import bounds from "./ccd-baselines.json";
import { audit } from "./audit";

const root = resolve(import.meta.dir, "../../..");
const fixture = join(root, "apple/races/2026-09-06-monza.json");
const usage = `bun run trajectory:audit (--audit|--motion-audit) [replay.json | exported-directory]
  With no input, run the full 23-survey demo suite and bundled Monza fixture.
  --circuit id        Filter targets, required for standalone JSON
  --strict-zero       Reject every overlap and kerb excursion. Requires --motion-audit.
  --reoptimize        Refit the entire supplied JSON or .stintpack in memory
  --diagnostics       Show first 20 overlaps and 12 kerb violations per replay
  --step seconds      Sampling interval, default .25. Motion audit adds 60 Hz CCD.
  --content directory Validate surveys against UE Content
  --assets directory  Fallback survey directory
  --report path       Write sorted-key JSON plus a Markdown summary`;
interface Result {
  path: string;
  circuitID: string;
  mode: string;
  skippedUpToDate: false;
  durationSeconds: number;
  roadSHA256?: string;
  lineSHA256?: string;
  usedCanonicalLine: boolean;
  venue3DOverlaps: number;
  venue3DAudit: Venue3DAudit;
  error?: string;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sorted(v)]),
    );
  return value;
}

async function verify(track: Track, content: string, assets?: string) {
  const stem = track.id[0].toUpperCase() + track.id.slice(1);
  const dir = track.id === "spafrancorchamps" ? "SpaSurvey" : "FilmRoads";
  for (const [name, expected] of [
    ["Road", track.roadSHA256],
    ["Line", track.lineSHA256],
  ] as const) {
    const file = stem + name + ".bin";
    let target = Bun.file(join(content, dir, file));
    if (!(await target.exists()) && assets) target = Bun.file(join(assets, file));
    const bytes = await target.bytes();
    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected)
      throw new Error("Survey mismatch for " + file);
    if (name === "Line") readRacingLine(bytes, track.points.length);
  }
}

export function gate(report: Venue3DAudit, baseline: number[], strictZero = false) {
  const errors = [];
  if (report.miamiMotionCCDOverlaps > report.replayMotionCCDOverlaps) errors.push("Venue adds collisions");
  const metrics = [
    "instantOverlaps",
    "replayMotionCCDOverlaps",
    "miamiMotionCCDOverlaps",
    "miamiMotionKerbExcursions",
  ] as const;
  metrics.forEach((field, i) => {
    const limit = strictZero ? 0 : baseline[i];
    if (report[field] > limit) errors.push(`${field} ${report[field]} exceeds ${limit}`);
  });
  return errors;
}
export async function run(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "motion-audit": { type: "boolean" },
      "strict-zero": { type: "boolean" },
      reoptimize: { type: "boolean" },
      audit: { type: "boolean" },
      help: { type: "boolean" },
      diagnostics: { type: "boolean" },
      step: { type: "string" },
      report: { type: "string" },
      content: { type: "string" },
      assets: { type: "string" },
      circuit: { type: "string" },
    },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (values["strict-zero"] && !values["motion-audit"]) {
    console.error("--strict-zero requires --motion-audit");
    return 2;
  }
  if (!values.audit && !values["motion-audit"]) {
    console.error(usage);
    return 1;
  }
  const step = Number(values.step ?? 0.25);
  if (!Number.isFinite(step) || step <= 0 || positionals.length > 1) return 2;
  const motion = !!values["motion-audit"],
    target = positionals[0];
  const directory = target && (await stat(target)).isDirectory();
  const raw =
    directory && target.endsWith(".stintpack")
      ? join(target, "replay.json")
      : !directory
        ? target
        : undefined;
  const chunks = directory && !raw ? target : undefined;
  if (values.reoptimize && !raw) {
    console.error("--reoptimize requires a JSON replay or .stintpack");
    return 2;
  }
  if (raw && !values.circuit) {
    console.error("Specify --circuit for replay JSON");
    return 2;
  }
  if (chunks) await audit(chunks);
  const index = chunks ? await Bun.file(join(chunks, "index.json")).json() : null;
  const tracks = buildCatalog().tracks.filter((t) => t.lineSHA256);
  const keys = index ? Object.keys(index).sort() : tracks.map((t) => t.id);
  const targets = keys
    .map((key) => ({ key, ...replayIdentity(key) }))
    .filter(({ id }) => !values.circuit || id === values.circuit);
  if (!targets.length) throw new Error("No matching surveyed circuits");
  const results: Result[] = [];
  const seasons = new Map<number, Result[]>();
  async function check(track: Track, replay: Replay, path: string, baseline: number[]) {
    try {
      const report = await auditMotion(
        track,
        replay,
        step,
        values.diagnostics ? console.error : undefined,
        motion,
      );
      const errors = gate(report, baseline, values["strict-zero"]);
      results.push({
        path,
        circuitID: track.id,
        mode: motion ? "motion-audit" : "audit",
        skippedUpToDate: false,
        durationSeconds: replay.duration,
        roadSHA256: track.roadSHA256,
        lineSHA256: track.lineSHA256,
        usedCanonicalLine: !!track.lineSHA256,
        venue3DOverlaps: report.instantOverlaps,
        venue3DAudit: report,
        ...(errors.length ? { error: errors.join(", ") } : {}),
      });
    } finally {
      replay.dispose();
    }
  }
  for (const { id, key, year } of targets) {
    const track = tracks.find((t) => t.id === id);
    if (!track) throw new Error("Missing survey for " + key);
    await verify(track, values.content ?? join(root, "unreal/StintUE5/Content"), values.assets);
    const baseline = bounds[track.id as keyof typeof bounds];
    if (!baseline) throw new Error("Missing baseline for " + track.id);
    if (chunks) await check(track, await fromChunks(track, chunks, year), join(chunks, key), baseline);
    else if (raw)
      await check(
        track,
        await fromRaw(track, raw, values.reoptimize ? Infinity : undefined),
        values.reoptimize ? "refined/" + raw : raw,
        values.reoptimize
          ? [0, 0, 0, 0]
          : resolve(raw) === fixture
            ? bounds.fixture
            : target.endsWith(".stintpack")
              ? baseline
              : [0, 0, 0, 0],
      );
    else {
      await check(track, createDemo(track), "demo/" + track.id, [0, 0, 0, 0]);
    }
    const season = seasons.get(year) ?? [];
    season.push(results.at(-1)!);
    seasons.set(year, season);
    if (!target && track.id === "monza") {
      await check(track, await fromRaw(track, fixture), "apple/races/2026-09-06-monza.json", bounds.fixture);
      // The original v2 fixture must remain byte-compatible with native.
      // Explicit re-optimization gets a separate, stricter acceptance row.
      if (motion)
        await check(track, await fromRaw(track, fixture, 90), "refined/monza-opening-90s", [0, 0, 0, 0]);
    }
  }
  const rows = [
    values["strict-zero"] ? "Strict zero overlap and kerb gate." : "Native regression bounds.",
    "",
    "| Replay | Instant | Map CCD | Venue CCD | Kerb | On line | Mean error (m) | Result |",
    "|:--|--:|--:|--:|--:|--:|--:|:--|",
  ];
  for (const { path, venue3DAudit: r, error } of results) {
    rows.push(
      `| ${path} | ${r.instantOverlaps} | ${r.replayMotionCCDOverlaps} | ${r.miamiMotionCCDOverlaps} | ${r.miamiMotionKerbExcursions} | ${(r.miamiMotionOnLineFraction * 100).toFixed(3)}% | ${r.miamiMotionMeanLineErrorMeters.toFixed(5)} | ${error ?? "pass"} |`,
    );
  }
  let failed = results.some((r) => r.error);
  for (const [year, season] of seasons) {
    if (season.length !== 23) continue;
    const median = (key: keyof Venue3DAudit) =>
      season.map((r) => r.venue3DAudit[key]).sort((a, b) => a - b)[11];
    const line = median("miamiMotionOnLineFraction"),
      error = median("miamiMotionMeanLineErrorMeters");
    failed ||= line < 0.98 || error > 0.05;
    rows.push(
      "",
      `${year} season median on line ${(line * 100).toFixed(3)}% (minimum 98%). Median mean error ${error.toFixed(5)} m (maximum 0.05 m).`,
    );
  }
  const markdown = rows.join("\n") + "\n";
  console.log(markdown);
  if (values.report) {
    await mkdir(dirname(values.report), { recursive: true });
    await writeFile(values.report, JSON.stringify(sorted(results), null, 2) + "\n");
    await writeFile(values.report + ".md", markdown);
  }
  return failed ? 1 : 0;
}

if (import.meta.main)
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (e) {
    console.error(e);
    process.exitCode =
      e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS") ? 2 : 1;
  }
