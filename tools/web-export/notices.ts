#!/usr/bin/env bun
/** Build notices exclusively from pinned local inputs, including transitive JS licenses. */
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const root = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8").replaceAll("\r\n", "\n").trim();
const resources = (path: string) => read("apple/Stint/Resources/" + path);
const supplement = (name: string) => read("tools/web-export/credits/" + name + ".txt");
const target = join(root, "workers/public/credits/notices.txt");

function mapCredits() {
  const atlas = "packages/scene/map/atlas/";
  const { circuits } = JSON.parse(read("packages/replay-core/catalog.generated.json")) as {
    circuits: { id: string; round: number; title: string; subtitle: string }[];
  };
  if (circuits.length !== 40 || new Set(circuits.map(c => c.id)).size !== 40) throw Error("Expected 40 unique circuits");
  const imagery = JSON.parse(read(atlas + "imagery.json"));
  return circuits.sort((a, b) => (a.round || 99) - (b.round || 99)).map(circuit => {
    const { id, title, subtitle, round } = circuit;
    const document = JSON.parse(gunzipSync(new Uint8Array(readFileSync(join(root, atlas, id + ".json.gz")))).toString());
    const photo = imagery[id] ?? JSON.parse(read(atlas + id + ".json"));
    if (document.id !== id || !document.sources?.length || !photo.source || !photo.license)
      throw Error("Missing attribution for " + id);
    const lines = document.sources.map(([source, license]: string[]) => {
      if (!source || !license) throw Error("Incomplete source for " + id);
      return source + " · " + license;
    });
    return [(round ? String(round).padStart(2, "0") : "Archive") + "  " + title + " · " + subtitle,
      ...lines, photo.source, photo.license].join("\n    ");
  }).join("\n\n");
}

function packagePath(dir: string, name: string) {
  for (let current = dir; current !== dirname(current); current = dirname(current)) {
    const path = join(current, "node_modules", name);
    if (existsSync(join(path, "package.json"))) return realpathSync(path);
  }
  throw Error("Missing dependency " + name + ". Run bun install --frozen-lockfile.");
}

function licenses() {
  const entries = new Map<string, string>();
  function visit(dir: string, name: string) {
    if (name.startsWith("@stint/")) return;
    const path = packagePath(dir, name);
    const meta = JSON.parse(read(join(path, "package.json")));
    const key = meta.name + " " + meta.version + " · " + meta.license;
    if (entries.has(key)) return;
    const file = readdirSync(path).sort().find(f => /^(license|license-mit|copying)(\.(md|txt))?$/i.test(f));
    let body: string;
    if (file) body = read(join(path, file));
    else if (name === "pmtiles" && meta.license === "BSD-3-Clause") {
      // npm omits the reference implementation's upstream license.
      body = supplement("pmtiles");
    } else if (name === "client-only" && meta.license === "MIT") {
      body = read(join(packagePath(join(root, "workers"), "react"), "LICENSE"));
    } else if (name === "@next/env" && meta.license === "MIT") {
      body = read(join(packagePath(join(root, "workers"), "next"), "license.md"));
    } else throw Error("Review missing license file for " + key);
    if (!meta.license || !body) throw Error("Incomplete license for " + key);
    entries.set(key, body);
    for (const dependency of Object.keys(meta.dependencies ?? {})) visit(path, dependency);
  }
  for (const dir of ["workers", "packages/scene", "packages/replay-core"]) {
    const meta = JSON.parse(read(dir + "/package.json"));
    for (const name of Object.keys(meta.dependencies)) visit(join(root, dir), name);
  }
  for (const name of ["@gpu-tex-enc/basis", "opentype.js", "aws4fetch"]) visit(root, name);
  return [...entries.keys()].sort().map(key => key + "\n\n" + entries.get(key)).join("\n\n");
}

