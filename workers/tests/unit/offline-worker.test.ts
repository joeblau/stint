import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { replayIdentity, replayKey } from "@stint/replay-core/history/wire";
import { download } from "../../lib/offline/storage";
import { clearMusicFile } from "../../lib/audio/music-store";
import { cleanupRoot } from "../../lib/offline/db";

const script = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const old = "https://assets.example/v/111111111111111111111111/";
const data = "https://cdn.example/v/222222222222222222222222/";
const origin = "https://viewer.example";
const digest = "a".repeat(64);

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
    URL, Response, Request, rows, bodies, app, navigator,
    caches: { open: async () => ({ match: async (url: string) => runtime.get(url)?.clone() }) },
    self: { location: new URL(origin + "/stint/sw.js?v=current"), addEventListener() {} },
    fetch(request: Request) { requests.push(request.url); return new Response(null, { status: 404 }); },
  }) as (event: { request: Request }, url: URL) => Promise<Response>;

  function add(year: number, preview: boolean) {
    const key = replayKey("monza", year);
    const id = preview ? "preview-" + key : key;
    const url = old + "replays/" + key + "/";
    rows.set(id, {
      year, circuitId: "monza", source: preview ? "preview" : "historical", imported: true,
      files: [{ url: old + "tracks/monza.json", sha256: digest }, { url: url + "manifest.json", sha256: id },
        { url: url + "audio/message.mp3", sha256: id + "-radio" }],
    });
    bodies.set(digest, "survey");
    bodies.set(id, id);
    bodies.set(id + "-radio", id + "-radio");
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
  sw.bodies.delete("preview-2024-monza-radio");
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
