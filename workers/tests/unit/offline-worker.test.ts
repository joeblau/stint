import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { replayIdentity, replayKey } from "@stint/replay-core/history/wire";
import type { Track } from "@stint/replay-core/types";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { download } from "../../lib/offline/storage";
import { clearMusicFile } from "../../lib/audio/music-store";
import { cleanupRoot } from "../../lib/offline/db";
import { openHistorical } from "../../lib/history";

const script = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const old = "https://assets.example/v/111111111111111111111111/";
const data = "https://cdn.example/v/222222222222222222222222/";
const origin = "https://viewer.example";
const digest = "a".repeat(64);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

test("WebKit private mode can clear fallback storage without hiding a failed OPFS deletion", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "storage");
  const denied = async () => { throw new DOMException("Unavailable", "UnknownError"); };
  try {
    Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: denied } });
    expect(await cleanupRoot()).toBeUndefined();
    await clearMusicFile();
    Object.defineProperty(navigator, "storage", {
      configurable: true, value: { getDirectory: async () => ({ removeEntry: denied }) },
    });
    await expect(clearMusicFile()).rejects.toMatchObject({ name: "UnknownError" });
  } finally {
    if (original) Object.defineProperty(navigator, "storage", original);
    else Reflect.deleteProperty(navigator, "storage");
  }
});

// Full in-memory CacheStorage + IndexedDB + BroadcastChannel fakes to exercise
// real unmocked sw.js lifecycle, persistence, validation, and concurrency code.
class FakeCache {
  readonly entries = new Map<string, Response>();
  onOperation?: (op: string, key?: string) => Promise<void> | void;

  private normalize(input: RequestInfo | URL) {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw, origin).href;
  }

  async match(input: RequestInfo | URL) {
    await this.onOperation?.("match", this.normalize(input));
    return this.entries.get(this.normalize(input))?.clone();
  }

  async matchAll() {
    await this.onOperation?.("matchAll");
    return [...this.entries.values()].map(response => response.clone());
  }

  async put(input: RequestInfo | URL, response: Response) {
    const key = this.normalize(input);
    await this.onOperation?.("put", key);
    // Per Cache Storage spec, put replaces by deleting any existing entry and appending the fresh record.
    this.entries.delete(key);
    this.entries.set(key, response.clone());
  }

  async delete(input: RequestInfo | URL) {
    const key = this.normalize(input);
    await this.onOperation?.("delete", key);
    return this.entries.delete(key);
  }

  async keys() {
    await this.onOperation?.("keys");
    return [...this.entries.keys()].map(url => new Request(url));
  }

  async addAll(requests: Array<RequestInfo | URL>, fetcher?: (req: Request) => Promise<Response>) {
    const staged: Array<[string, Response]> = [];
    for (const item of requests) {
      const req = item instanceof Request ? item : new Request(this.normalize(item));
      const res = fetcher ? await fetcher(req) : new Response("cached:" + req.url);
      if (!res.ok) throw new Error("addAll failed: " + req.url);
      staged.push([this.normalize(req), res]);
    }
    for (const [k, v] of staged) this.entries.set(k, v.clone());
  }
}

class FakeCacheStorage {
  readonly stores = new Map<string, FakeCache>();
  fetcher?: (req: Request) => Promise<Response>;

  async open(name: string) {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new FakeCache();
      const origAddAll = cache.addAll.bind(cache);
      cache.addAll = (reqs: Array<RequestInfo | URL>) => origAddAll(reqs, this.fetcher);
      this.stores.set(name, cache);
    }
    return cache;
  }

  async has(name: string) {
    return this.stores.has(name);
  }

  async keys() {
    return [...this.stores.keys()];
  }

  async delete(name: string) {
    return this.stores.delete(name);
  }
}

class FakeBroadcastBus {
  private readonly channels = new Map<string, Set<FakeChannel>>();

  createConstructor() {
    const bus = this;
    return class BroadcastChannel {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      closed = false;
      constructor(readonly name: string) {
        let set = bus.channels.get(name);
        if (!set) bus.channels.set(name, (set = new Set()));
        set.add(this);
      }
      postMessage(data: unknown) {
        if (this.closed) return;
        for (const peer of bus.channels.get(this.name) ?? []) {
          if (peer !== this && !peer.closed) peer.onmessage?.({ data });
        }
      }
      close() {
        this.closed = true;
        bus.channels.get(this.name)?.delete(this);
      }
    };
  }
}
type FakeChannel = { closed: boolean; onmessage: ((event: { data: unknown }) => void) | null; close(): void; postMessage(data: unknown): void };

interface FakeIDBOptions {
  packs?: Map<string, unknown>;
  blobs?: Map<string, unknown>;
  openBehavior?: () => { error?: unknown; upgradeAbort?: boolean; closedOnTransaction?: boolean };
  beforeGetAll?: () => Promise<void>;
}

