/* Stint offline playback. The build supplies every lazy chunk in shell.json.
 * Only an explicit save pins replay content. Incidental reads use a bounded
 * cache and can never make an unfinished download visible as a saved race. */
const CONFIG = "/stint/shell.json";
const CALENDAR = "/stint/calendar";
const VERSION = new URL(self.location.href).searchParams.get("v");
const PREFIX = "stint-shell-v1-";
const SHELL = PREFIX + VERSION;
const RUNTIME = "stint-runtime-v1";
const RUNTIME_LOCK = "stint-runtime-cache-v1";
const TOMBSTONES = "stint-imported-tombstones-v1";
const INDEX = "stint-packs-v1";
const FILES = "stint-content-v1";
const ORIGIN = self.location.origin;
const HEX64 = /^[0-9a-f]{64}$/;
const canonical = path => new URL(path, ORIGIN).href;

// HTML and lazy chunk requests may encode route groups differently.
function shellKey(url) {
  if (!url.startsWith(ORIGIN + "/stint/_next/static/")) return url;
  return url.split("?")[0].replace(/%(28|29|5b|5d)/gi, value => decodeURIComponent(value));
}

function config(json) {
  if (!VERSION || json.version !== VERSION || !Array.isArray(json.files)) {
    throw new Error("The app has changed since this download started.");
  }
  const root = new URL(json.dataRoot || "/stint/data", ORIGIN);
  if (!["https:", "http:"].includes(root.protocol)) throw new Error("Invalid data root.");
  const data = root.href.replace(/\/+$/, "") + "/";
  const files = new Map();
  for (const url of json.files.map(canonical)) {
    if (new URL(url).origin === ORIGIN && (url.startsWith(ORIGIN + "/stint/") || url.startsWith(data))) {
      files.set(shellKey(url), url);
    }
  }
  if (!files.has(canonical(CALENDAR))) throw new Error("The calendar is missing from the app.");
  return { data, files, dev: json.dev, trackHashes: json.trackHashes };
}

async function hasOpenClients(includeUncontrolled = true) {
  if (typeof self.clients?.matchAll !== "function") return false;
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled });
  return list.length > 0;
}

async function install() {
  const response = await fetch(CONFIG, { cache: "no-store" });
  if (!response.ok) throw new Error("Offline app list unavailable.");
  const json = await response.json();
  const { files } = config(json);
  const cache = await caches.open(SHELL);
  // addAll is atomic. Never discard the previous working build on failure.
  await cache.addAll([...files.values()].map(url => new Request(url, { cache: "reload", redirect: "error" })));
  await cache.put(CONFIG, Response.json(json));
  // Take control immediately only on first install or when no window clients
  // remain that could request lazy chunks from an older build.
  const hasPrevious = !!self.registration?.active ||
    (typeof caches?.keys === "function" &&
      (await caches.keys()).some(name => name.startsWith(PREFIX) && name !== SHELL));
  if (!hasPrevious || !await hasOpenClients(true)) {
    await self.skipWaiting?.();
  }
}

async function activate() {
  const oldShells = typeof caches?.keys === "function"
    ? (await caches.keys()).filter(name => name.startsWith(PREFIX) && name !== SHELL)
    : [];
  const open = await hasOpenClients(true);
  // Retain previous versioned shell caches while older tabs may still be open.
  if (!open) {
    await Promise.all(oldShells.map(name => caches.delete(name)));
  }
  if (!oldShells.length || !open) {
    await self.clients?.claim?.();
  }
}

self.addEventListener("install", event => event.waitUntil(install()));
self.addEventListener("activate", event => event.waitUntil(activate()));

let settings;
async function settingsFromCache() {
  const shell = await caches.open(SHELL);
  const response = await shell.match(CONFIG);
  return { shell, ...config(await response.json()) };
}

