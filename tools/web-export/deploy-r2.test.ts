import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataRootRevision, DEFAULT_DATA_ROOT } from "@stint/replay-core/assets";
import { checkLocal, validateRelease } from "./release-validation";
import {
  deployWorker,
  matchesVersion,
  parseDeployedVersionId,
  publish,
  rollbackWorker,
  verifyCDN,
  type CommandRunner,
} from "./deploy-r2";
import type { ShellManifest } from "./shell";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function release(data: string) {
  const files = [{ path:"cars/detail.glb", bytes:data.length, type:"model/gltf-binary", sha256:digest(data) },
    { path:"tracks/monza.json", bytes:2, type:"application/json", sha256:digest("{}") }];
  return { version:1 as const, revision:digest(JSON.stringify(files)).slice(0,24), files };
}

async function stagedReleaseDir(dataRoot: string, overrides: Partial<ShellManifest> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stint-worker-release-"));
  cleanup.push(dir);
  const revision = dataRootRevision(dataRoot);
  const shell: ShellManifest = {
    version: "fedcba9876543210fedcba98",
    dataRoot,
    ...(revision ? { dataRevision: revision } : {}),
    trackHashes: { monza: digest("{}") },
    files: ["/stint/calendar", "/stint/icon.png"],
    assets: [],
    dev: false,
    ...overrides,
  };
  await Bun.write(join(dir, "stint/shell.json"), JSON.stringify(shell));
  await Bun.write(join(dir, "stint/icon.png"), "icon");
  if (dataRoot === DEFAULT_DATA_ROOT) {
    const v = release("local");
    await Bun.write(join(dir, "stint/data/release.json"), JSON.stringify(v));
    await Bun.write(join(dir, "stint/data/cars/detail.glb"), "local");
    await Bun.write(join(dir, "stint/data/tracks/monza.json"), "{}");
  }
  return { dir, shell };
}

test("failed staging cannot publish a release marker and retries finish in order",async () => {
  const v = release("geometry");
  const order: string[] = [];
  await expect(publish(v, async file => {
    order.push(file.path);
    if (file.path.endsWith(".glb")) throw Error("transport interrupted");
  })).rejects.toThrow("transport interrupted");
  expect(order).not.toContain("release.json");
  await publish(v, async file => { order.push(file.path); });
  expect(order.at(-1)).toBe("release.json");
  v.files[0].path = "tracks/../../private.json";
  v.revision = digest(JSON.stringify(v.files)).slice(0,24);
  expect(() => validateRelease(v,v.revision)).toThrow("Invalid release entry");
});

test("a rollback verifies the old revision's bytes and range behavior while the new revision stays readable", async () => {
  const original = globalThis.fetch;
  const app = "https://app.example";
  const objects = new Map<string,string>();
  const prefix = (id:string) => "https://cdn.example/v/"+id;
  const versions = ["old","current"].map(geometry => {
    const v = release(geometry);
    const base = prefix(v.revision);
    objects.set(base+"/release.json",JSON.stringify(v));
    objects.set(base+"/cars/detail.glb",geometry);
    objects.set(base+"/tracks/monza.json","{}");
    return v;
  });
  try {
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
      const key = String(url), data = objects.get(key);
      if (!data) return new Response(null,{status:404});
      const partial = new Headers(init?.headers).has("range");
      return new Response(partial ? data.slice(0,1) : data, {status:partial ? 206 : 200,headers:{
        "Content-Type":key.endsWith(".json") ? "application/json" : "model/gltf-binary",
        "Cache-Control":"public, max-age=31536000, immutable", "Accept-Ranges":"bytes",
        "Content-Range":"bytes 0-0/"+data.length, "X-Content-Type-Options":"nosniff", "Access-Control-Allow-Origin":app,
      }});
    },{preconnect:original.preconnect}) as typeof fetch;
    for (const {revision} of [versions[1],versions[0],versions[1]]) await verifyCDN(prefix(revision),revision,app);
    const old = versions[0].revision;
    objects.set(prefix(old)+"/cars/detail.glb","bad");
    await expect(verifyCDN(prefix(old),old,app)).rejects.toThrow("Damaged asset");
  } finally { globalThis.fetch = original; }
});