function createFakeIDB(options: FakeIDBOptions = {}) {
  const packs = options.packs ?? new Map<string, unknown>();
  const blobs = options.blobs ?? new Map<string, unknown>();
  let openCount = 0;
  let getAllCount = 0;
  const connections: Array<{
    closed: boolean;
    onclose: (() => void) | null;
    onversionchange: (() => void) | null;
    close: () => void;
    triggerClose: () => void;
  }> = [];

  const indexedDB = {
    open(_name: string) {
      openCount++;
      const behavior = options.openBehavior?.() ?? {};
      const req: Record<string, unknown> = {
        result: undefined,
        error: undefined,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        transaction: { abort() { aborted = true; } },
      };
      let aborted = false;
      queueMicrotask(() => {
        if (behavior.upgradeAbort) {
          (req.onupgradeneeded as (() => void) | null)?.();
          if (aborted) {
            req.error = new DOMException("Aborted", "AbortError");
            (req.onerror as (() => void) | null)?.();
            return;
          }
        }
        if (behavior.error) {
          req.error = behavior.error;
          (req.onerror as (() => void) | null)?.();
          return;
        }
        const conn = {
          closed: false,
          onclose: null as (() => void) | null,
          onversionchange: null as (() => void) | null,
          close() { this.closed = true; },
          triggerClose() {
            this.closed = true;
            this.onclose?.();
          },
          transaction(storeName: string) {
            if (this.closed || behavior.closedOnTransaction) {
              throw new DOMException("The database connection is closing.", "InvalidStateError");
            }
            const storeMap = storeName === "packs" ? packs : blobs;
            const tx: Record<string, unknown> = {
              error: null,
              onabort: null,
              objectStore() {
                return {
                  get(key: string) {
                    const getReq: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      getReq.result = storeMap.get(key);
                      (getReq.onsuccess as (() => void) | null)?.();
                    });
                    return getReq;
                  },
                  getAll() {
                    getAllCount++;
                    const allReq: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
                    Promise.resolve(options.beforeGetAll?.()).then(() => {
                      allReq.result = [...storeMap.values()];
                      (allReq.onsuccess as (() => void) | null)?.();
                    }, error => {
                      allReq.error = error;
                      (allReq.onerror as (() => void) | null)?.();
                    });
                    return allReq;
                  },
                };
              },
            };
            return tx;
          },
        };
        connections.push(conn);
        req.result = conn;
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  };

  return {
    indexedDB, packs, blobs, connections,
    get openCount() { return openCount; },
    get getAllCount() { return getAllCount; },
  };
}

function makePack(
  circuit: string,
  year: number,
  opts: {
    preview?: boolean;
    imported?: boolean;
    root?: string;
    trackSha?: string;
    extraFiles?: Array<{ path: string; body: string }>;
    shell?: string;
  } = {},
) {
  const key = replayKey(circuit, year);
  const id = opts.preview ? "preview-" + key : key;
  const root = opts.root ?? data;
  const trackSha = opts.trackSha ?? digest;
  const bodies = new Map<string, string>();
  const manifestBody = JSON.stringify({ id, year, circuit });
  const manifestSha = sha(id + ":manifest:" + root);
  const radioBody = id + "-radio";
  const radioSha = sha(id + ":radio:" + root);
  bodies.set(trackSha, "survey:" + circuit);
  bodies.set(manifestSha, manifestBody);
  bodies.set(radioSha, radioBody);

  const files = [
    { url: root + "tracks/" + circuit + ".json", sha256: trackSha, bytes: Buffer.byteLength("survey:" + circuit) },
    { url: root + "replays/" + key + "/manifest.json", sha256: manifestSha, bytes: Buffer.byteLength(manifestBody) },
    { url: root + "replays/" + key + "/audio/message.mp3", sha256: radioSha, bytes: Buffer.byteLength(radioBody) },
  ];
  for (const extra of opts.extraFiles ?? []) {
    const h = sha(id + ":" + extra.path + ":" + extra.body);
    bodies.set(h, extra.body);
    files.push({ url: root + "replays/" + key + "/" + extra.path, sha256: h, bytes: Buffer.byteLength(extra.body) });
  }
  const pack = {
    dataRoot: root,
    year,
    circuitId: circuit,
    revision: sha("rev:" + id),
    source: (opts.preview ? "preview" : "historical") as "preview" | "historical",
    ...(opts.imported ? { imported: true } : {}),
    ...(opts.shell ? { shell: opts.shell } : {}),
    files,
  };
  return { id, key, row: { id, saved: pack }, pack, bodies };
}

function createFullWorker(options: {
  version?: string;
  caches?: FakeCacheStorage;
  idb?: ReturnType<typeof createFakeIDB>;
  broadcastBus?: FakeBroadcastBus | null;
  clients?: Array<{ id: string; posted: unknown[]; postMessage(msg: unknown): void }>;
  activeRegistration?: boolean;
  locks?: { request: (name: string, fn: () => Promise<unknown>) => Promise<unknown> };
  fetchImpl?: (req: Request) => Promise<Response> | Response;
  trackHashes?: Record<string, string>;
  dataRoot?: string;
  shellFiles?: string[];
} = {}) {
  const version = options.version ?? "v1";
  const cacheStorage = options.caches ?? new FakeCacheStorage();
  const idb = options.idb ?? createFakeIDB();
  const requests: string[] = [];
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let skipWaitingCalls = 0;
  let claimCalls = 0;
  const openClients = options.clients ?? [];

  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(new URL(String(input), origin).href, init);
    requests.push(req.url);
    if (options.fetchImpl) return options.fetchImpl(req);
    return new Response(null, { status: 404 });
  };
  cacheStorage.fetcher = fetchFn;

  const selfObj: Record<string, unknown> = {
    location: new URL(origin + "/stint/sw.js?v=" + encodeURIComponent(version)),
    registration: { active: options.activeRegistration ? { state: "activated" } : null },
    skipWaiting: async () => { skipWaitingCalls++; },
    clients: {
      matchAll: async () => openClients,
      claim: async () => { claimCalls++; },
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      let arr = listeners.get(type);
      if (!arr) listeners.set(type, (arr = []));
      arr.push(fn);
    },
  };

  const sandbox: Record<string, unknown> = {
    URL, Response, Request, DOMException, Headers, AbortController, AbortSignal,
    caches: cacheStorage,
    indexedDB: idb.indexedDB,
    navigator: { onLine: true, ...(options.locks ? { locks: options.locks } : {}) },
    self: selfObj,
    fetch: fetchFn,
  };
  if (options.broadcastBus) {
    sandbox.BroadcastChannel = options.broadcastBus.createConstructor();
  }

  const api = runInNewContext(script + `
    ({ route, allPacks, readPack, activeFiles, loadSaved, pinned, remember, lookup, install, activate,
       getSaved: () => saved, getDb: () => db });
  `, sandbox) as {
    route: (event: { request: Request; waitUntil?: (p: Promise<unknown>) => void }, url: URL) => Promise<Response>;
    allPacks: () => Promise<unknown[]>;
    readPack: (id: string) => Promise<unknown>;
    activeFiles: () => Promise<{ files: Map<string, unknown>; library: Record<string, string> }>;
    loadSaved: () => Promise<{ files: Map<string, unknown>; library: Record<string, string> }>;
    pinned: (url: string) => Promise<Response | undefined>;
    remember: (url: string, response: Response) => Promise<void>;
    lookup: (store: string, key?: string) => Promise<unknown>;
    install: () => Promise<void>;
    activate: () => Promise<void>;
    getSaved: () => unknown;
    getDb: () => unknown;
  };

  async function seedShell(v = version, extraFiles: string[] = []) {
    const files = ["/stint/calendar", ...extraFiles];
    const shell = await cacheStorage.open("stint-shell-v1-" + v);
    const json = {
      version: v,
      dataRoot: (options.dataRoot ?? data).replace(/\/$/, ""),
      files,
      trackHashes: options.trackHashes ?? { monza: digest, imola: sha("imola-track") },
    };
    await shell.put("/stint/shell.json", Response.json(json));
    await shell.put("/stint/calendar", new Response("calendar:" + v));
    for (const f of extraFiles) await shell.put(f, new Response("chunk:" + v + ":" + f));
    return json;
  }

  async function seedContent(bodies: Map<string, string>) {
    const contentCache = await cacheStorage.open("stint-content-v1");
    for (const [hash, body] of bodies) {
      await contentCache.put("/stint/_content/" + hash, new Response(body));
    }
  }

  async function dispatch(type: string, event: Record<string, unknown>) {
    const waits: Promise<unknown>[] = [];
    const ev = { ...event, waitUntil(p: Promise<unknown>) { waits.push(Promise.resolve(p)); } };
    for (const fn of listeners.get(type) ?? []) fn(ev);
    await Promise.all(waits);
  }

  async function dispatchFetch(url: string, init: RequestInit = {}): Promise<Response> {
    let responsePromise: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    const ev = {
      request: new Request(url, init),
      respondWith(p: Promise<Response> | Response) { responsePromise = Promise.resolve(p); },
      waitUntil(p: Promise<unknown>) { waits.push(Promise.resolve(p)); },
    };
    for (const fn of listeners.get("fetch") ?? []) fn(ev);
    const res = responsePromise ? await responsePromise : await fetchFn(ev.request);
    await Promise.all(waits);
    return res;
  }

  return {
    api, caches: cacheStorage, idb, requests, openClients,
    seedShell, seedContent, dispatch, dispatchFetch,
    get skipWaitingCalls() { return skipWaitingCalls; },
    get claimCalls() { return claimCalls; },
    get(url: string, init: RequestInit = {}) {
      const waits: Promise<unknown>[] = [];
      return api.route({ request: new Request(url, init), waitUntil: p => { waits.push(p); } }, new URL(url))
        .then(async res => { await Promise.all(waits); return res; });
    },
  };
}

