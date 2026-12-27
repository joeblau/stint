import { dataUrl } from "@stint/replay-core/assets";
import { trackHashes } from "@stint/replay-core/catalog";
import { sha256 } from "@stint/replay-core/hash";
import { replayIdentity, MAX_FILE_BYTES, MAX_MANIFEST_BYTES, replayFiles, type ReplayFile } from "@stint/replay-core/history/wire";
import { assetURLs } from "@stint/scene/cars/assets";
import { verifyManifest } from "@stint/scene/terrain/schema";
import { readManifest } from "../history/manifest";
import type { Folder } from "./folder";

export interface Asset {
  url: string;
  sha256: string;
  bytes: number;
}

export interface Pack {
  /** The original release prefix, including the trailing slash. */
  dataRoot?: string;
  year?: number;
  circuitId?: string;
  revision: string;
  source: "historical" | "preview";
  imported?: boolean;
  shell?: string;
  streams?: string[];
  missing?: string[];
  files: Asset[];
}

const absolute = (url: string) => new URL(url, location.origin).href;
const json = (bytes: Uint8Array) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

/** Refresh a download. Folder imports may reuse the installed public scene. */
export async function fetchBytes(url: string, limit: number, signal: AbortSignal, cached = false,
  source: Pack["source"] = "historical") {
  // Explicit network saves address the public namespace. A locally
  // imported opening-laps preview cannot shadow a newer full race.
  const target = !cached && /\/replays\/[a-z0-9-]+\//.test(url) ? url + "?source=" + source : url;
  const response = await fetch(target, {
    cache: cached ? "default" : "no-store", redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  });
  const path = new URL(url, location.origin).pathname;
  const name = path.split("/").at(-1);
  if (response.status !== 200 || !response.body) throw new Error(`Can't download ${name} (HTTP ${response.status}).`);
  const type = response.headers.get("Content-Type") || "application/octet-stream";
  const document = path.startsWith("/stint/race/");
  if (document !== type.toLowerCase().startsWith("text/html")) throw new Error(`Unexpected content in ${name}.`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Error(`${name} exceeded its size limit.`);
    }
    chunks.push(value);
  }
  if (!length) throw new Error(`${name} is empty.`);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, type };
}

export type Body = Awaited<ReturnType<typeof fetchBytes>>;

/** Verify all referenced paths before writing any data. Files without a
 * separate digest are read once here and included in the same snapshot. */
export async function inventory(key: string, signal: AbortSignal, folder?: Folder, source: Pack["source"] = "historical") {
  const { id, year } = replayIdentity(key);
  if (!Object.hasOwn(trackHashes, id)) throw new Error("Unknown circuit.");
  if (folder && folder.manifest.circuitId !== id) throw new Error("The selected circuit changed.");
  const files = new Map<string, Asset>();
  const bodies = new Map<string, Body>();

  function declare(url: string, file: Omit<ReplayFile, "path">) {
    const key = absolute(url);
    const { bytes, sha256 } = file;
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_FILE_BYTES || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error("Invalid size or checksum in the offline file list.");
    }
    if (files.has(key) && files.get(key)?.sha256 !== sha256) throw new Error("Conflicting offline files.");
    files.set(key, { url: key, bytes, sha256 });
  }

  async function include(url: string, limit = MAX_MANIFEST_BYTES, local?: Body) {
    const body = local ?? await fetchBytes(url, limit, signal, !!folder, source);
    declare(url, { bytes: body.bytes.length, sha256: await sha256(body.bytes) });
    bodies.set(absolute(url), body);
    return body.bytes;
  }

  signal.throwIfAborted();
  const race = (path: string) => dataUrl(`replays/${key}/${path}`);
  const trackURL = dataUrl(`tracks/${id}.json`);
  const [manifest, track, venue, map, cars] = await Promise.all([
    include(race("manifest.json"), MAX_MANIFEST_BYTES,
      folder && { bytes: folder.manifestBytes, type: "application/json" }).then(bytes => readManifest(bytes, id)),
    include(trackURL).then(json),
    include(dataUrl(`venues/${id}/manifest.json`)).then(json),
    include(dataUrl(`maps/${id}.json`)).then(json),
    include(dataUrl("cars/manifest.json")).then(json),
  ]);
  if (manifest.year !== year || track?.id !== id || files.get(absolute(trackURL))?.sha256 !== trackHashes[id] ||
      track.roadSHA256 !== manifest.roadSHA256 || track.lineSHA256 !== manifest.lineSHA256 ||
      map?.version !== 1 || map.id !== id || cars?.version !== 1 || !Array.isArray(cars.files)) {
    throw new Error("The track and replay versions don't match. Refresh to try again.");
  }
  for (const file of replayFiles(manifest)) declare(race(file.path), file);
  const satellite = `maps/${id}.jpg`;
  for (const [path, file] of verifyManifest(venue, track)) declare(dataUrl(path), file);
  for (const url of assetURLs) {
    const file = (cars.files as ReplayFile[]).find(f => typeof f?.path === "string" && dataUrl(f.path) === url);
    if (!file) throw new Error("Missing car asset.");
    declare(url, file);
  }

  let shell: string | undefined;
  const shared = [
    ...["Monza", "Montreal", "Grandstand", "Pursuit"].map(name => dataUrl(`audio/${name}.wav`)),
    ...["2k_earth_daymap.jpg", "2k_earth_nightmap.jpg", "2k_earth_clouds.jpg", "g650.glb"]
      .map(name => dataUrl("globe/" + name)),
    "/stint/icon.png", "/stint/wordmark.svg",
  ];
  {
    // The shell inventory also includes relative asset paths and SHA-256
    // digests for shared audio, KTX2 decoders, worklets and map overlays.
    const shellIndex = json((await fetchBytes("/stint/shell.json", MAX_MANIFEST_BYTES, signal, !!folder)).bytes);
    if (Array.isArray(shellIndex.assets)) {
      for (const file of shellIndex.assets as ReplayFile[]) {
        if (!/^(?:audio|basis|venues|maps|globe)\/[a-zA-Z0-9_.-]+$/.test(file.path) || file.path.includes("..")) {
          throw new Error("Invalid shared asset path.");
        }
        if (file.path.startsWith("maps/") && file.path !== `maps/${id}.surface.geojson.gz`) continue;
        const url = dataUrl(file.path);
        declare(url, file);
        const i = shared.indexOf(url);
        if (i >= 0) shared.splice(i, 1);
      }
    }
    const controller = folder && navigator.serviceWorker.controller;
    if (controller) shell = new URL(controller.scriptURL).searchParams.get("v") ?? undefined;
    if (!shell) {
      const config = shellIndex;
      if (typeof config?.version !== "string") throw new Error("Unable to save the app for offline use.");
      shell = config.version;
    }
    if (!folder) shared.push(`/stint/race/${year}/${id}`);
  }
  if (map.ortho && !files.has(absolute(dataUrl(satellite)))) {
    if (map.ortho.sha256 && map.ortho.bytes) declare(dataUrl(satellite), map.ortho);
    else shared.push(dataUrl(satellite));
  }
  await Promise.all(shared.map(url => include(url, MAX_FILE_BYTES)));
  const pack: Pack = {
    dataRoot: absolute(dataUrl("")), year, circuitId: id,
    revision: manifest.revision, source: manifest.source, streams: manifest.streams, shell, files: [...files.values()],
    ...(folder && { imported: true }),
    ...(folder?.missing?.length && { missing: folder.missing }),
  };
  return { pack, manifest, bodies, replayPrefix: absolute(race("")) };
}
