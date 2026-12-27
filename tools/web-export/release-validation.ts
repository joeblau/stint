import { createHash } from "node:crypto";
import { extname, join, resolve } from "node:path";
import { lstatSync } from "node:fs";

export type Entry = { path: string; bytes: number; type: string; sha256: string };
export type Release = { version: 1; revision: string; files: Entry[] };
export const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const baseDir = resolve(import.meta.dir,"../../build/web-release");
export const validRevision = (r: string) => /^[a-f0-9]{24}$/.test(r);

export const formats: Record<string, string> = {
  ".meshbin": "application/octet-stream", ".glb": "model/gltf-binary", ".bin": "application/octet-stream", ".json": "application/json",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".png": "image/png",
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".txt": "text/plain; charset=utf-8",
  ".ktx2": "image/ktx2", ".wasm": "application/wasm", ".pmtiles": "application/vnd.pmtiles",
  ".mid": "audio/midi", ".sf2": "application/x-soundfont", ".gz": "application/gzip", ".js": "text/javascript",
};

export function validateRelease(release: Release, revision: string) {
  if (!validRevision(revision) || release.version !== 1 || release.revision !== revision ||
    !Array.isArray(release.files) || !release.files.length || digest(JSON.stringify(release.files)).slice(0,24) !== revision)
    throw Error("Unexpected release revision");
  let previous = "";
  for (const file of release.files) {
    if (!/^(audio|basis|cars|globe|maps|replays|tracks|venues|wasm)\/[a-zA-Z0-9_./-]+$/.test(file.path) ||
      file.path.includes("..") || file.path.includes("//") || file.path <= previous ||
      !formats[extname(file.path)] || file.type !== formats[extname(file.path)] ||
      !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > 25 * 1024**2 ||
      !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error("Invalid release entry " + file.path);
    previous = file.path;
  }
}
export function assertBytes(file: Entry, bytes: Uint8Array) {
  if (bytes.byteLength !== file.bytes || digest(bytes) !== file.sha256) throw Error("Damaged asset " + file.path);
}

export async function checkLocal(revision: string, base = baseDir) {
  if (!validRevision(revision)) throw Error("Specify --revision <24 hexadecimal characters>");
  const dir = join(base,revision);
  if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, "release.json")).isFile())
    throw Error("Invalid release directory or marker");
  const manifest: Release = await Bun.file(join(dir,"release.json")).json();
  validateRelease(manifest,revision);
  const expected = new Set(["release.json", ...manifest.files.map(f => f.path)]);
  for (const path of new Bun.Glob("**/*").scanSync({ cwd:dir, dot:true, onlyFiles:false })) {
    const stat = lstatSync(join(dir,path));
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || !expected.has(path)))) throw Error("Untracked release file " + path);
  }
  for (const file of manifest.files) assertBytes(file,await Bun.file(join(dir,file.path)).bytes());
  return manifest;
}
