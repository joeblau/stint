#!/usr/bin/env bun
/**
 * Stage the public demo, or write a versioned set for an asset host.
 * Only a standalone bundle can include explicit, pre-cleared replay exports.
 * Never copy a local data directory wholesale or publish from this script.
 */
import { checkLocal, digest as hash, formats, validateRelease } from "./release-validation";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { DEFAULT_DATA_ROOT } from "@stint/replay-core/assets";
import { circuits, season, trackHashes } from "@stint/replay-core/catalog";
import { replayIdentity, replayKey, replayFiles, type ReplayFile } from "@stint/replay-core/history/wire";
import { verifyManifest } from "@stint/scene/terrain/schema";
import { readManifest } from "../../workers/lib/history/manifest";
import { stageArchiveMaps } from "../../packages/scene/map/archive";
import { populateMapImagery } from "../../packages/scene/map/portable";
import {
  parseShellManifest,
  readShellManifest,
  verifyShellDataRoot,
  type ShellManifest,
  type ShellParityOptions,
} from "./shell";
import { exportSurfaces } from "./surfaces";
import { raw } from "./venues/archive";

const root = resolve(import.meta.dir, "../..");
const local = join(root, "workers/public/data");
const adapter = join(root, "workers/.open-next");
const bytes = (file: string) => raw(readFileSync(file));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if (result.exitCode) throw Error("Failed to generate release assets");
}

function checkFile(data: Uint8Array, file: ReplayFile) {
  if (file.bytes !== data.length || file.sha256 !== hash(data)) throw Error("Asset changed: " + file.path);
}

