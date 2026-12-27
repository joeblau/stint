#!/usr/bin/env bun
/** Exercise real workerd HTTP responses, including routing through worker.ts.
 * No credentials, provider subscriptions, upstream API requests or writes. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { dataRoot } from "@stint/replay-core/assets";

const base = new URL(process.env.STINT_WORKER_URL || "http://127.0.0.1:8787");
const cdn = dataRoot.startsWith("https://");
const revalidate = /no-cache|max-age=0.*must-revalidate/i;

async function get(path: string, status: number | number[] = 200, init?: RequestInit) {
  const url = new URL(path, base);
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000), ...init });
  assert.ok((Array.isArray(status) ? status : [status]).includes(response.status), `${url.pathname} returned HTTP ${response.status} instead of ${status}`);
  return response;
}

function header(response: Response, name: string, expected: RegExp) {
  assert.match(response.headers.get(name) ?? "", expected, `${response.url} · ${name}: ${response.headers.get(name)}`);
}

async function routes() {
  await Promise.all(["/stint", "/stint/calendar", "/stint/race/2026/monza", "/stint/mac"].map(async path => {
    const response = await get(path);
    header(response, "content-type", /^text\/html/i);
    const html = await response.text();
    assert.match(html, /Stint/);
    if (path === "/stint/mac") {
      assert.doesNotMatch(html, /<canvas\b/i);
      assert.match(html, /Stint-macOS\.zip/);
      assert.match(html, /href="\/stint">Open in browser/);
    } else if (path.endsWith("monza")) assert.match(html, /Monza/);
    else {
      assert.match(html, /<noscript>.*2026 season.*href="\/stint\/mac".*<\/noscript>/s);
      assert.equal((html.match(/<li>/g) ?? []).length, 23);
    }
  }));
  const sw = await get("/stint/sw.js");
  header(sw, "service-worker-allowed", /^\/stint\/$/);
  header(sw, "cache-control", revalidate);
  header(sw, "content-type", /javascript/);
  await sw.body?.cancel();
  const notices = await get("/stint/credits/notices.txt");
  header(notices, "content-type", /^text\/plain/i);
  assert.match(await notices.text(), /Three\.js/i);
  const shell = await get("/stint/shell.json");
  header(shell, "cache-control", revalidate);
  header(shell, "content-type", /application\/json/);
  const inventory = await shell.json() as { dataRoot: string; files: string[]; trackHashes: Record<string, string> };
  assert.equal(inventory.dataRoot, dataRoot);
  assert.equal(Object.keys(inventory.trackHashes).length, 40);
  assert.ok(inventory.files.includes("/stint/calendar"));
  // Verify the complete list used by Cache.addAll. A single missing lazy
  // route or font prevents the service worker from installing.
  let cursor = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (cursor < inventory.files.length) {
      const path = inventory.files[cursor++];
      const url = new URL(path, base);
      assert.ok(url.origin === base.origin && url.pathname.startsWith("/stint/"), "Unexpected shell URL");
      const resource = await get(path);
      assert.ok((await resource.arrayBuffer()).byteLength > 0, "Empty shell resource " + path);
    }
  }));
  const script = inventory.files.find(path => path.startsWith("/stint/_next/static/") && path.endsWith(".js"));
  assert.ok(script);
  const chunk = await get(script);
  header(chunk, "cache-control", /immutable/i);
  await chunk.body?.cancel();

  // Deliberately malformed input exercises the local routing and validation
  // branches without opening a connection to a real timing provider.
  await get("/stint/api/openf1", 400);
  await get("/stint/api/openf1", 403, { headers: { Origin: "https://invalid.example" } });
  await get("/stint/api/live/v1/stream", 403);
  await get("/stint/api/live/v1/stream?circuit=monza", 401, { method: "POST", headers: { Origin: base.origin } });

  const release = resolve(import.meta.dir, "../../workers/.open-next/release");
  if (existsSync(release)) {
    for await (const file of new Bun.Glob("**/*").scan({ cwd: release, onlyFiles: true })) {
      assert.ok(Bun.file(resolve(release, file)).size <= 25 * 1024 ** 2, "Static asset too large " + file);
      assert.ok(!file.startsWith("stint/data/replays/") || file === "stint/data/replays/index.json",
        "Unexpected personal replay " + file);
      if (cdn) assert.ok(!file.startsWith("stint/data/"), "CDN build bundled local data " + file);
    }
  }
}

async function assets() {
  const origin = process.env.STINT_CORS_ORIGIN || base.origin;
  const headers = { Origin: origin };
  const index = await get(dataRoot + "/replays/index.json", 200, { headers });
  header(index, "cache-control", revalidate);
  const replays = await index.json();
  if (!cdn) assert.deepEqual(replays, {});
  const manifest = await (await get(dataRoot + "/release.json", 200, { headers })).json() as {
    version: number; revision: string; files: { path: string; bytes: number; sha256: string; type: string }[];
  };
  assert.equal(manifest.version, 1);
  assert.equal(manifest.revision, createHash("sha256").update(JSON.stringify(manifest.files)).digest("hex").slice(0, 24));
  if (cdn) assert.ok(dataRoot.endsWith("/v/" + manifest.revision));
  for (const path of ["tracks/monza.json", "venues/monza/manifest.json", "cars/manifest.json"]) {
    const entry = manifest.files.find(f => f.path === path);
    assert.ok(entry);
    const response = await get(dataRoot + "/" + path, 200, { headers });
    assert.equal(createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex"), entry.sha256);
  }
  if (!cdn) return;
  const path = dataRoot + "/audio/Grandstand.wav";
  const preflight = await get(path, [200, 204], { method: "OPTIONS", headers: {
    ...headers, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "range",
  } });
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  for (const method of ["GET", "HEAD", "OPTIONS"])
    header(preflight, "access-control-allow-methods", new RegExp("\\b" + method + "\\b", "i"));
  const range = await get(path, 206, { headers: { ...headers, Range: "bytes=1-15" } });
  header(range, "cache-control", /max-age=31536000.*immutable/i);
  header(range, "accept-ranges", /^bytes$/i);
  header(range, "content-range", /^bytes 1-15\/\d+$/i);
  header(range, "content-type", /^audio\/wav/i);
  header(range, "x-content-type-options", /^nosniff$/i);
  assert.equal(range.headers.get("access-control-allow-origin"), origin);
  for (const field of ["Content-Length", "Content-Range", "ETag"])
    header(range, "access-control-expose-headers", new RegExp(field, "i"));
  assert.equal((await range.arrayBuffer()).byteLength, 15);
}

if (import.meta.main) {
  await routes();
  await assets();
  console.log("Worker routes, API guards, immutable assets and shell passed at " + base.origin +
    (cdn ? " including CDN range and CORS" : " with public demos only"));
}
