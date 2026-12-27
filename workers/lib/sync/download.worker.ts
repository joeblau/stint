import { loadTrack } from "@stint/replay-core/catalog";
import { OpenF1Client } from "./client";
import { downloadRace } from "./download";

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
    // Keep the half-million-sample object graph off the UI thread. The
    // transcoder consumes the immutable Blob directly in a separate Worker.
    const replay = new Blob([JSON.stringify(result.saved.replay)], { type: "application/json" });
    self.postMessage(
      { result: { ...result, saved: { ...result.saved, replay } } },
      { transfer: Object.values(result.audio) },
    );
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "OpenF1 download failed." });
  }
};