// Run the shipped SW in an isolated context. Fake its browser I/O boundaries
// to exercise URL dispatch without starting a browser, CDN or HTTP server.
function worker() {
  const requests: string[] = [];
  const rows = new Map<string, unknown>();
  const bodies = new Map<string, string>();
  const runtime = new Map<string, Response>();
  const navigator = { onLine: true };
  const app = { data, files: new Map(), trackHashes: { monza: digest },
    shell: { match: async () => new Response("calendar") } };
  const route = runInNewContext(script + `
    settings = Promise.resolve(app);
    readPack = async id => rows.get(id);
    allPacks = async () => Array.from(rows, ([id,saved]) => ({id,saved}));
    content = async file => bodies.has(file.sha256) ? new Response(bodies.get(file.sha256)) : undefined;
    route;
  `, {
    URL, Response, Request, DOMException, rows, bodies, app, navigator,
    caches: { open: async () => ({ match: async (url: string) => runtime.get(url)?.clone() }) },
    self: { location: new URL(origin + "/stint/sw.js?v=current"), addEventListener() {} },
    fetch(request: Request) { requests.push(request.url); return new Response(null, { status: 404 }); },
  }) as (event: { request: Request }, url: URL) => Promise<Response>;

  function add(year: number, preview: boolean) {
    const key = replayKey("monza", year);
    const id = preview ? "preview-" + key : key;
    const url = old + "replays/" + key + "/";
    const manifestHash = sha(id);
    const radioHash = sha(id + "-radio");
    rows.set(id, {
      year, circuitId: "monza", source: preview ? "preview" : "historical", imported: true,
      files: [
        { url: old + "tracks/monza.json", sha256: digest, bytes: 6 },
        { url: url + "manifest.json", sha256: manifestHash, bytes: id.length },
        { url: url + "audio/message.mp3", sha256: radioHash, bytes: (id + "-radio").length },
      ],
    });
    bodies.set(digest, "survey");
    bodies.set(manifestHash, id);
    bodies.set(radioHash, id + "-radio");
  }
  function get(url: string, init: RequestInit = {}) {
    return route({ request: new Request(url, init) }, new URL(url));
  }
  return { app, add, get, bodies, requests, navigator, runtime };
}

test("offline calendar gestures reuse cached score files and defer missing ones", async () => {
  const sw = worker();
  sw.navigator.onLine = false;
  const midi = data + "audio/StintGrid.mid";
  const bank = data + "audio/StintGrid.sf2";
  sw.runtime.set(midi, new Response("cached"));
  expect(await (await sw.get(midi)).text()).toBe("cached");
  expect((await sw.get(bank)).status).toBe(204);
  expect(sw.requests).toEqual([]);
  sw.navigator.onLine = true;
  expect((await sw.get(bank)).status).toBe(404);
  expect(sw.requests).toEqual([bank]);
});

