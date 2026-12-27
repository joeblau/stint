import { dataUrl } from "@stint/replay-core/assets";
import { trackHashes } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { replayIdentity, type ReplayChunk } from "@stint/replay-core/history/wire";
import {
  commit, content, FILES, generateWriteToken, mutatePack, records, sanitizePackRecord, store, storedHashes,
  type PackRecord,
} from "./content";
import { decodeChunkPair, type Folder } from "./folder";
import type { Asset, Body, Pack } from "./inventory";
import { withCircuitLock, withMaintenanceLock } from "./lock";

export interface State {
  status: "idle" | "starting" | "downloading" | "saved" | "error" | "partial";
  bytes: number;
  total: number;
  error?: string;
  imported?: boolean;
  streams?: string[];
  missing?: string[];
  revision?: string;
  verifiedAt?: number;
  source?: Pack["source"];
}

export interface Entry {
  id: string;
  state: State;
  totalBytes?: number;
  exclusiveBytes?: number;
  source?: Pack["source"];
  revision?: string;
}

const total = (pack: Pack) => pack.files.reduce((sum, file) => sum + file.bytes, 0);

export async function library(): Promise<Entry[]> {
  let rows: PackRecord[];
  let existing: Set<string>;
  try {
    rows = await records();
    if (!rows.length) return [];
    existing = await storedHashes(await caches.open(FILES));
  } catch {
    // Denying site storage should leave network playback working.
    return [];
  }

  const entries: Entry[] = [];
  for (const row of rows) {
    try {
      const valid = sanitizePackRecord(row);
      if (!valid) continue;
      const { id, saved, draft, importing, verifiedAt, totalBytes, exclusiveBytes } = valid;
      if (!saved && !draft && !importing) continue;
      const { id: circuit, year } = replayIdentity(id.replace(/^preview-/, ""));
      const details = { totalBytes, exclusiveBytes };
      const suffix = "/tracks/" + circuit + ".json";
      const current = saved && (saved.year ?? year) === year && (saved.circuitId ?? circuit) === circuit &&
        saved.files.some(file => file.url.endsWith(suffix) && file.sha256 === trackHashes[circuit]);
      if (current && saved && saved.files.every(file => existing.has(file.sha256))) {
        const bytes = total(saved);
        entries.push({
          id, ...details,
          state: {
            status: "saved", bytes, total: bytes, imported: saved.imported,
            streams: saved.streams, missing: saved.missing, source: saved.source,
            revision: saved.revision, verifiedAt,
          },
          source: saved.source, revision: saved.revision,
        });
        continue;
      }
      // Include importing-only records so interrupted first imports remain visible
      // and actionable (repairable/removable) after restart (#95).
      const partial = (draft ?? saved ?? importing)!;
      const bytes = partial.files.reduce((sum, file) => existing.has(file.sha256) ? sum + file.bytes : sum, 0);
      entries.push({
        id, ...details,
        state: {
          imported: partial.imported, source: partial.source, revision: partial.revision,
          status: "partial", bytes, total: total(partial),
          ...(partial.imported && { error: "Choose the converted folder in Settings to repair this replay." }),
        },
      });
    } catch (error) {
      // Isolate per-row failures so one malformed row can never hide the library (#75).
      console.warn("[stint/offline] Skipping unreadable pack row:", row?.id, error);
    }
  }
  return entries;
}

export async function erase(id: string, options?: { hasMaintenanceLock?: boolean }) {
  const key = id.replace(/^preview-/, "");
  const runErase = () => withCircuitLock(key, async () => {
    const rows = await records();
    // The viewer may have streamed some chunks before this download.
    if (typeof globalThis.caches !== "undefined") {
      const runtime = await caches.open("stint-runtime-v1");
      const prefix = typeof location !== "undefined"
        ? new URL(dataUrl("replays/" + key + "/"), location.origin).href
        : undefined;
      const row = rows.find(row => row.id === id);
      const originalRoot = row?.saved?.dataRoot ?? row?.draft?.dataRoot ?? row?.importing?.dataRoot;
      const original = originalRoot && originalRoot + "replays/" + key + "/";
      for (const request of await runtime.keys()) {
        if ((prefix && request.url.startsWith(prefix)) || (original && request.url.startsWith(original))) {
          await runtime.delete(request);
        }
      }
    }
    await commit(id, undefined, { hasMaintenanceLock: true, throwOnPruneError: true });
  });
  if (options?.hasMaintenanceLock) return runErase();
  return withMaintenanceLock("shared", runErase);
}

