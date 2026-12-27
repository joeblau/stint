import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { trackHashes } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import {
  clearAllContent,
  commit,
  FILES,
  LEGACY,
  migrate,
  mutatePack,
  PackConflictError,
  prunePendingBlobs,
  records,
  store,
  type BlobRecord,
  type PackRecord,
} from "../../lib/offline/content";
import { bumpMaintenanceEpoch, openCache, openDB, read, readMaintenanceEpoch, saveCache } from "../../lib/offline/db";
import { inspectFolder, validateFolderChunks, type Folder } from "../../lib/offline/folder";
import type { Pack } from "../../lib/offline/inventory";
import { withMaintenanceLock } from "../../lib/offline/lock";
import { canonical } from "../../lib/offline/portable";
import { download, erase, library } from "../../lib/offline/storage";
import {
  beginExternalJob,
  clearOfflineStorage,
  currentMaintenanceEpoch,
  run,
  saveHistorical,
  subscribeOffline,
} from "../../lib/offline";
import * as musicStore from "../../lib/audio/music-store";

// ---------------------------------------------------------------------------
// Minimal deterministic in-memory browser storage harness (IDB, Cache, OPFS,
// BroadcastChannel, localStorage, ServiceWorker controller) for unit testing.
// ---------------------------------------------------------------------------

type IDBStoreData = Map<IDBValidKey, unknown>;

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") return value;
  if (value instanceof Blob) return value;
  return structuredClone(value);
}

class FakeIDBRequest<T = unknown> {
  result!: T;
  error: DOMException | null = null;
  readyState: "pending" | "done" = "pending";
  onsuccess: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onupgradeneeded: ((ev: Event) => void) | null = null;
  transaction: FakeIDBTransaction | null = null;
}

class FakeObjectStore {
  constructor(
    readonly name: string,
    readonly keyPath: string,
    readonly data: IDBStoreData,
    readonly indexes: Map<string, string>,
    private readonly tx: FakeIDBTransaction,
  ) {}

  private keyOf(value: unknown): IDBValidKey {
    return (value as Record<string, IDBValidKey>)[this.keyPath];
  }

  get(key: IDBValidKey): IDBRequest {
    const req = new FakeIDBRequest();
    this.tx.enqueue(() => {
      const found = this.data.get(key);
      req.result = found === undefined ? undefined : cloneValue(found);
      req.readyState = "done";
      req.onsuccess?.(new Event("success"));
    });
    return req as unknown as IDBRequest;
  }

  getAll(): IDBRequest {
    const req = new FakeIDBRequest<unknown[]>();
    this.tx.enqueue(() => {
      req.result = [...this.data.values()].map(v => cloneValue(v));
      req.readyState = "done";
      req.onsuccess?.(new Event("success"));
    });
    return req as unknown as IDBRequest;
  }

  put(value: unknown): IDBRequest {
    const req = new FakeIDBRequest();
    this.tx.assertWritable();
    const copy = cloneValue(value);
    const key = this.keyOf(copy);
    this.tx.enqueue(() => {
      this.tx.snapshotStore(this.name, this.data);
      this.data.set(key, copy);
      this.tx.onPutHook?.(this.name, copy);
      req.result = key;
      req.readyState = "done";
      req.onsuccess?.(new Event("success"));
    });
    return req as unknown as IDBRequest;
  }

  delete(key: IDBValidKey): IDBRequest {
    const req = new FakeIDBRequest();
    this.tx.assertWritable();
    this.tx.enqueue(() => {
      this.tx.snapshotStore(this.name, this.data);
      this.data.delete(key);
      req.result = undefined;
      req.readyState = "done";
      req.onsuccess?.(new Event("success"));
    });
    return req as unknown as IDBRequest;
  }

  clear(): IDBRequest {
    const req = new FakeIDBRequest();
    this.tx.assertWritable();
    this.tx.enqueue(() => {
      this.tx.snapshotStore(this.name, this.data);
      this.data.clear();
      req.result = undefined;
      req.readyState = "done";
      req.onsuccess?.(new Event("success"));
    });
    return req as unknown as IDBRequest;
  }

  createIndex(name: string, keyPath: string) {
    this.indexes.set(name, keyPath);
    return {};
  }

  index(name: string) {
    const keyPath = this.indexes.get(name);
    if (!keyPath) throw new DOMException(`Missing index ${name}`, "NotFoundError");
    return {
      openCursor: (_range?: unknown, direction: "next" | "prev" = "next") => {
        const req = new FakeIDBRequest();
        this.tx.enqueue(() => {
          const items = [...this.data.values()]
            .map(v => cloneValue(v))
            .sort((a, b) => {
              const av = (a as Record<string, number>)[keyPath] ?? 0;
              const bv = (b as Record<string, number>)[keyPath] ?? 0;
              return direction === "prev" ? bv - av : av - bv;
            });
          let idx = 0;
          const step = () => {
            if (this.tx.aborted) return;
            if (idx >= items.length) {
              req.result = null;
              req.readyState = "done";
              req.onsuccess?.(new Event("success"));
              return;
            }
            const value = items[idx++];
            req.result = {
              value,
              continue: () => this.tx.enqueue(step),
            };
            req.readyState = "done";
            req.onsuccess?.(new Event("success"));
          };
          step();
        });
        return req as unknown as IDBRequest;
      },
    };
  }
}

class FakeIDBTransaction {
  error: DOMException | null = null;
  aborted = false;
  oncomplete: ((ev: Event) => void) | null = null;
  onabort: ((ev: Event) => void) | null = null;
  private queue: Array<() => void> = [];
  private snapshots = new Map<string, IDBStoreData>();
  private scheduled = false;
  private finished = false;

  constructor(
    private readonly db: FakeIDBDatabase,
    private readonly storeNames: string[],
    readonly mode: IDBTransactionMode,
    readonly onPutHook?: (storeName: string, value: unknown) => void,
  ) {}

  assertWritable() {
    if (this.mode !== "readwrite") throw new DOMException("Readonly transaction", "ReadOnlyError");
  }

  snapshotStore(name: string, data: IDBStoreData) {
    if (!this.snapshots.has(name)) {
      this.snapshots.set(name, new Map(data));
    }
  }

  objectStore(name: string): IDBObjectStore {
    if (!this.storeNames.includes(name)) throw new DOMException(`Store ${name} not in transaction`, "NotFoundError");
    const spec = this.db.stores.get(name);
    if (!spec) throw new DOMException(`Missing store ${name}`, "NotFoundError");
    return new FakeObjectStore(name, spec.keyPath, spec.data, spec.indexes, this) as unknown as IDBObjectStore;
  }

  enqueue(fn: () => void) {
    this.queue.push(fn);
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.drain());
    }
  }

  private drain() {
    while (this.queue.length && !this.aborted) {
      const fn = this.queue.shift()!;
      try {
        fn();
      } catch (err) {
        this.error = err instanceof DOMException ? err : new DOMException(String(err), "AbortError");
        this.abort();
        return;
      }
    }
    if (!this.aborted && !this.finished) {
      this.finished = true;
      this.oncomplete?.(new Event("complete"));
    }
  }

  abort() {
    if (this.finished || this.aborted) return;
    this.aborted = true;
    this.finished = true;
    for (const [name, snap] of this.snapshots) {
      const spec = this.db.stores.get(name);
      if (spec) {
        spec.data.clear();
        for (const [k, v] of snap) spec.data.set(k, v);
      }
    }
    this.error ??= new DOMException("Transaction aborted.", "AbortError");
    this.onabort?.(new Event("abort"));
  }
}

class FakeIDBDatabase {
  stores = new Map<string, { keyPath: string; data: IDBStoreData; indexes: Map<string, string> }>();
  onversionchange: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onPutHook?: (storeName: string, value: unknown) => void;

