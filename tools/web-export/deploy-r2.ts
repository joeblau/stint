#!/usr/bin/env bun
/** Publish a content-addressed release. The last object is the commit marker.
 * Nothing here reads the private archive bucket or the local race library. */
import { AwsClient } from "aws4fetch";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  assertDataRootsEqual,
  dataRootRevision,
  dataRootsEqual,
  normalizeDataRoot,
} from "@stint/replay-core/assets";
import {
  assertBytes,
  baseDir,
  checkLocal,
  digest,
  validateRelease,
  validRevision,
  type Entry,
  type Release,
} from "./release-validation";
import { deriveWorkerRuntimeBinding, verifyStagedRelease } from "./release";
import { parseShellManifest, readShellManifest, type DataRootEnv, type ShellManifest } from "./shell";

const immutable = "public, max-age=31536000, immutable";
const cache = (path: string) => path === "replays/index.json" ? "no-cache" : immutable;
const bucket = "stint-assets-public";
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const defaultWorkersDir = resolve(import.meta.dir, "../../workers");

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string[], cwd: string) => CommandResult;

export interface DeployWorkerOptions {
  releaseDir?: string;
  shellPath?: string;
  cwd?: string;
  env?: DataRootEnv;
  expectedDataRoot?: string;
  expectedRevision?: string;
  cdnOrigin?: string;
  appOrigin?: string;
  verifyCdn?: boolean;
  verifyLiveShell?: boolean;
  liveShellAttempts?: number;
  liveShellDelayMs?: number;
  run?: CommandRunner;
  verifyRemoteCdn?: (root: string, revision: string, app: string) => Promise<void>;
}

export interface DeployWorkerResult {
  versionId: string;
  dataRoot: string;
  revision?: string;
  shellVersion: string;
  varArg: string;
}

export interface RollbackWorkerOptions {
  target: string;
  revision?: string;
  dataRoot?: string;
  cdnOrigin?: string;
  appOrigin?: string;
  shellPath?: string;
  apply?: boolean;
  cwd?: string;
  env?: DataRootEnv;
  verifyCdn?: boolean;
  verifyLiveShell?: boolean;
  liveShellAttempts?: number;
  liveShellDelayMs?: number;
  run?: CommandRunner;
  verifyRemoteCdn?: (root: string, revision: string, app: string) => Promise<void>;
}

export interface RollbackWorkerResult {
  target: string;
  dataRoot: string;
  revision?: string;
  applied: boolean;
  deployedVersionId?: string;
}

function requireEnv(name: string, env: DataRootEnv = process.env) {
  const value = env[name];
  if (!value) throw Error("Missing " + name);
  return value;
}

function parseOrigin(raw: string, name: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || url.pathname !== "/") {
    throw Error("Invalid " + name);
  }
  return url.href.replace(/\/+$/, "");
}

function origin(name: string, env: DataRootEnv = process.env) {
  return parseOrigin(requireEnv(name, env), name);
}

function defaultRunner(cmd: string[], cwd: string): CommandResult {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

async function batch<T>(queue: T[], run: (item: T) => Promise<void>) {
  let cursor = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (cursor < queue.length) await run(queue[cursor++]);
  }));
}

/** A failed upload cannot make an incomplete revision eligible for promotion. */
export async function publish(release: Release, send: (entry: Entry) => Promise<void>) {
  validateRelease(release,release.revision);
  await batch(release.files,send);
  const body = JSON.stringify(release);
  await send({ path:"release.json", type:"application/json", bytes:Buffer.byteLength(body), sha256:digest(body) });
}