export function generateNotices() {
  const revision = read("apple/Scripts/score_instruments.py").match(/REVISION = "([a-f0-9]{40})"/)?.[1];
  if (!revision || !read("apple/README.md").includes(revision)) throw Error("Review VSCO revision and attribution");
  const heading = (title: string) => title + "\n" + "=".repeat(title.length);
  const text = [
    supplement("intro"),
    resources("Plane/Plane-LICENSE.txt"),
    heading("03   Cars and race audio"),
    resources("Car/Car-LICENSE.txt"),
    "Web derivatives use overview, detail and cockpit levels of detail with Meshopt and KTX2 compression.",
    resources("Audio/Engine-LICENSE.txt"),
    "StintGrid.mid and StintGrid.sf2\nSoundFont samples from VSCO 2 Community Edition by Sam Gossner and Simon Dalzell.\n" +
      "CC0 1.0 · https://versilian-studios.com/vsco-community/\nhttps://github.com/sgossner/VSCO-2-CE/tree/" + revision,
    heading("04   Circuits and survey data"),
    "Tomislav Bacinger · f1-circuits · MIT\nhttps://github.com/bacinger/f1-circuits\nStint resamples, aligns and simplifies circuit outlines.",
    resources("Circuit-LICENSE.txt"),
    "TUMFTM Racetrack Database · GNU LGPL-3.0 / GPL-3.0 · See section 08.\n" +
      "Stint aligns and resamples reference widths and combines them with local measurements.",
    "Measurements for the 40 circuit overlays use Esri World Imagery.\nEsri, Maxar, Earthstar Geographics, and the GIS User Community.",
    resources("MiamiSurface-SOURCE.txt"), resources("Venue-Attribution.txt"),
    heading("05   Maps and aerial imagery by venue"), supplement("maps"),
    "17 archive circuits · OpenFreeMap (https://openfreemap.org/) · © OpenStreetMap contributors (ODbL 1.0)\n" +
      "OpenMapTiles · CC BY 4.0 · https://openmaptiles.org/\nContains modified Copernicus Sentinel data 2025–2026 (ESA).",
    mapCredits(),
    heading("06   Venue materials and scenery"), supplement("scenery"),
    heading("07   Software, fonts and icons"),
    "Three.js WebGPU and TSL, React, Next.js, meshoptimizer, @noble/hashes, PMTiles, Lucide and country-flag-icons.\n" +
      "Inter Variable, Barlow Condensed and IBM Plex Mono via Fontsource (SIL OFL-1.1).\n" +
      "Basis Universal / KTX2 transcoder · Binomial LLC · Apache-2.0\nhttps://github.com/BinomialLLC/basis_universal",
    licenses(),
    heading("08   TUMFTM source license texts"),
    ...["LGPL", "GPL"].map(kind => read("telemetry/reports/season-2026/sources/TUM-" + kind + "-3.0.txt")),
  ].join("\n\n") + "\n";
  const credits = read("workers/components/Credits.tsx");
  for (const required of ["VSCO 2 Community Edition", "OpenFreeMap", "OpenMapTiles", "Basis Universal", "PMTiles",
    "OpenF1", "Lapz", "Formula One Licensing B.V.", "OpenStreetMap", "Overture Maps Foundation", "Poly Haven",
    "Sam Gossner", "Simon Dalzell", "Dave Love SketchFab", "Luca Martina", "monkeyman535", "Geoff Bremner", "wandererscapes",
    "craigsmith", "Tomislav Bacinger", "TUMFTM", "Miami-Dade", "Esri", "FIA", "Service public de Wallonie",
    "Solar System Scope", "Three.js", "meshoptimizer", "React", "Next.js", "Lucide", "country-flag-icons", "Fontsource",
    "@noble/hashes", revision]) {
    if (!text.includes(required) || !credits.includes(required)) throw Error("Review attribution for " + required);
  }
  if (/maplibre/i.test(text + credits)) throw Error("Obsolete map attribution");
  if (text.includes("pmtiles ") && !text.includes("Copyright 2021 Protomaps LLC")) throw Error("Review PMTiles license");
  if (!read("tools/web-export/shell.ts").includes('"/stint/credits/notices.txt"')) throw Error("Offline notices missing");
  return text;
}

if (import.meta.main) {
  const text = generateNotices();
  if (process.argv.includes("--check")) {
    if (readFileSync(target, "utf8") !== text) throw Error("Stale credits. Run bun tools/web-export/notices.ts and review changes.");
    console.log("Attribution checked for 40 circuits, native assets and runtime dependencies");
  } else await Bun.write(target, text);
}