function loadSettings() {
  if (settings) return settings;
  const pending = settingsFromCache().catch(error => {
    if (settings === pending) settings = undefined;
    throw error;
  });
  settings = pending;
  return pending;
}

async function matchRetainedShell(url) {
  if (typeof caches?.keys !== "function" || typeof caches?.open !== "function") return undefined;
  const names = (await caches.keys()).filter(name => name.startsWith(PREFIX) && name !== SHELL);
  const key = shellKey(url.href);
  for (const name of names) {
    try {
      const cache = await caches.open(name);
      const direct = await cache.match(url.href, { ignoreVary: true });
      if (direct) return direct;
      if (key !== url.href) {
        const normalized = await cache.match(key, { ignoreVary: true });
        if (normalized) return normalized;
      }
      const cfgResponse = await cache.match(CONFIG, { ignoreVary: true });
      if (!cfgResponse) continue;
      const json = await cfgResponse.json();
      if (!Array.isArray(json?.files)) continue;
      for (const filePath of json.files) {
        if (typeof filePath !== "string") continue;
        const full = canonical(filePath);
        if (shellKey(full) === key) {
          const hit = await cache.match(full, { ignoreVary: true });
          if (hit) return hit;
        }
      }
    } catch { /* Ignore unreadable retained shell cache. */ }
  }
  return undefined;
}

let db;
const missingErrors = new WeakSet();

function openWorkerDB() {
  if (db) return db;
  let missing = false;
  // Never create an empty database before the page creates the schema.
  const pending = new Promise((resolve, reject) => {
    const request = indexedDB.open("stint-db-v2");
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction.abort();
    };
    request.onerror = () => {
      const error = request.error ?? new DOMException("IndexedDB unavailable.", "UnknownError");
      if (missing && typeof error === "object" && error !== null) missingErrors.add(error);
      reject(error);
    };
    request.onsuccess = () => {
      const conn = request.result;
      const reset = () => { if (db === pending) db = undefined; };
      conn.onversionchange = () => { reset(); conn.close(); };
      conn.onclose = () => { reset(); };
      resolve(conn);
    };
  }).catch(error => {
    if (db === pending) db = undefined;
    throw error;
  });
  db = pending;
  return pending;
}

function queryStore(conn, store, key) {
  const tx = conn.transaction(store);
  const table = tx.objectStore(store);
  return new Promise((resolve, reject) => {
    const request = key !== undefined ? table.get(key) : table.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onabort = () => reject(tx.error ?? new DOMException("IndexedDB transaction aborted.", "AbortError"));
  });
}

async function lookup(store, key) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const connPromise = openWorkerDB();
    const conn = await connPromise;
    try {
      return await queryStore(conn, store, key);
    } catch (error) {
      if (error?.name === "InvalidStateError") {
        if (db === connPromise) db = undefined;
        try { conn.close(); } catch {}
        if (attempt === 0) continue;
      }
      throw error;
    }
  }
}

function validReplayKey(key) {
  if (typeof key !== "string") return false;
  const match = /^(?:(\d{4})-)?([a-z0-9][a-z0-9-]*)$/.exec(key);
  if (!match) return false;
  const year = Number(match[1] ?? 2026), id = match[2];
  if (year < 1950 || year > 2100) return false;
  return (year === 2026 ? id : year + "-" + id) === key;
}

function validPackId(id) {
  if (typeof id !== "string") return false;
  return validReplayKey(id.startsWith("preview-") ? id.slice("preview-".length) : id);
}

function validFile(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) return false;
  if (typeof file.sha256 !== "string" || !HEX64.test(file.sha256)) return false;
  if (typeof file.bytes !== "number" || !Number.isSafeInteger(file.bytes) || file.bytes < 1) return false;
  if (typeof file.url !== "string" || !/^https?:\/\/.+/.test(file.url)) return false;
  if (file.path !== undefined && (typeof file.path !== "string" || !file.path.length)) return false;
  return true;
}

