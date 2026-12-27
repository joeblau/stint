import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLocal, validateRelease } from "./release-validation";
import { matchesVersion, publish, verifyCDN } from "./deploy-r2";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function release(data: string) {
  const files = [{ path:"cars/detail.glb", bytes:data.length, type:"model/gltf-binary", sha256:digest(data) },
    { path:"tracks/monza.json", bytes:2, type:"application/json", sha256:digest("{}") }];
  return { version:1 as const, revision:digest(JSON.stringify(files)).slice(0,24), files };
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
  const version = (value: typeof binding) => JSON.stringify({ id, annotations: { message: root }, resources: { bindings: [value] } });
  expect(matchesVersion(version(binding), id, root)).toBeTrue();
  expect(matchesVersion(version(binding), "other", root)).toBeFalse();
  expect(matchesVersion(version({ ...binding, text: root + "-other" }), id, root)).toBeFalse();
  expect(matchesVersion(version({ ...binding, name: "LOG_URL" }), id, root)).toBeFalse();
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
