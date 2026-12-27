import { circuits } from "@stint/replay-core/catalog";
import { parseExtras } from "@stint/replay-core/events";
import { decodeChunk } from "@stint/replay-core/history/binary";
import { MAX_MANIFEST_BYTES, replayFiles, replayKey, type ReplayChunk, type ReplayManifest } from "@stint/replay-core/history/wire";
import { parseTiming } from "@stint/replay-core/timing";
import type { Circuit } from "@stint/replay-core/types";
import { readManifest } from "../history/manifest";

export interface ReplayImport {
  readonly year: number;
  readonly native?: boolean;
  readonly hasMotionLock?: boolean;
  readonly replacesPreview?: boolean;
  readonly circuit: Circuit;
  readonly title: string;
  readonly source: ReplayManifest["source"];
  readonly revision: string;
  /** Local payload only. Progress during import also includes the app's scene assets. */
  readonly bytes: number;
  readonly files: number;
  readonly replaces: boolean;
}

export interface Folder {
  missing?: string[];
  manifest: ReplayManifest;
  manifestBytes: Uint8Array<ArrayBuffer>;
  files: Map<string, File>;
}

const prompt = "Select one .stintpack or converted replay folder containing manifest.json.";

/** Keep user paths and File handles in memory. Only explicitly referenced
 * replay data can enter the local content store. */
export function collectFiles(input: readonly File[]) {
  const files = new Map<string, File>();
  let root: string | undefined;
  for (const file of input) {
    const [folder, ...parts] = file.webkitRelativePath.split("/");
    root ??= folder;
    if (!root || root !== folder || !parts.length || parts.at(-1) !== file.name ||
        [folder, ...parts].some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) {
      throw new Error(prompt);
    }
    const path = parts.join("/");
    if (files.has(path)) throw new Error(prompt);
    files.set(path, file);
  }
  const manifests = [...files.keys()].filter(path => path.split("/").at(-1) === "manifest.json");
  if (manifests.length !== 1) throw new Error(prompt);
  if (manifests[0] !== "manifest.json" && (!files.has("index.json") || manifests[0].split("/").length !== 2)) {
    throw new Error(prompt);
  }
  return files;
}

export async function inspectFolder(input: readonly File[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  let files = collectFiles(input);
  // The portable CLI emits index.json and one <season>-<circuit> folder.
  // Accept that whole export only when its index is unambiguous.
  let key: string | undefined;
  let source: unknown;
  if (!files.has("manifest.json")) {
    const listing = files.get("index.json");
    if (!listing?.size || listing.size > MAX_MANIFEST_BYTES) throw new Error(prompt);
    const entries = Object.entries(JSON.parse(await listing.text()) ?? {});
    signal?.throwIfAborted();
    if (entries.length !== 1) throw new Error(prompt);
    [key, source] = entries[0];
    const prefix = key + "/";
    files = new Map([...files].filter(([name]) => name.startsWith(prefix))
      .map(([name, file]) => [name.slice(prefix.length), file]));
  }
  const index = files.get("manifest.json");
  if (!index) throw new Error(prompt);
  if (!index.size || index.size > MAX_MANIFEST_BYTES) throw new Error("Invalid local manifest size.");
  const manifestBytes = new Uint8Array(await index.arrayBuffer());
  signal?.throwIfAborted();
  const id = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes))?.circuitId;
  const circuit = circuits.find(c => c.id === id && c.venue);
  if (!circuit) throw new Error("This replay doesn't match a supported season circuit.");
  const manifest = await readManifest(manifestBytes, circuit.id);
  if (key && (key !== replayKey(circuit.id, manifest.year) || source !== manifest.source)) throw new Error(prompt);
  const payload = new Map<string, File>();
  let bytes = index.size;
  for (const item of replayFiles(manifest)) {
    const file = files.get(item.path);
    if (!file || file.size !== item.bytes) throw new Error("Missing or incomplete replay file " + item.path + ".");
    payload.set(item.path, file);
    bytes += file.size;
  }
  const folder: Folder = { manifest, manifestBytes, files: payload };
  await validateFolderChunks(folder, signal);
  return { circuit, folder, bytes };
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

/** Decode and semantically validate one pose+telemetry chunk pair using the
 * playback decoder before publication (#76). */
export function decodeChunkPair(
  manifest: ReplayManifest,
  chunk: ReplayChunk,
  poseBytes: Uint8Array,
  telemetryBytes: Uint8Array,
) {
  return decodeChunk(
    {
      chunk,
      stepUs: manifest.stepUs,
      padding: manifest.padding,
      driverCount: manifest.drivers.length,
    },
    exactArrayBuffer(poseBytes),
    exactArrayBuffer(telemetryBytes),
  );
}

/** Semantically validate every pose+telemetry chunk pair in a converted folder
 * before allowing it to be saved (#76). */
export async function validateFolderChunks(folder: Folder, signal?: AbortSignal): Promise<void> {
  const { manifest, files } = folder;
  for (const chunk of manifest.chunks) {
    signal?.throwIfAborted();
    const poseFile = files.get(chunk.path);
    const telemetryFile = files.get(chunk.telemetry.path);
    if (!poseFile || !telemetryFile) {
      throw new Error("Select the complete replay folder again.");
    }
    const [poseBuf, telemetryBuf] = await Promise.all([
      poseFile.arrayBuffer(),
      telemetryFile.arrayBuffer(),
    ]);
    signal?.throwIfAborted();
    decodeChunk(
      {
        chunk,
        stepUs: manifest.stepUs,
        padding: manifest.padding,
        driverCount: manifest.drivers.length,
      },
      poseBuf,
      telemetryBuf,
    );
  }
}

/** Never fall back to a network request, including for optional radio clips. */
export async function readLocal(folder: Folder, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = folder.files.get(path);
  if (!file) throw new Error("Select the complete replay folder again.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  let type = "application/octet-stream";
  if (path === folder.manifest.extras.path) {
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    parseExtras(raw);
    parseTiming(raw.timing);
    type = "application/json";
  } else if (path.startsWith("audio/")) {
    const extension = path.split(".").at(-1)?.toLowerCase();
    if (extension === "mp3") type = "audio/mpeg";
    else if (extension === "m4a") type = "audio/mp4";
    else if (extension && ["aac", "ogg", "opus", "wav"].includes(extension)) type = "audio/" + extension;
  }
  return { bytes, type };
}
