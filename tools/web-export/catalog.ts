/** Generate the viewer's small, synchronous catalog and per-circuit survey downloads.
 * Run from any directory with Bun. All inputs are tracked and read-only.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { archiveDirectory, archiveSurveys } from "./venues/discover";
import type { Circuit, Driver, RoadPoint, Track } from "../../packages/replay-core/types";

const root = resolve(import.meta.dir, "../..");
const models = join(root, "apple/Stint/Models");
const resources = join(root, "apple/Stint/Resources");
const surveys = join(root, "unreal/StintUE5/Content");
const output = join(root, "workers/public/data/tracks");
const catalogFile = join(root, "packages/replay-core/catalog.generated.json");

type XYZ = [number, number, number];
type LonLat = [number, number];
type Side = "left" | "right";
type Kerb = { from: number; to: number; side: Side };
type Span = { s0: number; s1: number; lowerS?: number | null };
interface Survey {
  overpasses?: Track["overpasses"];
  circuitID: string;
  origin: { latitude: number; longitude: number; lonMetersPerDeg: number; latMetersPerDeg: number };
  stationCount: number;
  lapLengthMeters: number;
  startLine: {
    gridS: number; timingS: number; gantryS: number; shiftM: number;
    gridSlots: { number: number; s: number; lateralM: number }[];
  };
  pit: { widthM: number; entryStation: number; exitStation: number };
  venueBoundsMeters?: { max: XYZ };
  boundsMeters: { max: XYZ };
  tunnelSpans: Span[];
  deckSpans: Span[];
  cameras: {
    id: string;
    trackDistanceStart: number;
    trackDistanceEnd: number;
    gltfPositionMeters: XYZ;
    fovDegrees: number;
  }[];
}
interface Surface {
  metadata: { circuit: string; totalLengthM: number; stations: number };
  features: {
    properties: { kind: string; side: Side };
    geometry: { type: string; coordinates: LonLat[] };
  }[];
}

function requireData(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const json = <T>(name: string): T => JSON.parse(readFileSync(name, "utf8"));
const swift = (name: string) => readFileSync(join(models, name + ".swift"), "utf8");
const sha = (data: Buffer) => createHash("sha256")
  .update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
const mm = (meters: number) => Math.round(meters * 1_000) / 1_000;

// Consume the existing declarative Swift tables without requiring Xcode or linking
// against the app. Guard against an unrecognized row rather than exporting a partial season.
function rows(source: string, name: string) {
  const matches = source.matchAll(new RegExp("^\\s*" + name + "\\((.*)\\),?\\s*$", "gm"));
  return Array.from(matches, ([, args]) =>
    Object.fromEntries(Array.from(
      args.matchAll(/(\w+):\s*("(?:[^"\\]|\\.)*"|-?[\d.]+|true|false)/g),
      ([, key, value]) => [key, JSON.parse(value)],
    )),
  );
}

function date(month: number, day: number) {
  return `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function startHours() {
  const source = swift("RaceLighting").split("var raceStartHour:")[1].split("var lightingStartDate:")[0];
  const defaultHour = source.match(/default:\s*(\d+)/)?.[1];
  requireData(defaultHour, "Missing default start time in RaceLighting.swift");
  const overrides = new Map<string, number | null>();
  for (const [, names, value] of source.matchAll(/case\s+([^:]+):\s*(\d+|nil)/g)) {
    for (const [, id] of names.matchAll(/"(\w+)"/g)) overrides.set(id, value === "nil" ? null : Number(value));
  }
  return (id: string) => overrides.has(id) ? overrides.get(id)! : Number(defaultHour);
}

// Match CircuitSpline.swift's ellipsoidal scales. Local axes are east, up, south.
function projection([lon, lat]: LonLat): Track["origin"] {
  const rad = Math.PI / 180;
  const e2 = 0.0066943799901413165;
  const d = 1 - e2 * Math.sin(lat * rad) ** 2;
  return {
    lat, lon,
    latMetersPerDeg: 6_378_137 * (1 - e2) / d ** 1.5 * rad,
    lonMetersPerDeg: 6_378_137 * Math.cos(lat * rad) / Math.sqrt(d) * rad,
  };
}

// Native distances are plan-view arc length rescaled to the manifest's lap length.
// Grid, timing and gantry positions are measured on the *unscaled* road arc.
function assignDistances(points: RoadPoint[], length: number) {
  let arc = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    a.s = arc;
    arc += Math.hypot(b.x - a.x, b.z - a.z);
  }
  requireData(length > 0 && Math.abs(length - arc) < length * 0.02, "Inconsistent lap length");
  const scale = length / arc;
  for (const p of points) {
    p.s = mm(p.s * scale);
    p.x = mm(p.x);
    p.y = mm(p.y);
    p.z = mm(p.z);
  }
  return (s: number) => mm(s * scale) % length;
}

// Render the actual track on calendar cards without downloading its full survey.
// Simplify in SVG pixels so tight corners survive at any circuit length.
function outline(points: RoadPoint[]) {
  const xs = points.map(p => p.x), zs = points.map(p => p.z);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
  const scale = Math.min(230 / (x1 - x0), 130 / (z1 - z0));
  const coords = points.map(({ x, z }) => [120 + (x - (x0 + x1) / 2) * scale, 70 + (z - (z0 + z1) / 2) * scale]);
  coords.push(coords[0]);
  const path: string[] = [];
  function simplify(start: number, end: number) {
    const [x, y] = coords[start], dx = coords[end][0] - x, dy = coords[end][1] - y;
    let max = 0.12 ** 2, farthest = -1;
    for (let i = start + 1; i < end; i++) {
      const a = coords[i][0] - x, b = coords[i][1] - y;
      const t = Math.max(0, Math.min(1, (a * dx + b * dy) / (dx * dx + dy * dy || 1)));
      const d = (a - t * dx) ** 2 + (b - t * dy) ** 2;
      if (d > max) { max = d; farthest = i; }
    }
    if (farthest === -1) path.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    else {
      simplify(start, farthest);
      simplify(farthest, end);
    }
  }
  simplify(0, points.length);
  return `M${path.join(" ")}Z`;
}

// The two data sources represent kerbs differently. Project both onto our station
// grid and emit a few contiguous runs for the map. Include Y at overlapping roads.
function kerbRuns(points: RoadPoint[], length: number, geometry: Buffer | Surface, origin: Track["origin"]) {
  const cells = new Map<number, number[]>();
  const key = (x: number, z: number) => Math.floor(x / 20) * 65536 + Math.floor(z / 20);
  points.forEach((p, i) => {
    const k = key(p.x, p.z);
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k)!.push(i);
  });
  const flags = { left: new Uint8Array(points.length), right: new Uint8Array(points.length) };
  function mark(x: number, y: number, z: number, side?: Side) {
    let nearest = -1, d = 20 ** 2;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const indices = cells.get(key(x, z) + a * 65536 + b);
      if (!indices) continue;
      for (const i of indices) {
        const p = points[i];
        const distance = (x - p.x) ** 2 + (y - p.y) ** 2 + (z - p.z) ** 2;
        if (distance < d) { nearest = i; d = distance; }
      }
    }
    if (nearest < 0) return;
    const p = points[nearest], q = points[(nearest + 1) % points.length];
    const right = (q.x - p.x) * (z - p.z) - (q.z - p.z) * (x - p.x) >= 0;
    flags[side ?? (right ? "right" : "left")][nearest] = 1;
  }
  if (!("features" in geometry)) {
    // contact_surface.py writes a 16-byte STRD header, then three XYZ vertices
    // and one uint32 layer tag per triangle. Only layer 3 contains kerbs.
    requireData(geometry.toString("ascii", 0, 4) === "STRD" && geometry.readUInt32LE(4) === 1 &&
      geometry.length === 16 + geometry.readUInt32LE(8) * 40, "Invalid contact mesh");
    for (let i = 16; i < geometry.length; i += 40) {
      if (geometry.readUInt32LE(i + 36) !== 3) continue;
      const center = (o: number) => (geometry.readFloatLE(o) + geometry.readFloatLE(o + 12) + geometry.readFloatLE(o + 24)) / 3;
      mark(center(i), center(i + 4), center(i + 8));
    }
  } else {
    for (const feature of geometry.features) {
      if (feature.properties.kind !== "kerb") continue;
      for (const [lon, lat] of feature.geometry.coordinates) {
        mark((lon - origin.lon) * origin.lonMetersPerDeg, 0, (origin.lat - lat) * origin.latMetersPerDeg, feature.properties.side);
      }
    }
  }
  const runs: Kerb[] = [];
  for (const side of ["left", "right"] as const) {
    let start = -1;
    for (let i = 0; i <= points.length; i++) {
      if (flags[side][i]) {
        if (start < 0) start = i;
      } else if (start >= 0) {
        runs.push({ from: points[start].s, to: points[i]?.s ?? length, side });
        start = -1;
      }
    }
  }
  return runs;
}

function venueTrack(id: string, archive?: string): Track {
  const directory = archive ?? join(surveys, id === "spafrancorchamps" ? "SpaSurvey" : "FilmRoads");
  const stem = join(directory, id[0].toUpperCase() + id.slice(1));
  const manifest = json<Survey>(join(directory, id + "-track-manifest.json"));
  const { stationCount, lapLengthMeters: length, startLine } = manifest;
  requireData(manifest.circuitID === id && Number.isFinite(startLine.shiftM), id + " requires a rolled survey");
  const road = readFileSync(stem + "Road.bin");
  const bank = readFileSync(stem + "Bank.bin");
  const line = readFileSync(stem + "Line.bin");
  const lane = readFileSync(stem + "Pit.bin");
  requireData(road.length === stationCount * 20 && bank.length === stationCount * 12 &&
    line.length === stationCount * 20 && lane.length > 32 && lane.length % 16 === 0, id + " has invalid station counts");
  const meta = archive && !existsSync(stem + "Line.json")
    ? { roadSHA256: sha(road), bankSHA256: sha(bank), lineSHA256: sha(line) }
    : json<{ roadSHA256: string; bankSHA256: string; lineSHA256: string }>(stem + "Line.json");
  requireData(sha(road) === meta.roadSHA256 && sha(bank) === meta.bankSHA256 && sha(line) === meta.lineSHA256,
    id + " road and racing line revisions differ");

  const { latitude: lat, longitude: lon, latMetersPerDeg, lonMetersPerDeg } = manifest.origin;
  const origin = { lat, lon, latMetersPerDeg, lonMetersPerDeg };
  const points: RoadPoint[] = [];
  for (let i = 0; i < stationCount; i++) {
    const offset = i * 20;
    const lx = road.readFloatLE(offset), lz = road.readFloatLE(offset + 4);
    const rx = road.readFloatLE(offset + 8), rz = road.readFloatLE(offset + 12);
    points.push({
      s: 0, x: (lx + rx) / 2, y: road.readFloatLE(offset + 16), z: (lz + rz) / 2,
      halfWidth: mm(Math.hypot(rx - lx, rz - lz) / 2),
      bank: Math.round(bank.readFloatLE(i * 12 + 8) * 1e6) / 1e6,
      leftY: mm(bank.readFloatLE(i * 12)), rightY: mm(bank.readFloatLE(i * 12 + 4)),
      line: mm(line.readFloatLE(offset)), speed: mm(line.readFloatLE(offset + 12)),
    });
  }
  const toLap = assignDistances(points, length);
  const pit: XYZ[] = [];
  for (let i = 0; i < lane.length; i += 16) {
    pit.push([mm(lane.readFloatLE(i)), mm(lane.readFloatLE(i + 4)), mm(lane.readFloatLE(i + 8))]);
  }
  const cameras = manifest.cameras.filter(c => c.id !== "cam-heli").map(c => ({
    from: c.trackDistanceStart, to: c.trackDistanceEnd, position: c.gltfPositionMeters, fov: c.fovDegrees,
  }));
  const span = (s: Span) => ({ from: toLap(s.s0), to: toLap(s.s1),
    ...(s.lowerS != null ? { lower: toLap(s.lowerS) } : {}) });
  return {
    id, origin, length, points, pit, pitWidth: manifest.pit.widthM, cameras,
    pitEntryS: points[manifest.pit.entryStation].s, pitExitS: points[manifest.pit.exitStation].s,
    gridS: toLap(startLine.gridS), timingS: toLap(startLine.timingS), gantryS: toLap(startLine.gantryS),
    gridSlots: startLine.gridSlots.sort((a, b) => a.number - b.number)
      .map(({ s, lateralM }) => ({ s: toLap(s), lateralM })),
    overpasses: manifest.overpasses,
    tunnels: manifest.tunnelSpans.map(span), decks: manifest.deckSpans.map(span),
    ceiling: Math.max(manifest.venueBoundsMeters?.max[1] ?? -Infinity, manifest.boundsMeters.max[1]) + 12,
    roadSHA256: meta.roadSHA256, lineSHA256: meta.lineSHA256,
    kerbs: kerbRuns(points, length, readFileSync(stem + "Contact.bin"), origin),
  };
}

function historicTrack(id: string, start: LonLat): Track {
  const surface = json<Surface>(join(resources, id + ".surface.geojson"));
  const { stations, totalLengthM: length } = surface.metadata;
  // The audited GeoJSON edges are paired at the original 2 m station spacing.
  // Taking the midpoint preserves changing widths and the actual kerb footprint.
  const edge = (side: Side) => surface.features.find(f =>
    f.properties.kind === "road_edge" && f.properties.side === side)?.geometry.coordinates;
  const left = edge("left"), right = edge("right");
  requireData(surface.metadata.circuit === id && left?.length === stations + 1 && right?.length === stations + 1,
    id + " requires two closed road edges");
  const origin = projection(start);
  const { lon, lat, lonMetersPerDeg, latMetersPerDeg } = origin;
  const points: RoadPoint[] = [];
  for (let i = 0; i < stations; i++) {
    const [a, b] = left[i], [c, d] = right[i];
    points.push({
      s: 0, x: ((a + c) / 2 - lon) * lonMetersPerDeg, y: 0, z: (lat - (b + d) / 2) * latMetersPerDeg,
      halfWidth: mm(Math.hypot((c - a) * lonMetersPerDeg, (d - b) * latMetersPerDeg) / 2),
      bank: 0, line: 0, speed: 0,
    });
  }
  assignDistances(points, length);
  return {
    id, origin, length, points, pit: (surface.features.find(f => f.properties.kind === "pit_lane" &&
      f.geometry.type === "LineString")?.geometry.coordinates ?? []).map(([x,y]) =>
      [mm((x-lon)*lonMetersPerDeg), 0, mm((lat-y)*latMetersPerDeg)] as XYZ), pitWidth: 0, cameras: [], gridS: 0, timingS: 0, gantryS: 0,
    kerbs: kerbRuns(points, length, surface, origin),
  };
}

// Non-calendar venues have no scheduled weekend in the 2026 snapshot.
const demoZones: Record<string, string> = {
  buenosaires: "America/Argentina/Buenos_Aires", estoril: "Europe/Lisbon", hockenheim: "Europe/Berlin",
  imola: "Europe/Rome", indianapolis: "America/Indiana/Indianapolis", istanbul: "Europe/Istanbul",
  jacarepagua: "America/Sao_Paulo", jeddah: "Asia/Riyadh", kyalami: "Africa/Johannesburg",
  lecastellet: "Europe/Paris", magnycours: "Europe/Paris", mugello: "Europe/Rome",
  nurburgring: "Europe/Berlin", portimao: "Europe/Lisbon", sakhir: "Asia/Bahrain",
  sochi: "Europe/Moscow", watkinsglen: "America/New_York",
};

// Reference dates from https://www.formula1.com/en/results/{year}/races.
// The local hour is the archive lighting preset, independent of the viewer's clock.
const archiveLight: Record<string, [string, number]> = {
  buenosaires: ["1998-04-12", 14], estoril: ["1996-09-22", 15], hockenheim: ["2019-07-28", 15],
  imola: ["2025-05-18", 15], indianapolis: ["2007-06-17", 14], istanbul: ["2021-10-10", 15],
  jacarepagua: ["1989-03-26", 14], jeddah: ["2025-04-20", 20], kyalami: ["1993-03-14", 15],
  lecastellet: ["2022-07-24", 15], magnycours: ["2008-06-22", 15], mugello: ["2020-09-13", 15],
  nurburgring: ["2020-10-11", 15], portimao: ["2021-05-02", 15], sakhir: ["2025-04-13", 18],
  sochi: ["2021-09-26", 15], watkinsglen: ["1980-10-05", 14],
};

// Stable English country names irrespective of the build machine's ICU version.
const countries: Record<string, string> = {
  AE: "United Arab Emirates", AR: "Argentina", AT: "Austria", AU: "Australia", AZ: "Azerbaijan",
  BE: "Belgium", BH: "Bahrain", BR: "Brazil", CA: "Canada", CN: "China", DE: "Germany",
  ES: "Spain", FR: "France", GB: "United Kingdom", HU: "Hungary", IT: "Italy", JP: "Japan",
  MC: "Monaco", MX: "Mexico", MY: "Malaysia", NL: "Netherlands", PT: "Portugal", QA: "Qatar",
  RU: "Russia", SA: "Saudi Arabia", SG: "Singapore", TR: "Türkiye", US: "United States", ZA: "South Africa",
};

export function buildCatalog(archiveRoot = archiveDirectory) {
  const promoted = new Set(archiveSurveys(archiveRoot));
  const season = swift("Season2026");
  const races = new Map(rows(season, "SeasonRace").map(race => [race.circuitID, race]));
  const cities = new Map(Array.from(season.matchAll(/case "(\w+)": "([^"]+)"/g), ([, key, value]) => [key, value]));
  const demos = rows(swift("DemoCircuit"), "DemoCircuit");
  const grid = rows(swift("Grid2026"), "Driver") as Driver[];
  requireData(new Set(grid.map(driver => driver.id)).size === 22 && grid.length === 22, "Expected 22 unique drivers");
  requireData(new Set(demos.map(c => c.rawValue)).size === 40 && demos.length === 40 && races.size === 23,
    "Expected 40 circuits including all 23 rounds");
  const startHour = startHours();
  const circuits: Circuit[] = [];
  const tracks: Track[] = [];
  const outlines: Record<string, string> = {};
  const trackHashes: Record<string, string> = {};
  for (const demo of demos) {
    const { rawValue: id, title, subtitle, lapTime } = demo;
    const race = races.get(id);
    requireData(demo.is2026 === Boolean(race), "Mismatched season membership for " + id);
    const ref = json<{ features: { properties: { id: string }; geometry: { coordinates: LonLat[] } }[] }>(
      join(resources, id + ".geojson")).features[0];
    const code = ref.properties.id.split("-")[0].toUpperCase();
    const country = countries[code];
    const [lon, lat] = ref.geometry.coordinates[0];
    const track = race ? venueTrack(id) :
      promoted.has(id) ? venueTrack(id, archiveRoot) : historicTrack(id, [lon, lat]);
    track.geographicOutline = ref.geometry.coordinates;
    const timeZone = race?.timeZoneID ?? demoZones[id];
    requireData(country && timeZone && track.points.length >= 3 && track.points.every((p, i) =>
      Object.values(p).every(Number.isFinite) && Math.abs(p.line) < p.halfWidth && p.s < track.length &&
        (i === 0 ? p.s === 0 : p.s > track.points[i - 1].s)), "Invalid circuit data for " + id);
    tracks.push(track);
    outlines[id] = outline(track.points);
    trackHashes[id] = sha(Buffer.from(JSON.stringify(track)));
    circuits.push({
      id, title, subtitle, city: cities.get(id) ?? title, name: race?.name ?? country, country, code, timeZone,
      startDate: race ? date(race.startMonth, race.startDay) : "",
      endDate: race ? date(race.endMonth, race.endDay) : "",
      ...(!race && { referenceDate: archiveLight[id][0] }),
      startHour: race ? startHour(id) : archiveLight[id][1], round: race?.round ?? 0, lat: race?.latitude ?? lat,
      lon: race?.longitude ?? lon, lapTime, length: track.length, venue: Boolean(track.roadSHA256), is2026: !!race,
    });
  }
  return { catalog: { circuits, grid, outlines, trackHashes }, tracks };
}

function publish(path: string, content: string) {
  const current = readFileSyncIfPresent(path);
  if (current === content) return;
  if (process.argv.includes("--check")) throw new Error("Outdated generated file " + path);
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + process.pid + ".tmp";
  writeFileSync(temp, content);
  renameSync(temp, path);
}

function readFileSyncIfPresent(path: string) {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

if (import.meta.main) {
  const { catalog, tracks } = buildCatalog();
  for (const track of tracks) publish(join(output, track.id + ".json"), JSON.stringify(track));
  publish(catalogFile, JSON.stringify(catalog, null, 2) + "\n");
  console.log(`Catalog · ${tracks.length} circuits · ${tracks.filter(t => t.roadSHA256).length} surveys · ${catalog.grid.length} drivers`);
}
