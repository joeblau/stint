import { sha256 } from "@stint/replay-core/hash";
import { withMaintenanceLock } from "./lock";

export const DB_NAME = "stint-db-v2";
const MAINTENANCE_EPOCH_KEY = "stint:maintenance-epoch-v1";
let connection: Promise<IDBDatabase> | undefined;
let connectionFactory: IDBFactory | undefined;
let memoryMaintenanceEpoch = 0;
let epochStorageRef: Storage | undefined;

function getEpochStorage(): Storage | undefined {
  try {
    const storage = globalThis.localStorage;
    if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
      return storage;
    }
  } catch {
    // localStorage may be unavailable in workers or restricted contexts.
  }
  return undefined;
}

/** Read the persisted cross-tab maintenance/clear epoch counter (with an
 * in-memory fallback when localStorage is unavailable). */
export function readMaintenanceEpoch(): number {
  const storage = getEpochStorage();
  if (storage !== epochStorageRef) {
    epochStorageRef = storage;
    if (storage) memoryMaintenanceEpoch = 0;
  }
  if (storage) {
    try {
      const raw = storage.getItem(MAINTENANCE_EPOCH_KEY);
      const parsed = raw !== null ? Number(raw) : 0;
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return Math.max(parsed, memoryMaintenanceEpoch);
      }
    } catch {
      // Fall through to in-memory counter if storage reads fail.
    }
  }
  return memoryMaintenanceEpoch;
}

/** Advance and persist the cross-tab maintenance/clear epoch counter.
 * Call while holding `withMaintenanceLock("exclusive", ...)`. */
export function bumpMaintenanceEpoch(): number {
  const next = readMaintenanceEpoch() + 1;
  memoryMaintenanceEpoch = next;
  const storage = getEpochStorage();
  if (storage) {
    try {
      storage.setItem(MAINTENANCE_EPOCH_KEY, String(next));
    } catch {
      // Retain in-memory epoch when storage writes are blocked.
    }
  }
  return next;
}

/** Also opened by the service worker (read-only, after migration). */
export function openDB(): Promise<IDBDatabase> {
  if (connection && connectionFactory !== globalThis.indexedDB) {
    connection = undefined;
  }
  connectionFactory = globalThis.indexedDB;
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
  /** Unique write generation used for compare-and-delete corrupt-cache repair. */
  generation?: string;
}
interface HTTPEntry extends HTTPMetadata {
  body?: Blob | ArrayBuffer;
}

function nextGeneration(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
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
// Web Locks are unavailable, writes use a single IndexedDB transaction and
// corrupt-cache repair uses generation compare-and-delete.
async function cacheLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  return locks && typeof locks.request === "function" ? locks.request(http, fn) : fn();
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
    await remove(key, entry);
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
  if (oldFile && oldFile !== entry?.file) await unlink(oldFile);
  for (const item of plan!.removed) await unlink(item.file);
  // A Worker can be terminated between writing a file and committing its
  // reference. Recover such files on a storage inspection, under the lock.
  if (!entry && typeof navigator !== "undefined" && navigator.locks) {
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

export interface SaveCacheOptions {
  /** Abort the write if a Clear All bumped the maintenance epoch after the fetch started (#74). */
  expectedEpoch?: number;
  /** Caller already holds the maintenance lock (shared or exclusive). */
  hasMaintenanceLock?: boolean;
}

export async function saveCache(url: string, body: ArrayBuffer, options?: SaveCacheOptions) {
  const bytes = body.byteLength;
  if (!bytes || bytes > MAX_HTTP_BYTES) return;
  const view = new Uint8Array(body);
  let i = 0;
  while (i < bytes && view[i] <= 32) i++;
  if (view[i++] === 91) {
    while (i < bytes && view[i] <= 32) i++;
    if (view[i] === 93) return;
  }
  const expectedEpoch = options?.expectedEpoch ?? readMaintenanceEpoch();
  const urlHash = await hash(url);
  // Strict lock ordering: Maintenance (shared) -> Resource (cacheLock) (#74).
  const run = () => cacheLock(async () => {
    if (readMaintenanceEpoch() !== expectedEpoch) return;
    const directory = typeof navigator !== "undefined" && navigator.locks && typeof navigator.storage?.getDirectory === "function"
      ? () => cacheDirectory(true) : undefined;
    const payload = await stageHTTPBody(body, directory);
    const now = Date.now();
    const generation = nextGeneration();
    try {
      await trim({ urlHash, ...payload, bytes, storedAt: now, fetchedAt: now, generation });
    } catch (error) {
      await unlink(payload.file);
      throw error;
    }
  });
  if (options?.hasMaintenanceLock) return run();
  return withMaintenanceLock("shared", run);
}

export const cacheSize = () => cacheLock(() => trim());

async function remove(key: string, expected?: Pick<HTTPMetadata, "generation" | "file" | "fetchedAt" | "storedAt">) {
  const tx = (await openDB()).transaction(http, "readwrite");
  const store = tx.objectStore(http);
  const prev = store.get(key);
  let staleFile: string | undefined;
  prev.onsuccess = () => {
    const current: HTTPEntry | undefined = prev.result;
    if (!current) return;
    if (expected) {
      const same = expected.generation !== undefined
        ? current.generation === expected.generation
        : current.generation === undefined &&
          current.file === expected.file &&
          (current.fetchedAt ?? current.storedAt) === (expected.fetchedAt ?? expected.storedAt);
      if (!same) return;
    }
    staleFile = current.file;
    store.delete(key);
  };
  await committed(tx);
  await unlink(staleFile);
}

export async function invalidateCache(url: string) {
  const key = await hash(url);
  return cacheLock(() => remove(key));
}

export function isNotFoundError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === "NotFoundError";
}

export function isOpfsUnavailableError(error: unknown): boolean {
  return error instanceof DOMException && ["UnknownError", "SecurityError", "NotAllowedError"].includes(error.name);
}

/** WebKit private profiles may expose getDirectory but reject it with
 * UnknownError. Such profiles use IndexedDB/Cache entirely. Only treat
 * failure to open OPFS as unavailable, never a failed deletion. */
export async function cleanupRoot() {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return;
  try {
    return await navigator.storage.getDirectory();
  } catch (error) {
    if (isOpfsUnavailableError(error)) return;
    throw error;
  }
}

export async function clearCache(options?: { hasMaintenanceLock?: boolean }) {
  const run = () => cacheLock(async () => {
    const db = await openDB();
    const existing = await read<HTTPEntry[]>(db.transaction(http, "readonly").objectStore(http).getAll());
    const hadOpfsFiles = existing.some(entry => typeof entry?.file === "string" && entry.file.length > 0);
    const hasGetDir = typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
    if (hasGetDir) {
      const root = hadOpfsFiles ? await navigator.storage.getDirectory() : await cleanupRoot();
      if (root) {
        try {
          const stint = await root.getDirectoryHandle("stint");
          await stint.removeEntry("openf1", { recursive: true });
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
      }
    } else if (hadOpfsFiles) {
      throw new Error("OPFS unavailable to clear cached OpenF1 files.");
    }
    const tx = db.transaction(http, "readwrite");
    tx.objectStore(http).clear();
    await committed(tx);
  });
  if (options?.hasMaintenanceLock) return run();
  return withMaintenanceLock("shared", run);
}
