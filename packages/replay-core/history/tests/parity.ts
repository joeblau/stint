/** Optional all-season check. Both arguments point at directories containing
 * circuit subdirectories. The first holds Swift reference.json snapshots,
 * and the second holds web manifests and chunks (defaults to the first).
 * bun packages/replay-core/history/tests/parity.ts <references> [<packs>]
 */
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { buildCatalog } from "../../../../tools/web-export/catalog";
import { openHistorical } from "../../../../workers/lib/history";
import { dataUrl } from "../../assets";
import type { Replay } from "../../types";
import { errors, limits, type Reference } from "./reference";

const [references, packs = references] = process.argv.slice(2);
assert(references, "Expected a directory of native reference snapshots.");
const actualFetch = globalThis.fetch;
let total = 0,
  failures = 0,
  races = 0;
const fields = Object.keys(limits) as Array<keyof typeof limits>;
const max = new Map<keyof typeof limits, number>();

for (const track of buildCatalog().tracks) {
  const reference = Bun.file(join(references, track.id, "reference.json"));
  if (!(await reference.exists())) continue;
  const { frames }: Reference = await reference.json();
  assert(frames.length, "No checkpoints for " + track.id);
  const prefix = dataUrl(`replays/${track.id}/`);
  // Exercise the same verification, cache, cold seeks and playback code as
  // the browser. Never fetch remote URLs or require a running Next.js app.
  globalThis.fetch = (async (input, options) => {
    options?.signal?.throwIfAborted();
    const url = String(input);
    assert(url.startsWith(prefix) && !url.includes(".."), "Unexpected replay URL");
    const file = Bun.file(join(packs, track.id, url.slice(prefix.length)));
    return new Response(await file.arrayBuffer());
  }) as typeof fetch;
  let replay: Replay | undefined;
  try {
    const start = failures;
    const manifest = await Bun.file(join(packs, track.id, "manifest.json")).json();
    for (const { startUs } of manifest.chunks.slice(1)) {
      assert(
        frames.some((f) => f.timeUs === startUs),
        `Missing native seam checkpoint at ${startUs}`,
      );
    }
    for (const sequence of [frames, frames.toReversed()]) {
      // Start each direction with an empty decoder and byte cache.
      replay?.dispose();
      replay = await openHistorical(track);
      for (const { timeUs, cars } of sequence) {
        const time = timeUs / 1e6;
        await replay.ensure(time);
        const frame = replay.sample(time);
        assert(
          frame && frame.time === time && frame.cars.length === cars.length,
          `Missing ${track.id} at ${time}s`,
        );
        for (const expected of cars) {
          const car = frame.cars.find((c) => c.driver.id === expected.id);
          assert(car, `Missing ${expected.id} in ${track.id}`);
          total++;
          const differences = errors(car, expected);
          const failed = fields.filter((field) => {
            max.set(field, Math.max(max.get(field) ?? 0, differences[field]));
            return !(differences[field] <= limits[field]);
          });
          if (!failed.length) continue;
          failures++;
          console.error(
            track.id,
            time,
            expected.id,
            failed.map((k) => `${k}=${differences[k].toFixed(4)}`).join(" "),
          );
        }
      }
    }
    console.log(track.id, frames.length, "checkpoints,", failures - start, "divergences");
    races++;
  } finally {
    replay?.dispose();
    globalThis.fetch = actualFetch;
  }
}
assert(total, "No Swift references found.");
console.log(`${races} circuits, ${total} driver samples, ${failures} divergences`);
console.log("Maximum errors", Object.fromEntries(max));
if (failures) process.exitCode = 1;
