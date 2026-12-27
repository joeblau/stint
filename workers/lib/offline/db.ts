import { sha256 } from "@stint/replay-core/hash";

export const DB_NAME = "stint-db-v2";
let connection: Promise<IDBDatabase> | undefined;

/** Also opened by the service worker (read-only, after migration). */
export function openDB(): Promise<IDBDatabase> {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("packs", { keyPath: "id" });
      db.createObjectStore("blobs", { keyPath: "sha256" });
      db.createObjectStore("derived_motion", { keyPath: "replaySha256" });
      db.createObjectStore("custom_audio", { keyPath: "slot" });
      const cache = db.createObjectStore("openf1_cache", { keyPath: "urlHash" });
      cache.createIndex("storedAt", "storedAt");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { connection = undefined; db.close(); };
      db.onclose = () => { connection = undefined; };
      resolve(db);
    };
  }).catch(error => { connection = undefined; throw error; });
}

export function read<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function committed(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Storage update interrupted."));
  });
}

export const MAX_HTTP_BYTES = 512_000_000;
export const CACHE_TTL = 86_400_000;
const http = "openf1_cache";
const hash = (url: string) => sha256(new TextEncoder().encode(url));

interface HTTPMetadata {
  urlHash: string;
  /** Existing v1 index. Updated on hits, without extending the TTL. */
  storedAt: number;
  fetchedAt?: number;
  bytes: number;
  file?: string;
}
interface HTTPEntry extends HTTPMetadata {
  body?: Blob | ArrayBuffer;
}

const expired = (entry: HTTPMetadata, now: number) => now - (entry.fetchedAt ?? entry.storedAt) >= CACHE_TTL;

/** The storedAt index supplies last-access order. An expired recent hit must
 * not evict a fresher response that happens to have been read less recently. */
export function cachePlan(newestFirst: readonly HTTPMetadata[], now: number) {
  const removed: HTTPMetadata[] = [];
  const retained = new Set<string>();
  let total = 0, full = false;
  for (const item of newestFirst) {
    if (!expired(item, now)) {
      full ||= total + item.bytes > MAX_HTTP_BYTES;
      if (!full) {
        if (item.file) retained.add(item.file);
        total += item.bytes;
        continue;
      }
    }
    removed.push(item);
  }
  return { total, removed, retained };
}

async function cacheDirectory(create = false) {
  const root = await navigator.storage.getDirectory();
  const stint = await root.getDirectoryHandle("stint", { create });
  return stint.getDirectoryHandle("openf1", { create });
}

// Serialize publication and orphan collection across tabs and workers. Where
// Web Locks are unavailable, writes use a single IndexedDB transaction.
function cacheLock<T>(fn: () => Promise<T>) {
  return navigator.locks ? navigator.locks.request(http, fn) : fn();
}

async function unlink(file?: string) {
  if (!file) return;
  try { await (await cacheDirectory()).removeEntry(file); }
  catch { /* Already evicted by the browser, or pending the next sweep. */ }
}

export async function openCache(url: string): Promise<ArrayBuffer | undefined> {
  const key = await hash(url);
  return cacheLock(async () => {
    const tx = (await openDB()).transaction(http, "readwrite");
    const store = tx.objectStore(http);
    const request = store.get(key);
    const now = Date.now();
    let entry: HTTPEntry | undefined, stale: string | undefined;
    request.onsuccess = () => {
      const item: HTTPEntry | undefined = request.result;
      if (!item) return;
      if (expired(item, now)) {
        store.delete(key);
        stale = item.file;
      } else {
        entry = item;
        store.put({ ...item, fetchedAt: item.fetchedAt ?? item.storedAt, storedAt: now });
      }
    };
    await committed(tx);
    await unlink(stale);
    if (!entry) return;
    try {
      let body = entry.body;
      if (entry.file) {
        const dir = await cacheDirectory();
        const file = await dir.getFileHandle(entry.file);
        body = await file.getFile();
      }
      const bytes = body instanceof Blob ? await body.arrayBuffer() : body;
      if (bytes?.byteLength === entry.bytes) return bytes;
    } catch { /* Inconsistent OPFS entry. Refetch rather than using damaged data. */ }
    await remove(key);
    return undefined;
  });
}

