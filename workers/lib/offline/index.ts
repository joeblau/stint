"use client";

import { useSyncExternalStore } from "react";
import { circuits } from "@stint/replay-core/catalog";
import { nativeManifest, type HistoricalInput, type SavedRace } from "@stint/replay-core/history/native";
import { MAX_MANIFEST_BYTES, replayKey } from "@stint/replay-core/history/wire";
import { migrate, notifyLibraryChanged } from "./content";
import { bumpMaintenanceEpoch, readMaintenanceEpoch } from "./db";
import { withMaintenanceLock } from "./lock";
import { transcode, type NativeInput, type SourceInput, type Progress } from "./stintpack";
export { replayKey };
import type { Circuit } from "@stint/replay-core/types";
import { download, erase, library, type State } from "./storage";
import type { Folder, ReplayImport } from "./folder";

export type { ReplayImport } from "./folder";

type Saved = Record<string, "historical" | "preview">;
const empty: Saved = {};
const idle: State = { status: "idle", bytes: 0, total: 0 };
const selections = new WeakMap<ReplayImport, Folder | NativeInput>();
const revisions = new Map<string, string>();
export interface ExternalJob {
  readonly id: string;
  readonly epoch: number;
  readonly controller: AbortController;
  release(): void;
}

const states = new Map<string, State>();
const jobs = new Map<string, AbortController>();
const externalJobs = new Map<string, ExternalJob>();
const subscribers = new Set<() => void>();

export function currentMaintenanceEpoch(): number {
  return readMaintenanceEpoch();
}

export function beginExternalJob(id: string, controller = new AbortController()): ExternalJob {
  if (clearing) throw new Error("Offline storage is being cleared. Try again once it finishes.");
  const key = id.replace(/^preview-/, "");
  if (jobs.has(key) || externalJobs.has(key)) {
    throw new Error("Another download is active for this circuit.");
  }
  let released = false;
  const handle: ExternalJob = {
    id: key,
    epoch: readMaintenanceEpoch(),
    controller,
    release() {
      if (released) return;
      released = true;
      if (externalJobs.get(key) === handle) {
        externalJobs.delete(key);
        publish();
      }
    },
  };
  externalJobs.set(key, handle);
  publish();
  return handle;
}
let saved: Saved = empty;
let channel: BroadcastChannel | undefined;
let generation = 0;
let clearing = false;

function publish() {
  for (const subscriber of subscribers) subscriber();
}

async function refresh() {
  const key = ++generation;
  const entries = await library();
  if (key !== generation) return;
  const next: Saved = {};
  for (const id of states.keys()) if (!jobs.has(id)) states.delete(id);
  revisions.clear();
  for (const { id, state, source, revision } of entries) {
    const key = id.replace(/^preview-/, "");
    if (id !== key) {
      if (revision && !revisions.has(key)) revisions.set(key, revision);
      if (source && !next[key]) next[key] = source;
      if (!jobs.has(key) && !states.has(key)) states.set(key, state);
    }
    if (revision) revisions.set(id, revision);
    if (!jobs.has(id)) states.set(id, state);
    if (source) next[key] = next[key] === "historical" ? "historical" : source;
  }
  saved = next;
  publish();
}

function subscribe(callback: () => void) {
  if (!subscribers.size) {
    try {
      if (typeof BroadcastChannel === "function") {
        channel = new BroadcastChannel("stint-offline");
        channel.onmessage = event => {
          const data = event.data;
          const isClearAll =
            data === "*" || (typeof data === "object" && data !== null && (data as { id?: unknown }).id === "*");
          if (isClearAll) {
            for (const job of externalJobs.values()) {
              job.controller.abort();
            }
          }
          const musicCleared =
            data === "*" ||
            (isClearAll &&
              (data as { musicCleared?: unknown }).musicCleared !== false &&
              (data as { clearMusic?: unknown }).clearMusic !== false);
          if (musicCleared && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new Event("stint:storage-cleared"));
          }
          void refresh();
        };
      }
    } catch { /* Private browsing can disable cross-tab updates. */ }
    void refresh();
  }
  subscribers.add(callback);
  return () => {
    subscribers.delete(callback);
    if (!subscribers.size) {
      channel?.close();
      channel = undefined;
    }
  };
}