test("rollback requires the exact version and binding even when the release URL appears in annotations", () => {
  const root = "https://cdn.example/v/" + release("old").revision;
  const id = "a75d7b44-a556-46a3-8421-896c67bd5dfe";
  const binding = { name: "STINT_DATA_URL", type: "plain_text", text: root };
  const version = (bindings: unknown[]) => JSON.stringify({ id, annotations: { message: root }, resources: { bindings } });
  expect(matchesVersion(version([binding]), id, root)).toBeTrue();
  expect(matchesVersion(version([{ ...binding, text: root + "/" }]), id, root)).toBeTrue();
  expect(matchesVersion(version([{ name: "STINT_DATA_URL", type: "plain_text", text: DEFAULT_DATA_ROOT }]), id, DEFAULT_DATA_ROOT)).toBeTrue();
  expect(matchesVersion(version([{ name: "STINT_DATA_URL", type: "plain_text", text: "" }]), id, DEFAULT_DATA_ROOT)).toBeFalse();
  expect(matchesVersion(version([binding]), "other", root)).toBeFalse();
  expect(matchesVersion(version([{ ...binding, text: root + "-other" }]), id, root)).toBeFalse();
  expect(matchesVersion(version([{ ...binding, name: "LOG_URL" }]), id, root)).toBeFalse();
  expect(matchesVersion(version([{ ...binding, type: "secret_text" }]), id, root)).toBeFalse();
  expect(matchesVersion(version([binding, { ...binding, text: DEFAULT_DATA_ROOT }]), id, root)).toBeFalse();
});

