import { expect, test } from "bun:test";
import { CACHE_TTL, MAX_HTTP_BYTES, cachePlan, stageHTTPBody } from "../../lib/offline/db";

test("cache holds 512 MB in access order, expires on fetch age and retains legacy entries for at most 24 hours", () => {
  const now = CACHE_TTL * 2;
  const entry = (key: string, bytes: number, age: number, fetchedAge?: number) => ({
    urlHash: key, file: key, bytes, storedAt: now - age, fetchedAt: fetchedAge == null ? undefined : now - fetchedAge,
  });
  expect(MAX_HTTP_BYTES).toBe(512_000_000);
  expect(CACHE_TTL).toBe(86_400_000);
  const plan = cachePlan([
    entry("expired-but-read", 40_000_000, 0, CACHE_TTL),
    entry("recent-hit", 12_000_000, 1, CACHE_TTL - 1),
    ...Array.from({ length: 5 }, (_, i) => entry("feed-" + i, 100_000_000, i + 2)),
    entry("cold", 1, 500),
    entry("legacy-expired", 1, CACHE_TTL),
  ], now);
  expect(plan.total).toBe(MAX_HTTP_BYTES);
  expect(plan.retained.has("recent-hit")).toBeTrue();
  expect(plan.removed.map((item) => item.urlHash)).toEqual(["expired-but-read", "cold", "legacy-expired"]);
  expect(cachePlan([entry("legacy", 1, CACHE_TTL)], now).total).toBe(0);
});

test("OPFS response handles publish only after close and failed writes use an intact IndexedDB blob", async () => {
  const payload = new TextEncoder().encode('[{"driver_number":1}]').buffer;
  let fail = false;
  const calls: string[] = [];
  const directory = async () => ({
    async getFileHandle() {
      return {
        async createWritable() {
          return {
            async write(value: ArrayBuffer) {
              expect(value).toEqual(payload);
              calls.push("write");
            },
            async close() {
              calls.push("close");
              if (fail) throw Error("OPFS unavailable");
            },
            async abort() { calls.push("abort"); },
          };
        },
      };
    },
    async removeEntry() { calls.push("remove"); },
  }) as unknown as FileSystemDirectoryHandle;
  const stored = await stageHTTPBody(payload, directory);
  expect(stored.file).toBeString();
  expect(stored.body).toBeUndefined();
  expect(calls).toEqual(["write", "close"]);
  fail = true;
  calls.length = 0;
  const fallback = await stageHTTPBody(payload, directory);
  expect(calls).toEqual(["write", "close", "abort", "remove"]);
  expect(fallback.file).toBeUndefined();
  expect(await fallback.body!.arrayBuffer()).toEqual(payload);
  expect(await (await stageHTTPBody(payload)).body!.arrayBuffer()).toEqual(payload);
});