async function putter(release: Release) {
  const account = requireEnv("R2_ACCOUNT_ID");
  if (!/^[0-9a-f]{32}$/.test(account)) throw Error("Invalid R2 account ID");
  const client = new AwsClient({ accessKeyId:requireEnv("R2_ACCESS_KEY_ID"),
    secretAccessKey:requireEnv("R2_SECRET_ACCESS_KEY"), service:"s3", region:"auto" });
  return async (file: Entry) => {
    const url = "https://" + account + ".r2.cloudflarestorage.com/" + bucket + "/v/" + release.revision + "/" + file.path;
    const head = await client.fetch(url,{method:"HEAD"});
    if (head.ok) {
      if (head.headers.get("x-amz-meta-sha256") === file.sha256 && Number(head.headers.get("content-length")) === file.bytes &&
          head.headers.get("content-type") === file.type && head.headers.get("cache-control") === cache(file.path)) return;
      throw Error("Refusing to change immutable object " + file.path);
    }
    if (head.status !== 404) throw Error("Could not stat " + file.path + " (" + head.status + ")");
    const body = file.path === "release.json" ? new TextEncoder().encode(JSON.stringify(release))
      : await Bun.file(join(baseDir,release.revision,file.path)).bytes();
    assertBytes(file,body);
    const response = await client.fetch(url,{method:"PUT", body, headers:{
      "Content-Type":file.type, "Cache-Control": cache(file.path), "x-amz-meta-sha256":file.sha256, "If-None-Match":"*",
    }});
    if (!response.ok) throw Error("Upload failed for " + file.path + " (" + response.status + ")");
    const download = await client.fetch(url);
    if (!download.ok) throw Error("Readback failed for " + file.path);
    assertBytes(file,new Uint8Array(await download.arrayBuffer()));
  };
}

export async function verifyCDN(root: string, revision: string, app: string) {
  const canonicalRoot = normalizeDataRoot(root);
  if (dataRootRevision(canonicalRoot) !== revision) throw Error("CDN data root revision mismatch");
  const response = await fetch(canonicalRoot + "/release.json", { headers: { Origin: app } });
  if (!response.ok) throw Error("Release marker unavailable");
  const manifest = await response.json() as Release;
  validateRelease(manifest,revision);
  await batch(manifest.files,async entry => {
    const url = canonicalRoot + "/" + entry.path;
    const r = await fetch(url,{headers:{ Origin:app }});
    const h = r.headers;
    if (r.status !== 200 || h.get("access-control-allow-origin") !== app ||
        h.get("cache-control") !== cache(entry.path) || h.get("content-type") !== entry.type ||
        h.get("accept-ranges") !== "bytes" || h.get("x-content-type-options") !== "nosniff")
      throw Error("CDN header check failed for " + entry.path);
    assertBytes(entry,new Uint8Array(await r.arrayBuffer()));
  });
  const sample = manifest.files.find(f => /\.(wav|bin|glb)$/.test(f.path));
  if (!sample) throw Error("Missing range test asset");
  const range = await fetch(canonicalRoot + "/" + sample.path, { headers:{Origin:app,Range:"bytes=0-0"} });
  if (range.status !== 206 || range.headers.get("content-range") !== "bytes 0-0/" + sample.bytes ||
    (await range.arrayBuffer()).byteLength !== 1) throw Error("CDN range check failed");
}

/** Only a plain-text binding controls the deployed asset origin. An annotation
 * containing the requested URL does not establish a matching release. */
export function matchesVersion(json: string, target: string, root: string) {
  if (!target || !root) return false;
  let expectedRoot: string;
  let version: { id?: unknown; resources?: { bindings?: unknown } };
  try {
    expectedRoot = normalizeDataRoot(root);
    version = JSON.parse(json);
  } catch {
    return false;
  }
  const bindings = version?.resources?.bindings;
  if (version?.id !== target || !Array.isArray(bindings)) return false;
  const dataBindings = bindings.filter(
    (binding): binding is { type?: unknown; name?: unknown; text?: unknown } =>
      Boolean(binding && typeof binding === "object" && (binding as { name?: unknown }).name === "STINT_DATA_URL"),
  );
  if (dataBindings.length !== 1) return false;
  const [binding] = dataBindings;
  return (
    binding.type === "plain_text" &&
    typeof binding.text === "string" &&
    binding.text.length > 0 &&
    dataRootsEqual(binding.text, expectedRoot)
  );
}