export function subscribeOffline(callback: () => void) {
  return subscribe(callback);
}

async function changed(id: string, options?: { deletedImported?: boolean; musicCleared?: boolean }) {
  const broadcastPayload =
    id === "*" && options?.musicCleared !== undefined
      ? { id: "*", musicCleared: options.musicCleared }
      : id;
  try {
    if (channel) {
      channel.postMessage(broadcastPayload);
    } else if (typeof BroadcastChannel === "function") {
      const bc = new BroadcastChannel("stint-offline");
      try { bc.postMessage(broadcastPayload); } finally { bc.close(); }
    }
  } catch { /* Storage and worker access can be revoked after page load. */ }
  notifyLibraryChanged(id, options?.deletedImported ? { deletedImported: true } : undefined);
  await refresh();
}

function message(error: unknown) {
  return error instanceof DOMException && error.name === "QuotaExceededError"
    ? "Free storage on this device and try again."
    : error instanceof Error ? error.message : "Offline storage unavailable.";
}

export async function inspectImport(files: FileList | readonly File[], signal?: AbortSignal): Promise<ReplayImport> {
  signal?.throwIfAborted();
  const input = Array.from(files);
  const { inspectFolder, collectFiles } = await import("./folder");
  signal?.throwIfAborted();
  const local = collectFiles(input);
  if (local.has("replay.json")) {
    const index = local.get("manifest.json");
    if (!index?.size || index.size > MAX_MANIFEST_BYTES) throw new Error("Invalid native manifest size.");
    // A disk-backed file may change while the user reviews the preview.
    // Send the worker the exact snapshot that the user confirmed.
    const snapshot = new File([await index.arrayBuffer()], "manifest.json");
    local.set(snapshot.name, snapshot);
    const manifest = await nativeManifest(snapshot);
    const circuit = circuits.find(c => c.id === manifest.circuitID && c.venue);
    if (!circuit) throw new Error("This replay doesn't match a supported season circuit.");
    const id = replayKey(circuit.id, manifest.year);
    const names = ["manifest.json", "replay.json", "extras.json", ...Object.keys(manifest.audioChecksums).map(name => "audio/" + name)];
    if (manifest.rawReplaySHA256) names.push("raw_replay.json");
    if (manifest.motionSHA256 && local.get("motion.bin")?.size) names.push("motion.bin");
    const selected = new Map<string, File>();
    let bytes = 0;
    for (const name of names) {
      const file = local.get(name);
      if (!file?.size) throw new Error("Missing or incomplete " + name + ".");
      selected.set(name, file);
      bytes += file.size;
    }
    const entries = await library();
    signal?.throwIfAborted();
    const selection: ReplayImport = Object.freeze({
      circuit, year: manifest.year, native: true, source: "historical", title: manifest.raceName,
      revision: manifest.replaySHA256, bytes, files: selected.size, hasMotionLock: !!manifest.motionSHA256,
      replaces: entries.some(row => row.id === id),
      replacesPreview: entries.some(row => row.id === "preview-" + id),
    });
    selections.set(selection, { files: selected });
    return selection;
  }
  const { circuit, folder, bytes } = await inspectFolder(input, signal);
  const { year, source, title, revision } = folder.manifest;
  const replaces = (await library()).some(row => row.id.replace(/^preview-/, "") === replayKey(circuit.id, year) && row.state.source === source);
  signal?.throwIfAborted();
  const selection = Object.freeze({
    circuit, year, source, title, revision, bytes, files: folder.files.size + 1, replaces,
  });
  selections.set(selection, folder);
  return selection;
}

interface Options {
  signal?: AbortSignal;
  onProgress?: (progress: Progress) => void;
  strictMotion?: boolean;
  preview?: boolean;
  expectedEpoch?: number;
  externalJob?: ExternalJob;
}

export function saveHistorical(input: HistoricalInput & { missing?: string[] }, options: Options = {}) {
  const saved = input.saved as SavedRace;
  const { missing, ...source } = input;
  return install(replayKey(saved.circuitID, saved.year), source, options, missing);
}

