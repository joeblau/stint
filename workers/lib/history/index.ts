import { dataUrl } from "@stint/replay-core/assets";
import { parseExtras } from "@stint/replay-core/events";
import type { DecodedChunk } from "@stint/replay-core/history/binary";
import { sampleChunk } from "@stint/replay-core/history/sample";
import {
  replayKey, chunkIndex, DETAIL_STEPS, MAX_MANIFEST_BYTES, POSE_BYTES, poseBytes, US, type ReplayChunk, type ReplayManifest,
} from "@stint/replay-core/history/wire";
import { RaceTiming } from "@stint/replay-core/timing";
import type { Replay, Track } from "@stint/replay-core/types";
import { verify } from "./decode";
import { download, retryCorrupt } from "./download";
import { cancelled, ReplayDecoder } from "./decoder";
import { readManifest } from "./manifest";

const MAX_CHUNKS = 6;
const CACHE_BYTES = 12 * 1024 * 1024;
const PREFETCH_US = 8 * US;
// Steering reads a pair of frames 360 ms apart. Let an in-flight prefetch
// survive those lookbacks while still cancelling on a backward seek.
const PREFETCH_HYSTERESIS_US = US / 2;
const IMPORTED_REMOVED_MESSAGE = "This imported replay was removed. Re-import the folder to continue.";

function replayUrl(id: string, path: string, source?: string) {
  return dataUrl(`replays/${id}/${path}`) + (source && typeof navigator !== "undefined" && navigator.serviceWorker?.controller ? "?source=" + source : "");
}

function replayPaths(id: string, manifest: ReplayManifest): string[] {
  const paths = [
    `replays/${id}/manifest.json`,
    `replays/${id}/${manifest.extras.path}`,
  ];
  for (const chunk of manifest.chunks) {
    paths.push(`replays/${id}/${chunk.path}`, `replays/${id}/${chunk.telemetry.path}`);
  }
  for (const clip of manifest.audio) {
    paths.push(`replays/${id}/${clip.path}`);
  }
  return paths;
}

function postPlayerLifecycle(message: { type: string; [key: string]: unknown }) {
  try {
    navigator.serviceWorker?.controller?.postMessage(message);
  } catch { /* Service worker controller may be unavailable. */ }
  try {
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel("stint-replay-lifecycle");
      try { channel.postMessage(message); } finally { channel.close(); }
    }
  } catch { /* BroadcastChannel may be disabled in restricted browsing modes. */ }
}

/** Tracks an active imported replay player and fails closed whenever the
 * backing imported pack is deleted or replaced in this tab or another tab. */
class ImportedPackGuard {
  private readonly controller = new AbortController();
  private readonly listeners: Array<() => void> = [];
  private disposed = false;
  private revoked = false;
  private verifying?: Promise<void>;
  readonly error = new Error(IMPORTED_REMOVED_MESSAGE);
  onRevoke?: (error: Error) => void;

  constructor(
    private readonly baseId: string,
    private readonly packKey: string,
    private readonly revision: string,
    paths: string[],
  ) {
    postPlayerLifecycle({ type: "stint-imported-player", action: "open", id: packKey, revision, paths });

    const handleLibraryChange = (target: unknown) => {
      if (this.revoked || this.disposed) return;
      if (target === "*" || target === undefined || target === null) {
        this.revoke();
        return;
      }
      if (target === this.baseId || target === this.packKey) {
        this.verify();
      }
    };

    try {
      if (typeof BroadcastChannel === "function") {
        const offlineChannel = new BroadcastChannel("stint-offline");
        offlineChannel.onmessage = event => {
          const data = event.data;
          const target = typeof data === "string" ? data : typeof data?.id === "string" ? data.id : "*";
          handleLibraryChange(target);
        };
        this.listeners.push(() => offlineChannel.close());
      }
    } catch { /* BroadcastChannel unavailable. */ }

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onCleared = () => this.revoke();
      window.addEventListener("stint:storage-cleared", onCleared);
      this.listeners.push(() => window.removeEventListener("stint:storage-cleared", onCleared));
    }