/** Extract the Worker Version UUID logged by wrangler deploy / rollback / versions upload. */
export function parseDeployedVersionId(output: string): string {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const matches = [
    ...clean.matchAll(/^\s*(?:Current|Worker) Version ID:\s*([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\s*$/gim),
  ];
  const id = matches.at(-1)?.[1];
  if (!id) throw Error("Could not determine deployed Worker version ID from wrangler output.");
  return id;
}

/** Verify a Cloudflare Worker version's runtime STINT_DATA_URL binding matches expectedRoot. */
export function verifyWorkerVersionBinding(
  versionId: string,
  expectedRoot: string,
  options: { cwd?: string; run?: CommandRunner } = {},
): string {
  if (!UUID_PATTERN.test(versionId)) throw Error("Invalid Worker version UUID: " + versionId);
  const canonicalRoot = normalizeDataRoot(expectedRoot);
  const cwd = options.cwd ?? defaultWorkersDir;
  const run = options.run ?? defaultRunner;
  const query = run(["bun", "x", "--no-install", "wrangler", "versions", "view", versionId, "--json"], cwd);
  if (query.exitCode !== 0 || !matchesVersion(query.stdout, versionId, canonicalRoot)) {
    throw Error(`Worker version ${versionId} STINT_DATA_URL binding does not match ${canonicalRoot}`);
  }
  return canonicalRoot;
}

/** Verify the live deployed /stint/shell.json reports the expected canonical dataRoot. */
export async function verifyLiveShell(
  appOrigin: string,
  expectedRoot: string,
  options: { expectedVersion?: string; attempts?: number; delayMs?: number } = {},
): Promise<ShellManifest> {
  const canonicalRoot = normalizeDataRoot(expectedRoot);
  const base = parseOrigin(appOrigin, "STINT_APP_ORIGIN");
  const attempts = Math.max(1, options.attempts ?? 1);
  const delayMs = options.delayMs ?? 1000;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(base + "/stint/shell.json", { cache: "no-store" });
      if (!response.ok) throw Error(`Deployed shell.json unavailable (${response.status})`);
      const manifest = parseShellManifest(await response.json());
      assertDataRootsEqual(canonicalRoot, manifest.dataRoot, "deployed /stint/shell.json vs STINT_DATA_URL");
      if (options.expectedVersion && manifest.version !== options.expectedVersion) {
        throw Error(`Deployed shell.json version mismatch: expected ${options.expectedVersion}, got ${manifest.version}`);
      }
      return manifest;
    } catch (error) {
      lastError = error;
      if (attempt < attempts && delayMs > 0) await Bun.sleep(delayMs);
    }
  }
  throw lastError;
}

/**
 * Deploy the staged Worker, deriving STINT_DATA_URL directly from shell.json,
 * rejecting any explicit env/flag mismatch before deploy, and verifying the
 * resulting Worker version's runtime binding after deploy.
 */
export async function deployWorker(options: DeployWorkerOptions = {}): Promise<DeployWorkerResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? defaultWorkersDir;
  const run = options.run ?? defaultRunner;
  const cdnOrigin = options.cdnOrigin !== undefined
    ? parseOrigin(options.cdnOrigin, "STINT_CDN_ORIGIN")
    : env.STINT_CDN_ORIGIN
      ? parseOrigin(env.STINT_CDN_ORIGIN, "STINT_CDN_ORIGIN")
      : undefined;
  const parityOptions = {
    env,
    expectedDataRoot: options.expectedDataRoot,
    expectedRevision: options.expectedRevision,
    cdnOrigin,
  };
  const binding = options.shellPath && !options.releaseDir
    ? deriveWorkerRuntimeBinding(options.shellPath, parityOptions)
    : verifyStagedRelease(options.releaseDir ?? join(cwd, ".open-next/release"), parityOptions);

  const appOrigin = options.appOrigin !== undefined
    ? parseOrigin(options.appOrigin, "STINT_APP_ORIGIN")
    : undefined;
  const shouldVerifyCdn = options.verifyCdn ?? Boolean(binding.revision && appOrigin);
  if (shouldVerifyCdn && binding.revision) {
    const app = appOrigin ?? origin("STINT_APP_ORIGIN", env);
    await (options.verifyRemoteCdn ?? verifyCDN)(binding.dataRoot, binding.revision, app);
  }

  // Never pass --keep-vars: STINT_DATA_URL must come solely from shell.json.
  const deploy = run(["bun", "x", "--no-install", "wrangler", "deploy", "--var", binding.varArg], cwd);
  if (deploy.exitCode !== 0) {
    throw Error("Worker deploy failed" + (deploy.stderr.trim() ? ": " + deploy.stderr.trim() : ""));
  }
  const versionId = parseDeployedVersionId(deploy.stdout + "\n" + deploy.stderr);
  verifyWorkerVersionBinding(versionId, binding.dataRoot, { cwd, run });

  const shouldVerifyLiveShell = options.verifyLiveShell ?? Boolean(appOrigin);
  if (shouldVerifyLiveShell) {
    const app = appOrigin ?? origin("STINT_APP_ORIGIN", env);
    await verifyLiveShell(app, binding.dataRoot, {
      expectedVersion: binding.shell.version,
      attempts: options.liveShellAttempts ?? 1,
      delayMs: options.liveShellDelayMs ?? 1000,
    });
  }

  return {
    versionId,
    dataRoot: binding.dataRoot,
    revision: binding.revision,
    shellVersion: binding.shell.version,
    varArg: binding.varArg,
  };
}