function validPack(pack) {
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) return false;
  if (pack.source !== "historical" && pack.source !== "preview") return false;
  if (pack.dataRoot !== undefined && typeof pack.dataRoot !== "string") return false;
  if (pack.year !== undefined && (!Number.isSafeInteger(pack.year) || pack.year < 1950 || pack.year > 2100)) return false;
  if (pack.circuitId !== undefined && (typeof pack.circuitId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(pack.circuitId))) return false;
  if (pack.imported !== undefined && typeof pack.imported !== "boolean") return false;
  if (pack.shell !== undefined && typeof pack.shell !== "string") return false;
  if (!Array.isArray(pack.files)) return false;
  for (const file of pack.files) {
    if (!validFile(file)) return false;
  }
  return true;
}

function validRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  if (!validPackId(row.id)) return false;
  const expectedSource = row.id.startsWith("preview-") ? "preview" : "historical";
  for (const slot of ["saved", "draft", "importing"]) {
    if (row[slot] !== undefined && (!validPack(row[slot]) || row[slot].source !== expectedSource)) return false;
  }
  return true;
}

function normalizeLegacyRow(row) {
  if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.id !== "string") return undefined;
  const source = (row.saved ?? row.draft ?? row.importing)?.source;
  const id = source === "preview" && !row.id.startsWith("preview-") ? "preview-" + row.id : row.id;
  return id === row.id ? row : { ...row, id };
}

const tombstonedPacks = new Set();
const tombstonedPaths = new Set();
let tombstonesLoaded;
let tombstoneWriteQueue = Promise.resolve();

function ensureTombstonesLoaded() {
  if (tombstonesLoaded) return tombstonesLoaded;
  const pending = (async () => {
    if (typeof caches?.has !== "function" || !await caches.has(TOMBSTONES)) return;
    const cache = await caches.open(TOMBSTONES);
    if (typeof cache?.matchAll !== "function") return;
    for (const response of await cache.matchAll()) {
      try {
        const record = await response.json();
        if (!record || typeof record !== "object" || !validPackId(record.packId)) continue;
        const source = record.packId.startsWith("preview-") ? "preview" : "historical";
        tombstonedPacks.add(record.packId);
        if (Array.isArray(record.paths)) {
          for (const path of record.paths) {
            if (typeof path === "string" && path.startsWith("replays/")) {
              tombstonedPaths.add(source + ":" + path);
            }
          }
        }
      } catch { /* Ignore corrupt tombstone entry. */ }
    }
  })().catch(() => {
    if (tombstonesLoaded === pending) tombstonesLoaded = undefined;
  });
  tombstonesLoaded = pending;
  return pending;
}