/** Commit the new reference and eviction decisions atomically. Only small
 * metadata survives the cursor, including on legacy IndexedDB-only devices. */
async function trim(entry?: HTTPEntry) {
  const tx = (await openDB()).transaction(http, "readwrite");
  const store = tx.objectStore(http);
  let oldFile: string | undefined;
  if (entry) {
    const prev = store.get(entry.urlHash);
    prev.onsuccess = () => { oldFile = prev.result?.file; };
    store.put(entry);
  }
  const request = store.index("storedAt").openCursor(null, "prev");
  const rows: HTTPMetadata[] = [];
  let plan: ReturnType<typeof cachePlan>;
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) {
      plan = cachePlan(rows, Date.now());
      for (const item of plan.removed) store.delete(item.urlHash);
      return;
    }
    const { body: _body, ...item } = cursor.value as HTTPEntry;
    rows.push(item);
    cursor.continue();
  };
  await committed(tx);
  await unlink(oldFile);
  for (const item of plan!.removed) await unlink(item.file);
  // A Worker can be terminated between writing a file and committing its
  // reference. Recover such files on a storage inspection, under the lock.
  if (!entry && navigator.locks) {
    try {
      const dir = await cacheDirectory();
      const iterable = dir as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
      for await (const name of iterable.keys()) if (!plan!.retained.has(name)) await dir.removeEntry(name);
    } catch { /* OPFS may be unavailable in private browsing. */ }
  }
  return plan!.total;
}

/** Stage an immutable object before publishing its reference in IndexedDB.
 * A failed file write leaves the previous version readable. */
export async function stageHTTPBody(body: ArrayBuffer, directory?: () => Promise<FileSystemDirectoryHandle>) {
  if (directory) {
    const file = crypto.randomUUID();
    let dir: FileSystemDirectoryHandle | undefined;
    try {
      dir = await directory();
      const handle = await dir.getFileHandle(file, { create: true });
      const writer = await handle.createWritable();
      try {
        await writer.write(body);
        await writer.close();
        return { file };
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
    } catch { await dir?.removeEntry(file).catch(() => {}); }
  }
  return { body: new Blob([body]) };
}

export async function saveCache(url: string, body: ArrayBuffer) {
  const bytes = body.byteLength;
  if (!bytes || bytes > MAX_HTTP_BYTES) return;
  const view = new Uint8Array(body);
  let i = 0;
  while (i < bytes && view[i] <= 32) i++;
  if (view[i++] === 91) {
    while (i < bytes && view[i] <= 32) i++;
    if (view[i] === 93) return;
  }
  const urlHash = await hash(url);
  await cacheLock(async () => {
    const directory = navigator.locks && typeof navigator.storage?.getDirectory === "function"
      ? () => cacheDirectory(true) : undefined;
    const payload = await stageHTTPBody(body, directory);
    const now = Date.now();
    try {
      await trim({ urlHash, ...payload, bytes, storedAt: now, fetchedAt: now });
    } catch (error) {
      await unlink(payload.file);
      throw error;
    }
  });
}

export const cacheSize = () => cacheLock(() => trim());

async function remove(key: string) {
  const tx = (await openDB()).transaction(http, "readwrite");
  const store = tx.objectStore(http);
  const prev = store.get(key);
  store.delete(key);
  await committed(tx);
  await unlink(prev.result?.file);
}

export async function invalidateCache(url: string) {
  const key = await hash(url);
  return cacheLock(() => remove(key));
}

/** WebKit private profiles may expose getDirectory but reject it with
 * UnknownError. Such profiles use IndexedDB/Cache entirely. Only treat
 * failure to open OPFS as unavailable, never a failed deletion. */
export async function cleanupRoot() {
  if (!navigator.storage?.getDirectory) return;
  try {
    return await navigator.storage.getDirectory();
  } catch (error) {
    if (error instanceof DOMException && ["UnknownError", "SecurityError", "NotAllowedError"].includes(error.name)) return;
    throw error;
  }
}

export async function clearCache() {
  return cacheLock(async () => {
    const tx = (await openDB()).transaction(http, "readwrite");
    tx.objectStore(http).clear();
    await committed(tx);
    const root = await cleanupRoot();
    if (!root) return;
    try {
      const stint = await root.getDirectoryHandle("stint");
      await stint.removeEntry("openf1", { recursive: true });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  });
}