  createObjectStore(name: string, options: { keyPath: string }) {
    const spec = { keyPath: options.keyPath, data: new Map<IDBValidKey, unknown>(), indexes: new Map<string, string>() };
    this.stores.set(name, spec);
    return {
      createIndex(indexName: string, keyPath: string) {
        spec.indexes.set(indexName, keyPath);
      },
    };
  }

  transaction(storeNames: string | string[], mode: IDBTransactionMode = "readonly"): IDBTransaction {
    const list = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new FakeIDBTransaction(this, list, mode, this.onPutHook) as unknown as IDBTransaction;
  }

  close() {
    this.onclose?.();
  }
}

class FakeIDBFactory {
  databases = new Map<string, FakeIDBDatabase>();
  onPutHook?: (storeName: string, value: unknown) => void;

  open(name: string): IDBOpenDBRequest {
    const req = new FakeIDBRequest<IDBDatabase>();
    queueMicrotask(() => {
      let db = this.databases.get(name);
      const isNew = !db;
      if (!db) {
        db = new FakeIDBDatabase();
        db.onPutHook = (store, value) => this.onPutHook?.(store, value);
        this.databases.set(name, db);
      }
      req.result = db as unknown as IDBDatabase;
      req.readyState = "done";
      if (isNew) {
        req.onupgradeneeded?.(new Event("upgradeneeded"));
      }
      req.onsuccess?.(new Event("success"));
    });
    return req as unknown as IDBOpenDBRequest;
  }
}

class FakeCache {
  readonly entries = new Map<string, Response>();
  onDelete?: (url: string) => Promise<boolean | void> | boolean | void;

  private normalizeUrl(req: RequestInfo | URL): string {
    const raw = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
    return new URL(raw, "https://stint.test").href;
  }

  async match(req: RequestInfo | URL): Promise<Response | undefined> {
    const res = this.entries.get(this.normalizeUrl(req));
    return res?.clone();
  }

  async matchAll(): Promise<Response[]> {
    return [...this.entries.values()].map(r => r.clone());
  }

  async put(req: RequestInfo | URL, res: Response): Promise<void> {
    this.entries.set(this.normalizeUrl(req), res.clone());
  }

  async delete(req: RequestInfo | URL): Promise<boolean> {
    const url = this.normalizeUrl(req);
    if (this.onDelete) {
      const override = await this.onDelete(url);
      if (typeof override === "boolean") return override;
    }
    return this.entries.delete(url);
  }

  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map(url => new Request(url));
  }
}

class FakeCacheStorage {
  readonly caches = new Map<string, FakeCache>();
  readonly deletedCaches: string[] = [];

  async open(name: string): Promise<Cache> {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.caches.set(name, cache);
    }
    return cache as unknown as Cache;
  }

  async has(name: string): Promise<boolean> {
    return this.caches.has(name);
  }

  async delete(name: string): Promise<boolean> {
    this.deletedCaches.push(name);
    return this.caches.delete(name);
  }

  async match(req: RequestInfo | URL, options?: MultiCacheQueryOptions): Promise<Response | undefined> {
    if (options?.cacheName) {
      const cache = this.caches.get(options.cacheName);
      return cache?.match(req);
    }
    for (const cache of this.caches.values()) {
      const hit = await cache.match(req);
      if (hit) return hit;
    }
    return undefined;
  }

  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }
}

class FakeOpfsFile {
  bytes: Uint8Array<ArrayBuffer>;
  onGetFile?: () => Promise<void> | void;

  constructor(readonly name: string, bytes: Uint8Array<ArrayBuffer> = new Uint8Array(0)) {
    this.bytes = bytes;
  }

  async getFile(): Promise<File> {
    await this.onGetFile?.();
    return new File([this.bytes], this.name);
  }

  async createWritable() {
    let next = new Uint8Array(0);
    return {
      write: async (data: Blob | ArrayBuffer | Uint8Array) => {
        if (data instanceof Uint8Array) next = new Uint8Array(data);
        else if (data instanceof ArrayBuffer) next = new Uint8Array(data.slice(0));
        else next = new Uint8Array(await data.arrayBuffer());
      },
      close: async () => {
        this.bytes = next;
      },
      abort: async () => {},
    };
  }
}

class FakeOpfsDir {
  readonly dirs = new Map<string, FakeOpfsDir>();
  readonly files = new Map<string, FakeOpfsFile>();
  onRemoveEntry?: (name: string) => Promise<void> | void;

  constructor(readonly name: string) {}

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeOpfsDir> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw new DOMException(`Directory ${name} not found`, "NotFoundError");
      dir = new FakeOpfsDir(name);
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeOpfsFile> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw new DOMException(`File ${name} not found`, "NotFoundError");
      file = new FakeOpfsFile(name);
      this.files.set(name, file);
    }
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    await this.onRemoveEntry?.(name);
    if (this.files.delete(name)) return;
    if (this.dirs.delete(name)) return;
    throw new DOMException(`Entry ${name} not found`, "NotFoundError");
  }

  async *keys(): AsyncIterable<string> {
    for (const key of this.files.keys()) yield key;
    for (const key of this.dirs.keys()) yield key;
  }
}

class FakeLocalStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
}

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  private closed = false;

  constructor(readonly name: string) {
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown) {
    if (this.closed) return;
    const set = FakeBroadcastChannel.channels.get(this.name);
    if (!set) return;
    for (const peer of [...set]) {
      if (peer !== this && !peer.closed) {
        peer.onmessage?.({ data } as MessageEvent);
      }
    }
  }

  close() {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

interface TestEnv {
  idb: FakeIDBFactory;
  cacheStorage: FakeCacheStorage;
  opfsRoot: FakeOpfsDir;
  localStorage: FakeLocalStorage;
  swMessages: unknown[];
  libraryBroadcasts: unknown[];
  windowEvents: string[];
  cleanup: () => void;
}

function setupEnv(options?: { withLocks?: boolean }): TestEnv {
  const idb = new FakeIDBFactory();
  const cacheStorage = new FakeCacheStorage();
  const opfsRoot = new FakeOpfsDir("");
  const localStorage = new FakeLocalStorage();
  const swMessages: unknown[] = [];
  const libraryBroadcasts: unknown[] = [];
  const windowEvents: string[] = [];

  FakeBroadcastChannel.channels.clear();

  const origIDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origBC = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const origLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origStorage = Object.getOwnPropertyDescriptor(navigator, "storage");
  const origLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  const origSW = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: idb });
  Object.defineProperty(globalThis, "caches", { configurable: true, value: cacheStorage });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: FakeBroadcastChannel });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://stint.test/stint/calendar") });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      dispatchEvent: (ev: Event) => { windowEvents.push(ev.type); return true; },
    },
  });
  Object.defineProperty(navigator, "storage", {
    configurable: true,
    value: {
      getDirectory: async () => opfsRoot,
      persist: async () => true,
      estimate: async () => ({ quota: 1_000_000_000, usage: 0 }),
    },
  });
  if (!options?.withLocks) {
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  }
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      controller: {
        scriptURL: "https://stint.test/stint/sw.js?v=test-v1",
        postMessage: (msg: unknown) => { swMessages.push(msg); },
      },
    },
  });

  const bcListener = new FakeBroadcastChannel("stint-library");
  bcListener.onmessage = (event) => {
    libraryBroadcasts.push(event.data);
  };

  const restore = (obj: object, prop: string, desc: PropertyDescriptor | undefined) => {
    if (desc) Object.defineProperty(obj, prop, desc);
    else Reflect.deleteProperty(obj, prop);
  };

  return {
    idb,
    cacheStorage,
    opfsRoot,
    localStorage,
    swMessages,
    libraryBroadcasts,
    windowEvents,
    cleanup: () => {
      bcListener.close();
      FakeBroadcastChannel.channels.clear();
      restore(globalThis, "indexedDB", origIDB);
      restore(globalThis, "caches", origCaches);
      restore(globalThis, "localStorage", origLocalStorage);
      restore(globalThis, "BroadcastChannel", origBC);
      restore(globalThis, "location", origLocation);
      restore(globalThis, "window", origWindow);
      restore(navigator, "storage", origStorage);
      restore(navigator, "locks", origLocks);
      restore(navigator, "serviceWorker", origSW);
    },
  };
}

