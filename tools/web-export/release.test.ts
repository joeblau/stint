import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDataRootsEqual,
  DEFAULT_DATA_ROOT,
  dataRootRevision,
  dataRootsEqual,
  isRemoteDataRoot,
  normalizeDataRoot,
} from "@stint/replay-core/assets";
import { buildCatalog } from "./catalog";
import { deriveWorkerRuntimeBinding, stageReplays, stageWorker, verifyStagedRelease } from "./release";
import { parseShellManifest, resolveConfiguredDataRoot, writeShell, type ShellManifest } from "./shell";

const fixtures = join(import.meta.dir, "replays/fixtures");
let monza: string;
const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "stint-bundle-"));
  cleanup.push(dir);
  return dir;
}

const REV_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const REV_B = "bbbbbbbbbbbbbbbbbbbbbbbb";
const ROOT_A = `https://cdn.example/v/${REV_A}`;
const ROOT_B = `https://cdn.example/v/${REV_B}`;

async function createCopiedWorkerTree(shell: ShellManifest, withCopiedData = true) {
  const root = folder();
  const copied = join(root, "assets/stint");
  const target = join(root, "release");
  const stage = join(root, "staging");
  mkdirSync(join(copied, "_next/static/chunks"), { recursive: true });
  mkdirSync(join(copied, "credits"), { recursive: true });
  await Bun.write(join(copied, "BUILD_ID"), "test-build");
  await Bun.write(join(copied, "_next/static/chunks/app.js"), "console.log('ok');");
  await Bun.write(join(copied, "credits/notices.txt"), "Three.js");
  await Bun.write(join(copied, "sw.js"), "// sw");
  await Bun.write(join(copied, "shell.json"), JSON.stringify(shell));
  await Bun.write(join(copied, "icon.png"), "icon");
  await Bun.write(join(copied, "favicon.png"), "fav");
  await Bun.write(join(copied, "site.webmanifest"), "{}");
  await Bun.write(join(copied, "wordmark.svg"), "<svg/>");
  await Bun.write(join(copied, "_headers"), "/stint/shell.json\n  Cache-Control: no-cache\n");
  if (withCopiedData) {
    await Bun.write(join(copied, "data/tracks/monza.json"), "{}");
  }
  return { root, copied, target, stage };
}

