import { dataUrl } from "@stint/replay-core/assets";
import { trackHashes } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { replayIdentity } from "@stint/replay-core/history/wire";
import { commit, content, FILES, INDEX, lock, records, store, storedHashes } from "./content";
import type { Asset, Pack } from "./inventory";
import type { Folder } from "./folder";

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
  try {
    const rows = await records();
    if (!rows.length) return [];
    const existing = await storedHashes(await caches.open(FILES));
    return rows.filter(row => row.saved || row.draft).map(({ id, saved, draft, verifiedAt, totalBytes, exclusiveBytes }) => {
      const { id: circuit, year } = replayIdentity(id.replace(/^preview-/, ""));
      const details = { totalBytes, exclusiveBytes };
      const suffix = "/tracks/" + circuit + ".json";
      const current = saved && (saved.year ?? year) === year && (saved.circuitId ?? circuit) === circuit &&
        saved.files.some(file => file.url.endsWith(suffix) && file.sha256 === trackHashes[circuit]);
      if (current && saved && saved.files.every(file => existing.has(file.sha256))) {
        const bytes = total(saved);
        return { id, ...details, state: { status: "saved", bytes, total: bytes, imported: saved.imported, streams: saved.streams, missing: saved.missing, source: saved.source, revision: saved.revision, verifiedAt }, source: saved.source, revision: saved.revision };
      }
      const partial = (draft ?? saved)!;
      const bytes = partial.files.reduce((sum, file) => existing.has(file.sha256) ? sum + file.bytes : sum, 0);
      return {
        id, ...details, state: { imported: partial.imported, source: partial.source, revision: partial.revision,
          status: "partial", bytes, total: total(partial),
          ...(partial.imported && { error: "Choose the converted folder in Settings to repair this replay." }),
        },
      };
    });
  } catch {
    // Denying site storage should leave network playback working.
    return [];
  }
}

export async function erase(id: string) {
  const key = id.replace(/^preview-/, "");
  await lock(INDEX + "/" + key, async () => {
    const rows = await records();
    // The viewer may have streamed some chunks before this download.
    const runtime = await caches.open("stint-runtime-v1");
    const prefix = new URL(dataUrl("replays/" + key + "/"), location.origin).href;
    const row = rows.find(row => row.id === id);
    const originalRoot = row?.saved?.dataRoot ?? row?.draft?.dataRoot;
    const original = originalRoot && originalRoot + "replays/" + key + "/";
    for (const request of await runtime.keys()) {
      if (request.url.startsWith(prefix) || (original && request.url.startsWith(original))) await runtime.delete(request);
    }
    await commit(id);
  });
}

async function verified(cache: Cache, asset: Asset) {
  const existing = await content(cache, asset.sha256);
  if (!existing) return false;
  const bytes = new Uint8Array(await existing.arrayBuffer());
  return bytes.length === asset.bytes && await sha256(bytes) === asset.sha256;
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
  const rows = await records();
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
  const previous = rows.find(row => row.id === id);
  if (!folder && previous?.saved?.imported) throw new Error("Choose the converted folder in Settings again.");
  if (folder) {
    await requireShell(pack.shell!, signal);
    await checkSpace(files, pack);
    signal.throwIfAborted();
    await commit(id, { ...previous, id, importing: pack });
  } else {
    await commit(id, { id, saved: previous?.saved, verifiedAt: previous?.verifiedAt, draft: pack });
    await checkSpace(files, pack);
  }
  try {
    await transferFiles(files, plan, signal, update, folder);
    if (pack.shell) await requireShell(pack.shell, signal);
    signal.throwIfAborted();
    await commit(id, { id, saved: pack, verifiedAt: Date.now() }, signal);
  } catch (error) {
    // A folder is a one-use capability. Never convert an interrupted import
    // to a network-resumable draft or discard a previously playable version.
    if (folder) await commit(id, previous);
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
  const { pack, bodies, replayPrefix } = plan;
  const size = total(pack);
  let bytes = 0, last = 0, i = 0;
  const stop = new AbortController();
  const request = AbortSignal.any([signal, stop.signal]);
  const progress = () => update({ status: "downloading", bytes, total: size });
  progress();

  async function transfer() {
    while (i < pack.files.length) {
      request.throwIfAborted();
      const file = pack.files[i++];
      const local = folder && readLocal && file.url.startsWith(replayPrefix);
      const cached = await verified(files, file);
      if (local || !cached) {
        // Verify selected bytes even when a prior revision has this digest.
        const body = bodies.get(file.url) ?? (local
          ? await readLocal(folder, file.url.slice(replayPrefix.length), request)
          : await fetchBytes(file.url, file.bytes, request, !!folder, pack.source));
        if (body.bytes.length !== file.bytes || await sha256(body.bytes) !== file.sha256) {
          throw new Error(`${new URL(file.url).pathname.split("/").at(-1)} failed its integrity check.`);
        }
        request.throwIfAborted();
        if (!cached) await store(files, file, body);
      }
      request.throwIfAborted();
      bodies.delete(file.url);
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
}

export async function download(id: string, signal: AbortSignal, update: (state: State) => void,
  folder?: Folder | (() => Promise<Folder>)) {
  signal.throwIfAborted();
  // Acquire the circuit lease before expensive native motion fitting. A
  // second tab cannot start another import or replace a pack mid-conversion.
  const write = async () => save(id, signal, update, typeof folder === "function" ? await folder() : folder);
  if (!navigator.locks) return write();
  await navigator.locks.request(INDEX + "/" + id.replace(/^preview-/, ""), { ifAvailable: true }, async lease => {
    if (!lease) throw new Error("Another download is active for this circuit.");
    await write();
  });
}