test("versioned CDN rotations retain preview, full and radio assets across all supported seasons", async () => {
  const sw = worker();
  for (const year of [1950, 2026, 2100]) {
    sw.add(year, false);
    sw.add(year, true);
  }
  for (const year of [1950, 2026, 2100]) {
    const id = replayKey("monza", year);
    const url = data + "replays/" + id + "/";
    expect(await (await sw.get(url + "manifest.json?source=preview")).text()).toBe("preview-" + id);
    expect(await (await sw.get(url + "manifest.json?source=historical")).text()).toBe(id);
    expect(await (await sw.get(url + "manifest.json")).text()).toBe(id);
    const range = await sw.get(url + "audio/message.mp3?source=preview", { headers: { Range: "bytes=-5" } });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe("radio");
  }
  expect(await (await sw.get(data + "tracks/monza.json")).text()).toBe("survey");
  expect(sw.requests).toEqual([]);
});

test("a stale survey or evicted private clip fails closed through a CDN change and forced reload", async () => {
  const sw = worker();
  sw.add(2024, false);
  sw.add(2024, true);
  sw.bodies.delete(sha("preview-2024-monza-radio"));
  const path = "replays/2024-monza/audio/message.mp3";
  for (const base of [old, data]) {
    expect((await sw.get(base + path + "?source=preview", { cache: "reload" })).status).toBe(409);
  }
  expect(await (await sw.get(data + path + "?source=historical")).text()).toBe("2024-monza-radio");
  sw.app.trackHashes.monza = "b".repeat(64);
  expect((await sw.get(data + path)).status).toBe(409);
  expect(sw.requests).toEqual([]);
});

test("invalid replay identifiers and cancelled transfers fail before touching storage or network", async () => {
  for (const key of ["1949-monza", "2101-monza", "2026-monza", "2024-../monza", "/monza", "monza?x"]) {
    expect(() => replayIdentity(key)).toThrow();
  }
  const job = new AbortController();
  job.abort();
  const updates: unknown[] = [];
  await expect(download("2024-monza", job.signal, s => updates.push(s))).rejects.toThrow();
  expect(updates).toEqual([]);
});

test("#75 malformed pack rows are isolated and never hide valid saved packs or pinned files", async () => {
  const imolaTrack = sha("imola-track");
  const validImola = makePack("imola", 2026, { trackSha: imolaTrack });
  const idb = createFakeIDB();
  // Malformed rows: missing files, non-canonical id, bad sha256, non-positive bytes, bad draft, non-string path.
  idb.packs.set("monza", { id: "monza", saved: { source: "historical" } });
  idb.packs.set("2026-monza", { id: "2026-monza", saved: validImola.pack });
  idb.packs.set("bahrain", {
    id: "bahrain",
    saved: { source: "historical", files: [{ url: data + "tracks/bahrain.json", sha256: "not-hex", bytes: 10 }] },
  });
  idb.packs.set("miami", {
    id: "miami",
    saved: { source: "historical", files: [{ url: data + "tracks/miami.json", sha256: digest, bytes: 0 }] },
  });
  idb.packs.set("spa", {
    id: "spa",
    saved: validImola.pack,
    draft: { source: "historical", files: [{ url: data + "tracks/spa.json", sha256: digest, bytes: 10, path: 42 }] },
  });
  idb.packs.set(validImola.id, validImola.row);

  const sw = createFullWorker({ idb, trackHashes: { monza: digest, imola: imolaTrack } });
  await sw.seedShell();
  await sw.seedContent(validImola.bodies);
  // Also poison legacy cache with one corrupt JSON entry and one missing-files entry.
  const legacy = await sw.caches.open("stint-packs-v1");
  await legacy.put("/stint/_packs/broken-json", new Response("{not json"));
  await legacy.put("/stint/_packs/broken-shape", Response.json({ id: "monaco", saved: { source: "preview" } }));

  const rows = await sw.api.allPacks() as Array<{ id: string }>;
  expect(rows.map(r => r.id)).toEqual(["imola"]);

  const { library, files } = await sw.api.activeFiles();
  expect(library).toEqual({ imola: "historical" });
  expect(files.has(data + "tracks/imola.json")).toBe(true);

  const pinned = await sw.api.pinned(data + "tracks/imola.json");
  expect(await pinned?.text()).toBe("survey:imola");
  // Malformed row read directly returns undefined instead of throwing.
  expect(await sw.api.readPack("monza")).toBeUndefined();
});