    if (typeof navigator !== "undefined" && typeof navigator.serviceWorker?.addEventListener === "function") {
      const onSwMessage = (event: MessageEvent) => {
        const data = event.data;
        if (data === "stint-library") handleLibraryChange("*");
        else if (data?.type === "stint-library") handleLibraryChange(data.id ?? "*");
      };
      navigator.serviceWorker.addEventListener("message", onSwMessage);
      this.listeners.push(() => navigator.serviceWorker.removeEventListener("message", onSwMessage));
    }
  }

  get signal() { return this.controller.signal; }
  get isRevoked() { return this.revoked; }
  get pending() { return this.verifying; }

  private verify() {
    const task = (async () => {
      try {
        const { library } = await import("../offline/storage");
        const row = (await library()).find(entry => entry.id === this.packKey);
        if (!row?.state.imported || row.revision !== this.revision || row.state.status !== "saved") {
          this.revoke();
        }
      } catch {
        // Fail closed whenever imported-pack availability cannot be verified.
        this.revoke();
      }
    })().finally(() => {
      if (this.verifying === task) this.verifying = undefined;
    });
    this.verifying = task;
  }

  async check() {
    if (this.verifying) await this.verifying;
    if (this.revoked) throw this.error;
  }

  revoke() {
    if (this.revoked) return;
    this.revoked = true;
    this.controller.abort(this.error);
    this.onRevoke?.(this.error);
    this.dispose();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const cleanup of this.listeners.splice(0)) {
      try { cleanup(); } catch { /* Ignore teardown errors. */ }
    }
    postPlayerLifecycle({ type: "stint-player-disposed", id: this.packKey, revision: this.revision });
  }
}

async function loadChunk(manifest: ReplayManifest, chunk: ReplayChunk, decoder: ReplayDecoder, signal: AbortSignal) {
  const { circuitId, stepUs, padding, drivers } = manifest;
  const layout = { chunk, stepUs, padding, driverCount: drivers.length };
  return retryCorrupt(async reload => {
    const [poses, telemetry] = await Promise.all([
      download(replayUrl(replayKey(circuitId, manifest.year), chunk.path, manifest.source), chunk.bytes, signal, reload),
      download(replayUrl(replayKey(circuitId, manifest.year), chunk.telemetry.path, manifest.source), chunk.telemetry.bytes, signal, reload),
    ]);
    signal.throwIfAborted();
    return decoder.decode({ layout, poses, telemetry }, signal);
  }, signal);
}

function byteSize(chunk: ReplayChunk, manifest: ReplayManifest) {
  const gridRows = chunk.detailRows
    ? poseBytes(chunk, manifest.stepUs, manifest.drivers.length, manifest.padding) / POSE_BYTES : 0;
  const detailSteps = chunk.contactRows ? (chunk.detailRows ?? 0) * DETAIL_STEPS : 0;
  return chunk.bytes + chunk.telemetry.bytes + 4 * (gridRows + detailSteps);
}

/** Keep only verified, fully decoded chunks. One in-flight operation is
 * shared by prefetch and foreground requests for the same time interval. */
class ChunkCache {
  private readonly decoder = new ReplayDecoder();
  private readonly cache = new Map<number, DecodedChunk>();
  private pending?: { index: number; foreground: boolean; controller: AbortController; promise: Promise<void> };
  private lastPrefetch = -1;
  private bytes = 0;
  private current = -1;
  private closed = false;
  private revokedError?: Error;

  constructor(private manifest: ReplayManifest, private readonly guard?: ImportedPackGuard) {}