function extractReplayPathsFromPack(pack, baseId) {
  const paths = new Set();
  if (!pack || !Array.isArray(pack.files)) return paths;
  const marker = "/replays/" + baseId + "/";
  for (const file of pack.files) {
    if (typeof file?.url !== "string") continue;
    const clean = file.url.split(/[?#]/)[0];
    const idx = clean.indexOf(marker);
    if (idx >= 0) paths.add(clean.slice(idx + 1));
  }
  return paths;
}

function recordTombstone(packId, paths) {
  if (!validPackId(packId)) return Promise.resolve();
  const source = packId.startsWith("preview-") ? "preview" : "historical";
  tombstonedPacks.add(packId);
  const validPaths = [];
  for (const path of paths ?? []) {
    if (typeof path === "string" && path.startsWith("replays/")) {
      tombstonedPaths.add(source + ":" + path);
      validPaths.push(path);
    }
  }
  const persist = async () => {
    if (typeof caches?.open !== "function") return;
    const cache = await caches.open(TOMBSTONES);
    if (typeof cache?.put !== "function") return;
    const key = "/stint/_tombstones/" + packId;
    const merged = new Set(validPaths);
    if (typeof cache.match === "function") {
      const existing = await cache.match(key);
      if (existing) {
        try {
          const data = await existing.json();
          if (Array.isArray(data?.paths)) {
            for (const path of data.paths) if (typeof path === "string") merged.add(path);
          }
        } catch { /* Replace corrupt tombstone entry. */ }
      }
    }
    await cache.put(key, Response.json({ packId, source, paths: [...merged] }));
  };
  const next = tombstoneWriteQueue.then(persist, persist).catch(() => {});
  tombstoneWriteQueue = next;
  return next;
}

function recordRowTombstones(row) {
  if (!row || typeof row !== "object" || !validPackId(row.id)) return Promise.resolve();
  const baseId = row.id.replace(/^preview-/, "");
  const paths = new Set();
  let imported = false;
  for (const slot of ["saved", "draft", "importing"]) {
    const pack = row[slot];
    if (pack?.imported) {
      imported = true;
      for (const path of extractReplayPathsFromPack(pack, baseId)) paths.add(path);
    }
  }
  if (!imported) return Promise.resolve();
  return recordTombstone(row.id, paths);
}

async function isTombstoned(id, replayPath, source, hasLiveNonImportedPack = false) {
  await ensureTombstonesLoaded();
  const sources = source === "historical" ? ["historical"]
    : source === "preview" ? ["preview"]
    : ["historical", "preview"];
  for (const src of sources) {
    const packId = src === "preview" ? "preview-" + id : id;
    if (replayPath && tombstonedPaths.has(src + ":" + replayPath)) return true;
    if (!hasLiveNonImportedPack && tombstonedPacks.has(packId)) return true;
  }
  return false;
}

async function readLegacyRows() {
  if (typeof caches?.has !== "function" || !await caches.has(INDEX)) return [];
  const cache = await caches.open(INDEX);
  if (typeof cache?.matchAll !== "function") return [];
  const rows = [];
  for (const response of await cache.matchAll()) {
    try {
      const normalized = normalizeLegacyRow(await response.json());
      if (normalized && validRow(normalized)) rows.push(normalized);
    } catch { /* Isolate malformed legacy entries. */ }
  }
  return rows;
}

async function allPacks(onDegraded) {
  const merged = new Map();
  let idbFailed = false;
  try {
    const idbRows = await lookup("packs");
    if (Array.isArray(idbRows)) {
      for (const row of idbRows) {
        if (validRow(row)) merged.set(row.id, row);
        else if (row?.id && validPackId(row.id) && (row?.saved?.imported || row?.draft?.imported || row?.importing?.imported)) {
          void recordRowTombstones(row);
        }
      }
    }
  } catch (error) {
    if (!missingErrors.has(error)) {
      idbFailed = true;
      onDegraded?.(error);
    }
  }
  try {
    // Always merge legacy Cache Storage rows with IndexedDB rows by id so
    // unmigrated legacy records remain visible during rolling upgrades.
    for (const row of await readLegacyRows()) {
      if (!merged.has(row.id)) merged.set(row.id, row);
    }
  } catch (error) {
    if (idbFailed) onDegraded?.(error);
  }
  const rows = [...merged.values()];
  for (const row of rows) void recordRowTombstones(row);
  return rows;
}

async function content(file) {
  const cache = await caches.open(FILES);
  const response = await cache.match("/stint/_content/" + file.sha256);
  if (response) return response;
  try {
    const record = await lookup("blobs", file.sha256);
    const root = await navigator.storage.getDirectory();
    const stint = await root.getDirectoryHandle("stint");
    const dir = await stint.getDirectoryHandle("content");
    const blob = await (await dir.getFileHandle(file.sha256)).getFile();
    if (blob.size !== file.bytes) return;
    const headers = { "Content-Type": record?.contentType || "application/octet-stream",
      "Content-Length": String(blob.size), "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" };
    const local = new Response(blob, { headers });
    local.opfs = blob;
    return local;
  } catch { /* Evicted file or OPFS unavailable. */ }
}

let saved;
let savedGeneration = 0;
/** A release may rotate the CDN origin or /v/<revision>/ prefix. The
 * content-addressed snapshot is still valid when the survey is unchanged.
 * Older installations did not record dataRoot, so derive it from the track. */
function snapshotRoot(app, key, pack) {
  if (!validPackId(key) || !validPack(pack)) return;
  const match = /^(?:(\d{4})-)?([a-z0-9][a-z0-9-]*)$/.exec(key.replace(/^preview-/, ""));
  if (!match) return;
  const year = Number(match[1] ?? 2026), id = match[2];
  if (year < 1950 || year > 2100 || (pack.year ?? year) !== year || (pack.circuitId ?? id) !== id) return;
  const suffix = "tracks/" + id + ".json";
  const track = pack.files.find(file => file.url.endsWith("/" + suffix));
  if (!track) return;
  const root = track.url.slice(0, -suffix.length);
  if (pack.dataRoot && root !== pack.dataRoot) return;
  if (app.trackHashes ? app.trackHashes[id] !== track.sha256 : app.data !== root) return;
  return root;
}

async function activeFiles(onDegraded) {
  const app = await loadSettings();
  const files = new Map();
  const library = {};
  for (const row of await allPacks(onDegraded)) {
    try {
      if (!validRow(row)) continue;
      void recordRowTombstones(row);
      const { id, saved: pack } = row;
      const root = pack && snapshotRoot(app, id, pack);
      if (!root) continue;
      const key = id.replace(/^preview-/, "");
      if (library[key] !== "historical") library[key] = pack.source;
      for (const file of pack.files) {
        if (file.url.startsWith(root + "replays/")) continue;
        if (file.url.startsWith(ORIGIN + "/stint/race/") && pack.shell !== VERSION) continue;
        const url = file.url.startsWith(root) ? app.data + file.url.slice(root.length) : file.url;
        // Prefer entries saved against this exact asset build when two
        // revisions share a survey and an unversioned logical filename.
        if (root === app.data || !files.has(url)) files.set(url, file);
      }
    } catch { /* Isolate malformed rows so valid packs remain accessible. */ }
  }
  return { files, library };
}

function loadSaved() {
  if (saved) return saved;
  const gen = savedGeneration;
  let degraded = false;
  const pending = activeFiles(() => { degraded = true; }).then(
    result => {
      if ((degraded || gen !== savedGeneration) && saved === pending) saved = undefined;
      return result;
    },
    error => {
      if (saved === pending) saved = undefined;
      throw error;
    }
  );
  saved = pending;
  return pending;
}

function invalidateLibrary(id, event) {
  saved = undefined;
  savedGeneration++;
  const task = (async () => {
    try {
      if (typeof id === "string" && id !== "*" && validPackId(id)) {
        await readPack(id).catch(() => {});
        if (!id.startsWith("preview-")) await readPack("preview-" + id).catch(() => {});
      } else {
        await allPacks().catch(() => {});
      }
    } catch { /* Ignore storage errors while invalidating. */ }
    if (typeof self.clients?.matchAll === "function") {
      try {
        const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const client of list) {
          try { client.postMessage({ type: "stint-library", id: id ?? "*" }); } catch {}
        }
      } catch { /* Ignore client enumeration failures. */ }
    }
  })();
  if (typeof event?.waitUntil === "function") event.waitUntil(task);
  return task;
}

self.addEventListener("message", event => {
  const data = event.data;
  if (!data) return;
  if (data === "stint-library" || data.type === "stint-library") {
    invalidateLibrary(typeof data === "object" ? data.id : "*", event);
    return;
  }
  if (data.type === "stint-imported-player" && data.action === "open" && validPackId(data.id)) {
    const task = recordTombstone(data.id, Array.isArray(data.paths) ? data.paths : []);
    if (typeof event?.waitUntil === "function") event.waitUntil(task);
    return;
  }
  if (data.type === "stint-skip-waiting") {
    const task = self.skipWaiting?.();
    if (task && typeof event?.waitUntil === "function") event.waitUntil(task);
  }
});

for (const channelName of ["stint-library", "stint-offline"]) {
  try {
    if (typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel(channelName);
      channel.onmessage = event => {
        const data = event.data;
        const id = typeof data === "string" ? data : typeof data?.id === "string" ? data.id : "*";
        invalidateLibrary(id);
      };
    }
  } catch { /* BroadcastChannel may be unavailable in restricted contexts. */ }
}

async function pinned(url) {
  const key = (await loadSaved()).files.get(url);
  if (key) return content(key);
}

async function readLegacyPack(id) {
  if (typeof caches?.has !== "function" || !await caches.has(INDEX)) return { found: false, pack: undefined };
  const cache = await caches.open(INDEX);
  const candidates = ["/stint/_packs/" + id];
  if (id.startsWith("preview-")) candidates.push("/stint/_packs/" + id.slice("preview-".length));
  for (const key of candidates) {
    const response = await cache.match(key);
    if (!response) continue;
    let raw;
    try { raw = await response.json(); } catch { continue; }
    const normalized = normalizeLegacyRow(raw);
    if (!normalized || normalized.id !== id) continue;
    if (!validRow(normalized)) {
      if (normalized.saved?.imported || normalized.draft?.imported || normalized.importing?.imported) {
        await recordRowTombstones(normalized);
      }
      continue;
    }
    await recordRowTombstones(normalized);
    if (normalized.saved) return { found: true, pack: normalized.saved };
  }
  return { found: false, pack: undefined };
}

async function readPack(id) {
  if (!validPackId(id)) return undefined;
  let idbError;
  let row;
  try {
    row = await lookup("packs", id);
  } catch (error) {
    if (!missingErrors.has(error)) idbError = error;
  }
  if (row !== undefined) {
    if (validRow(row) && row.id === id) {
      await recordRowTombstones(row);
      if (row.saved) return row.saved;
    } else if (row?.saved?.imported || row?.draft?.imported || row?.importing?.imported) {
      await recordRowTombstones({ ...row, id });
    }
  }
  try {
    const legacy = await readLegacyPack(id);
    if (legacy.found) return legacy.pack;
  } catch (legacyError) {
    if (idbError) throw idbError;
    throw legacyError;
  }
  if (idbError) throw idbError;
  return undefined;
}

async function savedPack(id, preview = false) {
  const primary = preview ? "preview-" + id : id;
  const secondary = preview ? id : "preview-" + id;
  let firstError;
  try {
    const found = await readPack(primary);
    if (found) return found;
  } catch (error) {
    firstError = error;
  }
  try {
    const found = await readPack(secondary);
    if (found) return found;
  } catch (error) {
    throw firstError ?? error;
  }
  if (firstError) throw firstError;
  return undefined;
}

/** Read the atomic revision pointer directly for every replay request. A
 * second tab, a just-imported replacement or a decoder retry must never
 * fall through to the network with a user's private chunk or radio path. */
async function replayAsset(event, app, url, id) {
  const { request } = event;
  const source = url.searchParams.get("source");
  const pack = source === "historical" ? await readPack(id) :
    source === "preview" ? await readPack("preview-" + id) : await savedPack(id);
  const bypass = request.cache === "no-store" || request.cache === "reload";
  const replayMatch = /\/(replays\/[a-z0-9-]+\/.+)$/.exec(url.pathname);
  const replayPath = replayMatch?.[1];
  if (pack?.imported) {
    const packId = pack.source === "preview" ? "preview-" + id : id;
    const paths = extractReplayPathsFromPack(pack, id);
    if (replayPath) paths.add(replayPath);
    await recordTombstone(packId, paths);
  }
  const root = pack && snapshotRoot(app, id, pack);
  if (root && (pack.imported || !bypass)) {
    const requested = url.origin + url.pathname;
    const prefix = requested.startsWith(app.data) ? app.data : root;
    const path = requested.slice(prefix.length);
    const file = requested.startsWith(prefix) && path.startsWith("replays/" + id + "/") &&
      pack.files.find(file => file.url === root + path);
    if (file) {
      const cached = await content(file);
      if (cached) return ranged(request, cached);
    }
  }
  if (pack?.imported || await isTombstoned(id, replayPath, source, !!(pack && !pack.imported))) {
    return new Response(null, { status: 409, statusText: "Reselect the local replay folder" });
  }
  return bypass ? fetch(request) : networkData(event, url.href);
}

/** Safari and media elements may request just a slice of an audio file. */
async function ranged(request, response) {
  const range = request.headers.get("Range");
  if (!range || response.status !== 200) return response;
  const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!parts || (!parts[1] && !parts[2])) return response;
  const body = response.opfs ?? await response.arrayBuffer();
  const size = body.size ?? body.byteLength;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  return new Response(body.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": response.headers.get("Content-Type") || "application/octet-stream",
      "Content-Length": String(end - start + 1),
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Accept-Ranges": "bytes",
    },
  });
}

