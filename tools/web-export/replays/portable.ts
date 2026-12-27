#!/usr/bin/env bun
/** Export a locked native pack or raw RaceReplay into a fresh web directory.
 * Keep Bronze bytes outside the deployable directory and publish atomically. */
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sha256 } from "@stint/replay-core/hash";
import { verifyNative, type SavedRace } from "@stint/replay-core/history/native";
import { replayKey } from "@stint/replay-core/history/wire";
import { trackHashes } from "@stint/replay-core/catalog";
import { exportPortable } from "../../../workers/lib/offline/portable";
import { audit } from "./audit";

const root = resolve(import.meta.dir, "../../..");

async function main() {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
    pack: { type: "string" }, replay: { type: "string" }, extras: { type: "string" },
    out: { type: "string" }, circuit: { type: "string" }, year: { type: "string" },
    seconds: { type: "string" }, radio: { type: "boolean" }, "strict-motion": { type: "boolean" },
    help: { type: "boolean" }, reoptimize: { type: "boolean" },
  } });
  if (values.help) {
    console.log("bun run web:replays:portable [--pack PATH [--radio] [--strict-motion] | --replay JSON [--extras JSON] [--circuit monza] [--year 2026]] [--seconds N] [--reoptimize] [--out NEW_DIRECTORY]");
    return;
  }
  if (values.pack && (values.replay || values.extras || values.circuit || values.year)) {
    throw new Error("A locked pack provides its own replay, circuit, year and extras.");
  }
  const input = values.pack && resolve(values.pack);
  const files = new Map<string, Blob>();
  if (input) {
    const collect = async (prefix = "") => {
      for (const entry of await readdir(join(input, prefix), { withFileTypes: true })) {
        if (entry.isFile()) files.set(prefix + entry.name, Bun.file(join(input, prefix, entry.name)));
        if (!prefix && entry.isDirectory() && entry.name === "audio") await collect("audio/");
      }
    };
    await collect();
  }
  const native = input ? await verifyNative(files, values["strict-motion"]) : undefined;
  const raw = native?.bronze ?? await Bun.file(values.replay ?? join(root, "apple/races/2026-09-06-monza.json")).arrayBuffer();
  const race = (values.reoptimize ? undefined : native?.saved) ?? JSON.parse(new TextDecoder().decode(raw));
  const saved: SavedRace = race.replay ? race : {
    year: native?.saved.year ?? Number(values.year ?? 2026), circuitID: native?.saved.circuitID ?? values.circuit ?? "monza", replay: race,
  };
  if (native && (native.saved.circuitID !== saved.circuitID || native.saved.year !== saved.year)) {
    throw new Error("Raw replay identity does not match its lock.");
  }
  const id = saved.circuitID;
  if (!Object.hasOwn(trackHashes, id)) throw new Error("Unknown circuit.");
  const year = saved.year;
  if (!Number.isSafeInteger(year) || year < 1950 || year > 2100) throw new Error("Invalid year.");
  const key = replayKey(id, year);
  const trackBytes = await readFile(join(root, "workers/public/data/tracks", id + ".json"));
  if (await sha256(Uint8Array.from(trackBytes)) !== trackHashes[id]) throw new Error("Outdated survey. Run bun run web:assets.");
  const track = JSON.parse(trackBytes.toString());
  const bronze = new Uint8Array(raw);
  const hash = await sha256(bronze);
  const archive = join(root, "build", "bronze", key, hash);
  await mkdir(archive, { recursive: true });
  const immutable = join(archive, "raw_replay.json");
  try { await writeFile(immutable, bronze, { flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await sha256(Uint8Array.from(await readFile(immutable))) !== hash) throw error;
  }
  const out = resolve(values.out ?? join(root, "build/portable-replays", key + "-" + hash.slice(0, 12) + (values.reoptimize ? "-refined" : "")));
  const parent = dirname(out);
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(join(parent, ".stint-export-"));
  try {
    const result = await exportPortable({
      saved, reoptimize: values.reoptimize, lock: values.reoptimize ? undefined : native?.manifest, extras: native?.extras ?? (values.extras ? await Bun.file(values.extras).json() : {}),
      track, audio: values.radio ? native?.audio : undefined,
      seconds: values.seconds != null ? Number(values.seconds) : undefined,
      preview: !!input && basename(dirname(input)) === "OpeningLaps",
      replaySHA256: values.reoptimize ? hash : native?.manifest.replaySHA256 ?? hash,
      async write(path, bytes) {
        const destination = join(stage, key, path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes, { flag: "wx" });
      },
    });
    await writeFile(join(stage, "index.json"), JSON.stringify({ [key]: result.source }));
    const report = await audit(stage);
    const previous = await Bun.file(join(out, key, "manifest.json")).json().catch(() => undefined);
    if (previous?.revision === result.revision) {
      await audit(out);
      console.log("Verified unchanged replay", out);
      return;
    }
    // rename cannot overwrite a nonempty directory on any supported platform.
    await rename(stage, out);
    console.log(out, report);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
