import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCatalog } from "./catalog";
import { stageReplays } from "./release";

const fixtures = join(import.meta.dir, "replays/fixtures");
let monza: string;
const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "stint-bundle-"));
  cleanup.push(dir);
  return dir;
}

async function bundle() {
  const root = folder();
  const source = join(root, "approved");
  const output = join(root, "data/replays");
  const survey = join(root, "data/tracks/monza.json");
  monza ??= JSON.stringify(buildCatalog().tracks.find(c => c.id === "monza")!);
  await Bun.write(survey, monza);
  cpSync(fixtures, source, { recursive: true });
  return { source, output, survey };
}

test("a public demo has no private replay files even when the workstation has exports", async () => {
  const root = folder();
  cpSync(fixtures, join(root, "private/replays"), { recursive: true });
  const dest = join(root, "replays");
  await stageReplays(undefined, dest);
  expect(readdirSync(dest)).toEqual(["index.json"]);
  expect(await Bun.file(join(dest, "index.json")).json()).toEqual({});
});

test("a versioned bundle admits only verified files declared in a specified index", async () => {
  const { source, output, survey } = await bundle();
  await Bun.write(join(source, "monza/private-notes.txt"), "never included");
  await Bun.write(join(source, "miami/manifest.json"), "{}");
  await stageReplays(source, output);
  expect(await Bun.file(join(output, "index.json")).json()).toEqual({ monza: "preview" });
  expect(existsSync(join(output, "miami"))).toBeFalse();
  expect(existsSync(join(output, "monza/private-notes.txt"))).toBeFalse();
  expect(existsSync(join(output, "monza/reference.json"))).toBeFalse();

  const manifest = await Bun.file(join(output, "monza/manifest.json")).json();
  const segment = manifest.chunks[0].path;
  expect(Bun.file(join(output, "monza", segment)).size).toBe(manifest.chunks[0].bytes);
  await Bun.write(join(source, "monza", segment), "damaged");
  await expect(stageReplays(source, output)).rejects.toThrow(/Asset changed/);
  copyFileSync(join(fixtures, "monza", segment), join(source, "monza", segment));
  await Bun.write(survey, JSON.stringify({ ...JSON.parse(monza), lineSHA256: "wrong" }));
  await expect(stageReplays(source, output)).rejects.toThrow(/Inconsistent replay/);
}, 30_000);

test("an approved year-prefixed replay excludes other seasons and undeclared files", async () => {
  const { source, output } = await bundle();
  const key = "2025-monza";
  const index = { [key]: "preview" };
  cpSync(join(source, "monza"), join(source, key), { recursive: true });
  await Bun.write(join(source, "index.json"), JSON.stringify(index));
  await Bun.write(join(source, key, "audio/private.mp3"), "do not publish");

  // The original fixture has a valid 2026 revision. A 2025 index cannot relabel it.
  await expect(stageReplays(source, output)).rejects.toThrow("Inconsistent replay for monza");
  expect(existsSync(join(output, "index.json"))).toBeFalse();
  expect(existsSync(join(output, key))).toBeFalse();

  const path = join(source, key, "manifest.json");
  const manifest = await Bun.file(path).json();
  manifest.year = 2025;
  manifest.title = manifest.title.replace("2026", "2025");
  manifest.revision = "";
  manifest.revision = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  await Bun.write(path, JSON.stringify(manifest));
  await stageReplays(source, output);

  expect(await Bun.file(join(output, "index.json")).json()).toEqual(index);
  expect(readdirSync(output).sort()).toEqual([key, "index.json"]);
  expect(await Bun.file(join(output, key, "manifest.json")).json()).toEqual(manifest);
  const files = ["manifest.json", manifest.extras.path];
  for (const chunk of manifest.chunks) files.push(chunk.path, chunk.telemetry.path);
  const staged = new Bun.Glob("**/*").scanSync({ cwd: join(output, key), onlyFiles: true });
  expect([...staged].sort()).toEqual(files.sort());
}, 30_000);
