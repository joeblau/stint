import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplayManifest } from "../../../packages/replay-core/history/wire";
import { audit } from "./audit";

const fixture = join(import.meta.dir, "fixtures");

async function withCopy(run: (dir: string, manifest: ReplayManifest) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "stint-replay-"));
  try {
    await cp(fixture, dir, { recursive: true });
    await run(dir, await Bun.file(join(dir, "monza/manifest.json")).json());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("native replay export", () => {
  test("the checked-in Monza preview is self-contained, audio-free and matches its survey", async () => {
    const report = await audit(fixture);
    expect(report).toMatchObject({ races: 1, chunks: 3, radio: 0 });
    expect(report.bytes).toBeLessThan(5 * 1024 * 1024);
  });

  test("an incomplete season cannot pass a full season release check", async () => {
    await expect(audit(fixture, true)).rejects.toThrow("Incomplete season");
  });

  test("a single-byte change fails content verification", async () => {
    await withCopy(async (dir, manifest) => {
      const path = join(dir, "monza", manifest.chunks[0].path);
      const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
      bytes[0] ^= 1;
      await Bun.write(path, bytes);
      await expect(audit(dir)).rejects.toThrow("Replay audit failed for monza");
    });
  });

  test("changing replay metadata invalidates the revision", async () => {
    await withCopy(async (dir, manifest) => {
      const edited = { ...manifest, title: "Old race metadata" };
      await Bun.write(join(dir, "monza/manifest.json"), JSON.stringify(edited));
      const result = await audit(dir).catch((error: Error) => error.cause);
      expect(String(result)).toContain("Replay metadata checksum mismatch");
    });
  });

  test("a new valid checksum cannot hide mismatched control rows at a seek boundary", async () => {
    await withCopy(async (dir, manifest) => {
      const chunk = manifest.chunks[1];
      const path = join(dir, "monza", chunk.path);
      const bytes = await Bun.file(path).arrayBuffer();
      new Float32Array(bytes, 0, 1)[0] += 5;
      await Bun.write(path, bytes);
      chunk.sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      await Bun.write(join(dir, "monza/manifest.json"), JSON.stringify(manifest));
      const result = await audit(dir).catch((error: Error) => error.cause);
      expect(String(result)).toContain("Poses differ at 30000000");
    });
  });

  test("native archives cannot leak into the public replay directory", async () => {
    await withCopy(async dir => {
      await Bun.write(join(dir, "monza/raw_replay.json"), "{}");
      const result = await audit(dir).catch((error: Error) => error.cause);
      expect(String(result)).toContain("Unlisted file raw_replay.json");
    });
  });

  test("unindexed replay archives cannot leak beside a verified race", async () => {
    await withCopy(async dir => {
      await Bun.write(join(dir, "private.stintpack/manifest.json"), "{}");
      await expect(audit(dir)).rejects.toThrow("Unlisted replay entry private.stintpack");
    });
  });
});
