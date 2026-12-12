#!/usr/bin/env bun
import { stat, writeFile } from "node:fs/promises";
import { loadCircuitGeoJSON, rectifyDirectory, rectifyFile, type FileAuditResult, type RectifierOptions } from "../src/rectifier";

function usage() {
  console.log(`Usage: bun telemetry/scripts/rectify-replay.ts <file-or-dir> [options]

Options:
  --audit               Inspect and report without writing changes (default unless --out or --in-place)
  --out <path>          Write rectified replay to a specific file (single-file mode)
  --in-place            Overwrite rectified files in place when modifications are needed
  --quarantine-broken   Move broken/unrecoverable JSON files into <dir>/_broken/
  --circuit <geojson>   Upgrade sparse circuit outline using a dense audited *.geojson centerline
  --report <json>       Write full machine-readable JSON audit report to path
  --keep-stuck-drivers  Keep drivers that never moved (default drops DNS/dead-feed cars)
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    usage();
    process.exit(0);
  }
  let target = "";
  let outPath: string | undefined;
  let reportPath: string | undefined;
  let circuitPath: string | undefined;
  let inPlace = false;
  let quarantineBroken = false;
  let dropNeverMovedDrivers = true;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--audit") continue;
    else if (a === "--in-place") inPlace = true;
    else if (a === "--quarantine-broken") quarantineBroken = true;
    else if (a === "--keep-stuck-drivers") dropNeverMovedDrivers = false;
    else if (a === "--out" && i + 1 < args.length) outPath = args[++i];
    else if (a === "--report" && i + 1 < args.length) reportPath = args[++i];
    else if (a === "--circuit" && i + 1 < args.length) circuitPath = args[++i];
    else if (!a.startsWith("-")) target = a;
    else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  if (!target) {
    usage();
    process.exit(2);
  }

  const options: RectifierOptions = { dropNeverMovedDrivers };
  if (circuitPath) options.replacementCircuit = await loadCircuitGeoJSON(circuitPath);

  const info = await stat(target);
  const results: FileAuditResult[] = info.isDirectory()
    ? await rectifyDirectory(target, { ...options, inPlace, quarantineBroken })
    : [await rectifyFile(target, { ...options, writePath: outPath, inPlace, quarantineBroken })];

  let brokenCount = 0;
  for (const res of results) {
    if (res.status === "broken") {
      brokenCount++;
      console.log(`[BROKEN]    ${res.path}: ${res.error}${res.quarantinedTo ? ` -> quarantined to ${res.quarantinedTo}` : ""}`);
      continue;
    }
    const r = res.report!;
    const tag = res.status === "clean" ? "[CLEAN]    " : "[RECTIFIED]";
    console.log(`${tag} ${res.path} (${res.envelope}: "${r.title}")`);
    console.log(
      `            drivers=${r.outputDrivers}/${r.inputDrivers} samples=${r.outputSamples}/${r.inputSamples} ` +
        `invalid=${r.invalidSamplesRemoved} dups=${r.duplicateTimestampsRemoved} offTrack=${r.offTrackOutliersRemoved} ` +
        `teleportsFixed=${r.teleportSpikesRemoved} frozenFixed=${r.frozenSamplesRemoved} stationaryCollapsed=${r.stationarySamplesCollapsed} ` +
        `channels=${r.channelsSanitized} headings=${r.headingsStabilized} unresolvedJumps=${r.unresolvedTeleports} fieldStops=${r.fieldStopWindows}`
    );
    if (r.droppedDrivers.length > 0) console.log(`            dropped stuck/broken drivers: ${r.droppedDrivers.join(", ")}`);
    for (const iss of r.issues) {
      if (iss.severity !== "info") console.log(`            [${iss.severity.toUpperCase()}] ${iss.code}: ${iss.message}`);
    }
  }

  if (reportPath) {
    await writeFile(reportPath, JSON.stringify(results, null, 2));
    console.log(`Wrote report to ${reportPath}`);
  }
  if (brokenCount > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