export async function importReplay(selection: ReplayImport, options: Options = {}): Promise<void> {
  const folder = selections.get(selection);
  if (!folder) throw new Error("Choose the replay folder again.");
  selections.delete(selection);
  if (!("manifest" in folder)) {
    folder.strictMotion = options.strictMotion;
    folder.preview = options.preview;
  }
  return install(replayKey(selection.circuit.id, selection.year), folder, options);
}

async function install(id: string, input: Folder | SourceInput, options: Options, missing?: string[]) {
  if (clearing) throw new Error("Offline storage is being cleared. Try again once it finishes.");
  const key = id.replace(/^preview-/, "");
  const activeExternal = externalJobs.get(key);
  if (jobs.has(key) || (activeExternal && activeExternal !== options.externalJob)) {
    throw new Error("Another download is active for this circuit.");
  }
  const expectedEpoch = options.expectedEpoch ?? options.externalJob?.epoch ?? readMaintenanceEpoch();
  const job = new AbortController();
  jobs.set(key, job);
  const signal = options.signal ? AbortSignal.any([options.signal, job.signal]) : job.signal;
  const progress = (value: Progress) => {
    if (signal.aborted) return;
    states.set(key, { status: "downloading", bytes: value.bytes, total: value.total });
    publish();
    options.onProgress?.(value);
  };
  let epochMismatch = false;
  try {
    signal.throwIfAborted();
    progress({ bytes: 0, total: 0, stage: "Checking replay" });
    await download(id, signal, ({ bytes, total }) => progress({ bytes, total, stage: "Saving replay" }), async () => {
      // Runs inside `withMaintenanceLock("shared", ...)` before `save()` publishes (#74).
      if (readMaintenanceEpoch() !== expectedEpoch) {
        epochMismatch = true;
        throw new Error("Offline storage was cleared while downloading.");
      }
      const folder = "manifest" in input ? input : await transcode(input, signal, progress);
      if (missing?.length) folder.missing = missing;
      return folder;
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(message(error), { cause: error });
  } finally {
    jobs.delete(key);
    if (epochMismatch) await refresh();
    else await changed(id);
  }
}

export function useActiveDownload(): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => jobs.keys().next().value ?? externalJobs.keys().next().value,
    () => undefined,
  );
}

export async function registerOffline() {
  if (!("serviceWorker" in navigator)) return;
  try {
    await migrate();
    if (!navigator.onLine) return;
    const response = await fetch("/stint/shell.json", { cache: "no-store" });
    if (!response.ok) return;
    const { version, dev } = await response.json();
    await navigator.serviceWorker.register("/stint/sw.js?v=" + encodeURIComponent(version), { scope: "/stint/" });
    if (dev) {
      // Next dev emits chunks on demand. Capture already-loaded scripts from
      // before clients.claim() in addition to subsequent lazy requests.
      await navigator.serviceWorker.ready;
      const cache = await caches.open("stint-shell-v1-" + version);
      const urls = performance.getEntriesByType("resource")
        .map(entry => entry.name).filter(url => url.startsWith(location.origin + "/stint/_next/static/"));
      await Promise.allSettled(urls.map(async url => {
        const result = await fetch(url, { cache: "no-store" });
        if (result.ok) await cache.put(url.split("?")[0].replace(/%(28|29|5b|5d)/gi, decodeURIComponent), result);
      }));
    }
  } catch { /* Storage denial should leave streaming available. */ }
}

export function getSavedRevision(id: string) {
  return revisions.get(id);
}

export function useMissingData(id: string) {
  return useSyncExternalStore(subscribe, () => states.get(id)?.missing, () => undefined);
}

export function useSavedRevision(id: string) {
  return useSyncExternalStore(subscribe, () => revisions.get(id), () => undefined);
}

export async function run(id: string, remove = false, reportError = false) {
  const key = id.replace(/^preview-/, "");
  if (clearing) {
    if (reportError) throw new Error("Offline storage is being cleared. Try again once it finishes.");
    return;
  }
  if (jobs.has(key) || externalJobs.has(key)) {
    if (reportError) throw new Error("Another download is active for this circuit.");
    return;
  }
  const job = new AbortController();
  jobs.set(key, job);
  const update = (state: State) => {
    states.set(key, state);
    publish();
  };
  update({ ...idle, status: "starting" });
  let error: string | undefined;
  try {
    if (remove) await erase(id);
    else await download(id, job.signal, update);
  } catch (e) {
    if (!job.signal.aborted) {
      error = message(e);
    }
  } finally {
    jobs.delete(key);
    await changed(key);
    if (error && !jobs.has(key)) update({ ...(states.get(id) ?? idle), status: "error", error });
  }
  if (error && reportError) throw new Error(error);
}

