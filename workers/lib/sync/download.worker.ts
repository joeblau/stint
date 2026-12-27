import { loadTrack } from "@stint/replay-core/catalog";
import { serializeReplayBlob } from "./builder";
import { OpenF1Client } from "./client";
import { downloadRace } from "./download";
import { replayJsonLimit } from "./limits";

const controller = new AbortController();
self.onmessage = async ({ data }) => {
  if (data.cancel) return controller.abort();
  const { signal } = controller;
  try {
    const track = await loadTrack(data.circuit.id, signal);
    const result = await downloadRace(data.circuit, track, data.year, new OpenF1Client(signal), (progress, stage) =>
      self.postMessage({ progress, stage }),
    );
    signal.throwIfAborted();
    // Stream each recording into an immutable Blob while releasing its object
    // graph and enforcing the serialized replay byte budget.
    const replay = serializeReplayBlob(result.saved.replay, replayJsonLimit, { release: true });
    const transfers = [...new Set(Object.values(result.audio))];
    self.postMessage({ result: { ...result, saved: { ...result.saved, replay } } }, { transfer: transfers });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "OpenF1 download failed." });
  }
};