function makeShell(dataRoot: string, overrides: Partial<ShellManifest> = {}): ShellManifest {
  const revision = dataRootRevision(dataRoot);
  return {
    version: "0123456789abcdef01234567",
    dataRoot,
    ...(revision ? { dataRevision: revision } : {}),
    trackHashes: { monza: "a".repeat(64) },
    files: [
      "/stint/_next/static/chunks/app.js",
      "/stint/calendar",
      "/stint/credits/notices.txt",
      "/stint/favicon.png",
      "/stint/icon.png",
      "/stint/site.webmanifest",
      "/stint/wordmark.svg",
    ],
    assets: [],
    dev: false,
    ...overrides,
  };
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

test("data root normalization and equality enforce canonical versioned prefixes", () => {
  expect(normalizeDataRoot(undefined)).toBe(DEFAULT_DATA_ROOT);
  expect(normalizeDataRoot("")).toBe(DEFAULT_DATA_ROOT);
  expect(normalizeDataRoot("/stint/data/")).toBe(DEFAULT_DATA_ROOT);
  expect(normalizeDataRoot(`https://CDN.EXAMPLE:443/v/${REV_B}/`)).toBe(ROOT_B);
  expect(dataRootRevision(DEFAULT_DATA_ROOT)).toBeUndefined();
  expect(dataRootRevision(ROOT_B)).toBe(REV_B);
  expect(isRemoteDataRoot(DEFAULT_DATA_ROOT)).toBeFalse();
  expect(isRemoteDataRoot(ROOT_B)).toBeTrue();
  expect(dataRootsEqual(`https://CDN.EXAMPLE/v/${REV_B}/`, ROOT_B)).toBeTrue();
  expect(dataRootsEqual(ROOT_A, ROOT_B)).toBeFalse();
  expect(dataRootsEqual("http://cdn.example/v/" + REV_A, ROOT_A)).toBeFalse();
  expect(assertDataRootsEqual(ROOT_B, `https://CDN.EXAMPLE/v/${REV_B}/`, "test")).toBe(ROOT_B);
  expect(() => assertDataRootsEqual(ROOT_B, ROOT_A, "test")).toThrow(/Data root mismatch/);

  for (const bad of [
    "/other/data",
    `http://cdn.example/v/${REV_A}`,
    `https://user:pass@cdn.example/v/${REV_A}`,
    `https://cdn.example/v/${REV_A}?foo=1`,
    `https://cdn.example/v/${REV_A}?`,
    `https://cdn.example/v/${REV_A}#hash`,
    `https://cdn.example/v/${REV_A}#`,
    `https://cdn.example//v/${REV_A}`,
    `https://cdn.example/a/../v/${REV_A}`,
    `https://cdn.example/a/%2e%2e/v/${REV_A}`,
    "https://cdn.example/v/short",
    `https://cdn.example/v/${REV_A.toUpperCase()}`,
    ` ${ROOT_A}`,
  ]) {
    expect(() => normalizeDataRoot(bad)).toThrow();
  }
});

test("writeShell normalizes canonical dataRoot and rejects NEXT_PUBLIC_STINT_DATA_URL vs STINT_DATA_URL divergence", async () => {
  expect(resolveConfiguredDataRoot({ NEXT_PUBLIC_STINT_DATA_URL: `https://CDN.EXAMPLE/v/${REV_B}/`, STINT_DATA_URL: ROOT_B })).toBe(ROOT_B);
  expect(() => resolveConfiguredDataRoot({ NEXT_PUBLIC_STINT_DATA_URL: ROOT_B, STINT_DATA_URL: ROOT_A })).toThrow(/Data root mismatch/);
  expect(() => resolveConfiguredDataRoot({ NEXT_PUBLIC_STINT_DATA_URL: ROOT_B, STINT_DATA_URL: "" })).toThrow(/Data root mismatch/);
  expect(() => resolveConfiguredDataRoot({ NEXT_PUBLIC_STINT_DATA_URL: undefined, STINT_DATA_URL: ROOT_A })).toThrow(/Data root mismatch/);

  const dir = folder();
  mkdirSync(join(dir, ".next/static/chunks"), { recursive: true });
  mkdirSync(join(dir, "public/data/audio"), { recursive: true });
  await Bun.write(join(dir, ".next/BUILD_ID"), "build-123");
  await Bun.write(join(dir, ".next/static/chunks/main.js"), "console.log(1);");
  await Bun.write(join(dir, "public/data/audio/Monza.wav"), "RIFF");

  const outputPath = join(dir, "public/shell.json");
  await expect(
    writeShell(false, {
      workersDir: dir,
      outputPath,
      env: { NEXT_PUBLIC_STINT_DATA_URL: ROOT_B, STINT_DATA_URL: ROOT_A },
    }),
  ).rejects.toThrow(/Data root mismatch/);
  expect(existsSync(outputPath)).toBeFalse();

  const manifest = await writeShell(false, {
    workersDir: dir,
    outputPath,
    env: { NEXT_PUBLIC_STINT_DATA_URL: `https://CDN.EXAMPLE:443/v/${REV_B}/` },
  });
  expect(manifest.dataRoot).toBe(ROOT_B);
  expect(manifest.dataRevision).toBe(REV_B);
  expect(manifest.files.some(file => file.startsWith("/stint/data/"))).toBeFalse();

  expect(() => parseShellManifest({ ...manifest, dataRoot: ROOT_B + "/" })).toThrow(/Non-canonical dataRoot/);
  expect(() => parseShellManifest({ ...manifest, dataRevision: REV_A })).toThrow(/Inconsistent dataRevision/);
  expect(() => parseShellManifest({ ...manifest, files: [...manifest.files, "/stint/data/tracks/monza.json"] })).toThrow(
    /cannot reference bundled/,
  );
});

test("stageWorker rejects mismatched env or flags before mutating copied assets and derives STINT_DATA_URL from shell.json", async () => {
  const remoteShell = makeShell(ROOT_B);
  const mismatched = await createCopiedWorkerTree(remoteShell, true);
  await expect(
    stageWorker(mismatched.stage, {
      copiedDir: mismatched.copied,
      targetDir: mismatched.target,
      env: { NEXT_PUBLIC_STINT_DATA_URL: ROOT_B, STINT_DATA_URL: ROOT_A },
    }),
  ).rejects.toThrow(/Data root mismatch/);
  expect(existsSync(join(mismatched.copied, "data/tracks/monza.json"))).toBeTrue();
  expect(existsSync(mismatched.target)).toBeFalse();

  await expect(
    stageWorker(mismatched.stage, {
      copiedDir: mismatched.copied,
      targetDir: mismatched.target,
      env: { NEXT_PUBLIC_STINT_DATA_URL: ROOT_A },
    }),
  ).rejects.toThrow(/Data root mismatch/);

  await expect(
    stageWorker(mismatched.stage, {
      copiedDir: mismatched.copied,
      targetDir: mismatched.target,
      env: {},
      expectedRevision: REV_A,
    }),
  ).rejects.toThrow(/Data root mismatch/);

  const binding = await stageWorker(mismatched.stage, {
    copiedDir: mismatched.copied,
    targetDir: mismatched.target,
    env: {},
  });
  expect(binding.dataRoot).toBe(ROOT_B);
  expect(binding.revision).toBe(REV_B);
  expect(binding.varArg).toBe(`STINT_DATA_URL:${ROOT_B}`);
  expect(existsSync(join(mismatched.target, "stint/data"))).toBeFalse();
  expect(verifyStagedRelease(mismatched.target, { env: {} }).varArg).toBe(`STINT_DATA_URL:${ROOT_B}`);

  // Accidentally placing local /stint/data inside a remote CDN release fails verification.
  await Bun.write(join(mismatched.target, "stint/data/tracks/monza.json"), "{}");
  expect(() => verifyStagedRelease(mismatched.target, { env: {} })).toThrow(/must not bundle local/);

  // Bundled /stint/data Worker rejects a CDN STINT_DATA_URL and derives STINT_DATA_URL:/stint/data.
  const localShell = makeShell(DEFAULT_DATA_ROOT);
  const bundled = await createCopiedWorkerTree(localShell, false);
  await expect(
    stageWorker(bundled.stage, {
      copiedDir: bundled.copied,
      targetDir: bundled.target,
      env: { STINT_DATA_URL: ROOT_A },
    }),
  ).rejects.toThrow(/Data root mismatch/);

  const bundledBinding = await stageWorker(bundled.stage, {
    copiedDir: bundled.copied,
    targetDir: bundled.target,
    env: {},
    stageBundledData: async (out) => {
      const files = [{ path: "tracks/monza.json", bytes: 2, type: "application/json", sha256: createHash("sha256").update("{}").digest("hex") }];
      const revision = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 24);
      await Bun.write(join(out, "tracks/monza.json"), "{}");
      await Bun.write(join(out, "release.json"), JSON.stringify({ version: 1, revision, files }));
      return revision;
    },
  });
  expect(bundledBinding.dataRoot).toBe(DEFAULT_DATA_ROOT);
  expect(bundledBinding.varArg).toBe("STINT_DATA_URL:/stint/data");
  expect(verifyStagedRelease(bundled.target, { env: {} }).varArg).toBe("STINT_DATA_URL:/stint/data");

  // Development shell is rejected for staging/deploy.
  expect(() => deriveWorkerRuntimeBinding(makeShell(ROOT_B, { dev: true }), { env: {} })).toThrow(/development shell/);
});
