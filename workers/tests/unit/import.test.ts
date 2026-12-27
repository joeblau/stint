import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { importReplay, inspectImport } from "../../lib/offline";
import { inspectFolder, readLocal } from "../../lib/offline/folder";
import { sha256 } from "@stint/replay-core/hash";
import { replayFiles } from "@stint/replay-core/history/wire";
import { canonical } from "../../lib/offline/portable";
import { download } from "../../lib/offline/storage";

const fixture = resolve(import.meta.dir, "../../../tools/web-export/replays/fixtures/monza");
function picked(path: string, contents: ArrayLike<number> | string) {
  const blob = typeof contents === "string" ? contents : Uint8Array.from(contents);
  return Object.defineProperty(new File([blob], path.split("/").at(-1)!), "webkitRelativePath", { value: path });
}
const files = [...new Bun.Glob("**/*").scanSync({ cwd: fixture, onlyFiles: true })]
  .map(path => picked("My local race/" + path, readFileSync(join(fixture, path))));

test("directory inspection counts only the converted race and retains no paths in the public selection", async () => {
  const selection = await inspectImport(files as unknown as FileList);
  expect(selection.circuit.id).toBe("monza");
  expect(selection.source).toBe("preview");
  expect(selection.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(selection.files).toBe(8);
  expect(selection.bytes).toBe(files.filter(file => file.name !== "reference.json")
    .reduce((sum, file) => sum + file.size, 0));
  expect(JSON.stringify(selection)).not.toContain("My local race");
  expect(Object.isFrozen(selection)).toBe(true);
});

test("the checked-in preview reads all data directly from the selected files", async () => {
  const { folder } = await inspectFolder(files);
  const request = new AbortController();
  for (const item of replayFiles(folder.manifest)) {
    const { bytes } = await readLocal(folder, item.path, request.signal);
    expect(await sha256(bytes)).toBe(item.sha256);
  }
  await expect(readLocal(folder, "audio/absent.mp3", request.signal)).rejects.toThrow("complete replay");
  request.abort();
  await expect(readLocal(folder, folder.manifest.extras.path, request.signal)).rejects.toThrow();
});

test("the CLI output directory imports only its single indexed replay", async () => {
  const payload = await Promise.all(files.map(async file =>
    picked("portable/monza/" + file.webkitRelativePath.split("/").slice(1).join("/"), await file.bytes())));
  const folder = (listing: unknown) => [...payload, picked("portable/index.json", JSON.stringify(listing))];
  const selection = await inspectImport(folder({ monza: "preview" }));
  expect(selection.source).toBe("preview");
  expect(selection.files).toBe(8);
  for (const listing of [{}, { monza: "historical" }, { "2025-monza": "preview" },
    { monza: "preview", miami: "preview" }]) {
    await expect(inspectImport(folder(listing))).rejects.toThrow();
  }
  await expect(inspectImport(folder({ monza: "preview" }), AbortSignal.abort())).rejects.toThrow();
});

test("a busy circuit in another tab prevents even starting the native converter", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "locks");
  const requests: unknown[] = [];
  let conversions = 0;
  try {
    Object.defineProperty(navigator,"locks",{ configurable:true, value:{
      request: (key: string, options: unknown, fn: (lock: null) => Promise<void>) => {
        requests.push([key, options]);
        return fn(null);
      },
    }});
    await expect(download("preview-2025-monza", new AbortController().signal, () => {}, async () => {
      conversions++;
      throw new Error("Unexpected conversion");
    })).rejects.toThrow("Another download");
    expect(conversions).toBe(0);
    expect(requests).toEqual([
      ["stint-maintenance-v1", { mode: "shared" }],
      ["stint-pack:2025-monza", { mode: "exclusive", ifAvailable: true }],
    ]);
  } finally {
    if (original) Object.defineProperty(navigator,"locks",original);
    else Reflect.deleteProperty(navigator,"locks");
  }
});

test("cancelling releases the selection and requires a fresh folder before retry", async () => {
  const selection = await inspectImport(files as unknown as FileList);
  const request = new AbortController();
  request.abort();
  await expect(importReplay(selection, { signal: request.signal })).rejects.toThrow();
  await expect(importReplay(selection)).rejects.toThrow("Choose the replay folder again");
  expect((await inspectImport(files as unknown as FileList)).revision).toBe(selection.revision);
});

test("rejects ambiguous folders, traversal, missing assets, wrong lengths, and edited manifests", async () => {
  const binary = files.find(file => file.name.endsWith(".bin"))!;
  const index = files.find(file => file.name === "manifest.json")!;
  const noChunk = files.filter(file => file !== binary);
  const changed = (await index.text()).replace('"source":"preview"', '"source":"historical"');
  for (const candidate of [
    [], noChunk, [...noChunk, picked(binary.webkitRelativePath, "broken")],
    [...files, binary], [...files, picked("Other/manifest.json", "{}")],
    [...files, picked("My local race/a/manifest.json", "{}")],
    [...files, picked("My local race/../unexpected", "X")],
    [...files.filter(file => file !== index), picked(index.webkitRelativePath, changed)],
  ]) await expect(inspectFolder(candidate)).rejects.toThrow();
});

test("rejects converted folders with semantically invalid NaN poses even when hashes and manifest revision are recomputed", async () => {
  const index = files.find(file => file.name === "manifest.json")!;
  const manifest = JSON.parse(await index.text());
  const posePath: string = manifest.chunks[0].path;
  const poseFile = files.find(file => file.webkitRelativePath === "My local race/" + posePath)!;
  const poseBytes = new Uint8Array(await poseFile.arrayBuffer());
  new Float32Array(poseBytes.buffer, poseBytes.byteOffset, poseBytes.byteLength / 4)[0] = Number.NaN;
  manifest.chunks[0].sha256 = await sha256(poseBytes);
  manifest.revision = "";
  manifest.revision = await sha256(canonical(manifest));
  const tampered = files.map(file => {
    if (file === index) return picked(index.webkitRelativePath, canonical(manifest));
    if (file === poseFile) return picked(poseFile.webkitRelativePath, poseBytes);
    return file;
  });
  await expect(inspectFolder(tampered)).rejects.toThrow("Invalid replay pose");
});
