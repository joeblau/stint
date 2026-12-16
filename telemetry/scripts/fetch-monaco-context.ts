#!/usr/bin/env bun
/**
 * Downloads and caches 100% offline real-world context data for Circuit de Monaco:
 *   1. OpenStreetMap buildings (footprints + heights/levels), Tunnel Louis II, Port Hercule
 *      harbor/water/piers, and Stade Nautique Rainier III (Swimming Pool) via Overpass API.
 *   2. Checks OpenF1 for the latest Monaco GP 3D elevation lap (falls back cleanly to existing cache).
 *
 * Output: telemetry/geometry/imagery/_osm/monaco_osm.json
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const OUT_DIR = join(REPO_ROOT, "telemetry/geometry/imagery/_osm");
const OUT_PATH = join(OUT_DIR, "monaco_osm.json");

// Tight bounding box covering Circuit de Monaco, Casino de Monte-Carlo, Fairmont,
// Port Hercule, La Condamine, Swimming Pool, and Rocher de Monaco.
const BBOX = "43.7290,7.4165,43.7435,7.4355";

const OVERPASS_QUERY = `
[out:json][timeout:45];
(
  way["building"](${BBOX});
  relation["building"](${BBOX});
  way["tunnel"="yes"]["highway"](${BBOX});
  way["leisure"="swimming_pool"](${BBOX});
  way["natural"="coastline"](${BBOX});
  way["man_made"="pier"](${BBOX});
  way["seamark:type"="harbour"](${BBOX});
  way["water"](${BBOX});
);
out body;
>;
out skel qt;
`.trim();

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
];

interface OSMNode {
  type: "node";
  id: number;
  lat: number;
  lon: number;
}
interface OSMWay {
  type: "way";
  id: number;
  nodes: number[];
  tags?: Record<string, string>;
}

function parseHeightMeters(tags: Record<string, string> | undefined): number {
  if (!tags) return 14;
  const rawH = tags["height"] ?? tags["building:height"];
  if (rawH) {
    const m = parseFloat(rawH.replace(",", "."));
    if (Number.isFinite(m) && m >= 3 && m <= 180) return m;
  }
  const rawLevels = tags["building:levels"];
  if (rawLevels) {
    const lv = parseFloat(rawLevels);
    if (Number.isFinite(lv) && lv >= 1 && lv <= 50) return lv * 3.4 + 1.5;
  }
  const btype = tags["building"] ?? "";
  if (btype === "apartments" || btype === "residential") return 22;
  if (btype === "hotel" || btype === "commercial") return 26;
  if (btype === "grandstand") return 14;
  if (btype === "roof" || btype === "shed" || btype === "kiosk") return 5;
  return 16;
}

async function fetchOverpass(): Promise<{ elements: Array<OSMNode | OSMWay> }> {
  let lastErr: unknown;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Querying Overpass API: ${endpoint}`);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Stint-Track-Baker/1.0" },
        body: "data=" + encodeURIComponent(OVERPASS_QUERY),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const data = (await res.json()) as { elements?: Array<OSMNode | OSMWay> };
      if (!data.elements || data.elements.length < 50) throw new Error("Too few OSM elements returned");
      return { elements: data.elements };
    } catch (err) {
      console.warn(`  failed (${endpoint}):`, err instanceof Error ? err.message : err);
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("All Overpass endpoints failed");
}

async function maybeRefreshOpenF1Monaco() {
  const openF1Path = join(REPO_ROOT, "telemetry/geometry/imagery/_openf1/monaco_lap.json");
  try {
    const res = await fetch("https://api.openf1.org/v1/sessions?country_name=Monaco&session_name=Race");
    if (!res.ok) return;
    const sessions = (await res.json()) as Array<{ session_key: number; year: number; date_start: string }>;
    const latest = sessions.filter((s) => s.year >= 2025).sort((a, b) => b.year - a.year)[0];
    if (!latest) return;
    if (existsSync(openF1Path)) {
      const existing = JSON.parse(await Bun.file(openF1Path).text()) as { year?: number; locations?: unknown[] };
      if ((existing.year ?? 0) >= latest.year && (existing.locations?.length ?? 0) >= 250) {
        console.log(`OpenF1 Monaco lap already up-to-date (year=${existing.year}, ${existing.locations?.length} pts).`);
        return;
      }
    }
    console.log(`Fetching OpenF1 Monaco ${latest.year} session ${latest.session_key}...`);
    const lapsRes = await fetch(`https://api.openf1.org/v1/laps?session_key=${latest.session_key}&lap_number=15`);
    if (!lapsRes.ok) return;
    const laps = (await lapsRes.json()) as Array<{ driver_number: number; date_start: string; lap_duration: number }>;
    const goodLap = laps.find((l) => l.date_start && l.lap_duration && l.lap_duration > 68 && l.lap_duration < 88);
    if (!goodLap) return;
    const t0 = new Date(goodLap.date_start).getTime() - 1000;
    const t1 = t0 + (goodLap.lap_duration + 3) * 1000;
    const locRes = await fetch(
      `https://api.openf1.org/v1/location?session_key=${latest.session_key}&driver_number=${goodLap.driver_number}&date>=${new Date(t0).toISOString()}&date<=${new Date(t1).toISOString()}`
    );
    if (!locRes.ok) return;
    const locations = (await locRes.json()) as Array<{ x: number; y: number; z: number }>;
    if (locations.length >= 250) {
      await writeFile(
        openF1Path,
        JSON.stringify({
          circuit: "monaco",
          year: latest.year,
          session_key: latest.session_key,
          circuit_short_name: "Monte Carlo",
          driver_number: goodLap.driver_number,
          lap_number: 15,
          lap_duration: goodLap.lap_duration,
          locations,
        })
      );
      console.log(`Updated OpenF1 Monaco ${latest.year} lap cache (${locations.length} pts).`);
    }
  } catch (err) {
    console.warn("OpenF1 refresh skipped (using existing cache):", err instanceof Error ? err.message : err);
  }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const osm = await fetchOverpass();

  const nodeMap = new Map<number, [number, number]>();
  for (const el of osm.elements) {
    if (el.type === "node") nodeMap.set(el.id, [el.lon, el.lat]);
  }

  const buildings: Array<{
    id: number;
    name?: string;
    kind: string;
    heightMeters: number;
    minHeightMeters: number;
    ring: Array<[number, number]>;
  }> = [];
  const tunnels: Array<{ id: number; name?: string; coords: Array<[number, number]> }> = [];
  const pools: Array<{ id: number; name?: string; ring: Array<[number, number]> }> = [];
  const piers: Array<{ id: number; name?: string; coords: Array<[number, number]> }> = [];
  const coastlines: Array<{ id: number; coords: Array<[number, number]> }> = [];

  for (const el of osm.elements) {
    if (el.type !== "way" || !el.nodes || el.nodes.length < 2) continue;
    const coords: Array<[number, number]> = [];
    for (const nid of el.nodes) {
      const pt = nodeMap.get(nid);
      if (pt) coords.push(pt);
    }
    if (coords.length < 2) continue;
    const tags = el.tags ?? {};

    if (tags["building"] && coords.length >= 4) {
      const minH = parseFloat((tags["min_height"] ?? "0").replace(",", ".")) || 0;
      buildings.push({
        id: el.id,
        name: tags["name"],
        kind: tags["building"],
        heightMeters: parseHeightMeters(tags),
        minHeightMeters: Math.max(0, minH),
        ring: coords,
      });
    } else if (tags["tunnel"] === "yes" && tags["highway"]) {
      tunnels.push({ id: el.id, name: tags["name"], coords });
    } else if (tags["leisure"] === "swimming_pool" && coords.length >= 4) {
      pools.push({ id: el.id, name: tags["name"], ring: coords });
    } else if (tags["man_made"] === "pier") {
      piers.push({ id: el.id, name: tags["name"], coords });
    } else if (tags["natural"] === "coastline") {
      coastlines.push({ id: el.id, coords });
    }
  }

  const payload = {
    circuit: "monaco",
    source: "OpenStreetMap Overpass API",
    downloadedAt: new Date().toISOString(),
    bbox: BBOX,
    counts: {
      buildings: buildings.length,
      tunnels: tunnels.length,
      pools: pools.length,
      piers: piers.length,
      coastlines: coastlines.length,
    },
    buildings,
    tunnels,
    pools,
    piers,
    coastlines,
  };

  await writeFile(OUT_PATH, JSON.stringify(payload));
  console.log(`Saved offline Monaco OSM context to ${OUT_PATH}:`);
  console.log(" ", payload.counts);

  await maybeRefreshOpenF1Monaco();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
