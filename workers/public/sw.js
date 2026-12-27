/* Stint offline playback. The build supplies every lazy chunk in shell.json.
 * Only an explicit save pins replay content. Incidental reads use a bounded
 * cache and can never make an unfinished download visible as a saved race. */
const CONFIG = "/stint/shell.json";
const CALENDAR = "/stint/calendar";
const VERSION = new URL(self.location.href).searchParams.get("v");
const PREFIX = "stint-shell-v1-";
const SHELL = PREFIX + VERSION;
const RUNTIME = "stint-runtime-v1";
const INDEX = "stint-packs-v1";
const FILES = "stint-content-v1";
const ORIGIN = self.location.origin;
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

async function install() {
  const response = await fetch(CONFIG, { cache: "no-store" });
  if (!response.ok) throw new Error("Offline app list unavailable.");
  const json = await response.json();
  const { files } = config(json);
  const cache = await caches.open(SHELL);
  // addAll is atomic. Never discard the previous working build on failure.
  await cache.addAll([...files.values()].map(url => new Request(url, { cache: "reload", redirect: "error" })));
  await cache.put(CONFIG, Response.json(json));
  await self.skipWaiting();
}

self.addEventListener("install", event => event.waitUntil(install()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && name !== SHELL) await caches.delete(name);
  }
  await self.clients.claim();
})()));

let settings;
async function settingsFromCache() {
  const shell = await caches.open(SHELL);
  const response = await shell.match(CONFIG);
  return { shell, ...config(await response.json()) };
}

let db;
async function lookup(store, key) {
  // Never create an empty database before the page creates the schema.
  db ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("stint-db-v2");
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); db = undefined; };
      resolve(request.result);
    };
  }).catch(error => { db = undefined; throw error; });
  const table = (await db).transaction(store).objectStore(store);
  return new Promise((resolve, reject) => {
    const request = key ? table.get(key) : table.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function allPacks() {
  const rows = await lookup("packs").catch(() => []);
  if (rows.length || !await caches.has(INDEX)) return rows;
  const legacy = await (await caches.open(INDEX)).matchAll();
  return Promise.all(legacy.map(response => response.json()));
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
/** A release may rotate the CDN origin or /v/<revision>/ prefix. The
 * content-addressed snapshot is still valid when the survey is unchanged.
 * Older installations did not record dataRoot, so derive it from the track. */
function snapshotRoot(app, key, pack) {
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

async function activeFiles() {
  const app = await (settings ??= settingsFromCache());
  const files = new Map();
  const library = {};
  for (const { id, saved: pack } of await allPacks()) {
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
  }
  return { files, library };
}

self.addEventListener("message", event => {
  if (event.data?.type === "stint-library") saved = undefined;
});

async function pinned(url) {
  const key = (await (saved ??= activeFiles())).files.get(url);
  if (key) return content(key);
}

async function readPack(id) {
  const row = await lookup("packs", id);
  if (row || !await caches.has(INDEX)) return row?.saved;
  const record = await (await caches.open(INDEX)).match("/stint/_packs/" + id);
  return record && (await record.json()).saved;
}

async function savedPack(id, preview = false) {
  const key = "preview-" + id;
  return preview ? await readPack(key) ?? readPack(id) : await readPack(id) ?? readPack(key);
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
  if (pack?.imported) return new Response(null, { status: 409, statusText: "Reselect the local replay folder" });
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

async function remember(url, response) {
  const cache = await caches.open(RUNTIME);
  await cache.put(url, response);
  // Limit opportunistic data, independently of pinned race packs and the shell.
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, -48).map(key => cache.delete(key)));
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
      event.waitUntil(remember(url, response.clone()).catch(() => {}));
    }
    if (response && response.status < 500) return response;
  } catch { /* Offline or transient network failure. */ }
  const previous = await (await caches.open(RUNTIME)).match(url, { ignoreVary: true }) ?? fallback;
  if (previous) return ranged(request, previous);
  if (score && !response) return new Response(null, { status: 204 });
  // A separate CDN isn't contacted during installation. Its first index
  // request may have preceded service-worker activation entirely.
  if (index) return Response.json((await (saved ??= activeFiles())).library);
  // Imagery is optional. Unsaved circuits retain their vector map offline.
  if (!response && /\/maps\/[a-z0-9-]+\.jpg$/.test(url)) return new Response(null, { status: 204 });
  return response ?? Response.error();
}

async function route(event, url) {
  const request = event.request;
  const app = await (settings ??= settingsFromCache());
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
      if (response.ok) event.waitUntil(app.shell.put(shellKey(url.href), response.clone()).catch(() => {}));
      return response;
    } catch { return await app.shell.match(shellKey(url.href), { ignoreVary: true }) ?? Response.error(); }
  }
  const data = url.href.startsWith(app.data);
  const match = data && /^replays\/([a-z0-9-]+)\//.exec(url.href.slice(app.data.length));
  if (match) return replayAsset(event, app, url, match[1]);
  // A new worker may claim a tab midway through an import or replay. Never
  // let an old private replay path escape just because the CDN root changed.
  const stale = /\/replays\/([a-z0-9-]+)\//.exec(url.pathname);
  if (stale) {
    const prior = await savedPack(stale[1], url.searchParams.get("source") === "preview");
    if (prior?.imported) return replayAsset(event, app, url, stale[1]);
  }
  if (data && request.cache === "reload") return fetch(request);
  const resource = app.files.get(shellKey(url.href));
  const item = resource ? await app.shell.match(resource, { ignoreVary: true }) : undefined;
  if (url.href === app.data + "replays/index.json") return networkData(event, url.href, item, true);
  if (item) return ranged(request, item);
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