let runtimeQueue = Promise.resolve();
function withRuntimeLock(fn) {
  const run = () => typeof navigator !== "undefined" && typeof navigator.locks?.request === "function"
    ? navigator.locks.request(RUNTIME_LOCK, fn)
    : fn();
  const next = runtimeQueue.then(run, run);
  runtimeQueue = next.then(() => {}, () => {});
  return next;
}

async function remember(url, response) {
  return withRuntimeLock(async () => {
    const cache = await caches.open(RUNTIME);
    await cache.put(url, response);
    // Limit opportunistic data, independently of pinned race packs and the shell.
    const keys = await cache.keys();
    const excess = keys.length - 48;
    if (excess > 0) {
      const victims = keys.filter(key => (typeof key === "string" ? key : key.url) !== url).slice(0, excess);
      await Promise.all(victims.map(key => cache.delete(key)));
    }
  });
}

async function networkData(event, url, fallback, index = false) {
  const { request } = event;
  // The first calendar gesture can arrive offline before the optional
  // 23 MB score has ever been loaded. Prefer saved or runtime copies and
  // distinguish this temporary absence from a broken or corrupt score.
  const score = /\/audio\/StintGrid\.(?:mid|sf2)$/.test(url);
  let response;
  try {
    if (!score || navigator.onLine !== false) response = await fetch(request);
    if (response?.status === 200 && !response.redirected && response.type !== "opaque" &&
        !request.headers.has("Range") && !response.headers.get("Cache-Control")?.includes("no-store")) {
      const storeTask = remember(url, response.clone()).catch(() => {});
      if (typeof event?.waitUntil === "function") event.waitUntil(storeTask);
    }
    if (response && response.status < 500) return response;
  } catch { /* Offline or transient network failure. */ }
  const previous = await (await caches.open(RUNTIME)).match(url, { ignoreVary: true }) ?? fallback;
  if (previous) return ranged(request, previous);
  if (score && !response) return new Response(null, { status: 204 });
  // A separate CDN isn't contacted during installation. Its first index
  // request may have preceded service-worker activation entirely.
  if (index) return Response.json((await loadSaved()).library);
  // Imagery is optional. Unsaved circuits retain their vector map offline.
  if (!response && /\/maps\/[a-z0-9-]+\.jpg$/.test(url)) return new Response(null, { status: 204 });
  return response ?? Response.error();
}

