#!/usr/bin/env bun
/** Inventory only the immutable application shell. Never cache all venues or all race packs on install. */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { trackHashes } from "@stint/replay-core/catalog";
import { dataRoot } from "@stint/replay-core/assets";
import { overviewFiles } from "@stint/scene/cars/assets";

const workers = resolve(import.meta.dir, "../../workers");
export async function writeShell(dev = false) {
  const build = dev ? "dev" : await Bun.file(workers + "/.next/BUILD_ID").text();
  const files = new Set(["/stint/calendar", "/stint/icon.png", "/stint/favicon.png", "/stint/wordmark.svg", "/stint/site.webmanifest", "/stint/credits/notices.txt"]);
  if (!dev) for await (const file of new Bun.Glob("static/**/*").scan({ cwd: workers + "/.next", onlyFiles: true })) {
    if (/\.(m?js|css|woff2|wasm)$/.test(file)) {
      // Match Next's script URLs exactly. Route-group parentheses stay literal.
      files.add("/stint/_next/" + file.split("/").map(encodeURIComponent).join("/"));
    }
  }
  if (dataRoot.startsWith("/")) {
    for (const id of Object.keys(trackHashes)) {
      files.add(`${dataRoot}/tracks/${id}.json`);
      files.add(`${dataRoot}/maps/${id}.json`);
      files.add(`${dataRoot}/maps/${id}.surface.geojson.gz`);
    }
    files.add(`${dataRoot}/basis/basis_transcoder.js`);
    files.add(`${dataRoot}/basis/basis_transcoder.wasm`);
    for (const file of overviewFiles) files.add(`${dataRoot}/cars/${file}`);
    for (const file of ["credits.txt", "g650.glb", "2k_earth_daymap.jpg", "2k_earth_clouds.jpg", "2k_earth_nightmap.jpg"]) {
      files.add(`${dataRoot}/globe/${file}`);
    }
    files.add(`${dataRoot}/replays/index.json`);
  }
  const assets = [];
  for await (const path of new Bun.Glob("*/*").scan({
    cwd: workers + "/public/data", onlyFiles: true,
  })) {
    if (!/^(?:(?:audio|globe|basis)\/[\w.-]+\.(?:wav|mid|sf2|js|wasm|jpg|glb)|venues\/acoustics\.json|maps\/\w+\.surface\.geojson\.gz)$/.test(path)) continue;
    const file = Bun.file(workers + "/public/data/" + path);
    const sha256 = createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex");
    assets.push({ path, bytes: file.size, sha256 });
  }
  assets.sort((a, b) => a.path.localeCompare(b.path));
  const identifiers = [...files].sort();
  const inventory = { dataRoot, trackHashes, files: identifiers, assets, dev };
  const version = (dev ? "dev-" : "") + createHash("sha256").update(build).update(JSON.stringify(inventory)).digest("hex").slice(0, 24);
  await Bun.write(workers + "/public/shell.json", JSON.stringify({ version, ...inventory }));
  console.log(`Offline shell · ${version} · ${files.size} resources`);
}

if (import.meta.main) await writeShell();
