import { loadTrack } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { verifyNative, type SavedRace } from "@stint/replay-core/history/native";
import type { MotionArchive } from "@stint/replay-core/trajectory/motion";
import { serializeReplayBlob } from "../sync/builder";
import { replayJsonLimit, totalAudioLimit, totalSamplesLimit } from "../sync/limits";
import { committed, openDB, read } from "./db";
import { exportPortable } from "./portable";
import type { SourceInput } from "./stintpack";

const scope = self as unknown as {
  postMessage(data: unknown, transfers?: Transferable[]): void;
  onmessage: (e: MessageEvent<SourceInput>) => void;
};

async function convert(input: SourceInput) {
  scope.postMessage({ stage: "Verifying local files", bytes: 0, total: 0 });
  // Only the CLI archives Bronze. Avoid retaining a second complete copy of
  // a large race throughout motion fitting in the browser.
  const native = "files" in input ? await verifyNative(input.files, input.strictMotion)
    .then(({ manifest, saved, extras, audio }) => ({ manifest, saved, extras, audio })) : undefined;
  const source = native ?? input;
  if ("files" in source) throw new Error("Missing local replay data.");
  if (source.audio) {
    let audioBytes = 0;
    for (const clip of Object.values(source.audio)) {
      if ((audioBytes += clip.byteLength) > totalAudioLimit) {
        throw new RangeError("Audio clips exceed aggregate size budget.");
      }
    }
  }
  const saved = source.saved as SavedRace & { replay: SavedRace["replay"] | Blob };
  let replaySha256 = native?.manifest.replaySHA256;
  if (saved.replay instanceof Blob) {
    if (saved.replay.size > replayJsonLimit) throw new RangeError("Replay data exceeds size limit.");
    const replayBytes = new Uint8Array(await saved.replay.arrayBuffer());
    if (!replaySha256) {
      // Hash the serialized Blob bytes directly instead of re-stringifying the
      // parsed race graph back into a second full-race buffer.
      const replayDigest = await sha256(replayBytes);
      const { replay: _ignored, ...meta } = saved;
      replaySha256 = await sha256(new TextEncoder().encode(JSON.stringify({ ...meta, replayDigest })));
    }
    saved.replay = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(replayBytes));
  } else if (!replaySha256) {
    const replayBlob = serializeReplayBlob(
      saved.replay as unknown as Record<string, unknown> & { recordings: unknown[] },
      replayJsonLimit,
    );
    const replayDigest = await sha256(new Uint8Array(await replayBlob.arrayBuffer()));
    const { replay: _ignored, ...meta } = saved;
    replaySha256 = await sha256(new TextEncoder().encode(JSON.stringify({ ...meta, replayDigest })));
  }
  const parsedReplay = saved.replay;
  if (Array.isArray(parsedReplay?.recordings)) {
    let sampleCount = 0;
    for (const rec of parsedReplay.recordings) {
      if (Array.isArray(rec?.samples) && (sampleCount += rec.samples.length) > totalSamplesLimit) {
        throw new RangeError("Replay exceeds sample budget.");
      }
    }
  }
  const track = await loadTrack(saved.circuitID);
  // Weather and overtakes in the extras influence the optimizer. Invalidate
  // stale fits when those streams, the native preparation or the survey change.
  const extrasDigest = native?.manifest.extrasSHA256 ??
    await sha256(new TextEncoder().encode(JSON.stringify(source.extras)));
  const version = ["motion-v2", track.roadSHA256, track.lineSHA256, extrasDigest,
    native?.manifest.trajectoryVersion, native?.manifest.roadSHA256, native?.manifest.lineSHA256].join("/");
  const db = await openDB().catch(() => undefined);
  const store = "derived_motion";
  let archive: MotionArchive[] | undefined;
  try {
    const cached = db && await read(db.transaction(store).objectStore(store).get(replaySha256));
    if (cached?.version === version && Array.isArray(cached.curves)) archive = cached.curves;
  } catch { /* A closed or evicted database is a cache miss. */ }
  const files = new Map<string, File>();
  let manifestBytes: Uint8Array<ArrayBuffer> | undefined;
  scope.postMessage({ stage: "Preparing driver motion", bytes: 0, total: 0 });
  const manifest = await exportPortable({
    saved: saved as SavedRace, extras: source.extras, track, lock: native?.manifest, audio: source.audio,
    preview: "files" in input && input.preview, privateRadio: !native, archive, replaySHA256: replaySha256,
    onCurves: db ? async curves => {
      try {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put({ replaySha256, version, curves });
        await committed(tx);
      } catch { /* Derived motion is disposable. A read-only cache never blocks playback. */ }
    } : undefined,
    progress: (bytes, total) => scope.postMessage({ bytes, total, stage: "Encoding replay" }),
    async write(path, bytes) {
      if (path === "manifest.json") manifestBytes = bytes;
      else files.set(path, new File([bytes], path.split("/").at(-1)!));
    },
  });
  if (!manifestBytes) throw new Error("Could not encode replay manifest.");
  // File objects are immutable blob handles. Structured clone shares their
  // backing store, leaving only the small canonical manifest to transfer.
  scope.postMessage({ manifest, manifestBytes, files }, [manifestBytes.buffer]);
}

scope.onmessage = ({ data }) => {
  void convert(data).catch(error => scope.postMessage({ error: error instanceof Error ? error.message : "Invalid replay folder." }));
};