async function verified(cache: Cache, asset: Asset): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const existing = await content(cache, asset.sha256);
  if (!existing) return undefined;
  const bytes = new Uint8Array(await existing.arrayBuffer());
  return bytes.length === asset.bytes && await sha256(bytes) === asset.sha256 ? bytes : undefined;
}

async function checkSpace(cache: Cache, pack: Pack) {
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
  if (estimate?.quota == null || estimate.usage == null) return;
  const existing = await storedHashes(cache);
  let needed = 0;
  for (const file of pack.files) {
    if (!existing.has(file.sha256)) needed += file.bytes;
    existing.add(file.sha256);
  }
  if (needed > estimate.quota - estimate.usage) {
    throw new DOMException("Insufficient storage.", "QuotaExceededError");
  }
}

/** Saving can begin while the first install is still fetching lazy chunks. */
async function requireShell(version: string, signal: AbortSignal) {
  const deadline = performance.now() + 30_000;
  while (true) {
    signal.throwIfAborted();
    const controller = navigator.serviceWorker.controller;
    if (controller && new URL(controller.scriptURL).searchParams.get("v") === version &&
        await caches.match("/stint/calendar", { cacheName: "stint-shell-v1-" + version, ignoreVary: true })) return;
    if (performance.now() >= deadline) throw new Error("The offline app couldn't install. Refresh and resume.");
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

async function save(id: string, signal: AbortSignal, update: (state: State) => void, folder?: Folder) {
  signal.throwIfAborted();
  if (!globalThis.caches || !navigator.serviceWorker) throw new Error("Offline storage requires HTTPS or localhost.");
  void navigator.storage?.persist?.().catch(() => {});
  const files = await caches.open(FILES);
  const key = id.replace(/^preview-/, "");
  const { inventory } = await import("./inventory");
  const plan = await inventory(key, signal, folder, id.startsWith("preview-") ? "preview" : "historical");
  if (id.startsWith("preview-") && plan.pack.source !== "preview") {
    throw new Error("Opening laps are no longer available. Save the full race from the calendar.");
  }
  signal.throwIfAborted();
  const { pack } = plan;
  // Public previews and full races share URL stems, but never replace each
  // other's saved revision or in-progress download.
  id = pack.source === "preview" ? "preview-" + key : key;

  // Ensure legacy migration finishes before atomic staging.
  await records();
  signal.throwIfAborted();

  if (folder) {
    await requireShell(pack.shell!, signal);
    await checkSpace(files, pack);
    signal.throwIfAborted();
  }

  const token = generateWriteToken();
  let previous: PackRecord | undefined;
  await mutatePack(id, (existing) => {
    if (!folder && existing?.saved?.imported) {
      throw new Error("Choose the converted folder in Settings again.");
    }
    previous = existing ? structuredClone(existing) : undefined;
    return folder
      ? { ...existing, id, importing: pack, writeToken: token }
      : { id, saved: existing?.saved, verifiedAt: existing?.verifiedAt, draft: pack, writeToken: token };
  }, { signal, hasMaintenanceLock: true });

  if (!folder) {
    await checkSpace(files, pack);
  }

  try {
    await transferFiles(files, plan, signal, update, folder);
    if (pack.shell) await requireShell(pack.shell, signal);
    signal.throwIfAborted();
    const finalToken = generateWriteToken();
    await commit(id, { id, saved: pack, verifiedAt: Date.now(), writeToken: finalToken }, {
      signal,
      expectedToken: token,
      throwOnMismatch: true,
      hasMaintenanceLock: true,
    });
  } catch (error) {
    // A folder is a one-use capability. Never convert an interrupted import
    // to a network-resumable draft or discard a previously playable version.
    // Compare-and-swap on writeToken prevents rolling back over a newer save (#61).
    if (folder) {
      await commit(id, previous, {
        expectedToken: token,
        throwOnMismatch: false,
        hasMaintenanceLock: true,
      }).catch(() => {});
    }
    throw error;
  }
}

async function transferFiles(
  files: Cache,
  plan: Awaited<ReturnType<typeof import("./inventory").inventory>>,
  signal: AbortSignal,
  update: (state: State) => void,
  folder?: Folder,
) {
  const { fetchBytes } = await import("./inventory");
  const readLocal = folder && (await import("./folder")).readLocal;
  const { pack, manifest, bodies, replayPrefix } = plan;
  const size = total(pack);
  let bytes = 0, last = 0, i = 0;
  const stop = new AbortController();
  const request = AbortSignal.any([signal, stop.signal]);
  const progress = () => update({ status: "downloading", bytes, total: size });
  progress();

  // Map every chunk pose and telemetry URL so each verified pair is decoded
  // with decodeChunk() before publication (#76).
  const chunkByUrl = new Map<string, { index: number; role: "pose" | "telemetry"; chunk: ReplayChunk }>();
  for (let idx = 0; idx < manifest.chunks.length; idx++) {
    const chunk = manifest.chunks[idx];
    chunkByUrl.set(replayPrefix + chunk.path, { index: idx, role: "pose", chunk });
    chunkByUrl.set(replayPrefix + chunk.telemetry.path, { index: idx, role: "telemetry", chunk });
  }
  const pendingChunks = new Map<number, { role: "pose" | "telemetry"; file: Asset; body: Body; cached: boolean }>();
  const decodedChunks = new Set<number>();

  async function transfer() {
    while (i < pack.files.length) {
      request.throwIfAborted();
      const file = pack.files[i++];
      const local = folder && readLocal && file.url.startsWith(replayPrefix);
      const cachedBytes = await verified(files, file);
      let body: Body | undefined;
      if (local || !cachedBytes) {
        // Verify selected bytes even when a prior revision has this digest.
        body = bodies.get(file.url) ?? (local
          ? await readLocal(folder, file.url.slice(replayPrefix.length), request)
          : await fetchBytes(file.url, file.bytes, request, !!folder, pack.source));
        if (body.bytes.length !== file.bytes || await sha256(body.bytes) !== file.sha256) {
          throw new Error(`${new URL(file.url).pathname.split("/").at(-1)} failed its integrity check.`);
        }
      }
      request.throwIfAborted();
      bodies.delete(file.url);

      const chunkInfo = chunkByUrl.get(file.url);
      if (chunkInfo) {
        const chunkBody: Body = body ?? { bytes: cachedBytes!, type: "application/octet-stream" };
        const mate = pendingChunks.get(chunkInfo.index);
        if (!mate) {
          pendingChunks.set(chunkInfo.index, {
            role: chunkInfo.role,
            file,
            body: chunkBody,
            cached: !!cachedBytes,
          });
        } else {
          pendingChunks.delete(chunkInfo.index);
          const poseBytes = mate.role === "pose" ? mate.body.bytes : chunkBody.bytes;
          const telemetryBytes = mate.role === "telemetry" ? mate.body.bytes : chunkBody.bytes;
          decodeChunkPair(manifest, chunkInfo.chunk, poseBytes, telemetryBytes);
          decodedChunks.add(chunkInfo.index);
          request.throwIfAborted();
          if (!mate.cached) await store(files, mate.file, mate.body);
          if (!cachedBytes && body) await store(files, file, body);
        }
      } else if (!cachedBytes && body) {
        await store(files, file, body);
      }

      request.throwIfAborted();
      bytes += file.bytes;
      if (performance.now() - last >= 60 || bytes === size) {
        last = performance.now();
        progress();
      }
    }
  }

  const tasks = Array.from({ length: 4 }, transfer);
  try {
    await Promise.all(tasks);
  } catch (error) {
    stop.abort();
    await Promise.allSettled(tasks);
    throw error;
  }

  if (decodedChunks.size !== manifest.chunks.length || pendingChunks.size > 0) {
    throw new Error("Incomplete replay chunk validation.");
  }
}

async function withCircuitTryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(`stint-pack:${key}`, { mode: "exclusive", ifAvailable: true }, async lease => {
      if (!lease) throw new Error("Another download is active for this circuit.");
      return fn();
    }) as Promise<T>;
  }
  return withCircuitLock(key, fn);
}

export async function download(id: string, signal: AbortSignal, update: (state: State) => void,
  folder?: Folder | (() => Promise<Folder>)) {
  signal.throwIfAborted();
  const key = id.replace(/^preview-/, "");
  // Strict lock ordering: Maintenance (shared) -> Circuit (exclusive) -> Content (exclusive).
  // Acquire the circuit lease before expensive native motion fitting so a second
  // tab cannot start another import or replace a pack mid-conversion (#61, #74).
  await withMaintenanceLock("shared", async () => {
    signal.throwIfAborted();
    await withCircuitTryLock(key, async () => {
      signal.throwIfAborted();
      await save(id, signal, update, typeof folder === "function" ? await folder() : folder);
    });
  });
}
