import type { Asset, Body, Pack } from "./inventory";
import { openDB, committed, read } from "./db";

const LEGACY = "stint-packs-v1";
export const FILES = "stint-content-v1";
export const INDEX = "stint-packs-v2";
const contentKey = (hash: string) => "/stint/_content/" + hash;

export interface PackRecord {
  id: string;
  saved?: Pack;
  draft?: Pack;
  importing?: Pack;
  updatedAt?: number;
  verifiedAt?: number;
  exclusiveBytes?: number;
  totalBytes?: number;
}

interface BlobRecord {
  sha256: string;
  bytes: number;
  backend: "opfs" | "cache";
  contentType: string;
  refs: string[];
}

export async function lock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request(name, fn) : fn();
}

async function directory(create = false) {
  const root = await navigator.storage.getDirectory();
  const stint = await root.getDirectoryHandle("stint", { create });
  return stint.getDirectoryHandle("content", { create });
}

async function opfsFile(hash: string) {
  const handle = await (await directory()).getFileHandle(hash);
  return handle.getFile();
}

export async function content(cache: Cache, hash: string) {
  const local = await cache.match(contentKey(hash));
  return local ?? await opfsFile(hash).catch(() => undefined);
}

export async function storedHashes(cache: Cache) {
  const hashes = new Set((await cache.keys()).map(key => key.url.slice(-64)));
  try {
    const dir = await directory();
    const iterable = dir as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
    for await (const hash of iterable.keys()) hashes.add(hash);
  } catch { /* The Cache API remains available without OPFS. */ }
  return hashes;
}

export async function store(cache: Cache, file: Asset, body: Body) {
  let backend: BlobRecord["backend"] = "cache";
  if (file.bytes > 65_536 && typeof navigator.storage?.getDirectory === "function") {
    try {
      const handle = await (await directory(true)).getFileHandle(file.sha256, { create: true });
      const writer = await handle.createWritable();
      try {
        await writer.write(body.bytes);
        await writer.close();
        backend = "opfs";
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "QuotaExceededError") throw error;
    }
  }
  if (backend === "cache") {
    await cache.put(contentKey(file.sha256), new Response(body.bytes, {
      headers: { "Content-Type": body.type, "Content-Length": String(file.bytes), "X-Content-Type-Options": "nosniff" },
    }));
  } else await cache.delete(contentKey(file.sha256));
  const tx = (await openDB()).transaction("blobs", "readwrite");
  const blobs = tx.objectStore("blobs");
  const lookup = blobs.get(file.sha256);
  lookup.onsuccess = () => {
    if (lookup.result) blobs.put({ ...lookup.result, backend, contentType: body.type });
  };
  await committed(tx);
}

/** Rebuild ref counts from the small metadata tables in one transaction.
 * Register every pending blob before transferring so simultaneous tabs
 * can never prune an object another download has begun using. */
async function update(change: (packs: Map<string, PackRecord>) => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const tx = (await openDB()).transaction(["packs", "blobs"], "readwrite");
  const cancel = () => { try { tx.abort(); } catch { /* Already committed. */ } };
  if (signal?.aborted) { tx.abort(); signal.throwIfAborted(); }
  signal?.addEventListener("abort", cancel, { once: true });
  const packs = tx.objectStore("packs"), blobs = tx.objectStore("blobs");
  const oldPacks = packs.getAll(), oldBlobs = blobs.getAll();
  const prune = new Set<string>();
  oldBlobs.onsuccess = () => {
    const rows = new Map<string, PackRecord>(oldPacks.result.map(row => [row.id, row]));
    const previous = new Map<string, BlobRecord>(oldBlobs.result.map(blob => [blob.sha256, blob]));
    const refs = new Map<string, BlobRecord>();
    const contentByPack = new Map<string, Set<BlobRecord>>();
    change(rows);
    for (const row of rows.values()) {
      const used = new Set<BlobRecord>();
      contentByPack.set(row.id, used);
      for (const pack of [row.saved, row.draft, row.importing]) {
        for (const file of pack?.files ?? []) {
          const hash = file.sha256;
          const existing = previous.get(hash);
          const blob = refs.get(hash) ?? {
            sha256: hash, bytes: file.bytes, refs: [] as string[],
            backend: existing?.backend ?? "cache", contentType: existing?.contentType ?? "application/octet-stream",
          };
          if (!used.has(blob)) blob.refs.push(row.id);
          used.add(blob);
          refs.set(hash, blob);
        }
      }
    }
    for (const hash of previous.keys()) {
      if (!refs.has(hash)) { blobs.delete(hash); prune.add(hash); }
    }
    for (const blob of refs.values()) blobs.put(blob);
    for (const row of oldPacks.result) if (!rows.has(row.id)) packs.delete(row.id);
    for (const row of rows.values()) {
      const used = [...contentByPack.get(row.id)!];
      row.totalBytes = used.reduce((n, blob) => n + blob.bytes, 0);
      row.exclusiveBytes = used.reduce((n, blob) => n + (blob.refs.length === 1 ? blob.bytes : 0), 0);
      packs.put(row);
    }
  };
  try { await committed(tx); } finally { signal?.removeEventListener("abort", cancel); }
  if (prune.size) {
    // Once the pointer has changed cleanup cannot safely roll it back.
    const cache = await caches.open(FILES).catch(() => undefined);
    const dir = await directory().catch(() => undefined);
    for (const hash of prune) {
      await cache?.delete(contentKey(hash)).catch(() => {});
      await dir?.removeEntry(hash).catch(() => {});
    }
  }
}

let migrated: Promise<void> | undefined;
export function migrate() {
  return migrated ??= lock(INDEX, async () => {
    await openDB();
    if (!(await caches.has(LEGACY))) return;
    const legacy = await caches.open(LEGACY);
    const rows: PackRecord[] = await Promise.all((await legacy.matchAll()).map(response => response.json()));
    if (rows.length) await update(packs => {
      for (const row of rows) {
        const id = (row.saved ?? row.draft)?.source === "preview" ? "preview-" + row.id : row.id;
        if (!packs.has(id)) packs.set(id, { ...row, id });
      }
    });
    await caches.delete(LEGACY);
  }).catch(error => { migrated = undefined; throw error; });
}

export async function records(): Promise<PackRecord[]> {
  await migrate();
  return read((await openDB()).transaction("packs").objectStore("packs").getAll());
}

export async function commit(id: string, next?: PackRecord, signal?: AbortSignal) {
  await lock(INDEX, () => update(rows => {
    if (next) rows.set(id, { ...next, updatedAt: Date.now() });
    else rows.delete(id);
  }, signal));
}