  get(index: number, timeUs: number) {
    if (this.closed) return null;
    const data = this.cache.get(index);
    if (!data) return null;
    // A paused viewport may still sample the old frame during a seek. Only
    // another explicit seek or disposal can supersede a foreground read.
    if (this.pending?.foreground) return data;
    if (index !== this.current) {
      this.cache.delete(index);
      this.cache.set(index, data);
      this.current = index;
      this.lastPrefetch = -1;
    }
    const chunk = this.manifest.chunks[index], next = this.manifest.chunks[index + 1];
    const continuing = this.lastPrefetch === index + 1 && this.pending?.index === index + 1;
    const windowUs = PREFETCH_US + (continuing ? PREFETCH_HYSTERESIS_US : 0);
    const prefetch = next && chunk.endUs - timeUs <= windowUs &&
      byteSize(chunk, this.manifest) + byteSize(next, this.manifest) <= CACHE_BYTES;
    if (this.pending && (!prefetch || this.pending.index !== index + 1)) {
      this.cancel();
      this.lastPrefetch = -1;
    }
    if (prefetch && !this.cache.has(index + 1) && this.lastPrefetch !== index + 1) {
      this.lastPrefetch = index + 1;
      // A failed speculative read can't pause a still playable chunk. A
      // foreground seek or the next chunk boundary retries the read.
      void this.ensure(index + 1, false).catch(() => {});
    }
    return data;
  }