test("#77 deleted imported pack tombstones fail closed (409) across deletion, CDN rotation, and SW restart", async () => {
  const sharedCaches = new FakeCacheStorage();
  const idb = createFakeIDB();
  const imported = makePack("monza", 2024, {
    imported: true,
    root: old,
    extraFiles: [{ path: "chunks/p0001-private.bin", body: "secret-poses" }],
  });
  idb.packs.set(imported.id, imported.row);

  const sw1 = createFullWorker({ caches: sharedCaches, idb, trackHashes: { monza: digest } });
  await sw1.seedShell();
  await sw1.seedContent(imported.bodies);

  // Serve manifest once while imported pack exists (records persisted tombstones).
  const manifestRes = await sw1.get(data + "replays/2024-monza/manifest.json?source=historical");
  expect(manifestRes.status).toBe(200);
  expect(await sharedCaches.has("stint-imported-tombstones-v1")).toBe(true);

  // Delete imported pack pointer from IndexedDB and notify SW.
  idb.packs.delete(imported.id);
  await sw1.dispatch("message", { data: { type: "stint-library", id: "2024-monza" } });

  // Open player requests previously unloaded private chunk and radio URLs: MUST fail closed (409), NEVER fetch!
  expect((await sw1.get(data + "replays/2024-monza/chunks/p0001-private.bin?source=historical")).status).toBe(409);
  expect((await sw1.get(data + "replays/2024-monza/audio/message.mp3?source=historical", { cache: "reload" })).status).toBe(409);
  expect((await sw1.get(data + "replays/2024-monza/audio/message.mp3")).status).toBe(409);
  // Stale CDN URL must ALSO fail closed (409), never falling back to the old CDN!
  expect((await sw1.get(old + "replays/2024-monza/chunks/p0001-private.bin?source=historical")).status).toBe(409);
  expect(sw1.requests).toEqual([]);

  // Restart SW (fresh worker context with empty in-memory tombstones, sharing only Cache Storage & empty IDB).
  const sw2 = createFullWorker({ caches: sharedCaches, idb, trackHashes: { monza: digest } });
  expect((await sw2.get(data + "replays/2024-monza/chunks/p0001-private.bin?source=historical")).status).toBe(409);
  expect((await sw2.get(old + "replays/2024-monza/audio/message.mp3")).status).toBe(409);
  expect(sw2.requests).toEqual([]);

  // Unrelated public preview source for the same replay key is NOT blocked by historical tombstone.
  const previewRes = await sw2.get(data + "replays/2024-monza/manifest.json?source=preview");
  expect(previewRes.status).toBe(404);
  expect(sw2.requests).toEqual([data + "replays/2024-monza/manifest.json?source=preview"]);
});

