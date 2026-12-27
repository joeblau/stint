import { loadTrack } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { verifyNative, type SavedRace } from "@stint/replay-core/history/native";
import type { MotionArchive } from "@stint/replay-core/trajectory/motion";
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
  const saved = source.saved as SavedRace;
  if (saved.replay instanceof Blob) saved.replay = JSON.parse(await saved.replay.text());
  const track = await loadTrack(saved.circuitID);
  const replaySha256 = native?.manifest.replaySHA256 ??
    await sha256(new TextEncoder().encode(JSON.stringify(saved)));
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
    saved, extras: source.extras, track, lock: native?.manifest, audio: source.audio,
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