  private cancel() {
    if (this.pending?.index === this.lastPrefetch) this.lastPrefetch = -1;
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  ensure(index: number, foreground = true): Promise<void> {
    if (this.revokedError) return Promise.reject(this.revokedError);
    if (this.closed) return Promise.reject(cancelled());
    if (this.pending?.index === index) {
      // An explicit request adopts an in-flight prefetch without restarting it.
      this.pending.foreground ||= foreground;
      return this.pending.promise;
    }
    this.cancel();
    if (this.cache.has(index)) return Promise.resolve();
    const controller = new AbortController();
    const chunk = this.manifest.chunks[index];
    const run = () => {
      if (this.revokedError) return Promise.reject(this.revokedError);
      if (this.closed) return Promise.reject(cancelled());
      const loadSignal = this.guard ? AbortSignal.any([controller.signal, this.guard.signal]) : controller.signal;
      return loadChunk(this.manifest, chunk, this.decoder, loadSignal).then(async data => {
        loadSignal.throwIfAborted();
        if (this.guard) await this.guard.check();
        if (this.closed) throw this.revokedError ?? cancelled();
        this.cache.set(index, data);
        this.bytes += byteSize(chunk, this.manifest);
        while (this.cache.size > 1 && (this.cache.size > MAX_CHUNKS || this.bytes > CACHE_BYTES)) {
          const oldest = this.cache.keys().next().value!;
          this.cache.delete(oldest);
          this.bytes -= byteSize(this.manifest.chunks[oldest], this.manifest);
        }
      }).catch(error => {
        if (this.guard && error instanceof Error && error.message.includes("(HTTP 409)")) {
          this.guard.revoke();
        }
        if (this.revokedError) throw this.revokedError;
        throw error;
      });
    };
    const wait = this.guard?.pending;
    const promise = (wait ? wait.then(run) : run()).finally(() => {
      controller.abort(); // Release the sibling fetch if either file failed.
      if (this.pending?.controller === controller) this.pending = undefined;
    });
    this.pending = { index, foreground, controller, promise };
    return promise;
  }

  revoke(error: Error) {
    this.revokedError = error;
    this.dispose();
  }

  dispose() {
    this.closed = true;
    this.cancel();
    this.decoder.dispose();
    this.cache.clear();
    this.bytes = 0;
  }
}

/** Opening reads the manifest and events. The caller chooses the first chunk
 * via ensure(time), so a link to a late lap avoids downloading the race start. */
export async function openHistorical(track: Track, signal?: AbortSignal, year = 2026, source?: "historical" | "preview"): Promise<Replay> {
  signal?.throwIfAborted();
  const id = replayKey(track.id, year);
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Invalid replay circuit.");
  const manifest = await retryCorrupt(async reload => {
    const bytes = await download(replayUrl(id, "manifest.json", source), MAX_MANIFEST_BYTES, signal, reload);
    return readManifest(new Uint8Array(bytes), track.id);
  }, signal);
  if (manifest.year !== year) throw new Error("This replay belongs to another season.");
  manifest.verified = false;
  const packKey = manifest.source === "preview" ? "preview-" + id : id;
  let imported = false;
  if (typeof indexedDB !== "undefined") {
    const { library } = await import("../offline/storage");
    const row = (await library()).find(entry => entry.id === packKey);
    manifest.verified = !!row?.state.verifiedAt && row.revision === manifest.revision;
    imported = !!row?.state.imported;
  }
  if (manifest.roadSHA256 !== track.roadSHA256 || manifest.lineSHA256 !== track.lineSHA256) {
    throw new Error("This replay was recorded against a different track revision. Refresh the circuit and replay together.");
  }
  const guard = imported ? new ImportedPackGuard(id, packKey, manifest.revision, replayPaths(id, manifest)) : undefined;
  const loadSignal = guard
    ? (signal ? AbortSignal.any([signal, guard.signal]) : guard.signal)
    : signal;
  let extras;
  let timing: RaceTiming;
  try {
    if (guard) await guard.check();
    const file = manifest.extras;
    const buffer = await retryCorrupt(async reload => {
      const data = await download(replayUrl(id, file.path, manifest.source), file.bytes, loadSignal, reload);
      await verify(file, data);
      return data;
    }, loadSignal);
    loadSignal?.throwIfAborted();
    if (guard) await guard.check();
    const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    extras = parseExtras(input);
    timing = new RaceTiming(input.timing);
  } catch (error) {
    guard?.dispose();
    if (guard?.isRevoked) throw guard.error;
    throw error;
  }
  const audio = new Map(manifest.audio.map(a => [a.path, a]));
  for (const clip of extras.teamRadio) {
    const asset = clip.localAudioFilename && audio.get(`audio/${clip.localAudioFilename}`);
    if (asset) {
      clip.audioUrl = replayUrl(id, asset.path, manifest.source);
      clip.audioFile = asset;
    }
  }

  const cache = new ChunkCache(manifest, guard);
  const clearPrivateAudio = () => {
    for (const clip of extras.teamRadio) {
      clip.audioUrl = undefined;
      clip.audioFile = undefined;
    }
  };
  if (guard) {
    guard.onRevoke = error => {
      clearPrivateAudio();
      cache.revoke(error);
    };
  }
  const dispose = () => {
    signal?.removeEventListener("abort", dispose);
    if (guard) clearPrivateAudio();
    guard?.dispose();
    cache.dispose();
  };
  signal?.addEventListener("abort", dispose, { once: true });
  if (guard?.isRevoked) {
    clearPrivateAudio();
    cache.revoke(guard.error);
  }
  const instant = (time: number) => {
    if (!Number.isFinite(time)) throw new RangeError("Invalid replay time.");
    return Math.max(0, Math.min(manifest.durationUs, Math.round(time * US)));
  };
  return {
    source: manifest.source,
    manifest, nativeMotion: true,
    duration: manifest.durationUs / US,
    firstPlaybackTime: manifest.firstPlaybackUs / US,
    totalLaps: manifest.totalLaps ?? null,
    drivers: manifest.drivers,
    delayedStarters: Object.fromEntries(Object.entries(timing.data)
      .filter(([, row]) => row.movingStartDelay > 0)
      .map(([driver, row]) => [driver, row.movingStartDelay])),
    film: manifest.film,
    startDate: manifest.startDate,
    revision: manifest.revision,
    extras,
    sample(time) {
      const t = instant(time);
      const index = chunkIndex(manifest.chunks, t);
      const data = cache.get(index, t);
      return data && sampleChunk(track, manifest, timing, manifest.chunks[index], data, t);
    },
    ensure(time) {
      return cache.ensure(chunkIndex(manifest.chunks, instant(time)));
    },
    dispose,
  };
}