/**
 * Verify and optionally execute a Worker rollback, confirming both pre-rollback
 * target binding + CDN integrity and post-rollback deployed version + shell.json parity.
 */
export async function rollbackWorker(options: RollbackWorkerOptions): Promise<RollbackWorkerResult> {
  const { target } = options;
  if (!target || !UUID_PATTERN.test(target)) throw Error("Specify --to <Worker version UUID>");
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? defaultWorkersDir;
  const run = options.run ?? defaultRunner;

  let root: string;
  if (options.dataRoot !== undefined) {
    root = normalizeDataRoot(options.dataRoot);
    if (options.revision !== undefined) {
      if (!validRevision(options.revision)) throw Error("Specify --revision <24 hexadecimal characters>");
      if (dataRootRevision(root) !== options.revision) {
        throw Error(`Data root mismatch (rollback --data-root vs --revision): ${root} does not match ${options.revision}`);
      }
    }
  } else if (options.revision !== undefined) {
    if (!validRevision(options.revision)) throw Error("Specify --revision <24 hexadecimal characters>");
    const cdn = options.cdnOrigin !== undefined
      ? parseOrigin(options.cdnOrigin, "STINT_CDN_ORIGIN")
      : origin("STINT_CDN_ORIGIN", env);
    root = normalizeDataRoot(cdn + "/v/" + options.revision);
  } else if (options.shellPath !== undefined) {
    const shell = readShellManifest(options.shellPath);
    if (shell.dev) throw Error("Cannot rollback using a development shell.");
    root = shell.dataRoot;
  } else {
    throw Error("Specify --revision, --data-root, or --shell for rollback");
  }

  if (options.shellPath !== undefined) {
    const shell = readShellManifest(options.shellPath);
    if (shell.dev) throw Error("Cannot rollback using a development shell.");
    assertDataRootsEqual(root, shell.dataRoot, "rollback target vs shell.json");
  }

  const revision = dataRootRevision(root);
  verifyWorkerVersionBinding(target, root, { cwd, run });

  const appOrigin = options.appOrigin !== undefined
    ? parseOrigin(options.appOrigin, "STINT_APP_ORIGIN")
    : env.STINT_APP_ORIGIN
      ? parseOrigin(env.STINT_APP_ORIGIN, "STINT_APP_ORIGIN")
      : undefined;
  if (revision && options.verifyCdn !== false) {
    const app = appOrigin ?? origin("STINT_APP_ORIGIN", env);
    await (options.verifyRemoteCdn ?? verifyCDN)(root, revision, app);
  }

  if (!options.apply) {
    return { target, dataRoot: root, revision, applied: false };
  }

  const rollback = run(["bun", "x", "--no-install", "wrangler", "rollback", target, "--yes"], cwd);
  if (rollback.exitCode !== 0) {
    throw Error("Worker rollback failed" + (rollback.stderr.trim() ? ": " + rollback.stderr.trim() : ""));
  }
  const deployedVersionId = parseDeployedVersionId(rollback.stdout + "\n" + rollback.stderr);
  if (deployedVersionId !== target) {
    throw Error(`Worker rollback activated unexpected version ${deployedVersionId} instead of ${target}`);
  }
  verifyWorkerVersionBinding(deployedVersionId, root, { cwd, run });

  const shouldVerifyLiveShell = options.verifyLiveShell ?? Boolean(appOrigin);
  if (shouldVerifyLiveShell) {
    const app = appOrigin ?? origin("STINT_APP_ORIGIN", env);
    await verifyLiveShell(app, root, {
      attempts: options.liveShellAttempts ?? 1,
      delayMs: options.liveShellDelayMs ?? 1000,
    });
  }

  return { target, dataRoot: root, revision, applied: true, deployedVersionId };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      revision: { type: "string" },
      publish: { type: "boolean" },
      deploy: { type: "boolean" },
      rollback: { type: "boolean" },
      to: { type: "string" },
      apply: { type: "boolean" },
      "data-root": { type: "string" },
      shell: { type: "string" },
      "release-dir": { type: "string" },
    },
  });
  if ((values.rollback && (values.publish || values.deploy)) || (!values.rollback && values.apply)) {
    throw Error("Specify a release --revision and one operation");
  }
  if (values.rollback) {
    const result = await rollbackWorker({
      target: values.to ?? "",
      revision: values.revision,
      dataRoot: values["data-root"],
      shellPath: values.shell,
      apply: values.apply,
      liveShellAttempts: 3,
    });
    console.log(
      result.applied ? "Rolled back and verified Worker" : "Verified rollback target",
      result.target,
      result.dataRoot,
    );
  } else if (values.deploy) {
    if (values.publish) {
      const revision = values.revision ?? "";
      if (!validRevision(revision)) throw Error("Specify a release --revision and one operation");
      const cdn = origin("STINT_CDN_ORIGIN");
      const root = cdn + "/v/" + revision;
      const app = origin("STINT_APP_ORIGIN");
      // Reject shell/env divergence before uploading to R2.
      if (values.shell && !values["release-dir"]) {
        deriveWorkerRuntimeBinding(values.shell, { expectedDataRoot: values["data-root"] ?? root, expectedRevision: revision, cdnOrigin: cdn });
      } else {
        verifyStagedRelease(values["release-dir"] ?? join(defaultWorkersDir, ".open-next/release"), {
          expectedDataRoot: values["data-root"] ?? root,
          expectedRevision: revision,
          cdnOrigin: cdn,
        });
      }
      const release = await checkLocal(revision);
      console.log("Verified", release.files.length, "assets for", revision);
      await publish(release, await putter(release));
      await verifyCDN(root, revision, app);
      const deployed = await deployWorker({
        releaseDir: values["release-dir"],
        shellPath: values.shell,
        expectedDataRoot: values["data-root"] ?? root,
        expectedRevision: revision,
        cdnOrigin: cdn,
        appOrigin: app,
        verifyCdn: false,
        liveShellAttempts: 3,
      });
      console.log("Published R2 release and deployed Worker", deployed.versionId, deployed.dataRoot);
    } else {
      const deployed = await deployWorker({
        releaseDir: values["release-dir"],
        shellPath: values.shell,
        expectedDataRoot: values["data-root"],
        expectedRevision: values.revision,
        appOrigin: process.env.STINT_APP_ORIGIN || undefined,
        liveShellAttempts: 3,
      });
      console.log("Deployed and verified Worker", deployed.versionId, "with STINT_DATA_URL=" + deployed.dataRoot);
    }
  } else {
    const revision = values.revision ?? "";
    if (!validRevision(revision)) throw Error("Specify a release --revision and one operation");
    const release = await checkLocal(revision);
    console.log("Verified", release.files.length, "assets for", revision);
    if (values.publish) {
      const root = origin("STINT_CDN_ORIGIN") + "/v/" + revision;
      const app = origin("STINT_APP_ORIGIN");
      await publish(release, await putter(release));
      await verifyCDN(root, revision, app);
      console.log(
        "Verified public release at",
        root,
        "— build with NEXT_PUBLIC_STINT_DATA_URL=" + root,
        "and deploy via bun run web:deploy:r2 --deploy --revision " + revision,
      );
    }
  }
}
