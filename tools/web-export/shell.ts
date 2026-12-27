#!/usr/bin/env bun
/** Inventory only the immutable application shell. Never cache all venues or all race packs on install. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { trackHashes } from "@stint/replay-core/catalog";
import {
  assertDataRootsEqual,
  DEFAULT_DATA_ROOT,
  dataRootRevision,
  normalizeDataRoot,
} from "@stint/replay-core/assets";
import { overviewFiles } from "@stint/scene/cars/assets";

const defaultWorkersDir = resolve(import.meta.dir, "../../workers");

export interface ShellAsset {
  path: string;
  bytes: number;
  sha256: string;
}

export interface ShellManifest {
  version: string;
  dataRoot: string;
  dataRevision?: string;
  trackHashes: Record<string, string>;
  files: string[];
  assets: ShellAsset[];
  dev: boolean;
}

export type DataRootEnv = Record<string, string | undefined>;

export interface ShellParityOptions {
  env?: DataRootEnv;
  expectedDataRoot?: string;
  expectedRevision?: string;
  cdnOrigin?: string;
  allowDev?: boolean;
}

/**
 * Resolve the canonical build data root from environment variables and reject
 * any divergence if STINT_DATA_URL is also explicitly configured.
 */
export function resolveConfiguredDataRoot(env: DataRootEnv = process.env): string {
  const buildRoot = normalizeDataRoot(env.NEXT_PUBLIC_STINT_DATA_URL);
  if (env.STINT_DATA_URL !== undefined) {
    assertDataRootsEqual(buildRoot, env.STINT_DATA_URL, "NEXT_PUBLIC_STINT_DATA_URL vs STINT_DATA_URL");
  }
  return buildRoot;
}

/** Validate a parsed shell.json manifest and enforce canonical dataRoot/revision invariants. */
export function parseShellManifest(raw: unknown): ShellManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error("Invalid shell.json manifest.");
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.version !== "string" || !value.version) {
    throw Error("Invalid shell.json version.");
  }
  if (typeof value.dataRoot !== "string" || !value.dataRoot) {
    throw Error("Invalid shell.json dataRoot.");
  }
  const canonicalRoot = normalizeDataRoot(value.dataRoot);
  if (value.dataRoot !== canonicalRoot) {
    throw Error(`Non-canonical dataRoot in shell.json: expected ${canonicalRoot}, got ${value.dataRoot}`);
  }
  const revision = dataRootRevision(canonicalRoot);
  if (value.dataRevision !== undefined) {
    if (typeof value.dataRevision !== "string" || value.dataRevision !== revision) {
      throw Error(
        `Inconsistent dataRevision in shell.json: expected ${revision ?? "none"}, got ${String(value.dataRevision)}`,
      );
    }
  }
  if (typeof value.dev !== "boolean") {
    throw Error("Invalid shell.json dev flag.");
  }
  if (
    !Array.isArray(value.files) ||
    !value.files.every(
      (file): file is string => typeof file === "string" && file.startsWith("/stint/") && !file.includes(".."),
    )
  ) {
    throw Error("Invalid shell.json files list.");
  }
  if (
    canonicalRoot !== DEFAULT_DATA_ROOT &&
    value.files.some((file) => file === DEFAULT_DATA_ROOT || file.startsWith(DEFAULT_DATA_ROOT + "/"))
  ) {
    throw Error("Remote shell.json cannot reference bundled /stint/data assets.");
  }
  if (!value.trackHashes || typeof value.trackHashes !== "object" || Array.isArray(value.trackHashes)) {
    throw Error("Invalid shell.json trackHashes.");
  }
  if (!Array.isArray(value.assets)) {
    throw Error("Invalid shell.json assets.");
  }
  return {
    version: value.version,
    dataRoot: canonicalRoot,
    ...(revision ? { dataRevision: revision } : {}),
    trackHashes: value.trackHashes as Record<string, string>,
    files: value.files,
    assets: value.assets as ShellAsset[],
    dev: value.dev,
  };
}