let activeEnv: TestEnv | undefined;
afterEach(() => {
  activeEnv?.cleanup();
  activeEnv = undefined;
});

function makePack(circuit: string, hash: string, overrides?: Partial<Pack>): Pack {
  const trackHash = trackHashes[circuit] ?? hash;
  return {
    dataRoot: "https://stint.test/stint/data/",
    year: 2026,
    circuitId: circuit,
    revision: "rev-" + hash.slice(0, 8),
    source: "historical",
    files: [
      { url: `https://stint.test/stint/data/tracks/${circuit}.json`, sha256: trackHash, bytes: 128 },
      { url: `https://stint.test/stint/data/replays/${circuit}/manifest.json`, sha256: hash, bytes: 256 },
    ],
    ...overrides,
  };
}

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const hashC = "c".repeat(64);
const hashOrphan = "f".repeat(64);

async function putBlobInCache(cacheStorage: FakeCacheStorage, hash: string, size = 256) {
  const cache = await cacheStorage.open(FILES);
  await cache.put("/stint/_content/" + hash, new Response(new Uint8Array(size)));
}

async function putBlobInOpfs(opfsRoot: FakeOpfsDir, hash: string, size = 70_000) {
  const stint = await opfsRoot.getDirectoryHandle("stint", { create: true });
  const content = await stint.getDirectoryHandle("content", { create: true });
  const file = await content.getFileHandle(hash, { create: true });
  const writer = await file.createWritable();
  await writer.write(new Uint8Array(size));
  await writer.close();
  return content;
}

