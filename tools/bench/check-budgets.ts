import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { handles, itinerary, percentile, tracked, type Report } from "@stint/scene/bench/probe";

const number = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function evaluate(report: Report, previous?: Report, smoke = false) {
  const rows: string[] = [];
  const failures: string[] = [];
  const regressions: string[] = [];
  const { cold, frames, seekMs, memory, audio } = report;
  const ipad = report.target === "ipad-safari";
  if (report.version !== 1 || !["mac-chromium", "mac-webkit", "ipad-safari"].includes(report.target))
    failures.push("Unknown report format or target");
  if (previous && previous.target !== report.target) throw Error("Baseline target mismatch");
  if (!smoke && report.backend !== "webgpu") failures.push("WebGPU required");
  if (!smoke && report.durationSeconds !== 300) failures.push("Release requires 300 seconds");
  if (!number(report.durationSeconds) || report.durationSeconds < 60) failures.push("Stress run too short");
  if (report.target === "mac-chromium" && !cold.throttled) failures.push("Missing CDP network throttling");

  function limit(label: string, value: number | null, budget: number, base?: number | null, strict = false) {
    const valid = number(value) && (strict ? value < budget : value <= budget);
    const regressed = number(value) && number(base) && value > base * 1.1;
    if (!valid) failures.push(label);
    if (regressed) regressions.push(label);
    rows.push(`| ${label} | ${number(value) ? +value.toFixed(3) : "N/A"} | ${strict ? "<" : "≤"} ${budget} | ${valid ? "Pass" : "Fail"}${regressed ? " (+10%)" : ""} |`);
  }
  limit("Map (ms)", cold.mapMs, 4000, previous?.cold.mapMs);
  limit("Chase (ms)", cold.chaseMs, 8000, previous?.cold.chaseMs);
  limit("Wire bytes", cold.transferBytes, 5 * 1024 * 1024, previous?.cold.transferBytes, true);
  if (!cold.transferBytes || cold.mapMs <= 0 || cold.chaseMs < cold.mapMs) failures.push("Invalid cold measurements");
  if (!number(frames.count) || frames.count < report.durationSeconds * (ipad ? 29 : 55))
    failures.push("Insufficient rendered frames");
  if (!ipad) {
    limit("Frame p50 (ms)", frames.p50Ms, 16.7, previous?.frames.p50Ms);
    limit("Hitches over 50 ms", frames.hitches, 0);
  }
  limit("Frame p95 (ms)", frames.p95Ms, ipad ? 34 : 18, previous?.frames.p95Ms);
  if (seekMs.length !== 20 || seekMs.some(v => !number(v) || v === 0)) failures.push("Expected 20 valid cached seeks");
  const p95 = (values: number[]) => percentile([...values].sort((a, b) => a - b), .95);
  limit("Seek p95 (ms)", p95(seekMs), 100, previous && p95(previous.seekMs), true);
  if (memory.length !== itinerary.length || memory.some((sample, index) =>
    sample.id !== itinerary[index] || !sample.renderers || !sample.geometries ||
    tracked.some(key => !number(sample[key])))) failures.push("Incomplete resource itinerary");
  const first = memory[0], last = memory.at(-1)!;
  if (first && last) {
    for (const key of tracked) limit(key + " growth", Math.max(0, last[key] - first[key]), 0);
    if (report.target === "mac-chromium" || first.heapBytes != null) {
      const growth = first.heapBytes && last.heapBytes ? Math.max(0, last.heapBytes / first.heapBytes - 1) * 100 : null;
      limit("Heap growth (%)", growth, 10);
      for (const handle of handles) {
        const start = first.retained?.[handle], end = last.retained?.[handle];
        limit(handle + " growth", number(start) && number(end) ? Math.max(0, end - start) : null, 0);
      }
    } else rows.push("| Heap growth (%) | N/A | 10 | Safari requires Instruments |");
  }
  if (!number(audio.quanta) || audio.quanta < 350 * report.durationSeconds) failures.push("Insufficient 48 kHz quanta");
  limit("Underruns", audio.underruns, 0);
  limit("Worklet max (µs)", audio.maxUs, 1500, previous?.audio.maxUs, true);
  const markdown = [
    "## Stint " + report.target + (smoke ? " smoke test" : " release benchmark"), "",
    "| Metric | Observed | Budget | Result |", "| --- | ---: | ---: | --- |", ...rows, "",
    ...(failures.length ? ["Failed gates · " + failures.join(", ")] : []),
    ...(regressions.length ? ["Regressions over 10% · " + regressions.join(", ")] : []),
  ].join("\n");
  return { failures, regressions, markdown };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const filename = args.find(arg => !arg.startsWith("--")) ?? (existsSync("build/bench")
    ? readdirSync("build/bench").filter(file => file.endsWith(".json")).sort().map(file => join("build/bench", file)).at(-1)
    : undefined);
  if (!filename) throw Error("Supply a report path or run bun run web:bench first");
  const report: Report = await Bun.file(filename).json();
  const arg = args.find(a => a.startsWith("--baseline="))?.slice("--baseline=".length);
  const path = arg ?? `tools/bench/baselines/${report.target}.json`;
  const baseline = arg || existsSync(path) ? await Bun.file(path).json() : undefined;
  const { failures, regressions, markdown } = evaluate(report, baseline, args.includes("--quick"));
  console.log(markdown);
  if (filename.endsWith(".json")) await Bun.write(filename.slice(0, -5) + ".md", markdown);
  if (failures.length || regressions.length) process.exitCode = 1;
}
