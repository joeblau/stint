#!/usr/bin/env bun
/** Publish a content-addressed release. The last object is the commit marker.
 * Nothing here reads the private archive bucket or the local race library. */
import { AwsClient } from "aws4fetch";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assertBytes, baseDir, checkLocal, digest, validateRelease, validRevision,
  type Entry, type Release } from "./release-validation";

const immutable = "public, max-age=31536000, immutable";
const cache = (path: string) => path === "replays/index.json" ? "no-cache" : immutable;
const bucket = "stint-assets-public";
function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw Error("Missing " + name);
  return value;
}
function origin(name: string) {
  const url = new URL(requireEnv(name));
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || url.pathname !== "/") throw Error("Invalid " + name);
  return url.href.replace(/\/+$/, "");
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
  const response = await fetch(root+"/release.json",{ headers:{Origin:app} });
  if (!response.ok) throw Error("Release marker unavailable");
  const manifest = await response.json() as Release;
  validateRelease(manifest,revision);
  await batch(manifest.files,async entry => {
    const url = root + "/" + entry.path;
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
  const range = await fetch(root + "/" + sample.path, { headers:{Origin:app,Range:"bytes=0-0"} });
  if (range.status !== 206 || range.headers.get("content-range") !== "bytes 0-0/" + sample.bytes ||
    (await range.arrayBuffer()).byteLength !== 1) throw Error("CDN range check failed");
}

/** Only a plain-text binding controls the deployed asset origin. An annotation
 * containing the requested URL does not establish a matching release. */
export function matchesVersion(json: string, target: string, root: string) {
  const version = JSON.parse(json);
  const bindings = version?.resources?.bindings;
  return version?.id === target && Array.isArray(bindings) && bindings.some(binding =>
    binding?.type === "plain_text" && binding.name === "STINT_DATA_URL" && binding.text === root);
}
if (import.meta.main) {
  const {values} = parseArgs({options:{revision:{type:"string"},publish:{type:"boolean"},rollback:{type:"boolean"},
    to:{type:"string"},apply:{type:"boolean"}}});
  const revision = values.revision ?? "";
  if (!validRevision(revision) || (values.rollback && values.publish) || (!values.rollback && values.apply))
    throw Error("Specify a release --revision and one operation");
  if (!values.rollback) {
    const release = await checkLocal(revision);
    console.log("Verified",release.files.length,"assets for",revision);
    if (values.publish) {
      const root = origin("STINT_CDN_ORIGIN") + "/v/" + revision;
      const app = origin("STINT_APP_ORIGIN");
      await publish(release,await putter(release));
      await verifyCDN(root,revision,app);
      console.log("Verified public release. Set NEXT_PUBLIC_STINT_DATA_URL and STINT_DATA_URL to",root);
    }
  } else {
    const target = values.to;
    if (!target || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target)) throw Error("Specify --to <Worker version UUID>");
    const root = origin("STINT_CDN_ORIGIN") + "/v/" + revision;
    const cwd = resolve(import.meta.dir,"../../workers");
    const query = Bun.spawnSync(["bun","x","--no-install","wrangler","versions","view",target,"--json"],{cwd});
    if (query.exitCode || !matchesVersion(query.stdout.toString(), target, root)) throw Error("Worker version is not bound to this asset revision");
    await verifyCDN(root,revision,origin("STINT_APP_ORIGIN"));
    console.log("Verified rollback target",target,revision);
    if (values.apply) {
      const result = Bun.spawnSync(["bun","x","--no-install","wrangler","rollback",target,"--yes"],{cwd,stdout:"inherit",stderr:"inherit"});
      if (result.exitCode) throw Error("Worker rollback failed");
    }
  }
}