describe("Offline storage invariants", () => {
  test("#61: compare-and-swap writeToken prevents stale rollback and stale finalize from clobbering a newer save", async () => {
    activeEnv = setupEnv();
    const packV1 = makePack("monza", hashA);
    const packV2 = makePack("monza", hashB);
    const packDraftA = makePack("monza", hashC);

    // Initial saved version (v1)
    await commit("monza", { id: "monza", saved: packV1, writeToken: "tok-v1" });

    // Writer A stages importing with tokenA
    await commit("monza", { id: "monza", saved: packV1, importing: packDraftA, writeToken: "tok-a" });

    // Concurrent Writer B commits newer save v2 with tokenB
    await commit("monza", { id: "monza", saved: packV2, writeToken: "tok-b" });

    // Writer A fails and attempts CAS rollback with stale expectedToken "tok-a"
    const rolledBack = await commit("monza", { id: "monza", saved: packV1, writeToken: "tok-v1" }, {
      expectedToken: "tok-a",
      throwOnMismatch: false,
    });
    expect(rolledBack).toBe(false);

    // Writer A attempting CAS finalize with stale expectedToken "tok-a" MUST throw PackConflictError
    await expect(commit("monza", { id: "monza", saved: packDraftA, writeToken: "tok-a-final" }, {
      expectedToken: "tok-a",
      throwOnMismatch: true,
    })).rejects.toBeInstanceOf(PackConflictError);

    // Writer B's newer save MUST still be intact!
    const rows = await records();
    expect(rows).toHaveLength(1);
    expect(rows[0].saved?.revision).toBe(packV2.revision);
    expect(rows[0].writeToken).toBe("tok-b");
  });

  test("#61: safe pruning rechecks live references before physical deletion so a concurrently referenced blob is never unlinked", async () => {
    activeEnv = setupEnv();
    const sharedHash = hashA;
    const packMonza = makePack("monza", sharedHash);
    const packMiami = makePack("miami", sharedHash);

    await commit("monza", { id: "monza", saved: packMonza, writeToken: "t1" });
    await putBlobInCache(activeEnv.cacheStorage, sharedHash);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["monza"]);

    // Inject a tombstoned blob row that is ACTUALLY referenced by a newly saved pack (miami),
    // simulating an unlocked writer referencing sharedHash right before physical unlink runs.
    const db = await openDB();
    const tx = db.transaction(["packs", "blobs"], "readwrite");
    tx.objectStore("packs").delete("monza");
    tx.objectStore("packs").put({ id: "miami", saved: packMiami, writeToken: "t2" });
    tx.objectStore("blobs").put({
      sha256: sharedHash,
      bytes: 256,
      backend: "cache",
      contentType: "application/octet-stream",
      refs: [],
      deleting: true,
      unreferencedSince: Date.now() - 1000,
    } satisfies BlobRecord);
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });

    await prunePendingBlobs();

    // sharedHash MUST still exist in Cache Storage because miami references it!
    const cache = await activeEnv.cacheStorage.open(FILES);
    expect(await cache.match("/stint/_content/" + sharedHash)).toBeDefined();
  });

  test("#62: tombstones remain in blobs when physical unlink fails and are cleaned up on retry", async () => {
    activeEnv = setupEnv();
    const opfsHash = hashA;
    const cacheHash = trackHashes["monza"];
    const bigPack: Pack = {
      dataRoot: "https://stint.test/stint/data/",
      year: 2026,
      circuitId: "monza",
      revision: "rev-big",
      source: "historical",
      files: [
        { url: "https://stint.test/stint/data/tracks/monza.json", sha256: cacheHash, bytes: 128 },
        { url: "https://stint.test/stint/data/replays/monza/chunks/p0000.bin", sha256: opfsHash, bytes: 70_000 },
      ],
    };

    await commit("monza", { id: "monza", saved: bigPack, writeToken: "t1" });
    const cache = await activeEnv.cacheStorage.open(FILES);
    await store(cache, bigPack.files[0], { bytes: new Uint8Array(128), type: "application/json" });
    await store(cache, bigPack.files[1], { bytes: new Uint8Array(70_000), type: "application/octet-stream" });

    // Inject transient OPFS deletion failure for opfsHash
    const contentDir = await (await activeEnv.opfsRoot.getDirectoryHandle("stint")).getDirectoryHandle("content");
    let failOpfs = true;
    contentDir.onRemoveEntry = (name) => {
      if (failOpfs && name === opfsHash) {
        throw new DOMException("Disk busy", "UnknownError");
      }
    };

    // Erase MUST fail loudly because OPFS unlink failed
    await expect(erase("monza")).rejects.toMatchObject({ name: "UnknownError" });

    // Cache blob succeeded and was removed; OPFS blob MUST retain its tombstone in `blobs`!
    const db = await openDB();
    const blobsAfterFail = await read<BlobRecord[]>(db.transaction("blobs").objectStore("blobs").getAll());
    expect(blobsAfterFail.find(b => b.sha256 === cacheHash)).toBeUndefined();
    const tombstone = blobsAfterFail.find(b => b.sha256 === opfsHash);
    expect(tombstone).toBeDefined();
    expect(tombstone?.deleting).toBe(true);
    expect(typeof tombstone?.unreferencedSince).toBe("number");
    expect(contentDir.files.has(opfsHash)).toBe(true);

    // Once OPFS recovers, retry removes BOTH the OPFS file and the `blobs` metadata row
    failOpfs = false;
    await prunePendingBlobs();
    expect(contentDir.files.has(opfsHash)).toBe(false);
    const blobsAfterRetry = await read<BlobRecord[]>(db.transaction("blobs").objectStore("blobs").getAll());
    expect(blobsAfterRetry).toHaveLength(0);
  });

  test("#62: clearOfflineStorage sweeps BOTH tracked and orphaned Cache + OPFS content and fails loudly on delete failure", async () => {
    activeEnv = setupEnv();
    const pack = makePack("monza", hashA);
    await commit("monza", { id: "monza", saved: pack, writeToken: "t1" });
    await putBlobInCache(activeEnv.cacheStorage, hashA);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["monza"]);
    // Add untracked orphaned blobs to Cache Storage AND OPFS
    await putBlobInCache(activeEnv.cacheStorage, hashOrphan);
    const contentDir = await putBlobInOpfs(activeEnv.opfsRoot, hashB);

    // Make deleting the orphaned OPFS file fail first
    let failOrphan = true;
    contentDir.onRemoveEntry = (name) => {
      if (failOrphan && name === hashB) {
        throw new DOMException("Permission denied", "NoModificationAllowedError");
      }
    };

    await expect(clearOfflineStorage()).rejects.toMatchObject({ name: "NoModificationAllowedError" });
    // Orphaned OPFS file is still there; cache keys (including orphan) were swept
    expect(contentDir.files.has(hashB)).toBe(true);
    const cache = await activeEnv.cacheStorage.open(FILES);
    expect(await cache.keys()).toHaveLength(0);

    // Recover and retry Clear All -> everything (including OPFS orphan) is gone
    failOrphan = false;
    await clearOfflineStorage();
    expect(contentDir.files.has(hashB)).toBe(false);
    expect(await records()).toHaveLength(0);
    const db = await openDB();
    expect(await read<BlobRecord[]>(db.transaction("blobs").objectStore("blobs").getAll())).toHaveLength(0);
  });

  test("#74: clearOfflineStorage waits on shared maintenance lock, deletes overlapping writes, and blocks new local jobs while clearing", async () => {
    activeEnv = setupEnv();
    const order: string[] = [];
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>(resolve => { releaseWriter = resolve; });
    let writerStarted!: () => void;
    const writerReady = new Promise<void>(resolve => { writerStarted = resolve; });

    // Simulate an in-flight writer holding shared maintenance lock that commits a brand-new pack
    const writerTask = withMaintenanceLock("shared", async () => {
      order.push("writer-start");
      writerStarted();
      await writerGate;
      await commit("miami", { id: "miami", saved: makePack("miami", hashA), writeToken: "w1" }, {
        hasMaintenanceLock: true,
      });
      await putBlobInCache(activeEnv!.cacheStorage, hashA);
      await putBlobInCache(activeEnv!.cacheStorage, trackHashes["miami"]);
      order.push("writer-committed");
    });

    await writerReady;

    // Start Clear All while the writer is still in flight
    const clearTask = clearOfflineStorage().then(() => {
      order.push("clear-done");
    });

    // While Clear All is active/waiting, starting a new local job MUST be rejected immediately
    await expect(run("monza", false, true)).rejects.toThrow("being cleared");

    // Release the overlapping writer; Clear All must run AFTER it and delete the pack it just committed
    releaseWriter();
    await Promise.all([writerTask, clearTask]);

    expect(order).toEqual(["writer-start", "writer-committed", "clear-done"]);
    expect(await records()).toHaveLength(0);
    const cache = await activeEnv.cacheStorage.open(FILES);
    expect(await cache.keys()).toHaveLength(0);
  });

  test("#75: one malformed pack row in IndexedDB or legacy cache is quarantined without hiding valid library entries", async () => {
    activeEnv = setupEnv();
    const validMiami = makePack("miami", hashA);
    const validSilverstone = makePack("silverstone", hashB);
    await putBlobInCache(activeEnv.cacheStorage, hashA);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["miami"]);
    await putBlobInCache(activeEnv.cacheStorage, hashB);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["silverstone"]);

    // Seed raw IndexedDB with multiple malformed rows alongside valid rows
    const db = await openDB();
    const tx = db.transaction("packs", "readwrite");
    const store = tx.objectStore("packs");
    store.put({ id: "monza", saved: { source: "historical" } }); // Missing files array (#75 repro)
    store.put({ id: "../bad", saved: validMiami }); // Non-canonical ID
    store.put({ id: "spa", saved: { source: "historical", files: [{ url: "https://stint.test/a", sha256: "not-hex", bytes: 10 }] } });
    store.put({ id: "imola", saved: { source: "historical", files: [{ url: "https://stint.test/a", sha256: hashC, bytes: 0 }] } });
    store.put({ id: "miami", saved: validMiami, verifiedAt: 1234 });
    // Partially malformed: valid saved + corrupt draft -> valid saved survives!
    store.put({ id: "silverstone", saved: validSilverstone, draft: { source: "historical" } });
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });

    const validRows = await records();
    expect(validRows.map(r => r.id).sort()).toEqual(["miami", "silverstone"]);
    expect(validRows.find(r => r.id === "silverstone")?.draft).toBeUndefined();

    const entries = await library();
    expect(entries.map(e => e.id).sort()).toEqual(["miami", "silverstone"]);
    expect(entries.every(e => e.state.status === "saved")).toBe(true);
  });

  test("#76: folder import and storage transfer reject semantically invalid NaN chunks even with valid SHA-256 and recomputed revision", async () => {
    activeEnv = setupEnv();
    const fixtureDir = resolve(import.meta.dir, "../../../tools/web-export/replays/fixtures/monza");
    const rawFiles = [...new Bun.Glob("**/*").scanSync({ cwd: fixtureDir, onlyFiles: true })];

    const manifestPath = "manifest.json";
    const manifestObj = JSON.parse(readFileSync(join(fixtureDir, manifestPath), "utf8"));
    const poseRelPath: string = manifestObj.chunks[0].path;
    const poseBytes = new Uint8Array(readFileSync(join(fixtureDir, poseRelPath)));

    // Corrupt first pose float to NaN, recompute chunk SHA-256 and manifest revision!
    const poseFloats = new Float32Array(poseBytes.buffer, poseBytes.byteOffset, poseBytes.byteLength / 4);
    poseFloats[0] = Number.NaN;
    manifestObj.chunks[0].sha256 = await sha256(poseBytes);
    manifestObj.revision = "";
    manifestObj.revision = await sha256(canonical(manifestObj));
    const newManifestBytes = canonical(manifestObj);

    const makePicked = (rel: string, data: Uint8Array<ArrayBuffer>) =>
      Object.defineProperty(new File([data], rel.split("/").at(-1)!), "webkitRelativePath", {
        value: "tampered-monza/" + rel,
      });

    const tamperedFiles = rawFiles.map(rel => {
      if (rel === manifestPath) return makePicked(rel, newManifestBytes);
      if (rel === poseRelPath) return makePicked(rel, poseBytes);
      return makePicked(rel, new Uint8Array(readFileSync(join(fixtureDir, rel))));
    });

    // 1. inspectFolder() MUST reject the semantically invalid chunk!
    await expect(inspectFolder(tamperedFiles)).rejects.toThrow("Invalid replay pose");

    // 2. validateFolderChunks() MUST reject a crafted Folder directly!
    const folderMap = new Map<string, File>();
    for (const f of tamperedFiles) {
      const rel = f.webkitRelativePath.slice("tampered-monza/".length);
      if (rel !== "manifest.json" && rel !== "reference.json") folderMap.set(rel, f);
    }
    const craftedFolder: Folder = {
      manifest: manifestObj,
      manifestBytes: newManifestBytes,
      files: folderMap,
    };
    await expect(validateFolderChunks(craftedFolder)).rejects.toThrow("Invalid replay pose");

    // 3. Even bypassing inspectFolder and passing craftedFolder directly to download(),
    //    storage.ts MUST reject via decodeChunk() BEFORE committing `saved`!
    const shellCache = await activeEnv.cacheStorage.open("stint-shell-v1-test-v1");
    await shellCache.put("/stint/calendar", new Response("<html></html>"));

    const origFetch = globalThis.fetch;
    const trackFileBytes = new TextEncoder().encode(JSON.stringify({
      id: "monza",
      roadSHA256: manifestObj.roadSHA256,
      lineSHA256: manifestObj.lineSHA256,
    }));
    const origTrackHash = trackHashes["monza"];
    (trackHashes as Record<string, string>)["monza"] = await sha256(trackFileBytes);

    const dummyBytes = new Uint8Array([1, 2, 3, 4]);
    const dummyHash = await sha256(dummyBytes);
    const acousticsBytes = new TextEncoder().encode("{}");
    const acousticsHash = await sha256(acousticsBytes);
    const venueBase = {
      version: 2,
      tier: "portable",
      mode: "portable",
      id: "monza",
      revision: "",
      roadSHA256: manifestObj.roadSHA256,
      lineSHA256: manifestObj.lineSHA256,
      contactSHA256: dummyHash,
      acoustics: "venues/monza/acoustics.json",
      acousticsSHA256: acousticsHash,
      inputs: {
        road: manifestObj.roadSHA256,
        line: manifestObj.lineSHA256,
        contact: dummyHash,
        acoustics: acousticsHash,
      },
      road: "venues/monza/road.glb",
      layers: [],
      sectorBounds: {},
      lights: Array.from({ length: 10 }, () => [0, 1, 0, 0, 1, 0, 0.15]),
      floodlights: [],
      files: [
        { path: "venues/monza/road.glb", sha256: dummyHash, bytes: dummyBytes.length },
        { path: "venues/monza/acoustics.json", sha256: acousticsHash, bytes: acousticsBytes.length },
      ],
    };
    const venueRevision = await sha256(new TextEncoder().encode(JSON.stringify(venueBase)));
    const venueManifest = { ...venueBase, revision: venueRevision };

    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/tracks/monza.json")) {
          return new Response(trackFileBytes, { headers: { "Content-Type": "application/json" } });
        }
        if (url.endsWith("/venues/monza/manifest.json")) {
          return new Response(JSON.stringify(venueManifest), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/venues/monza/acoustics.json")) {
          return new Response(acousticsBytes, { headers: { "Content-Type": "application/json" } });
        }
        if (url.endsWith("/maps/monza.json")) {
          return new Response(JSON.stringify({ version: 1, id: "monza" }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/cars/manifest.json")) {
          const { assetURLs } = await import("@stint/scene/cars/assets");
          const carFiles = assetURLs.map(u => ({
            path: u.slice(u.indexOf("cars/")),
            bytes: dummyBytes.length,
            sha256: dummyHash,
          }));
          return new Response(JSON.stringify({ version: 1, files: carFiles }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/stint/shell.json")) {
          return new Response(JSON.stringify({ version: "test-v1", assets: [] }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(dummyBytes, {
          headers: { "Content-Type": "application/octet-stream" },
        });
      }) as typeof fetch;

      await expect(download("preview-monza", new AbortController().signal, () => {}, craftedFolder))
        .rejects.toThrow("Invalid replay pose");

      // Nothing was published as saved; rollback cleaned up the staged `importing` row!
      expect(await records()).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
      (trackHashes as Record<string, string>)["monza"] = origTrackHash;
    }
  });

  test("#78: key-by-key legacy migration preserves concurrent legacy writes, never deletes whole legacy cache, and does not clobber newer v2 records", async () => {
    activeEnv = setupEnv();
    const legacyPackMonza: PackRecord = { id: "monza", saved: makePack("monza", hashA) };
    const legacyPackSilverstone: PackRecord = { id: "silverstone", saved: makePack("silverstone", hashA) };
    const newerV2Silverstone: PackRecord = { id: "silverstone", saved: makePack("silverstone", hashB), writeToken: "v2-token" };
    const racingLegacyMiami: PackRecord = { id: "miami", saved: makePack("miami", hashC) };

    // Pre-populate newer v2 record for silverstone
    await commit("silverstone", newerV2Silverstone);

    // Seed legacy cache with monza + older silverstone + one malformed entry (#75)
    const legacyCache = (await activeEnv.cacheStorage.open(LEGACY)) as unknown as FakeCache;
    await legacyCache.put("/stint/_packs/monza", Response.json(legacyPackMonza));
    await legacyCache.put("/stint/_packs/silverstone", Response.json(legacyPackSilverstone));
    await legacyCache.put("/stint/_packs/broken", Response.json({ id: "spa", saved: { source: "historical" } }));

    // Simulate an old tab writing `miami` into legacy cache AFTER pass 1 starts!
    let injectedRacingWrite = false;
    legacyCache.onDelete = async (url) => {
      if (!injectedRacingWrite && url.endsWith("/stint/_packs/monza")) {
        injectedRacingWrite = true;
        await legacyCache.put("/stint/_packs/miami", Response.json(racingLegacyMiami));
      }
    };

    activeEnv.swMessages.length = 0;
    activeEnv.libraryBroadcasts.length = 0;

    await migrate();

    // Whole legacy cache MUST NEVER be blindly deleted
    expect(activeEnv.cacheStorage.deletedCaches).not.toContain(LEGACY);
    // All migrated keys were individually removed
    expect(await legacyCache.keys()).toHaveLength(0);

    // Both monza AND the racing legacy write miami survived; newer v2 silverstone was NOT clobbered; broken was quarantined!
    const rows = await records();
    expect(rows.map(r => r.id).sort()).toEqual(["miami", "monza", "silverstone"]);
    expect(rows.find(r => r.id === "silverstone")?.saved?.revision).toBe(newerV2Silverstone.saved?.revision);
    expect(rows.find(r => r.id === "silverstone")?.writeToken).toBe("v2-token");
    expect(rows.find(r => r.id === "miami")?.saved?.revision).toBe(racingLegacyMiami.saved?.revision);

    // #94: Migration wrote rows -> MUST notify stint-library!
    expect(activeEnv.swMessages.some(m => (m as { type?: string }).type === "stint-library")).toBe(true);
    expect(activeEnv.libraryBroadcasts.some(m => (m as { type?: string }).type === "stint-library")).toBe(true);
  });

  test("#93: openCache corrupt-cache repair compare-and-deletes by generation and never deletes a newer valid replacement", async () => {
    activeEnv = setupEnv({ withLocks: false });
    const url = "https://api.openf1.org/v1/laps?session_key=9999";
    const validPayload = new TextEncoder().encode('[{"lap_number":1,"driver_number":1}]').buffer;

    // Seed a damaged OPFS-backed cache entry with generation "gen-1" (metadata expects 100 bytes, file has 4 bytes)
    const stintDir = await activeEnv.opfsRoot.getDirectoryHandle("stint", { create: true });
    const openf1Dir = await stintDir.getDirectoryHandle("openf1", { create: true });
    const corruptFile = await openf1Dir.getFileHandle("corrupt-file-1", { create: true });
    corruptFile.bytes = new Uint8Array([1, 2, 3, 4]);

    const urlHash = await sha256(new TextEncoder().encode(url));
    const db = await openDB();
    const tx = db.transaction("openf1_cache", "readwrite");
    tx.objectStore("openf1_cache").put({
      urlHash,
      storedAt: Date.now(),
      fetchedAt: Date.now(),
      bytes: 100,
      file: "corrupt-file-1",
      generation: "gen-1",
    });
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });

    // Interleave Writer B publishing a valid replacement WHILE Reader A is reading gen-1's damaged OPFS file!
    let interleaved = false;
    corruptFile.onGetFile = async () => {
      if (!interleaved) {
        interleaved = true;
        await saveCache(url, validPayload);
      }
    };

    // Reader A sees damaged gen-1 -> returns undefined, MUST NOT delete Writer B's newer gen-2 entry!
    const firstRead = await openCache(url);
    expect(firstRead).toBeUndefined();

    // Subsequent read returns Writer B's intact valid entry!
    const secondRead = await openCache(url);
    expect(secondRead).toBeDefined();
    expect(new Uint8Array(secondRead!)).toEqual(new Uint8Array(validPayload));

    // Now test that when generation STILL matches (no newer replacement), damaged entry IS repaired & deleted:
    const url2 = "https://api.openf1.org/v1/stints?session_key=9999";
    const corruptFile2 = await openf1Dir.getFileHandle("corrupt-file-2", { create: true });
    corruptFile2.bytes = new Uint8Array([9, 9]);
    const urlHash2 = await sha256(new TextEncoder().encode(url2));
    const tx2 = db.transaction("openf1_cache", "readwrite");
    tx2.objectStore("openf1_cache").put({
      urlHash: urlHash2,
      storedAt: Date.now(),
      fetchedAt: Date.now(),
      bytes: 50,
      file: "corrupt-file-2",
      generation: "gen-damaged",
    });
    await new Promise<void>(resolve => { tx2.oncomplete = () => resolve(); });

    expect(await openCache(url2)).toBeUndefined();
    const remaining = await read(db.transaction("openf1_cache").objectStore("openf1_cache").get(urlHash2));
    expect(remaining).toBeUndefined();
    expect(openf1Dir.files.has("corrupt-file-2")).toBe(false);
  });

  test("#94: partial Clear All still sends stint-library invalidation in finally, and erasing an imported pack notifies SW", async () => {
    activeEnv = setupEnv();
    const importedPack = makePack("monza", hashA, { imported: true });
    await commit("monza", { id: "monza", saved: importedPack, writeToken: "t1" });
    await putBlobInCache(activeEnv.cacheStorage, hashA);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["monza"]);

    // 1. Erasing an imported pack notifies SW with deletedImported: true
    activeEnv.swMessages.length = 0;
    activeEnv.libraryBroadcasts.length = 0;
    await erase("monza");
    expect(activeEnv.swMessages).toContainEqual({ type: "stint-library", id: "monza", deletedImported: true });
    expect(activeEnv.libraryBroadcasts).toContainEqual({ type: "stint-library", id: "monza", deletedImported: true });

    // 2. Partial Clear All failure (OPFS music delete fails after packs are deleted) STILL notifies stint-library("*")!
    await commit("miami", { id: "miami", saved: makePack("miami", hashB, { imported: true }), writeToken: "t2" });
    await putBlobInCache(activeEnv.cacheStorage, hashB);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["miami"]);
    // Put a music file in OPFS and make removing it fail
    const musicFile = await activeEnv.opfsRoot.getFileHandle("stint-music-v1", { create: true });
    musicFile.bytes = new Uint8Array([1, 2, 3, 4]);
    activeEnv.opfsRoot.onRemoveEntry = (name) => {
      if (name === "stint-music-v1") throw new DOMException("Locked music file", "UnknownError");
    };

    activeEnv.swMessages.length = 0;
    activeEnv.libraryBroadcasts.length = 0;
    activeEnv.windowEvents.length = 0;

    await expect(clearOfflineStorage()).rejects.toMatchObject({ name: "UnknownError" });

    // Even though music deletion rejected, SW invalidation MUST still have fired in finally!
    expect(activeEnv.swMessages).toContainEqual({ type: "stint-library", id: "*", deletedImported: true });
    expect(activeEnv.libraryBroadcasts).toContainEqual({ type: "stint-library", id: "*", deletedImported: true });
    // And because music clearing failed, stint:storage-cleared should NOT falsely clear music UI state
    expect(activeEnv.windowEvents).not.toContain("stint:storage-cleared");
  });

  test("#95: interrupted first imports (importing-only rows) are visible in library() as partial and removable", async () => {
    activeEnv = setupEnv();
    const importingPack = makePack("monza", hashA, { imported: true, year: 2025 });
    // Simulate a crash after staging `importing` on a first import (no `saved`, no `draft`)
    await commit("2025-monza", { id: "2025-monza", importing: importingPack, writeToken: "crash-tok" });
    // Only 1 of 2 blobs made it to storage before crash
    await putBlobInCache(activeEnv.cacheStorage, hashA, 256);

    const entries = await library();
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe("2025-monza");
    expect(entries[0].state.status).toBe("partial");
    expect(entries[0].state.imported).toBe(true);
    expect(entries[0].state.bytes).toBe(256);
    expect(entries[0].state.total).toBe(128 + 256);
    expect(entries[0].state.error).toContain("converted folder");

    // User can remove the interrupted import and reclaim its pinned blob
    await erase("2025-monza");
    expect(await library()).toHaveLength(0);
    const cache = await activeEnv.cacheStorage.open(FILES);
    expect(await cache.match("/stint/_content/" + hashA)).toBeUndefined();
  });

  test("#97: clearOfflineStorage clears derived_motion and delegates custom music clearing to clearMusicStorage without wiping revision tombstone", async () => {
    activeEnv = setupEnv();

    // Store custom music via music-store and a derived_motion record in IDB
    const musicBytes = new TextEncoder().encode("fake-mp3-audio-payload").buffer;
    const saved = await musicStore.store({
      slot: "music",
      name: "theme.mp3",
      mimeType: "audio/mpeg",
      bytes: musicBytes,
    });
    expect(saved).toBe(true);
    const revBeforeClear = await musicStore.currentMusicRevision();
    expect(revBeforeClear).toBeGreaterThan(0);

    const db = await openDB();
    const tx = db.transaction("derived_motion", "readwrite");
    tx.objectStore("derived_motion").put({ replaySha256: hashA, curves: [] });
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });

    await clearOfflineStorage();

    // derived_motion is cleared
    const motions = await read<unknown[]>(db.transaction("derived_motion").objectStore("derived_motion").getAll());
    expect(motions).toHaveLength(0);

    // Custom music is cleared and tombstone revision advanced so stale in-flight writes cannot resurrect it!
    expect(await musicStore.stored()).toBeUndefined();
    const revAfterClear = await musicStore.currentMusicRevision();
    expect(revAfterClear).toBeGreaterThan(revBeforeClear);

    // An earlier in-flight music write captured before Clear All MUST be rejected by revision check
    const staleWriteAccepted = await musicStore.store({
      slot: "music",
      name: "stale.mp3",
      mimeType: "audio/mpeg",
      bytes: musicBytes,
    }, { expectedRevision: revBeforeClear });
    expect(staleWriteAccepted).toBe(false);
    expect(await musicStore.stored()).toBeUndefined();
    expect(activeEnv.windowEvents).toContain("stint:storage-cleared");
  });

  test("#61: without Web Locks, cross-tab fallback leases serialize circuit operations cleanly", async () => {
    activeEnv = setupEnv({ withLocks: false });
    // Simulate another tab holding an active localStorage exclusive lease on `stint-pack:monza`
    const leaseKey = "stint:lock:stint-pack:monza";
    activeEnv.localStorage.setItem(leaseKey, JSON.stringify({
      mode: "exclusive",
      owners: { "other-tab": Date.now() + 10_000 },
    }));

    await commit("monza", { id: "monza", saved: makePack("monza", hashA), writeToken: "t1" });

    let eraseFinished = false;
    const erasePromise = erase("monza").then(() => { eraseFinished = true; });

    // Give microtasks/timers a moment: erase MUST remain blocked while other-tab holds the lease
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(eraseFinished).toBe(false);
    expect((await records()).map(r => r.id)).toEqual(["monza"]);

    // Release other-tab's lease -> erase acquires it and completes cleanly
    activeEnv.localStorage.removeItem(leaseKey);
    await erasePromise;
    expect(eraseFinished).toBe(true);
    expect(await records()).toHaveLength(0);
  });

  test("#99: clearCache propagates genuine OPFS deletion errors when OPFS files exist while cleanupRoot handles private mode", async () => {
    activeEnv = setupEnv();
    const { clearCache, cleanupRoot } = await import("../../lib/offline/db");

    // Seed an OPFS-backed OpenF1 entry
    const stintDir = await activeEnv.opfsRoot.getDirectoryHandle("stint", { create: true });
    const openf1Dir = await stintDir.getDirectoryHandle("openf1", { create: true });
    await openf1Dir.getFileHandle("cached-1", { create: true });
    const db = await openDB();
    const tx = db.transaction("openf1_cache", "readwrite");
    tx.objectStore("openf1_cache").put({
      urlHash: hashA,
      storedAt: Date.now(),
      fetchedAt: Date.now(),
      bytes: 16,
      file: "cached-1",
      generation: "g1",
    });
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });

    // Genuine OPFS removeEntry error MUST NOT be swallowed
    stintDir.onRemoveEntry = (name) => {
      if (name === "openf1") throw new DOMException("Locked", "UnknownError");
    };
    await expect(clearCache()).rejects.toMatchObject({ name: "UnknownError" });

    // Once OPFS recovers, clearCache succeeds and empties openf1_cache
    stintDir.onRemoveEntry = undefined;
    await clearCache();
    expect(await read<unknown[]>(db.transaction("openf1_cache").objectStore("openf1_cache").getAll())).toHaveLength(0);

    // Private browsing getDirectory UnknownError returns undefined from cleanupRoot when no OPFS files exist
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { getDirectory: async () => { throw new DOMException("Private mode", "UnknownError"); } },
    });
    expect(await cleanupRoot()).toBeUndefined();
    await clearCache();
  });

  test("#74: saveCache acquires maintenance lock before cacheLock and aborts stale writes when Clear All bumps epoch without BroadcastChannel", async () => {
    activeEnv = setupEnv({ withLocks: false });
    Reflect.deleteProperty(globalThis, "BroadcastChannel");

    const url = "https://api.openf1.org/v1/laps?session_key=7401";
    const payload = new TextEncoder().encode('[{"lap_number":1,"driver_number":4}]').buffer;

    // 1. Verify strict Maintenance (shared) -> Resource (openf1_cache) lock ordering when Web Locks exist.
    const lockOrder: Array<[string, unknown]> = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, optionsOrFn: unknown, maybeFn?: () => Promise<unknown>) => {
          const fn = typeof optionsOrFn === "function" ? optionsOrFn as () => Promise<unknown> : maybeFn!;
          const opts = typeof optionsOrFn === "function" ? undefined : optionsOrFn;
          lockOrder.push([name, opts]);
          return fn();
        },
      },
    });
    await saveCache(url, payload);
    expect(lockOrder).toEqual([
      ["stint-maintenance-v1", { mode: "shared" }],
      ["openf1_cache", undefined],
    ]);
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });

    // 2. Capture epoch before Clear All -> Clear All bumps persisted epoch -> stale saveCache aborts without writing.
    const epochBeforeClear = readMaintenanceEpoch();
    await clearOfflineStorage();
    expect(readMaintenanceEpoch()).toBeGreaterThan(epochBeforeClear);
    expect(await openCache(url)).toBeUndefined();

    await saveCache(url, payload, { expectedEpoch: epochBeforeClear });
    expect(await openCache(url)).toBeUndefined();
    const db = await openDB();
    expect(await read<unknown[]>(db.transaction("openf1_cache").objectStore("openf1_cache").getAll())).toHaveLength(0);

    // 3. Even without explicit expectedEpoch, a saveCache queued while Clear All holds exclusive lock aborts once epoch bumps.
    await putBlobInCache(activeEnv.cacheStorage, hashA);
    const filesCache = (await activeEnv.cacheStorage.open(FILES)) as unknown as FakeCache;
    let releaseClear!: () => void;
    const clearGate = new Promise<void>(resolve => { releaseClear = resolve; });
    let clearPaused!: () => void;
    const clearMidFlight = new Promise<void>(resolve => { clearPaused = resolve; });
    filesCache.onDelete = async () => {
      clearPaused();
      await clearGate;
    };

    const clearPromise = clearOfflineStorage();
    await clearMidFlight;
    // Clear All currently holds exclusive maintenance lock; saveCache captures pre-bump epoch and blocks on shared lock.
    const racingSave = saveCache(url, payload);
    filesCache.onDelete = undefined;
    releaseClear();
    await Promise.all([clearPromise, racingSave]);

    expect(await openCache(url)).toBeUndefined();
    expect(await read<unknown[]>(db.transaction("openf1_cache").objectStore("openf1_cache").getAll())).toHaveLength(0);

    // 4. Fresh saveCache started AFTER Clear All finishes succeeds normally.
    await saveCache(url, payload);
    const stored = await openCache(url);
    expect(stored).toBeDefined();
    expect(new Uint8Array(stored!)).toEqual(new Uint8Array(payload));
  });

  test("#74: OpenF1 historical download blocks same-tab Clear All and aborts saveHistorical after cross-tab Clear All without BroadcastChannel", async () => {
    activeEnv = setupEnv({ withLocks: false });
    Reflect.deleteProperty(globalThis, "BroadcastChannel");

    const fakeHistoricalInput = {
      saved: {
        circuitID: "monza",
        year: 2025,
        raceName: "Italian Grand Prix",
        replay: new Blob(["{}"], { type: "application/json" }),
        extras: { teamRadio: [] },
      },
      audio: {},
    } as unknown as Parameters<typeof saveHistorical>[0];

    // 1. Active external job blocks same-tab Clear All and duplicate circuit jobs.
    const external = beginExternalJob("2025-monza");
    try {
      await expect(clearOfflineStorage()).rejects.toThrow("Cancel the active download first.");
      await expect(run("2025-monza", false, true)).rejects.toThrow("Another download is active");
    } finally {
      external.release();
    }

    // 2. Cross-tab Clear All WITHOUT BroadcastChannel bumps persisted epoch; saveHistorical rejects before publishing.
    const epochBeforeClear = currentMaintenanceEpoch();
    await clearOfflineStorage();
    expect(currentMaintenanceEpoch()).toBeGreaterThan(epochBeforeClear);

    await expect(
      saveHistorical(fakeHistoricalInput, { expectedEpoch: epochBeforeClear }),
    ).rejects.toThrow(/cleared/i);
    expect(await records()).toHaveLength(0);

    // 3. Cross-tab Clear All IN PROGRESS (holding exclusive maintenance lock) forces saveHistorical to wait
    //    and then abort once the bumped epoch is observed inside the shared maintenance lock.
    const epochBeforeInFlightClear = currentMaintenanceEpoch();
    let releaseExclusive!: () => void;
    const exclusiveGate = new Promise<void>(resolve => { releaseExclusive = resolve; });
    let exclusiveAcquired!: () => void;
    const exclusiveReady = new Promise<void>(resolve => { exclusiveAcquired = resolve; });
    const events: string[] = [];

    const simulatedPeerClear = withMaintenanceLock("exclusive", async () => {
      events.push("peer-clear-start");
      exclusiveAcquired();
      await exclusiveGate;
      bumpMaintenanceEpoch();
      events.push("peer-clear-end");
    });

    await exclusiveReady;
    const savePromise = saveHistorical(fakeHistoricalInput, { expectedEpoch: epochBeforeInFlightClear })
      .then(() => { events.push("save-succeeded"); })
      .catch((error: unknown) => {
        events.push("save-aborted");
        return error;
      });

    // Give microtasks a chance: saveHistorical MUST remain blocked until peer Clear All releases exclusive lock.
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(events).toEqual(["peer-clear-start"]);

    releaseExclusive();
    const [, saveError] = await Promise.all([simulatedPeerClear, savePromise]);
    expect(events).toEqual(["peer-clear-start", "peer-clear-end", "save-aborted"]);
    expect(saveError).toBeInstanceOf(Error);
    expect((saveError as Error).message).toMatch(/cleared/i);
    expect(await records()).toHaveLength(0);
  });

  test("#94: partial migrate() failure on a later legacy key and post-commit mutatePack(throwOnPruneError) still notify stint-library", async () => {
    activeEnv = setupEnv();

    // 1. Partial migrate(): key 1 (monza) commits, key 2 (miami) throws -> SW MUST still be notified!
    const legacyCache = (await activeEnv.cacheStorage.open(LEGACY)) as unknown as FakeCache;
    await legacyCache.put("/stint/_packs/monza", Response.json({ id: "monza", saved: makePack("monza", hashA) }));
    await legacyCache.put("/stint/_packs/miami", Response.json({ id: "miami", saved: makePack("miami", hashB) }));
    const origMatch = legacyCache.match.bind(legacyCache);
    legacyCache.match = async (req: RequestInfo | URL) => {
      const url = typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
      if (url.endsWith("/stint/_packs/miami")) {
        throw new DOMException("Legacy cache read failed", "UnknownError");
      }
      return origMatch(req);
    };

    activeEnv.swMessages.length = 0;
    activeEnv.libraryBroadcasts.length = 0;

    await expect(migrate()).rejects.toMatchObject({ name: "UnknownError" });

    // Key 1 committed to IndexedDB AND SW invalidation fired in finally!
    const db = await openDB();
    const migratedRows = await read<PackRecord[]>(db.transaction("packs").objectStore("packs").getAll());
    expect(migratedRows.map(r => r.id)).toEqual(["monza"]);
    expect(activeEnv.swMessages).toContainEqual({ type: "stint-library", id: "*" });
    expect(activeEnv.libraryBroadcasts).toContainEqual({ type: "stint-library", id: "*" });

    // Restore legacy cache so subsequent records() calls succeed cleanly.
    legacyCache.match = origMatch;
    await legacyCache.delete("/stint/_packs/miami");

    // 2. mutatePack with throwOnPruneError: IDB delete commits, OPFS prune throws -> SW MUST still be notified!
    const opfsHash = hashC;
    const cacheHash = trackHashes["monza"];
    const importedOpfsPack: Pack = {
      dataRoot: "https://stint.test/stint/data/",
      year: 2026,
      circuitId: "monza",
      revision: "rev-imported-opfs",
      source: "historical",
      imported: true,
      files: [
        { url: "https://stint.test/stint/data/tracks/monza.json", sha256: cacheHash, bytes: 128 },
        { url: "https://stint.test/stint/data/replays/monza/chunks/p0000.bin", sha256: opfsHash, bytes: 70_000 },
      ],
    };
    await commit("monza", { id: "monza", saved: importedOpfsPack, writeToken: "tok-imp" });
    const contentCache = await activeEnv.cacheStorage.open(FILES);
    await store(contentCache, importedOpfsPack.files[0], { bytes: new Uint8Array(128), type: "application/json" });
    await store(contentCache, importedOpfsPack.files[1], { bytes: new Uint8Array(70_000), type: "application/octet-stream" });

    const contentDir = await (await activeEnv.opfsRoot.getDirectoryHandle("stint")).getDirectoryHandle("content");
    contentDir.onRemoveEntry = (name) => {
      if (name === opfsHash) throw new DOMException("OPFS locked", "UnknownError");
    };

    activeEnv.swMessages.length = 0;
    activeEnv.libraryBroadcasts.length = 0;

    await expect(
      mutatePack("monza", () => undefined, { throwOnPruneError: true }),
    ).rejects.toMatchObject({ name: "UnknownError" });

    // Pack deletion committed AND SW invalidation STILL fired with deletedImported: true!
    expect(await records()).toHaveLength(0);
    expect(activeEnv.swMessages).toContainEqual({ type: "stint-library", id: "monza", deletedImported: true });
    expect(activeEnv.libraryBroadcasts).toContainEqual({ type: "stint-library", id: "monza", deletedImported: true });

    // 3. Uncommitted mutatePack (CAS mismatch) MUST NOT send a spurious SW invalidation.
    await commit("miami", { id: "miami", saved: makePack("miami", hashB), writeToken: "tok-live" });
    activeEnv.swMessages.length = 0;
    activeEnv.libraryBroadcasts.length = 0;
    const applied = await mutatePack("miami", () => undefined, { expectedToken: "tok-stale", throwOnMismatch: false });
    expect(applied).toBe(false);
    expect(activeEnv.swMessages).toHaveLength(0);
    expect(activeEnv.libraryBroadcasts).toHaveLength(0);
  });

  test("#99: clearOfflineStorage with failed music clear broadcasts musicCleared: false so sibling tabs refresh without dispatching stint:storage-cleared", async () => {
    activeEnv = setupEnv();
    await commit("monza", { id: "monza", saved: makePack("monza", hashA), writeToken: "t1" });
    await putBlobInCache(activeEnv.cacheStorage, hashA);
    await putBlobInCache(activeEnv.cacheStorage, trackHashes["monza"]);

    // Seed OPFS custom music file and make deleting it fail.
    const musicFile = await activeEnv.opfsRoot.getFileHandle("stint-music-v1", { create: true });
    musicFile.bytes = new Uint8Array([1, 2, 3, 4]);
    let failMusicDelete = true;
    activeEnv.opfsRoot.onRemoveEntry = (name) => {
      if (failMusicDelete && name === "stint-music-v1") {
        throw new DOMException("Locked music file", "UnknownError");
      }
    };

    const siblingPayloads: unknown[] = [];
    const siblingChannel = new FakeBroadcastChannel("stint-offline");
    siblingChannel.onmessage = (event) => {
      siblingPayloads.push(event.data);
    };

    let notifyRefresh: (() => void) | undefined;
    const unsub = subscribeOffline(() => {
      notifyRefresh?.();
    });

    try {
      // Wait for initial subscribe refresh to settle.
      await new Promise(resolve => setTimeout(resolve, 20));
      activeEnv.windowEvents.length = 0;
      siblingPayloads.length = 0;

      // 1. Clear All fails ONLY on custom music -> broadcasts { id: "*", musicCleared: false }.
      await expect(clearOfflineStorage()).rejects.toMatchObject({ name: "UnknownError" });
      expect(activeEnv.windowEvents).not.toContain("stint:storage-cleared");
      expect(siblingPayloads).toContainEqual({ id: "*", musicCleared: false });

      // 2. Deliver the exact broadcast payload to a sibling tab's offline subscriber:
      //    it MUST refresh its library and cancel active external OpenF1 downloads,
      //    while NOT dispatching stint:storage-cleared!
      activeEnv.windowEvents.length = 0;
      const siblingExternalJob = beginExternalJob("miami");
      try {
        const refreshed = new Promise<void>(resolve => { notifyRefresh = resolve; });
        siblingChannel.postMessage(siblingPayloads.at(-1));
        await refreshed;
        expect(siblingExternalJob.controller.signal.aborted).toBe(true);
        expect(activeEnv.windowEvents).not.toContain("stint:storage-cleared");
      } finally {
        notifyRefresh = undefined;
        siblingExternalJob.release();
      }

      // 3. When custom music clearing succeeds -> broadcasts { id: "*", musicCleared: true }
      //    and BOTH the initiating tab and sibling tabs dispatch stint:storage-cleared.
      failMusicDelete = false;
      activeEnv.windowEvents.length = 0;
      siblingPayloads.length = 0;

      await clearOfflineStorage();
      expect(activeEnv.windowEvents).toContain("stint:storage-cleared");
      expect(siblingPayloads).toContainEqual({ id: "*", musicCleared: true });

      activeEnv.windowEvents.length = 0;
      const refreshedAfterSuccess = new Promise<void>(resolve => { notifyRefresh = resolve; });
      siblingChannel.postMessage(siblingPayloads.at(-1));
      await refreshedAfterSuccess;
      notifyRefresh = undefined;
      expect(activeEnv.windowEvents).toContain("stint:storage-cleared");
    } finally {
      unsub();
      siblingChannel.close();
    }
  });
});