export function useSavedReplays() {
  return useSyncExternalStore(subscribe, () => saved, () => empty);
}

export function useDownload({ id }: Circuit, source?: "historical" | "preview") {
  const state = useSyncExternalStore(subscribe, () => {
    const current = states.get(id);
    if (jobs.has(id) || current?.status === "error") return current ?? idle;
    if (source === "preview") return states.get("preview-" + id) ?? idle;
    if (source === "historical" && current?.source === "preview") return idle;
    return current ?? idle;
  }, () => idle);
  const target = (source ?? state.source) === "preview" ? "preview-" + id : id;
  return {
    ...state,
    progress: state.total > 0 ? state.bytes / state.total : 0,
    save: () => { void run(target); },
    cancel: () => jobs.get(id)?.abort(),
    remove: () => { void run(target, true); },
  };
}

export async function clearOfflineStorage() {
  if (jobs.size || externalJobs.size) throw new Error("Cancel the active download first.");
  if (clearing) throw new Error("Offline storage is already being cleared.");
  clearing = true;
  let mutated = false;
  let musicCleared = false;
  try {
    await withMaintenanceLock("exclusive", async () => {
      if (jobs.size || externalJobs.size) throw new Error("Cancel the active download first.");
      mutated = true;
      const errors: unknown[] = [];

      try {
        // 1. Delete all pack rows (v2 + legacy), tombstone & sweep EVERY key in Cache Storage
        // `stint-content-v1` and EVERY file in OPFS `stint/content`, and remove `blobs` rows
        // only after physical removal succeeds (#62, #74).
        const { clearAllContent } = await import("./content");
        try {
          await clearAllContent({ hasMaintenanceLock: true });
        } catch (error) {
          errors.push(error);
        }

        // 2. Clear OpenF1 HTTP cache (IDB + OPFS).
        const { openDB, committed, clearCache } = await import("./db");
        try {
          await clearCache({ hasMaintenanceLock: true });
        } catch (error) {
          errors.push(error);
        }

        // 3. Clear derived_motion in IDB. Never call custom_audio.clear() directly because
        // music-store maintains monotonic revisions/tombstones in custom_audio (#97).
        try {
          const tx = (await openDB()).transaction("derived_motion", "readwrite");
          tx.objectStore("derived_motion").clear();
          await committed(tx);
        } catch (error) {
          errors.push(error);
        }

        // 4. Clear custom music via music-store under the exclusive maintenance lock (#97).
        try {
          const musicStore = await import("../audio/music-store") as typeof import("../audio/music-store") & {
            clearMusicStorage?: (options?: { hasMaintenanceLock?: boolean }) => Promise<void>;
          };
          if ("clearMusicStorage" in musicStore && typeof musicStore.clearMusicStorage === "function") {
            await musicStore.clearMusicStorage({ hasMaintenanceLock: true });
          } else {
            const tx = (await openDB()).transaction("custom_audio", "readwrite");
            tx.objectStore("custom_audio").delete("music");
            await committed(tx);
            await musicStore.clearMusicFile();
          }
          musicCleared = true;
        } catch (error) {
          errors.push(error);
        }

        // 5. Delete runtime cache.
        if (typeof globalThis.caches !== "undefined") {
          try {
            await caches.delete("stint-runtime-v1");
          } catch (error) {
            errors.push(error);
          }
        }
      } finally {
        // Bump persisted maintenance epoch BEFORE releasing the exclusive lock so
        // stale in-flight cache/historical writes started before Clear All abort (#74).
        bumpMaintenanceEpoch();
      }

      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Failed to clear all offline storage.");
    });
  } finally {
    clearing = false;
    if (mutated) {
      if (musicCleared && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new Event("stint:storage-cleared"));
      }
      await changed("*", { deletedImported: true, musicCleared }).catch(() => {});
    }
  }
}