export function readShellManifest(path = join(defaultWorkersDir, "public/shell.json")): ShellManifest {
  return parseShellManifest(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Verify that shell.json matches all explicitly supplied environment variables
 * and deployment flags so browser and live relay data roots cannot diverge.
 */
export function verifyShellDataRoot(
  shell: ShellManifest,
  options: ShellParityOptions = {},
): { dataRoot: string; revision?: string } {
  const validated = parseShellManifest(shell);
  if (!options.allowDev && validated.dev) {
    throw Error("Cannot stage or deploy a development shell.");
  }
  const canonicalRoot = validated.dataRoot;
  const revision = dataRootRevision(canonicalRoot);
  const env = options.env ?? process.env;
  if (env.NEXT_PUBLIC_STINT_DATA_URL !== undefined) {
    assertDataRootsEqual(canonicalRoot, env.NEXT_PUBLIC_STINT_DATA_URL, "shell.json vs NEXT_PUBLIC_STINT_DATA_URL");
  }
  if (env.STINT_DATA_URL !== undefined) {
    assertDataRootsEqual(canonicalRoot, env.STINT_DATA_URL, "shell.json vs STINT_DATA_URL");
  }
  if (options.expectedDataRoot !== undefined) {
    assertDataRootsEqual(canonicalRoot, options.expectedDataRoot, "shell.json vs expected data root");
  }
  if (options.expectedRevision !== undefined) {
    if (!revision) {
      throw Error(
        `Data root mismatch (shell.json vs revision): shell uses ${canonicalRoot}, expected revision ${options.expectedRevision}`,
      );
    }
    if (revision !== options.expectedRevision) {
      throw Error(
        `Data root mismatch (shell.json vs revision): expected revision ${options.expectedRevision}, got ${revision}`,
      );
    }
  }
  if (options.cdnOrigin !== undefined && revision) {
    const expectedFromOrigin = normalizeDataRoot(options.cdnOrigin.replace(/\/+$/, "") + "/v/" + revision);
    assertDataRootsEqual(expectedFromOrigin, canonicalRoot, "STINT_CDN_ORIGIN vs shell.json");
  }
  return { dataRoot: canonicalRoot, revision };
}

export async function writeShell(
  dev = false,
  options: { workersDir?: string; env?: DataRootEnv; outputPath?: string } = {},
): Promise<ShellManifest> {
  const workers = options.workersDir ?? defaultWorkersDir;
  const env = options.env ?? process.env;
  const root = resolveConfiguredDataRoot(env);
  const revision = dataRootRevision(root);
  const build = dev ? "dev" : await Bun.file(join(workers, ".next/BUILD_ID")).text();
  const files = new Set(["/stint/calendar", "/stint/icon.png", "/stint/favicon.png", "/stint/wordmark.svg", "/stint/site.webmanifest", "/stint/credits/notices.txt"]);
  if (!dev) for await (const file of new Bun.Glob("static/**/*").scan({ cwd: join(workers, ".next"), onlyFiles: true })) {
    if (/\.(m?js|css|woff2|wasm)$/.test(file)) {
      // Match Next's script URLs exactly. Route-group parentheses stay literal.
      files.add("/stint/_next/" + file.split("/").map(encodeURIComponent).join("/"));
    }
  }
  if (root === DEFAULT_DATA_ROOT) {
    for (const id of Object.keys(trackHashes)) {
      files.add(`${root}/tracks/${id}.json`);
      files.add(`${root}/maps/${id}.json`);
      files.add(`${root}/maps/${id}.surface.geojson.gz`);
    }
    files.add(`${root}/basis/basis_transcoder.js`);
    files.add(`${root}/basis/basis_transcoder.wasm`);
    for (const file of overviewFiles) files.add(`${root}/cars/${file}`);
    for (const file of ["credits.txt", "g650.glb", "2k_earth_daymap.jpg", "2k_earth_clouds.jpg", "2k_earth_nightmap.jpg"]) {
      files.add(`${root}/globe/${file}`);
    }
    files.add(`${root}/replays/index.json`);
  }
  const assets: ShellAsset[] = [];
  for await (const path of new Bun.Glob("*/*").scan({
    cwd: join(workers, "public/data"), onlyFiles: true,
  })) {
    if (!/^(?:(?:audio|globe|basis)\/[\w.-]+\.(?:wav|mid|sf2|js|wasm|jpg|glb)|venues\/acoustics\.json|maps\/\w+\.surface\.geojson\.gz)$/.test(path)) continue;
    const file = Bun.file(join(workers, "public/data", path));
    const sha256 = createHash("sha256").update(new Uint8Array(await file.arrayBuffer())).digest("hex");
    assets.push({ path, bytes: file.size, sha256 });
  }
  assets.sort((a, b) => a.path.localeCompare(b.path));
  const identifiers = [...files].sort();
  const inventory = {
    dataRoot: root,
    ...(revision ? { dataRevision: revision } : {}),
    trackHashes,
    files: identifiers,
    assets,
    dev,
  };
  const version = (dev ? "dev-" : "") + createHash("sha256").update(build).update(JSON.stringify(inventory)).digest("hex").slice(0, 24);
  const manifest = parseShellManifest({ version, ...inventory });
  await Bun.write(options.outputPath ?? join(workers, "public/shell.json"), JSON.stringify(manifest));
  console.log(`Offline shell · ${version} · ${files.size} resources · ${root}`);
  return manifest;
}

if (import.meta.main) await writeShell();
