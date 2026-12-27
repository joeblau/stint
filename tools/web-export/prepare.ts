#!/usr/bin/env bun
/** Rebuild portable race assets from a clean clone. Never discovers or mutates a user's race library. */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { raw } from "./venues/archive";
import { archiveDirectory } from "./venues/discover";

const root = resolve(import.meta.dir, "../..");
process.chdir(root);
const assets = "workers/public/data";
const refresh = process.argv.includes("--refresh");
function run(...cmd: string[]) {
  const { exitCode } = Bun.spawnSync(cmd, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (exitCode !== 0) throw new Error(`Asset preparation failed: ${cmd.join(" ")}`);
}
function outdated(destination: string, inputs: string[]) {
  const target = join(assets, destination);
  if (refresh || !existsSync(target)) return true;
  const time = statSync(target).mtimeMs;
  return inputs.some(input => existsSync(input) && statSync(input).mtimeMs > time);
}
function sources(folder: string) {
  return readdirSync(folder).filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts")).map(name => join(folder, name));
}

run("bun", "tools/web-export/catalog.ts");
const { circuits, season } = await import("../../packages/replay-core/catalog");
const maps = "packages/scene/map";
if (Bun.which("python3")) run("python3", maps + "/export.py", "--all-40");
else {
  // Portable map layers use no external tiles. Optional georeferenced imagery needs the Python step.
  run("bun", maps + "/archive.ts");
  mkdirSync(join(assets, "maps"), { recursive: true });
  for (const c of season) {
    const source = join(maps, "atlas", c.id + ".json.gz");
    const destination = "maps/" + c.id + ".json";
    if (outdated(destination, [source])) await Bun.write(join(assets, destination), raw(gunzipSync(raw(readFileSync(source)))));
  }
}

const { exportSurfaces } = await import("./surfaces");
exportSurfaces(assets);
mkdirSync(join(assets, "basis"), { recursive: true });
for (const file of ["basis_transcoder.js", "basis_transcoder.wasm"]) {
  cpSync(join("node_modules/three/examples/jsm/libs/basis", file), join(assets, "basis", file));
}
const venueTools = [...sources("tools/web-export/venues"), "packages/scene/terrain/schema.ts", "tools/web-export/venues/environment/qwantani-afternoon.hdr",
  "build/cinema/art/Ground.glb", "build/cinema/art/VenueDetail.glb", "tools/web-export/venues/bundles/common.br"];
const carTools = [...sources("tools/web-export/cars"), "tools/web-export/venues/glb.ts", "packages/scene/cars/assets.ts",
  "packages/scene/cars/pose.ts", "unreal/Assets/miami/MiamiCockpit.glb", "apple/Stint/Models/Grid2026.swift",
  ...["car-overview.meshbin", "car-detail.meshbin", "Car-LICENSE.txt"].map(file => "apple/Stint/Resources/Car/" + file)];
if (outdated("cars/manifest.json", carTools) || outdated("cars/detail.glb", ["unreal/Assets/miami/MiamiFleet.glb"])) {
  run("bun", "tools/web-export/cars/index.ts");
}
const surveyed = circuits.filter(c => c.venue);
const rebuild = surveyed.filter(({ id, round }) => {
  const stem = id[0].toUpperCase() + id.slice(1);
  const spa = id === "spafrancorchamps";
  const survey = !round ? archiveDirectory : "unreal/StintUE5/Content/" + (spa ? "SpaSurvey" : "FilmRoads");
  const input = [
    ...venueTools, "tools/web-export/ktx2.ts", "apple/Stint/Resources/VenueAcoustics.json",
    "build/cinema/art/Grandstand.glb", `unreal/StintUE5/Content/StintLand/${stem}Seats.bin`,
    ...["png", "json"].map(ext => `unreal/Assets/_shared/textures/rubber/${stem}Rubber.${ext}`),
    `tools/web-export/venues/bundles/${id}.br`,
    `build/season-film/sets/Trim${stem}.glb`,
    `unreal/StintUE5/Content/StintLand/${spa ? "SpaArdennes" : "Film" + stem}.bin`,
    ...[4096, 2048].map(n => `build/geospatial/${id}/ortho_${n}_v1.jpg`),
    ...readdirSync(survey).filter(file => file.toLowerCase().startsWith(id)).map(file => join(survey, file)),
    spa ? "build/raidillon/live/Ardennes.glb" : `build/season-film/sets/Film${stem}.glb`,
    `unreal/Assets/${id}/${stem}Venue.glb`,
  ];
  return outdated(`venues/${id}/manifest.json`, input);
});
if (rebuild.length) run("bun", "tools/web-export/venues/index.ts", ...rebuild.map(c => c.id));

const { populateMapImagery } = await import("../../packages/scene/map/portable");
populateMapImagery(assets);
mkdirSync(join(assets, "audio"), { recursive: true });
for (const name of ["Montreal.wav", "Monza.wav", "Pursuit.wav", "Grandstand.wav", "StintGrid.mid", "StintGrid.sf2"]) {
  const source = "apple/Stint/Resources/Audio/" + name;
  const output = "audio/" + name;
  if (outdated(output, [source])) cpSync(source, join(assets, output));
}
const profile = "apple/Stint/Resources/VenueAcoustics.json";
if (outdated("venues/acoustics.json", [profile])) cpSync(profile, join(assets, "venues/acoustics.json"));
const audioSources = [...sources("workers/lib/audio"), "packages/replay-core/powerUnit.ts"];
for (const name of ["stint-engine", "stint-score"]) {
  if (outdated("audio/" + name + ".js", audioSources)) {
    run("bun", "build", "workers/lib/audio/" + name + ".ts", "--target=browser", "--outdir=" + join(assets, "audio"));
  }
}

// Ship a native preview to new checkouts. Full race exports always take precedence.
// No code in this script reads Application Support, fetches data or uploads anything.
const index = join(assets, "replays/index.json");
if (!existsSync(index)) {
  const fixture = "tools/web-export/replays/fixtures";
  cpSync(fixture, join(assets, "replays"), {
    recursive: true, force: false, filter: file => !file.endsWith("reference.json"),
  });
}
console.log(`Ready · ${circuits.length} maps · ${surveyed.length} venues · ${Object.keys(await Bun.file(index).json()).length} local replays`);