test("a reusable bundle must match every digest and contain no undeclared files or symlinks", async () => {
  const base = mkdtempSync(join(tmpdir(), "stint-integrity-"));
  const v = release("geometry");
  const dir = join(base, v.revision);
  try {
    await Bun.write(join(dir, "release.json"), JSON.stringify(v));
    await Bun.write(join(dir, "cars/detail.glb"), "geometry");
    await Bun.write(join(dir, "tracks/monza.json"), "{}");
    expect(await checkLocal(v.revision, base)).toEqual(v);
    const extra = join(dir, "private.json");
    await Bun.write(extra, "{}");
    await expect(checkLocal(v.revision, base)).rejects.toThrow("Untracked release file");
    rmSync(extra);
    const path = join(dir, "tracks/monza.json");
    await Bun.write(path, "[]");
    await expect(checkLocal(v.revision, base)).rejects.toThrow("Damaged asset");
    rmSync(path);
    await Bun.write(join(base, "outside.json"), "{}");
    symlinkSync(join(base, "outside.json"), path);
    await expect(checkLocal(v.revision, base)).rejects.toThrow("Untracked release file");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("deployWorker rejects mismatched NEXT_PUBLIC_STINT_DATA_URL, STINT_DATA_URL, or flags BEFORE deploying", async () => {
  const revA = release("rev-a").revision;
  const revB = release("rev-b").revision;
  const rootA = "https://cdn.example/v/" + revA;
  const rootB = "https://cdn.example/v/" + revB;
  const { dir } = await stagedReleaseDir(rootB);

  const commands: string[][] = [];
  const run: CommandRunner = (cmd) => {
    commands.push(cmd);
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  // Mismatched STINT_DATA_URL revision
  await expect(
    deployWorker({ releaseDir: dir, env: { STINT_DATA_URL: rootA }, run }),
  ).rejects.toThrow(/Data root mismatch/);

  // Mismatched NEXT_PUBLIC_STINT_DATA_URL revision
  await expect(
    deployWorker({ releaseDir: dir, env: { NEXT_PUBLIC_STINT_DATA_URL: rootA }, run }),
  ).rejects.toThrow(/Data root mismatch/);

  // Explicit local/empty STINT_DATA_URL against a CDN shell.json
  await expect(
    deployWorker({ releaseDir: dir, env: { STINT_DATA_URL: DEFAULT_DATA_ROOT }, run }),
  ).rejects.toThrow(/Data root mismatch/);
  await expect(
    deployWorker({ releaseDir: dir, env: { STINT_DATA_URL: "" }, run }),
  ).rejects.toThrow(/Data root mismatch/);

  // Explicit --revision or CDN origin mismatch
  await expect(
    deployWorker({ releaseDir: dir, env: {}, expectedRevision: revA, run }),
  ).rejects.toThrow(/Data root mismatch/);
  await expect(
    deployWorker({ releaseDir: dir, env: { STINT_CDN_ORIGIN: "https://other-cdn.example" }, run }),
  ).rejects.toThrow(/Data root mismatch/);

  // Bundled /stint/data shell.json with a stale CDN STINT_DATA_URL
  const local = await stagedReleaseDir(DEFAULT_DATA_ROOT);
  await expect(
    deployWorker({ releaseDir: local.dir, env: { STINT_DATA_URL: rootA }, run }),
  ).rejects.toThrow(/Data root mismatch/);

  // Zero wrangler commands were executed across every mismatch.
  expect(commands).toEqual([]);
});

test("deployWorker derives STINT_DATA_URL from shell.json and verifies the resulting Worker version binding", async () => {
  const revB = release("rev-b").revision;
  const rootB = "https://cdn.example/v/" + revB;
  const versionId = "a75d7b44-a556-46a3-8421-896c67bd5dfe";
  const app = "https://app.example";
  const { dir, shell } = await stagedReleaseDir(rootB);

  const originalFetch = globalThis.fetch;
  let liveShell: ShellManifest = shell;
  const commands: string[][] = [];
  let cdnChecked: [string, string, string] | undefined;

  const runnerFor = (boundText: string | null, bindingType = "plain_text"): CommandRunner => (cmd) => {
    commands.push(cmd);
    if (cmd.includes("deploy")) {
      return {
        exitCode: 0,
        stdout: `\x1b[32mCurrent Version ID:\x1b[0m ${versionId}\n`,
        stderr: "",
      };
    }
    if (cmd.includes("versions") && cmd.includes("view")) {
      const bindings = boundText === null ? [] : [{ name: "STINT_DATA_URL", type: bindingType, text: boundText }];
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: versionId, resources: { bindings } }),
        stderr: "",
      };
    }
    throw Error("Unexpected command: " + cmd.join(" "));
  };

  try {
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL) => {
      if (String(url) === app + "/stint/shell.json") {
        return new Response(JSON.stringify(liveShell), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;

    // Even with STINT_DATA_URL and NEXT_PUBLIC_STINT_DATA_URL unset, deploy derives the binding from shell.json.
    const result = await deployWorker({
      releaseDir: dir,
      env: {},
      appOrigin: app,
      run: runnerFor(rootB),
      verifyRemoteCdn: async (root, rev, origin) => { cdnChecked = [root, rev, origin]; },
      liveShellAttempts: 1,
      liveShellDelayMs: 0,
    });
    expect(result).toEqual({
      versionId,
      dataRoot: rootB,
      revision: revB,
      shellVersion: shell.version,
      varArg: `STINT_DATA_URL:${rootB}`,
    });
    expect(cdnChecked).toEqual([rootB, revB, app]);
    expect(commands).toEqual([
      ["bun", "x", "--no-install", "wrangler", "deploy", "--var", `STINT_DATA_URL:${rootB}`],
      ["bun", "x", "--no-install", "wrangler", "versions", "view", versionId, "--json"],
    ]);
    expect(commands[0]).not.toContain("--keep-vars");

    // If the deployed Worker version binding diverges or is absent, deployWorker fails loudly.
    const revA = release("rev-a").revision;
    await expect(
      deployWorker({ releaseDir: dir, env: {}, run: runnerFor("https://cdn.example/v/" + revA) }),
    ).rejects.toThrow(/STINT_DATA_URL binding does not match/);
    await expect(
      deployWorker({ releaseDir: dir, env: {}, run: runnerFor(null) }),
    ).rejects.toThrow(/STINT_DATA_URL binding does not match/);
    await expect(
      deployWorker({ releaseDir: dir, env: {}, run: runnerFor(rootB, "secret_text") }),
    ).rejects.toThrow(/STINT_DATA_URL binding does not match/);

    // If the live served /stint/shell.json diverges from STINT_DATA_URL, deployWorker fails loudly.
    liveShell = { ...shell, dataRoot: "https://cdn.example/v/" + revA, dataRevision: revA };
    await expect(
      deployWorker({
        releaseDir: dir,
        env: {},
        appOrigin: app,
        run: runnerFor(rootB),
        verifyRemoteCdn: async () => {},
        liveShellAttempts: 1,
        liveShellDelayMs: 0,
      }),
    ).rejects.toThrow(/Data root mismatch/);

    // Bundled /stint/data deploy derives STINT_DATA_URL:/stint/data and verifies the binding.
    commands.length = 0;
    const local = await stagedReleaseDir(DEFAULT_DATA_ROOT);
    const localResult = await deployWorker({
      releaseDir: local.dir,
      env: {},
      run: runnerFor(DEFAULT_DATA_ROOT),
    });
    expect(localResult.varArg).toBe("STINT_DATA_URL:/stint/data");
    expect(commands[0]).toEqual(["bun", "x", "--no-install", "wrangler", "deploy", "--var", "STINT_DATA_URL:/stint/data"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rollbackWorker verifies target binding, resulting deployed version, and live shell.json parity", async () => {
  const revOld = release("old").revision;
  const revNew = release("new").revision;
  const rootOld = "https://cdn.example/v/" + revOld;
  const rootNew = "https://cdn.example/v/" + revNew;
  const target = "b85d7b44-a556-46a3-8421-896c67bd5dfe";
  const app = "https://app.example";
  const cdn = "https://cdn.example";

  expect(parseDeployedVersionId(`\nCurrent Version ID: ${target}\n`)).toBe(target);
  expect(() => parseDeployedVersionId("Deployed without version id")).toThrow(/Could not determine/);

  const originalFetch = globalThis.fetch;
  let servedShellRoot = rootOld;
  const commands: string[][] = [];

  const runner = (boundRoot: string): CommandRunner => (cmd) => {
    commands.push(cmd);
    if (cmd.includes("versions") && cmd.includes("view")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: target,
          resources: { bindings: [{ name: "STINT_DATA_URL", type: "plain_text", text: boundRoot }] },
        }),
        stderr: "",
      };
    }
    if (cmd.includes("rollback")) {
      return { exitCode: 0, stdout: `Worker Version ${target} deployed.\nCurrent Version ID: ${target}\n`, stderr: "" };
    }
    throw Error("Unexpected command: " + cmd.join(" "));
  };

  try {
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL) => {
      if (String(url) === app + "/stint/shell.json") {
        const rev = dataRootRevision(servedShellRoot);
        return new Response(
          JSON.stringify({
            version: "111111111111111111111111",
            dataRoot: servedShellRoot,
            ...(rev ? { dataRevision: rev } : {}),
            trackHashes: {},
            files: ["/stint/calendar"],
            assets: [],
            dev: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;

    // Rejects mismatched Worker version binding before invoking wrangler rollback.
    await expect(
      rollbackWorker({
        target,
        revision: revOld,
        cdnOrigin: cdn,
        appOrigin: app,
        apply: true,
        run: runner(rootNew),
        verifyRemoteCdn: async () => {},
      }),
    ).rejects.toThrow(/STINT_DATA_URL binding does not match/);
    expect(commands).toEqual([["bun", "x", "--no-install", "wrangler", "versions", "view", target, "--json"]]);

    // Succeeds when binding, CDN, resulting version, and live shell.json all match.
    commands.length = 0;
    const applied = await rollbackWorker({
      target,
      revision: revOld,
      cdnOrigin: cdn,
      appOrigin: app,
      apply: true,
      run: runner(rootOld),
      verifyRemoteCdn: async () => {},
      liveShellAttempts: 1,
      liveShellDelayMs: 0,
    });
    expect(applied).toEqual({
      target,
      dataRoot: rootOld,
      revision: revOld,
      applied: true,
      deployedVersionId: target,
    });
    expect(commands).toEqual([
      ["bun", "x", "--no-install", "wrangler", "versions", "view", target, "--json"],
      ["bun", "x", "--no-install", "wrangler", "rollback", target, "--yes"],
      ["bun", "x", "--no-install", "wrangler", "versions", "view", target, "--json"],
    ]);

    // Fails loudly if live /stint/shell.json diverges from the rolled-back Worker version's STINT_DATA_URL.
    servedShellRoot = rootNew;
    await expect(
      rollbackWorker({
        target,
        revision: revOld,
        cdnOrigin: cdn,
        appOrigin: app,
        apply: true,
        run: runner(rootOld),
        verifyRemoteCdn: async () => {},
        liveShellAttempts: 1,
        liveShellDelayMs: 0,
      }),
    ).rejects.toThrow(/Data root mismatch/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