async function route(event, url) {
  const request = event.request;
  const app = await loadSettings();
  if (url.origin === ORIGIN && request.mode === "navigate" &&
      /^\/stint\/(?:calendar|race\/\d{4}\/[a-z0-9-]+)\/?$/.test(url.pathname)) {
    const match = /^\/stint\/race\/(\d{4})\/([a-z0-9-]+)/.exec(url.pathname);
    const id = match && (match[1] === "2026" ? match[2] : match[1] + "-" + match[2]);
    if (match && (+match[1] < 1950 || +match[1] > 2100)) return fetch(request);
    if (id && (await savedPack(id, url.searchParams.get("source") === "preview"))?.imported) {
      return await app.shell.match(CALENDAR, { ignoreVary: true }) ?? Response.error();
    }
    let network;
    try {
      network = await fetch(request);
      if (network.status < 500) return network;
    } catch { /* Use this build's HTML, preserving the requested location and query. */ }
    const exact = await pinned(canonical(url.pathname.replace(/\/$/, "")));
    return exact ?? await app.shell.match(CALENDAR, { ignoreVary: true }) ?? network ?? Response.error();
  }
  if (url.href === canonical(CONFIG)) return app.shell.match(CONFIG);
  if (app.dev && url.origin === ORIGIN && url.pathname.startsWith("/stint/_next/static/")) {
    // Dev chunks are produced lazily. Keep revalidation online for HMR.
    try {
      const response = await fetch(request);
      if (response.ok) {
        const putTask = app.shell.put(shellKey(url.href), response.clone()).catch(() => {});
        if (typeof event?.waitUntil === "function") event.waitUntil(putTask);
      }
      return response;
    } catch {
      return await app.shell.match(shellKey(url.href), { ignoreVary: true }) ??
        await matchRetainedShell(url) ?? Response.error();
    }
  }
  const data = url.href.startsWith(app.data);
  const match = data && /^replays\/([a-z0-9-]+)\//.exec(url.href.slice(app.data.length));
  if (match) return replayAsset(event, app, url, match[1]);
  // A new worker may claim a tab midway through an import or replay. Never
  // let an old private replay path escape just because the CDN root changed.
  const stale = /\/(replays\/([a-z0-9-]+)\/.+)$/.exec(url.pathname);
  if (stale) {
    const source = url.searchParams.get("source");
    const prior = source === "historical" ? await readPack(stale[2]) :
      source === "preview" ? await readPack("preview-" + stale[2]) : await savedPack(stale[2]);
    if (prior?.imported || await isTombstoned(stale[2], stale[1], source, !!(prior && !prior.imported))) {
      return replayAsset(event, app, url, stale[2]);
    }
  }
  if (data && request.cache === "reload") return fetch(request);
  const resource = app.files.get(shellKey(url.href));
  const item = resource ? await app.shell.match(resource, { ignoreVary: true }) : undefined;
  if (url.href === app.data + "replays/index.json") return networkData(event, url.href, item, true);
  if (item) return ranged(request, item);
  if (url.origin === ORIGIN && url.pathname.startsWith("/stint/_next/static/")) {
    const retained = await matchRetainedShell(url);
    if (retained) return ranged(request, retained);
  }
  if (!data) return fetch(request);
  const stored = await pinned(url.href);
  if (stored) return ranged(request, stored);
  return networkData(event, url.href);
}

self.addEventListener("fetch", event => {
  const { request } = event;
  if (request.method !== "GET" || request.headers.has("Authorization") || request.headers.has("RSC")) return;
  const url = new URL(request.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  // Plain-text notices cannot declare an icon link. Chromium asks for the
  // origin's default icon even when reading the cached document offline.
  if (url.href === canonical("/favicon.ico") && request.destination === "image") {
    event.respondWith(caches.open(SHELL).then(async cache =>
      await cache.match("/stint/favicon.png", { ignoreVary: true }) ?? fetch(request)));
    return;
  }
  const replay = /\/replays\/[a-z0-9-]+\//.test(url.pathname);
  if (!replay && request.cache === "no-store" && request.mode !== "navigate") return;
  event.respondWith(route(event, url).catch(() => replay ? Response.error() : fetch(request)));
});