test("#77 active imported replay player in history/index.ts revokes and broadcasts disposal on library deletion", async () => {
  const fixtureDir = resolve(import.meta.dir, "../../../tools/web-export/replays/fixtures/monza");
  const track: Track = buildCatalog().tracks.find(c => c.id === "monza")!;
  const rawManifest = JSON.parse(readFileSync(resolve(fixtureDir, "manifest.json"), "utf8"));
  const extrasBytes = readFileSync(resolve(fixtureDir, rawManifest.extras.path));
  const manifestBytes = Buffer.from(JSON.stringify(rawManifest));
  const fixtureId = replayKey(track.id, rawManifest.year);
  const packKey = rawManifest.source === "preview" ? "preview-" + fixtureId : fixtureId;
  const trackDigest = sha("dummy-track");
  const packRecord = {
    id: packKey,
    saved: {
      dataRoot: "https://viewer.example/stint/data/",
      year: rawManifest.year,
      circuitId: track.id,
      revision: rawManifest.revision,
      source: rawManifest.source,
      imported: true,
      files: [
        { url: "https://viewer.example/stint/data/tracks/monza.json", sha256: trackDigest, bytes: 10 },
      ],
    },
    verifiedAt: Date.now(),
  };

  // Back storage.library() via our fake IDB + caches so openHistorical detects imported=true.
  const idb = createFakeIDB();
  idb.packs.set(packKey, packRecord);
  const cacheStorage = new FakeCacheStorage();
  const contentCache = await cacheStorage.open("stint-content-v1");
  await contentCache.put("/stint/_content/" + trackDigest, new Response("track"));

  const bus = new FakeBroadcastBus();
  const FakeBC = bus.createConstructor();
  const swPosted: unknown[] = [];
  const lifecycleEvents: unknown[] = [];
  const lifecycleObserver = new FakeBC("stint-replay-lifecycle");
  lifecycleObserver.onmessage = e => lifecycleEvents.push(e.data);

  const swListeners = new Set<(e: MessageEvent) => void>();
  const fetchedUrls: string[] = [];

  const origFetch = globalThis.fetch;
  const origIDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const origBC = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const origSW = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

  try {
    // Also align catalog track hash check inside library() by matching track.id's actual hash in catalog.
    const { trackHashes } = await import("@stint/replay-core/catalog");
    const realTrackHash = trackHashes[track.id];
    packRecord.saved.files[0].sha256 = realTrackHash;
    await contentCache.put("/stint/_content/" + realTrackHash, new Response("track"));

    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: idb.indexedDB });
    Object.defineProperty(globalThis, "caches", { configurable: true, value: cacheStorage });
    Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: FakeBC });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { postMessage: (msg: unknown) => swPosted.push(msg) },
        addEventListener: (_type: string, fn: (e: MessageEvent) => void) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: (e: MessageEvent) => void) => swListeners.delete(fn),
      },
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url.includes("manifest.json")) return new Response(manifestBytes, { status: 200 });
      if (url.includes(rawManifest.extras.path)) return new Response(extrasBytes, { status: 200 });
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const replay = await openHistorical(track, undefined, rawManifest.year, rawManifest.source);
    expect(swPosted.some(m => (m as { type?: string; action?: string }).type === "stint-imported-player" &&
      (m as { action?: string }).action === "open")).toBe(true);

    // Attach a synthetic private radio clip URL to confirm revocation strips it.
    const extras = replay.extras!;
    if (extras.teamRadio.length === 0) {
      extras.teamRadio.push({
        id: "clip-1", time: 5, driverID: "NOR", driverNumber: 1, driverName: "Lando Norris", teamColor: "#FF8800",
        audioUrl: "https://cdn.example/replays/monza/audio/private.mp3?source=preview",
        audioFile: { path: "audio/private.mp3", sha256: digest, bytes: 123 },
      });
    } else {
      extras.teamRadio[0].audioUrl = "https://cdn.example/replays/monza/audio/private.mp3?source=preview";
    }

    const beforeDeleteFetches = fetchedUrls.length;
    // Simulate another tab deleting the imported pack and broadcasting on "stint-offline".
    idb.packs.delete(packKey);
    const otherTab = new FakeBC("stint-offline");
    otherTab.postMessage(fixtureId);
    otherTab.close();

    // Immediately requesting an unloaded chunk must fail closed WITHOUT issuing any fetch!
    await expect(replay.ensure(0)).rejects.toThrow("removed");
    expect(fetchedUrls.length).toBe(beforeDeleteFetches);
    expect(replay.sample(0)).toBeNull();
    expect(extras.teamRadio[0].audioUrl).toBeUndefined();
    expect(lifecycleEvents.some(m => (m as { type?: string }).type === "stint-player-disposed")).toBe(true);
    expect(swPosted.some(m => (m as { type?: string }).type === "stint-player-disposed")).toBe(true);
    replay.dispose();

    // Also verify SW message fallback when BroadcastChannel is unavailable.
    Reflect.deleteProperty(globalThis, "BroadcastChannel");
    idb.packs.set(packKey, packRecord);
    const replay2 = await openHistorical(track, undefined, rawManifest.year, rawManifest.source);
    const beforeSwMsgFetches = fetchedUrls.length;
    idb.packs.delete(packKey);
    for (const listener of swListeners) {
      listener({ data: { type: "stint-library", id: fixtureId } } as MessageEvent);
    }
    await expect(replay2.ensure(0)).rejects.toThrow("removed");
    expect(fetchedUrls.length).toBe(beforeSwMsgFetches);
    replay2.dispose();
  } finally {
    lifecycleObserver.close();
    globalThis.fetch = origFetch;
    if (origIDB) Object.defineProperty(globalThis, "indexedDB", origIDB);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    if (origCaches) Object.defineProperty(globalThis, "caches", origCaches);
    else Reflect.deleteProperty(globalThis, "caches");
    if (origBC) Object.defineProperty(globalThis, "BroadcastChannel", origBC);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (origSW) Object.defineProperty(navigator, "serviceWorker", origSW);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

test("#78 allPacks merges IndexedDB and legacy Cache Storage rows without hiding unmigrated legacy packs", async () => {
  const imolaTrack = sha("imola-track");
  const monzaIdb = makePack("monza", 2026, { root: data, trackSha: digest });
  const monzaLegacy = makePack("monza", 2026, { root: old, trackSha: digest });
  const imolaLegacy = makePack("imola", 2026, { preview: true, root: old, trackSha: imolaTrack });

  const idb = createFakeIDB();
  idb.packs.set("monza", monzaIdb.row); // IDB has >= 1 row!

  const sw = createFullWorker({ idb, trackHashes: { monza: digest, imola: imolaTrack } });
  await sw.seedShell();
  await sw.seedContent(monzaIdb.bodies);
  await sw.seedContent(imolaLegacy.bodies);

  const legacy = await sw.caches.open("stint-packs-v1");
  await legacy.put("/stint/_packs/monza", Response.json(monzaLegacy.row));
  // Store unmigrated legacy preview with unprefixed legacy id "imola" (normalized to "preview-imola").
  await legacy.put("/stint/_packs/imola", Response.json({ id: "imola", saved: imolaLegacy.pack }));

  const rows = await sw.api.allPacks() as Array<{ id: string; saved: { dataRoot: string } }>;
  const byId = new Map(rows.map(r => [r.id, r]));
  expect([...byId.keys()].sort()).toEqual(["monza", "preview-imola"]);
  // Valid IDB row takes precedence over legacy for the same id.
  expect(byId.get("monza")!.saved.dataRoot).toBe(data);
  // Unmigrated legacy row remains visible in activeFiles and pinned assets.
  const { library } = await sw.api.activeFiles();
  expect(library).toEqual({ monza: "historical", imola: "preview" });
  expect(await (await sw.api.pinned(data + "tracks/imola.json"))?.text()).toBe("survey:imola");
});

test("#79 V2 defers takeover and retains V1 shell caches so open V1 tabs keep loading V1 lazy chunks", async () => {
  const sharedCaches = new FakeCacheStorage();
  const v1Chunk = "/stint/_next/static/chunks/v1-lazy-aaa111.js";
  const v1EncodedChunk = "/stint/_next/static/chunks/%28race%29-v1-bbb222.js";
  const v2Chunk = "/stint/_next/static/chunks/v2-lazy-ccc333.js";
  const v1Tab = { id: "client-v1", posted: [] as unknown[], postMessage(msg: unknown) { this.posted.push(msg); } };

  // 1. First install (no previous worker, no old shell caches): takes control immediately.
  const swV1 = createFullWorker({
    version: "v1",
    caches: sharedCaches,
    clients: [v1Tab],
    activeRegistration: false,
    fetchImpl: async req => {
      if (req.url.endsWith("/stint/shell.json")) {
        return Response.json({
          version: "v1", dataRoot: data.replace(/\/$/, ""),
          files: ["/stint/calendar", v1Chunk, v1EncodedChunk], trackHashes: { monza: digest },
        });
      }
      return new Response("body:" + new URL(req.url).pathname, { status: 200 });
    },
  });
  await swV1.api.install();
  expect(swV1.skipWaitingCalls).toBe(1);
  await swV1.api.activate();
  expect(swV1.claimCalls).toBe(1);
  expect(await sharedCaches.has("stint-shell-v1-v1")).toBe(true);

  // 2. V2 installs while V1 is active and V1 tab is still open: MUST NOT skipWaiting or delete V1 cache!
  const swV2WithOpenTab = createFullWorker({
    version: "v2",
    caches: sharedCaches,
    clients: [v1Tab],
    activeRegistration: true,
    fetchImpl: async req => {
      if (req.url.endsWith("/stint/shell.json")) {
        return Response.json({
          version: "v2", dataRoot: data.replace(/\/$/, ""),
          files: ["/stint/calendar", v2Chunk], trackHashes: { monza: digest },
        });
      }
      if (req.url.includes("v1-")) return new Response(null, { status: 404 });
      return new Response("body:" + new URL(req.url).pathname, { status: 200 });
    },
  });
  await swV2WithOpenTab.api.install();
  expect(swV2WithOpenTab.skipWaitingCalls).toBe(0);
  // Even if V2 activates while V1 tab is still open, V1 cache stays intact and V1 tab isn't hijacked.
  await swV2WithOpenTab.api.activate();
  expect(swV2WithOpenTab.claimCalls).toBe(0);
  expect(await sharedCaches.has("stint-shell-v1-v1")).toBe(true);
  expect(await sharedCaches.has("stint-shell-v1-v2")).toBe(true);

  // V1 tab requests its lazy chunks (including route-group decoded variant) through V2 while CDN 404s V1 chunks.
  swV2WithOpenTab.requests.length = 0;
  const res1 = await swV2WithOpenTab.get(origin + v1Chunk);
  expect(res1.status).toBe(200);
  expect(await res1.text()).toBe("body:" + v1Chunk);
  const res2 = await swV2WithOpenTab.get(origin + "/stint/_next/static/chunks/(race)-v1-bbb222.js");
  expect(res2.status).toBe(200);
  expect(await res2.text()).toBe("body:" + v1EncodedChunk);
  expect(swV2WithOpenTab.requests).toEqual([]);

  // 3. Once all tabs close (no open clients), V2 activation safely prunes old V1 shell cache.
  const swV2NoTabs = createFullWorker({
    version: "v2",
    caches: sharedCaches,
    clients: [],
    activeRegistration: true,
  });
  await swV2NoTabs.api.activate();
  expect(await sharedCaches.has("stint-shell-v1-v1")).toBe(false);
  expect(await sharedCaches.has("stint-shell-v1-v2")).toBe(true);
  expect(swV2NoTabs.claimCalls).toBe(1);
});

test("#94 SW reliably invalidates memoized saved snapshot on BroadcastChannel, message fallback, and in-flight races", async () => {
  const imolaTrack = sha("imola-track");
  const monza = makePack("monza", 2026, { trackSha: digest });
  const imola = makePack("imola", 2026, { trackSha: imolaTrack });

  // 1. BroadcastChannel invalidation ("stint-library" and "stint-offline").
  const bus = new FakeBroadcastBus();
  const idb = createFakeIDB();
  idb.packs.set(monza.id, monza.row);
  const sw = createFullWorker({ idb, broadcastBus: bus, trackHashes: { monza: digest, imola: imolaTrack } });
  await sw.seedShell();
  expect((await sw.api.loadSaved()).library).toEqual({ monza: "historical" });
  expect(idb.getAllCount).toBe(1);
  // Memoized second call does not hit IDB again.
  expect((await sw.api.loadSaved()).library).toEqual({ monza: "historical" });
  expect(idb.getAllCount).toBe(1);

  idb.packs.set(imola.id, imola.row);
  const PeerBC = bus.createConstructor();
  const libChannel = new PeerBC("stint-library");
  libChannel.postMessage({ type: "stint-library", id: "imola" });
  expect((await sw.api.loadSaved()).library).toEqual({ monza: "historical", imola: "historical" });
  expect(idb.getAllCount).toBe(2);

  idb.packs.delete(monza.id);
  const offlineChannel = new PeerBC("stint-offline");
  offlineChannel.postMessage("monza");
  expect((await sw.api.loadSaved()).library).toEqual({ imola: "historical" });
  libChannel.close();
  offlineChannel.close();

  // 2. Fallback message event when BroadcastChannel is unavailable + in-flight race protection.
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
  let releaseFirstRead!: () => void;
  let blockFirst = true;
  const idbNoBC = createFakeIDB({
    beforeGetAll: async () => {
      if (!blockFirst) return;
      blockFirst = false;
      markFirstStarted();
      await new Promise<void>(resolve => { releaseFirstRead = resolve; });
    },
  });
  idbNoBC.packs.set(monza.id, monza.row);
  const tab = { id: "tab-1", posted: [] as unknown[], postMessage(msg: unknown) { this.posted.push(msg); } };
  const swNoBC = createFullWorker({ idb: idbNoBC, broadcastBus: null, clients: [tab], trackHashes: { monza: digest, imola: imolaTrack } });
  await swNoBC.seedShell();

  const inflight = swNoBC.api.loadSaved();
  await firstStarted;
  // Mutate and invalidate via client message event WHILE the first snapshot is still in flight.
  idbNoBC.packs.delete(monza.id);
  idbNoBC.packs.set(imola.id, imola.row);
  await swNoBC.dispatch("message", { data: { type: "stint-library", id: "*" } });
  releaseFirstRead();
  await inflight;
  // Stale in-flight snapshot must NOT have overwritten the invalidated cache; next read sees imola.
  expect((await swNoBC.api.loadSaved()).library).toEqual({ imola: "historical" });
  expect(tab.posted).toContainEqual({ type: "stint-library", id: "*" });
});

test("#105 SW discards closed IndexedDB handles, retries InvalidStateError once, and never caches error-derived snapshots", async () => {
  const monza = makePack("monza", 2026, { trackSha: digest });
  let mode: "ok" | "silent-close-once" | "always-fail" = "ok";
  let failedOnce = false;

  const idb = createFakeIDB({
    openBehavior: () => {
      if (mode === "always-fail") return { error: new DOMException("Storage offline", "UnknownError") };
      if (mode === "silent-close-once" && !failedOnce) {
        failedOnce = true;
        return { closedOnTransaction: true };
      }
      return {};
    },
  });
  idb.packs.set(monza.id, monza.row);

  const sw = createFullWorker({ idb, trackHashes: { monza: digest } });
  await sw.seedShell();

  // 1. Browser fires db.onclose -> memoized db is discarded and reopened cleanly.
  expect((await sw.api.allPacks()).length).toBe(1);
  expect(idb.openCount).toBe(1);
  idb.connections[0].triggerClose();
  expect(sw.api.getDb()).toBeUndefined();
  expect((await sw.api.allPacks()).length).toBe(1);
  expect(idb.openCount).toBe(2);

  // 2. Silently closed connection throws InvalidStateError -> retried ONCE after reopen!
  idb.connections[1].triggerClose();
  mode = "silent-close-once";
  expect((await sw.api.lookup("packs", "monza"))).toEqual(monza.row);
  expect(idb.openCount).toBe(4); // 1 failing closed conn + 1 reopened conn.

  // 3. Persistent IDB outage produces an empty library for that call, NEVER cached in `saved`.
  await sw.dispatch("message", { data: { type: "stint-library", id: "*" } });
  idb.connections.at(-1)!.triggerClose();
  mode = "always-fail";
  const degraded = await sw.api.loadSaved();
  expect(degraded.library).toEqual({});
  expect(sw.api.getSaved()).toBeUndefined();

  // Once IDB recovers, the very next call succeeds without any manual invalidation!
  mode = "ok";
  const recovered = await sw.api.loadSaved();
  expect(recovered.library).toEqual({ monza: "historical" });
  expect(sw.api.getSaved()).toBeDefined();
});

test("#106 IndexedDB failure falls back to intact legacy replay and rethrows when neither store has the pack", async () => {
  const legacyMonza = makePack("monza", 2026, { root: data, trackSha: digest });
  const idb = createFakeIDB({
    openBehavior: () => ({ error: new DOMException("IndexedDB corrupted", "UnknownError") }),
  });
  const sw = createFullWorker({ idb, trackHashes: { monza: digest } });
  await sw.seedShell();
  await sw.seedContent(legacyMonza.bodies);

  const legacy = await sw.caches.open("stint-packs-v1");
  await legacy.put("/stint/_packs/monza", Response.json(legacyMonza.row));

  // Intact legacy replay remains playable offline despite IndexedDB failure!
  const monzaRes = await sw.dispatchFetch(data + "replays/monza/manifest.json?source=historical");
  expect(monzaRes.status).toBe(200);
  expect(await monzaRes.json()).toMatchObject({ id: "monza" });
  expect(sw.requests).toEqual([]);

  // Replay NOT present in legacy while IndexedDB is unreadable MUST fail closed (Response.error), never hitting network!
  await expect(sw.api.readPack("imola")).rejects.toThrow("IndexedDB corrupted");
  const imolaRes = await sw.dispatchFetch(data + "replays/imola/manifest.json?source=historical");
  expect(imolaRes.type).toBe("error");
  expect(sw.requests).toEqual([]);
});

test("#107 runtime-cache put->keys->delete is serialized via Web Lock and in-worker queue fallback", async () => {
  // 1. With navigator.locks available: verifies lock name and exclusive serialization.
  const lockEvents: string[] = [];
  let lockChain = Promise.resolve();
  const fakeLocks = {
    request(name: string, fn: () => Promise<unknown>) {
      const next = lockChain.then(async () => {
        lockEvents.push("acquire:" + name);
        try { return await fn(); } finally { lockEvents.push("release:" + name); }
      });
      lockChain = next.then(() => {}, () => {});
      return next;
    },
  };
  const swLocked = createFullWorker({ locks: fakeLocks });
  await Promise.all([
    swLocked.api.remember(data + "item-a", new Response("a")),
    swLocked.api.remember(data + "item-b", new Response("b")),
  ]);
  expect(lockEvents).toEqual([
    "acquire:stint-runtime-cache-v1", "release:stint-runtime-cache-v1",
    "acquire:stint-runtime-cache-v1", "release:stint-runtime-cache-v1",
  ]);

  // 2. Without navigator.locks: in-worker promise queue prevents interleaving and preserves fresh replacements.
  const swQueue = createFullWorker();
  const runtime = await swQueue.caches.open("stint-runtime-v1");
  for (let i = 0; i < 48; i++) {
    await runtime.put(data + "entry-" + i, new Response("old-" + i));
  }
  const trace: string[] = [];
  let active = 0;
  let maxConcurrent = 0;
  let failOnce = true;
  runtime.onOperation = async (op, key) => {
    if (op === "put" && failOnce && key?.endsWith("poison")) {
      failOnce = false;
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    if (op === "put") {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
    }
    trace.push(op + ":" + (key?.split("/").at(-1) ?? ""));
    await new Promise(resolve => setTimeout(resolve, 5));
    if (op === "keys" || op === "delete") {
      // Yield to expose any interleaving if serialization were missing.
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    if (op === "delete") active = Math.max(0, active - 1);
  };

  // Fire a failing call, a 49th entry that prunes entry-0, and a concurrent fresh replacement for entry-0.
  // Without serialization, entry-48's stale keys() snapshot could delete fresh-entry-0 after its put.
  const results = await Promise.allSettled([
    swQueue.api.remember(data + "poison", new Response("boom")),
    swQueue.api.remember(data + "entry-48", new Response("new-48")),
    swQueue.api.remember(data + "entry-0", new Response("fresh-entry-0")),
  ]);
  expect(results[0].status).toBe("rejected");
  expect(results[1].status).toBe("fulfilled");
  expect(results[2].status).toBe("fulfilled");
  expect(maxConcurrent).toBe(1);

  // Entire put->keys->delete of entry-48 completed strictly before entry-0's put started.
  const idxEntry48Delete = trace.indexOf("delete:entry-0");
  const idxEntry0Put = trace.indexOf("put:entry-0");
  expect(idxEntry48Delete).toBeGreaterThanOrEqual(0);
  expect(idxEntry0Put).toBeGreaterThan(idxEntry48Delete);

  // Fresh replacement for entry-0 survived, entry-48 is present, and cache stayed bounded at 48.
  runtime.onOperation = undefined;
  expect((await runtime.keys()).length).toBe(48);
  expect(await (await runtime.match(data + "entry-48"))?.text()).toBe("new-48");
  expect(await (await runtime.match(data + "entry-0"))?.text()).toBe("fresh-entry-0");
  expect(await runtime.match(data + "entry-1")).toBeUndefined();
});
