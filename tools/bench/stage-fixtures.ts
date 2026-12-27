/** Install the full-detail visual references on the dedicated release Mac.
 * Build a clean public app first, then replace only files declared by verified
 * manifests. Never point an upload or deployment at the resulting directory. */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { season } from "@stint/replay-core/catalog";
import { dataRoot } from "@stint/replay-core/assets";
import { assetURLs } from "@stint/scene/cars/assets";
import { verifyManifest, type VenueFile, type VenueManifest } from "@stint/scene/terrain/schema";
import { stageReplays } from "../web-export/release";
import { digest } from "../web-export/release-validation";

export function validateFleet(manifest: { source: string; files: VenueFile[] }) {
  const required = new Set([...assetURLs.map(url => "cars/" + basename(url)), "cars/Car-LICENSE.txt"]);
  if (manifest.source !== "MiamiFleet") throw Error("Matched frames require the full-detail fleet.");
  for (const file of manifest.files) {
    if (!required.delete(file.path)) throw Error("Unexpected or duplicate car asset.");
  }
  if (required.size) throw Error("Incomplete QA fleet.");
}

export function validateReplayIndex(index: Record<string, string>) {
  for (const id of ["monza", "monaco", "spafrancorchamps", "yasmarina", "miami", "lasvegas"]) {
    if (index[id] !== (id === "monaco" ? "preview" : "historical"))
      throw Error("Missing matched-frame replay for " + id);
  }
}

async function stage() {
  const { STINT_QA_REPLAYS: replays, STINT_QA_DATA: data, RUNNER_TEMP: temp } = process.env;
  const project = realpathSync(resolve(import.meta.dir, "../.."));
  const destination = join(project, "workers/public/data");
  if (!replays || !temp || !existsSync(join(temp, "stint-preview")) ||
      existsSync(join(destination, "replays")) || dataRoot !== "/stint/data")
    throw Error("Use the dedicated GitHub Actions release job with local fixtures.");
  const source = realpathSync(data || dirname(realpathSync(replays)));
  for (const path of [source, realpathSync(replays)]) {
    if (path === project || path.startsWith(project + sep))
      throw Error("Keep approved QA data outside the checkout.");
  }
  validateReplayIndex(await Bun.file(join(replays, "index.json")).json());
  const copied = new Set<string>();
  async function copy(file: VenueFile) {
    if (copied.has(file.sha256 + file.path)) return;
    const bytes = await Bun.file(join(source, file.path)).bytes();
    if (bytes.length !== file.bytes || digest(bytes) !== file.sha256) throw Error("Damaged QA asset " + file.path);
    await Bun.write(join(destination, file.path), bytes);
    copied.add(file.sha256 + file.path);
  }
  const fleet = "cars/manifest.json";
  const cars = await Bun.file(join(source, fleet)).text();
  const manifest = JSON.parse(cars);
  validateFleet(manifest);
  for (const file of manifest.files) await copy(file);
  await Bun.write(join(destination, fleet), cars);
  for (const { id } of season) {
    const path = "venues/" + id + "/manifest.json";
    const content = await Bun.file(join(source, path)).text();
    const venue: VenueManifest = JSON.parse(content);
    const track = await Bun.file(join(destination, "tracks", id + ".json")).json();
    if (venue.mode !== "film") throw Error("Full-detail QA venue required for " + id);
    for (const file of verifyManifest(venue, track).values()) await copy(file);
    await Bun.write(join(destination, path), content);
  }
  await stageReplays(realpathSync(replays), join(destination, "replays"));
}

if (import.meta.main) await stage();