/** Read only manifest entries, even if the input contains extra files or adjacent private packs. */
export async function stageReplays(source: string | undefined, output: string) {
  const index: Record<string, string> = {};
  if (source) {
    const available = json(join(source, "index.json"));
    for (const key of Object.keys(available).sort()) {
      const { id, year } = replayIdentity(key);
      if (key !== replayKey(id, year) || year < 1950 || year > 2100 || !circuits.some(c => c.id === id && c.venue))
        throw Error("Unknown replay in index: " + key);
      const raw = bytes(join(source, key, "manifest.json"));
      const manifest = await readManifest(raw, id);
      const track = json(join(output, "../tracks", id + ".json"));
      if (manifest.year !== year || available[key] !== manifest.source || track.roadSHA256 !== manifest.roadSHA256 ||
          track.lineSHA256 !== manifest.lineSHA256) throw Error("Inconsistent replay for " + id);
      if (hash(bytes(join(output, "../tracks", id + ".json"))) !== trackHashes[id]) throw Error("Stale circuit " + id);
      for (const file of replayFiles(manifest)) {
        const data = bytes(join(source, key, file.path));
        checkFile(data, file);
        if (file.path === manifest.extras.path) {
          const extra = JSON.parse(new TextDecoder().decode(data));
          if (JSON.stringify(extra).match(/https?:\/\//i)) throw Error("Unapproved remote media in " + id);
        }
        await Bun.write(join(output, key, file.path), data);
      }
      await Bun.write(join(output, key, "manifest.json"), raw);
      index[key] = manifest.source;
    }
  }
  await Bun.write(join(output, "index.json"), JSON.stringify(index));
}

async function portable(output: string, approved?: string) {
  run("bun", "tools/web-export/prepare.ts");
  stageArchiveMaps(output);
  exportSurfaces(output);
  for (const path of ["basis/basis_transcoder.js", "basis/basis_transcoder.wasm", "audio/stint-engine.js",
    "audio/stint-score.js", "audio/StintGrid.mid", "audio/StintGrid.sf2", "venues/acoustics.json"]) {
    await Bun.write(join(output, path), bytes(join(local, path)));
  }
  for (const { id, round } of circuits) {
    const path = "tracks/" + id + ".json";
    const data = bytes(join(local, path));
    if (hash(data) !== trackHashes[id]) throw Error("Stale circuit " + id);
    await Bun.write(join(output, path), data);
    if (round) {
      const vector = gunzipSync(bytes(join(root, "packages/scene/map/atlas", id + ".json.gz")));
      await Bun.write(join(output, "maps", id + ".json"), raw(vector));
    }
  }
  for (const file of ["credits.txt", "g650.glb", "2k_earth_daymap.jpg", "2k_earth_nightmap.jpg", "2k_earth_clouds.jpg"]) {
    await Bun.write(join(output, "globe", file), bytes(join(local, "globe", file)));
  }
  for (const name of ["Monza", "Montreal", "Pursuit", "Grandstand"]) {
    const file = name + ".wav";
    await Bun.write(join(output, "audio", file), bytes(join(root, "apple/Stint/Resources/Audio", file)));
  }
  run("bun", "tools/web-export/cars/index.ts", "--portable", "--out", join(output, "cars"));
  run("bun", "tools/web-export/venues/index.ts", "--portable", "--out", output);
  for (const file of json(join(output, "cars/manifest.json")).files) checkFile(bytes(join(output, file.path)), file);
  for (const { id } of circuits.filter(c => c.venue)) {
    const track = json(join(output, "tracks", id + ".json"));
    const venue = json(join(output, "venues", id, "manifest.json"));
    for (const file of verifyManifest(venue, track).values()) checkFile(bytes(join(output, file.path)), file);
  }
  if (populateMapImagery(output) !== season.length) throw Error("Incomplete calibrated season imagery");
  await stageReplays(approved, join(output, "replays"));

  const files = [];
  for (const path of [...new Bun.Glob("**/*").scanSync({ cwd: output, onlyFiles: true })].sort()) {
    const data = bytes(join(output, path));
    const type = formats[extname(path)];
    if (!type || data.length > 25 * 1024 * 1024) throw Error("Invalid public asset " + path);
    files.push({ path, bytes: data.length, sha256: hash(data), type });
  }
  const revision = hash(JSON.stringify(files)).slice(0, 24);
  await Bun.write(join(output, "release.json"), JSON.stringify({ version: 1, revision, files }));
  return revision;
}

export interface WorkerRuntimeBinding {
  dataRoot: string;
  revision?: string;
  bindingName: "STINT_DATA_URL";
  varArg: string;
  shell: ShellManifest;
}

export interface StageWorkerOptions extends ShellParityOptions {
  copiedDir?: string;
  targetDir?: string;
  stageBundledData?: (output: string) => Promise<string>;
}

/**
 * Derive the Worker runtime STINT_DATA_URL binding directly from generated shell.json,
 * rejecting any explicit env/flag mismatch before staging or deployment.
 */
export function deriveWorkerRuntimeBinding(
  shellOrPath: ShellManifest | string,
  options: ShellParityOptions = {},
): WorkerRuntimeBinding {
  const shell = typeof shellOrPath === "string" ? readShellManifest(shellOrPath) : parseShellManifest(shellOrPath);
  const { dataRoot, revision } = verifyShellDataRoot(shell, options);
  return {
    dataRoot,
    revision,
    bindingName: "STINT_DATA_URL",
    varArg: `STINT_DATA_URL:${dataRoot}`,
    shell,
  };
}

/**
 * Validate a staged Worker release directory against its shell.json and derive
 * the exact runtime STINT_DATA_URL binding for Wrangler deployment.
 */
export function verifyStagedRelease(
  releaseDir = join(adapter, "release"),
  options: ShellParityOptions = {},
): WorkerRuntimeBinding {
  const binding = deriveWorkerRuntimeBinding(join(releaseDir, "stint/shell.json"), options);
  if (binding.dataRoot === DEFAULT_DATA_ROOT) {
    const manifestPath = join(releaseDir, "stint/data/release.json");
    if (!existsSync(manifestPath)) {
      throw Error("Missing bundled data release.json in staged Worker release.");
    }
    const manifest = json(manifestPath);
    validateRelease(manifest, manifest.revision);
  } else if (existsSync(join(releaseDir, "stint/data"))) {
    throw Error("Remote CDN Worker release must not bundle local /stint/data assets.");
  }
  for (const url of binding.shell.files) {
    if (url !== "/stint/calendar" && !existsSync(join(releaseDir, decodeURIComponent(url)))) {
      throw Error("Missing shell file " + url);
    }
  }
  return binding;
}

export async function stageWorker(stage: string, options: StageWorkerOptions = {}): Promise<WorkerRuntimeBinding> {
  const copied = options.copiedDir ?? join(adapter, "assets/stint");
  const target = options.targetDir ?? join(adapter, "release");
  const app = join(stage, "stint");
  // Validate shell.json and env parity before mutating copied assets or staging output.
  const binding = deriveWorkerRuntimeBinding(join(copied, "shell.json"), options);
  const { shell } = binding;
  // OpenNext has copied public/ for its own build. Wrangler points only to
  // .open-next/release, which is created atomically after all checks pass.
  rmSync(join(copied, "data"), { recursive: true, force: true });
  mkdirSync(app, { recursive: true });
  for (const name of ["BUILD_ID", "_next", "credits/notices.txt", "sw.js", "shell.json", "icon.png", "favicon.png",
    "site.webmanifest", "wordmark.svg"]) {
    cpSync(join(copied, name), join(app, name), { recursive: true });
  }
  cpSync(join(copied, "_headers"), join(stage, "_headers"));
  if (binding.dataRoot === DEFAULT_DATA_ROOT) {
    const revision = await (options.stageBundledData ?? portable)(join(app, "data"));
    validateRelease(json(join(app, "data/release.json")), revision);
  } else if (existsSync(join(app, "data"))) {
    throw Error("Remote CDN Worker release must not bundle local /stint/data assets.");
  }
  for (const url of shell.files) {
    if (url !== "/stint/calendar" && !existsSync(join(stage, decodeURIComponent(url)))) throw Error("Missing shell file " + url);
  }
  for (const path of new Bun.Glob("**/*").scanSync({cwd:stage, onlyFiles:true})) {
    if (Bun.file(join(stage,path)).size > 25 * 1024 * 1024) throw Error("Worker static file too large: " + path);
  }
  const previous = stage + "-previous";
  if (existsSync(target)) renameSync(target, previous);
  try { renameSync(stage,target); }
  catch (error) {
    if (existsSync(previous)) renameSync(previous,target);
    throw error;
  }
  rmSync(previous,{force:true,recursive:true});
  console.log(`Staged the Worker without personal replays or radio · dataRoot=${binding.dataRoot}`);
  return binding;
}

async function main() {
  const { values } = parseArgs({
    options: {
      worker: { type: "boolean" },
      deploy: { type: "boolean" },
      "approved-replays": { type: "string" },
      "data-root": { type: "string" },
      revision: { type: "string" },
    },
  });
  const approved = values["approved-replays"];
  if (values.deploy && !values.worker) throw Error("Use --worker with --deploy.");
  if (values.worker && approved !== undefined) throw Error("Use a separate versioned asset bundle for approved races.");
  const base = values.worker ? adapter : join(root, "build/web-release");
  mkdirSync(base, { recursive: true });
  const stage = mkdtempSync(join(base, ".staging-"));
  try {
    if (values.worker) {
      await stageWorker(stage, {
        expectedDataRoot: values["data-root"],
        expectedRevision: values.revision,
        cdnOrigin: process.env.STINT_CDN_ORIGIN || undefined,
      });
      if (values.deploy) {
        const { deployWorker } = await import("./deploy-r2");
        const deployed = await deployWorker({
          releaseDir: join(adapter, "release"),
          expectedDataRoot: values["data-root"],
          expectedRevision: values.revision,
          cdnOrigin: process.env.STINT_CDN_ORIGIN || undefined,
          appOrigin: process.env.STINT_APP_ORIGIN || undefined,
          liveShellAttempts: 3,
        });
        console.log(`Deployed Worker ${deployed.versionId} · STINT_DATA_URL=${deployed.dataRoot}`);
      }
    } else {
      const revision = await portable(stage, approved && resolve(approved));
      const target = join(base, revision);
      if (!existsSync(target)) renameSync(stage, target);
      else {
        await checkLocal(revision, base);
        if (hash(bytes(join(stage, "release.json"))) !== hash(bytes(join(target, "release.json"))))
          throw Error("An incompatible release already exists.");
      }
      console.log("Asset bundle available at " + target);
    }
  } finally {
    if (dirname(stage) === base) rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
