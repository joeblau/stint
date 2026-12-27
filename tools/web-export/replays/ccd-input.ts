import { join, resolve } from "node:path";
import { dataUrl } from "../../../packages/replay-core/assets";
import { replayKey } from "../../../packages/replay-core/history/wire";
import { RaceTiming } from "../../../packages/replay-core/timing";
import {
  ReplayMotion,
  optimize,
  rectify,
  type RaceData,
} from "../../../packages/replay-core/trajectory/index";
import type { Track } from "../../../packages/replay-core/types";
import { openHistorical } from "../../../workers/lib/history";
import { session } from "../../../workers/lib/offline/portable";

export async function fromRaw(track: Track, path: string, refineUntil?: number) {
  const input = await Bun.file(path).json();
  const source: RaceData = input.replay ?? input;
  if (input.circuitID && input.circuitID !== track.id) throw new Error("Mismatched track");
  if (refineUntil != null) {
    source.trajectoryVersion = undefined;
    if (Number.isFinite(refineUntil))
      for (const rec of source.recordings) rec.samples = rec.samples.filter((s) => s.time <= refineUntil);
  }
  const replay = source.trajectoryVersion === 2 ? source : optimize(rectify(source).replay, track);
  const motions = replay.recordings.map((r) => new ReplayMotion(r.samples, { optimizedTrajectory: true }));
  const duration = Math.max(...replay.recordings.map((r) => r.samples.at(-1)!.time));
  return session(
    replay,
    track,
    RaceTiming.derive(replay, track),
    motions,
    duration,
    source.trajectoryVersion !== 2,
  ).replay;
}

/** Use the browser's checked chunk loader without a server. Call dispose
 * before opening another local source in the same CLI process. */
export async function fromChunks(track: Track, directory: string, year = 2026) {
  const original = globalThis.fetch;
  const key = replayKey(track.id, year);
  const prefix = dataUrl(`replays/${key}/`);
  globalThis.fetch = (async (input, options) => {
    options?.signal?.throwIfAborted();
    const url = String(input),
      path = url.slice(prefix.length);
    if (!url.startsWith(prefix) || !/^[\w./-]+$/.test(path) || path.includes(".."))
      throw new Error("Unexpected replay URL");
    return new Response(await Bun.file(join(resolve(directory), key, path)).arrayBuffer());
  }) as typeof fetch;
  try {
    const replay = await openHistorical(track, undefined, year);
    const dispose = replay.dispose.bind(replay);
    replay.dispose = () => {
      dispose();
      globalThis.fetch = original;
    };
    return replay;
  } catch (error) {
    globalThis.fetch = original;
    throw error;
  }
}
