import { createHash } from "node:crypto";
import { encodeGLB, MeshBuilder, type PBRMaterialSpec } from "./gltf-writer";
import {
  buildMonacoCityscape,
  buildMonacoHarborAndLandmarks,
  buildMonacoSeaClassifier,
  buildMonacoTerrainMesh,
  buildMonacoTunnelMeshes,
  createMonacoTerrainSampler,
  detectMonacoTunnelStations,
  type OSMCircuitContext,
} from "./monaco-scene";

export interface WGS84Origin {
  latitude: number;
  longitude: number;
  altitudeMeters: number;
  latMetersPerDeg: number;
  lonMetersPerDeg: number;
}

export interface TrackStation {
  index: number;
  distance: number; // meters along lap
  centerX: number; // glTF +X = East (m)
  centerZ: number; // glTF +Z = South (m)
  elevation: number; // glTF +Y = Up (m)
  leftX: number;
  leftZ: number;
  rightX: number;
  rightZ: number;
  fwdX: number;
  fwdZ: number;
  rightDirX: number;
  rightDirZ: number;
  width: number;
  curvature: number; // signed rad/m (+ = right turn)
}

export interface BroadcastCameraAnchor {
  id: string;
  name: string;
  trackDistanceStart: number;
  trackDistanceEnd: number;
  gltfPositionMeters: [number, number, number];
  gltfTargetMeters: [number, number, number];
  ue5PositionCm: [number, number, number];
  ue5TargetCm: [number, number, number];
  fovDegrees: number;
}

export interface BakedTrackManifest {
  version: 1;
  circuitID: string;
  offline: true;
  targetEngine: "Unreal Engine 5.5+ (Apple Silicon Metal)";
  coordinateSystem: {
    glb: "Right-handed Y-up meters (+X East, +Y Up, +Z South)";
    ue5Import: "Left-handed Z-up centimeters (+X East, +Y South, +Z Up; Interchange auto-scales x100)";
  };
  origin: WGS84Origin;
  lapLengthMeters: number;
  stationCount: number;
  elevationSource: string;
  elevationRangeMeters: { min: number; max: number; span: number };
  kerbCount: number;
  glbSHA256: string;
  glbBytes: number;
  boundsMeters: { min: [number, number, number]; max: [number, number, number] };
  boundsUE5Cm: { min: [number, number, number]; max: [number, number, number] };
  layers: Array<{ name: string; material: string; vertices: number; triangles: number }>;
  broadcastCameras: BroadcastCameraAnchor[];
}

export interface BakeTrackInput {
  circuitID: string;
  surfaceGeoJSON: Record<string, unknown>;
  centerlineGeoJSON?: Record<string, unknown>;
  openF1Lap?: { locations?: Array<{ x?: number; y?: number; z?: number }> };
  osmContext?: OSMCircuitContext;
  stationSpacingMeters?: number;
}

export interface BakeTrackResult {
  glb: Uint8Array;
  manifest: BakedTrackManifest;
  stations: TrackStation[];
  meshes: MeshBuilder[];
}

const WGS84_A = 6_378_137.0;
const WGS84_E2 = 0.0066943799901413165;
const DEG_TO_RAD = Math.PI / 180;

export function makeOrigin(latitude: number, longitude: number, altitudeMeters = 0): WGS84Origin {
  const rad = latitude * DEG_TO_RAD;
  const sinLat = Math.sin(rad);
  const denom = 1 - WGS84_E2 * sinLat * sinLat;
  const sqrtD = Math.sqrt(denom);
  const latMetersPerDeg = ((WGS84_A * (1 - WGS84_E2)) / (denom * sqrtD)) * DEG_TO_RAD;
  const lonMetersPerDeg = (WGS84_A / sqrtD) * Math.cos(rad) * DEG_TO_RAD;
  return { latitude, longitude, altitudeMeters, latMetersPerDeg, lonMetersPerDeg };
}

/** Projects WGS-84 (lon, lat) into glTF right-handed Y-up ground coordinates (+X East, +Z South). */
export function projectToGLTF(lon: number, lat: number, origin: WGS84Origin): [number, number] {
  const x = (lon - origin.longitude) * origin.lonMetersPerDeg;
  const z = -(lat - origin.latitude) * origin.latMetersPerDeg;
  return [x, z];
}

function parseHexRGB(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return fallback;
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

function dist2(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(bx - ax, bz - az);
}

/** Adds two triangles forming a quad (a,b,c,d) where EACH triangle is guaranteed to wind +Y Up. */
function addUpQuadIndices(mesh: MeshBuilder, a: number, b: number, c: number, d: number): void {
  const pushUpTri = (i0: number, i1: number, i2: number) => {
    const ax = mesh.positions[i0 * 3],
      az = mesh.positions[i0 * 3 + 2];
    const bx = mesh.positions[i1 * 3],
      bz = mesh.positions[i1 * 3 + 2];
    const cx = mesh.positions[i2 * 3],
      cz = mesh.positions[i2 * 3 + 2];
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    if (ny >= 0) mesh.addTriangle(i0, i1, i2);
    else mesh.addTriangle(i0, i2, i1);
  };
  pushUpTri(a, b, c);
  pushUpTri(a, c, d);
}

/** Emits a flat-shaded quad whose both triangles are individually guaranteed to wind +Y Up. */
export function addUpFlatQuad(
  mesh: MeshBuilder,
  a: [number, number, number],
  b: [number, number, number],
  c: [number, number, number],
  d: [number, number, number],
  uvA: [number, number],
  uvB: [number, number],
  uvC: [number, number],
  uvD: [number, number],
  color?: [number, number, number, number]
): void {
  const emitUpTri = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    t0: [number, number],
    t1: [number, number],
    t2: [number, number]
  ) => {
    const ny = (p1[2] - p0[2]) * (p2[0] - p0[0]) - (p1[0] - p0[0]) * (p2[2] - p0[2]);
    const q1 = ny >= 0 ? p1 : p2;
    const q2 = ny >= 0 ? p2 : p1;
    const u1 = ny >= 0 ? t1 : t2;
    const u2 = ny >= 0 ? t2 : t1;
    const ux = q1[0] - p0[0],
      uy = q1[1] - p0[1],
      uz = q1[2] - p0[2];
    const vx = q2[0] - p0[0],
      vy = q2[1] - p0[1],
      vz = q2[2] - p0[2];
    const nx = uy * vz - uz * vy;
    const ny3 = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const i0 = mesh.addVertex(p0[0], p0[1], p0[2], nx, ny3, nz, t0[0], t0[1], color);
    const i1 = mesh.addVertex(q1[0], q1[1], q1[2], nx, ny3, nz, u1[0], u1[1], color);
    const i2 = mesh.addVertex(q2[0], q2[1], q2[2], nx, ny3, nz, u2[0], u2[1], color);
    mesh.addTriangle(i0, i1, i2);
  };
  emitUpTri(a, b, c, uvA, uvB, uvC);
  emitUpTri(a, c, d, uvA, uvC, uvD);
}

/** Explicit FIA Start/Finish anchor + forward direction (in glTF X=East, Z=South) when centerline[0] is not S/F. */
const CIRCUIT_START_OVERRIDES: Record<string, { lat: number; lon: number; headingGLTF: [number, number] }> = {
  // Boulevard Albert 1er Start/Finish line heading North (-Z) toward Sainte Dévote
  monaco: { lat: 43.73488, lon: 7.42130, headingGLTF: [-0.08, -1.0] },
};

/**
 * Extracts uniformly spaced left/right cross-section stations from a 2-ring surface polygon.
 * Guarantees consistent left/right orientation relative to forward travel (+Y up cross product).
 */
function buildStations(
  circuitID: string,
  surfaceGeoJSON: Record<string, unknown>,
  centerlineGeoJSON: Record<string, unknown> | undefined,
  spacingMeters: number
): { origin: WGS84Origin; stations: TrackStation[]; lapLength: number } {
  const features = (surfaceGeoJSON.features as Array<Record<string, unknown>>) ?? [];
  const roadFeature = features.find((f) => (f.properties as Record<string, unknown>)?.kind === "road_surface");
  if (!roadFeature) throw new Error("Surface GeoJSON is missing a road_surface feature");
  const geom = roadFeature.geometry as { type: string; coordinates: number[][][] };
  if (geom.type !== "Polygon" || geom.coordinates.length < 2) {
    throw new Error("Expected a 2-ring road_surface Polygon (outer + inner rings)");
  }

  // Strip closing duplicate vertex from both rings
  const stripClosed = (ring: number[][]): number[][] => {
    if (ring.length > 2) {
      const f = ring[0],
        l = ring[ring.length - 1];
      if (Math.abs(f[0] - l[0]) < 1e-11 && Math.abs(f[1] - l[1]) < 1e-11) return ring.slice(0, -1);
    }
    return ring;
  };

  const ringA = stripClosed(geom.coordinates[0]);
  let ringB = stripClosed(geom.coordinates[1]);

  // Anchor origin at FIA Start/Finish override if defined, else centerline[0] or ringA[0].
  const startOverride = CIRCUIT_START_OVERRIDES[circuitID];
  const centerCoords = (centerlineGeoJSON?.features as Array<{ geometry?: { coordinates?: number[][] } }>)?.[0]?.geometry?.coordinates;
  const initLon = startOverride?.lon ?? centerCoords?.[0]?.[0] ?? ringA[0][0];
  const initLat = startOverride?.lat ?? centerCoords?.[0]?.[1] ?? ringA[0][1];
  const origin = makeOrigin(initLat, initLon, 0);

  const projA = ringA.map((p) => projectToGLTF(p[0], p[1], origin));
  let projB = ringB.map((p) => projectToGLTF(p[0], p[1], origin));

  // Determine whether ringB matches ringA forward or reversed (and align best starting offset).
  if (projA.length === projB.length) {
    const n = projA.length;
    const sampleIndices = [0, Math.floor(n * 0.1), Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75)];
    const sameDist = sampleIndices.reduce((acc, i) => acc + dist2(projA[i][0], projA[i][1], projB[i][0], projB[i][1]), 0);
    const revDist = sampleIndices.reduce((acc, i) => acc + dist2(projA[i][0], projA[i][1], projB[n - 1 - i][0], projB[n - 1 - i][1]), 0);
    if (revDist < sameDist) projB = projB.slice().reverse();
  } else {
    // General fallback: pair each vertex in ringA to nearest point on ringB
    projB = projA.map(([ax, az]) => {
      let best = projB[0];
      let bestD = Infinity;
      for (const b of projB) {
        const d = (b[0] - ax) * (b[0] - ax) + (b[1] - az) * (b[1] - az);
        if (d < bestD) {
          bestD = d;
          best = b;
        }
      }
      return best;
    });
  }

  // Rotate station index 0 so it starts closest to Start/Finish (0, 0).
  const rawN = projA.length;
  let startIdx = 0;
  let bestOriginD = Infinity;
  for (let i = 0; i < rawN; i++) {
    const mx = 0.5 * (projA[i][0] + projB[i][0]);
    const mz = 0.5 * (projA[i][1] + projB[i][1]);
    const d = mx * mx + mz * mz;
    if (d < bestOriginD) {
      bestOriginD = d;
      startIdx = i;
    }
  }
  const rotA = [...projA.slice(startIdx), ...projA.slice(0, startIdx)];
  const rotB = [...projB.slice(startIdx), ...projB.slice(0, startIdx)];

  // Ensure direction of travel matches override heading (or centerline[0] -> centerline[1]).
  if (startOverride) {
    const [refDx, refDz] = startOverride.headingGLTF;
    const k = Math.min(10, rawN - 1);
    const m0x = 0.5 * (rotA[0][0] + rotB[0][0]),
      m0z = 0.5 * (rotA[0][1] + rotB[0][1]);
    const m1x = 0.5 * (rotA[k][0] + rotB[k][0]),
      m1z = 0.5 * (rotA[k][1] + rotB[k][1]);
    if ((m1x - m0x) * refDx + (m1z - m0z) * refDz < 0) {
      rotA.reverse();
      rotB.reverse();
    }
  } else if (centerCoords && centerCoords.length >= 2) {
    const c0 = projectToGLTF(centerCoords[0][0], centerCoords[0][1], origin);
    const c1 = projectToGLTF(centerCoords[1][0], centerCoords[1][1], origin);
    const refDx = c1[0] - c0[0],
      refDz = c1[1] - c0[1];
    const k = Math.min(10, rawN - 1);
    const m0x = 0.5 * (rotA[0][0] + rotB[0][0]),
      m0z = 0.5 * (rotA[0][1] + rotB[0][1]);
    const m1x = 0.5 * (rotA[k][0] + rotB[k][0]),
      m1z = 0.5 * (rotA[k][1] + rotB[k][1]);
    if ((m1x - m0x) * refDx + (m1z - m0z) * refDz < 0) {
      rotA.reverse();
      rotB.reverse();
    }
  }

  // Build cumulative arc length along centerline midpoints.
  const midX = new Float64Array(rawN + 1);
  const midZ = new Float64Array(rawN + 1);
  const cumS = new Float64Array(rawN + 1);
  for (let i = 0; i < rawN; i++) {
    midX[i] = 0.5 * (rotA[i][0] + rotB[i][0]);
    midZ[i] = 0.5 * (rotA[i][1] + rotB[i][1]);
  }
  midX[rawN] = midX[0];
  midZ[rawN] = midZ[0];
  for (let i = 1; i <= rawN; i++) {
    cumS[i] = cumS[i - 1] + dist2(midX[i - 1], midZ[i - 1], midX[i], midZ[i]);
  }
  const lapLength = cumS[rawN];
  const targetCount = Math.max(120, Math.round(lapLength / spacingMeters));

  // Resample paired edges at uniform spacing along lap.
  const sampledA: Array<[number, number]> = [];
  const sampledB: Array<[number, number]> = [];
  const sampledS: number[] = [];
  let seg = 0;
  for (let i = 0; i < targetCount; i++) {
    const s = (i / targetCount) * lapLength;
    while (seg + 1 < rawN && cumS[seg + 1] < s) seg++;
    const segLen = Math.max(1e-6, cumS[seg + 1] - cumS[seg]);
    const t = Math.max(0, Math.min(1, (s - cumS[seg]) / segLen));
    const next = (seg + 1) % rawN;
    sampledA.push([rotA[seg][0] + (rotA[next][0] - rotA[seg][0]) * t, rotA[seg][1] + (rotA[next][1] - rotA[seg][1]) * t]);
    sampledB.push([rotB[seg][0] + (rotB[next][0] - rotB[seg][0]) * t, rotB[seg][1] + (rotB[next][1] - rotB[seg][1]) * t]);
    sampledS.push(s);
  }

  // Classify which of A/B is LEFT vs RIGHT relative to forward direction in glTF (+X East, +Y Up, +Z South).
  // In right-handed Y-up: rightVector = forward x up = (fx, 0, fz) x (0, 1, 0) = (-fz, 0, fx).
  let rightVotes = 0;
  for (let i = 0; i < targetCount; i++) {
    const prev = (i - 1 + targetCount) % targetCount;
    const next = (i + 1) % targetCount;
    const fx = 0.5 * (sampledA[next][0] + sampledB[next][0]) - 0.5 * (sampledA[prev][0] + sampledB[prev][0]);
    const fz = 0.5 * (sampledA[next][1] + sampledB[next][1]) - 0.5 * (sampledA[prev][1] + sampledB[prev][1]);
    const rx = -fz;
    const rz = fx;
    const abx = sampledB[i][0] - sampledA[i][0];
    const abz = sampledB[i][1] - sampledA[i][1];
    if (abx * rx + abz * rz > 0) rightVotes++;
  }
  const leftEdge = rightVotes >= targetCount / 2 ? sampledA : sampledB;
  const rightEdge = rightVotes >= targetCount / 2 ? sampledB : sampledA;

  const stations: TrackStation[] = [];
  for (let i = 0; i < targetCount; i++) {
    const prev = (i - 1 + targetCount) % targetCount;
    const next = (i + 1) % targetCount;
    const lx = leftEdge[i][0],
      lz = leftEdge[i][1];
    const rx = rightEdge[i][0],
      rz = rightEdge[i][1];
    const cx = 0.5 * (lx + rx),
      cz = 0.5 * (lz + rz);

    const pmx = 0.5 * (leftEdge[prev][0] + rightEdge[prev][0]);
    const pmz = 0.5 * (leftEdge[prev][1] + rightEdge[prev][1]);
    const nmx = 0.5 * (leftEdge[next][0] + rightEdge[next][0]);
    const nmz = 0.5 * (leftEdge[next][1] + rightEdge[next][1]);
    const flen = Math.max(1e-6, Math.hypot(nmx - pmx, nmz - pmz));
    const fwdX = (nmx - pmx) / flen;
    const fwdZ = (nmz - pmz) / flen;
    // Right unit vector in Y-up RH: (-fwdZ, 0, fwdX)
    const rightDirX = -fwdZ;
    const rightDirZ = fwdX;
    const width = Math.max(4, Math.hypot(rx - lx, rz - lz));

    stations.push({
      index: i,
      distance: sampledS[i],
      centerX: cx,
      centerZ: cz,
      elevation: 0,
      leftX: lx,
      leftZ: lz,
      rightX: rx,
      rightZ: rz,
      fwdX,
      fwdZ,
      rightDirX,
      rightDirZ,
      width,
      curvature: 0,
    });
  }

  // Compute signed curvature per station (positive = turning right).
  const ds = lapLength / targetCount;
  for (let i = 0; i < targetCount; i++) {
    const prev = stations[(i - 1 + targetCount) % targetCount];
    const next = stations[(i + 1) % targetCount];
    const dAngle = Math.atan2(prev.fwdZ * next.fwdX - prev.fwdX * next.fwdZ, prev.fwdX * next.fwdX + prev.fwdZ * next.fwdZ);
    stations[i].curvature = dAngle / (2 * ds);
  }

  return { origin, stations, lapLength };
}

/**
 * Aligns OpenF1 3D Cartesian lap (x, y, z) to our glTF track stations via 2D similarity fit
 * and projects smoothed elevation (meters) onto every station.
 */
function applyOpenF1Elevation(
  circuitID: string,
  stations: TrackStation[],
  lapLength: number,
  openF1Lap: { locations?: Array<{ x?: number; y?: number; z?: number }> } | undefined
): string {
  const locs = (openF1Lap?.locations ?? []).filter(
    (p): p is { x: number; y: number; z: number } =>
      typeof p.x === "number" &&
      typeof p.y === "number" &&
      typeof p.z === "number" &&
      Number.isFinite(p.x) &&
      Number.isFinite(p.y) &&
      Number.isFinite(p.z) &&
      (p.x !== 0 || p.y !== 0)
  );
  if (locs.length < 40) return "flat (0 m)";

  // Trim trailing overlap if the OpenF1 query window extends slightly past a single closed lap.
  let closedLocs = locs;
  const rawEndGap = Math.hypot(locs[locs.length - 1].x - locs[0].x, locs[locs.length - 1].y - locs[0].y);
  let bestCloseIdx = locs.length - 1;
  let bestCloseGap = rawEndGap;
  for (let i = Math.floor(locs.length * 0.65); i < locs.length; i++) {
    const gap = Math.hypot(locs[i].x - locs[0].x, locs[i].y - locs[0].y);
    if (gap < bestCloseGap) {
      bestCloseGap = gap;
      bestCloseIdx = i;
    }
  }
  if (bestCloseIdx < locs.length - 1 && bestCloseGap < rawEndGap * 0.6) {
    closedLocs = locs.slice(0, bestCloseIdx + 1);
  }

  // Resample OpenF1 2D lap & stations to M=256 points to fit 2D similarity transform (scale, rotation, translation).
  const M = 256;
  const resample2D = (pts: Array<[number, number]>): Array<[number, number]> => {
    const cum = [0];
    for (let i = 1; i <= pts.length; i++) {
      const a = pts[i - 1],
        b = pts[i % pts.length];
      cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    const total = cum[cum.length - 1];
    if (total < 1) return pts.slice(0, M);
    const out: Array<[number, number]> = [];
    let sIdx = 0;
    for (let i = 0; i < M; i++) {
      const d = (i / M) * total;
      while (sIdx + 1 < pts.length && cum[sIdx + 1] < d) sIdx++;
      const span = Math.max(1e-6, cum[sIdx + 1] - cum[sIdx]);
      const t = (d - cum[sIdx]) / span;
      const a = pts[sIdx],
        b = pts[(sIdx + 1) % pts.length];
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
    return out;
  };

  const srcPts = resample2D(closedLocs.map((l) => [l.x, l.y]));
  const dstPts = resample2D(stations.map((s) => [s.centerX, s.centerZ]));

  const mean = (arr: Array<[number, number]>): [number, number] => {
    let sx = 0,
      sy = 0;
    for (const p of arr) {
      sx += p[0];
      sy += p[1];
    }
    return [sx / arr.length, sy / arr.length];
  };
  const sm = mean(srcPts);
  const dm = mean(dstPts);
  const sc = srcPts.map((p): [number, number] => [p[0] - sm[0], p[1] - sm[1]]);
  const dc = dstPts.map((p): [number, number] => [p[0] - dm[0], p[1] - dm[1]]);
  let denom = 0;
  for (const p of sc) denom += p[0] * p[0] + p[1] * p[1];
  if (denom < 1e-6) return "flat (0 m)";

  let bestErr = Infinity;
  let bestFit = { a: 0, b: 0, reflectY: 1, scale: 0.1 };
  for (const reflectY of [1, -1]) {
    for (const flip of [1, -1]) {
      for (let shift = 0; shift < M; shift += 2) {
        let c1 = 0,
          c2 = 0;
        for (let i = 0; i < M; i++) {
          const j = (flip === 1 ? i + shift : M - 1 - i + shift) % M;
          const px = sc[i][0],
            py = sc[i][1] * reflectY;
          const q = dc[j];
          c1 += px * q[0] + py * q[1];
          c2 += px * q[1] - py * q[0];
        }
        const a = c1 / denom,
          b = c2 / denom;
        let err = 0;
        for (let i = 0; i < M; i++) {
          const j = (flip === 1 ? i + shift : M - 1 - i + shift) % M;
          const px = sc[i][0],
            py = sc[i][1] * reflectY;
          const rx = a * px - b * py - dc[j][0];
          const ry = b * px + a * py - dc[j][1];
          err += rx * rx + ry * ry;
        }
        if (err < bestErr) {
          bestErr = err;
          bestFit = { a, b, reflectY, scale: Math.hypot(a, b) };
        }
      }
    }
  }

  let a = bestFit.a;
  let b = bestFit.b;
  let tx = dm[0] - (a * sm[0] - b * sm[1] * bestFit.reflectY);
  let ty = dm[1] - (b * sm[0] + a * sm[1] * bestFit.reflectY);

  // Refine similarity transform with 4 nearest-station ICP iterations to eliminate apex-cutting phase drift.
  const n = stations.length;
  let rms = Math.sqrt(bestErr / M);
  for (let iter = 0; iter < 4; iter++) {
    let spx = 0,
      spy = 0,
      sqx = 0,
      sqy = 0;
    const pairs: Array<[number, number, number, number]> = [];
    for (const loc of closedLocs) {
      const px = loc.x;
      const py = loc.y * bestFit.reflectY;
      const gx = a * px - b * py + tx;
      const gz = b * px + a * py + ty;
      let bestI = 0,
        bestD = Infinity;
      for (let i = 0; i < n; i++) {
        const dx = stations[i].centerX - gx;
        const dz = stations[i].centerZ - gz;
        const d = dx * dx + dz * dz;
        if (d < bestD) {
          bestD = d;
          bestI = i;
        }
      }
      const qx = stations[bestI].centerX;
      const qz = stations[bestI].centerZ;
      pairs.push([px, py, qx, qz]);
      spx += px;
      spy += py;
      sqx += qx;
      sqy += qz;
    }
    const cnt = pairs.length;
    const mpx = spx / cnt,
      mpy = spy / cnt,
      mqx = sqx / cnt,
      mqy = sqy / cnt;
    let c1 = 0,
      c2 = 0,
      dd = 0;
    for (const [px, py, qx, qz] of pairs) {
      const dpx = px - mpx,
        dpy = py - mpy;
      const dqx = qx - mqx,
        dqz = qz - mqy;
      c1 += dpx * dqx + dpy * dqz;
      c2 += dpx * dqz - dpy * dqx;
      dd += dpx * dpx + dpy * dpy;
    }
    if (dd < 1e-6) break;
    a = c1 / dd;
    b = c2 / dd;
    tx = mqx - (a * mpx - b * mpy);
    ty = mqy - (b * mpx + a * mpy);
    let errSum = 0;
    for (const [px, py, qx, qz] of pairs) {
      const ex = a * px - b * py + tx - qx;
      const ez = b * px + a * py + ty - qz;
      errSum += ex * ex + ez * ez;
    }
    rms = Math.sqrt(errSum / cnt);
  }

  const metersPerUnit = Math.hypot(a, b);
  if (rms > 60 || metersPerUnit < 0.01 || metersPerUnit > 5) return "flat (0 m)";

  // Project each OpenF1 (x, y, z) to its nearest station and accumulate z in meters.
  const sumZ = new Float64Array(n);
  const cntZ = new Float64Array(n);

  for (const loc of closedLocs) {
    const px = loc.x;
    const py = loc.y * bestFit.reflectY;
    const gx = a * px - b * py + tx;
    const gz = b * px + a * py + ty;
    let bestI = 0,
      bestD = Infinity;
    for (let i = 0; i < n; i++) {
      const dx = stations[i].centerX - gx;
      const dz = stations[i].centerZ - gz;
      const d = dx * dx + dz * dz;
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    if (bestD <= 40 * 40) {
      sumZ[bestI] += loc.z * metersPerUnit;
      cntZ[bestI] += 1;
    }
  }

  // Interpolate stations with no direct sample, then apply periodic Gaussian smoothing (sigma = 30 m).
  const rawZ = new Float64Array(n);
  const observed: number[] = [];
  for (let i = 0; i < n; i++) {
    if (cntZ[i] > 0) {
      rawZ[i] = sumZ[i] / cntZ[i];
      observed.push(i);
    }
  }
  if (observed.length < 20) return "flat (0 m)";

  for (let k = 0; k < observed.length; k++) {
    const i0 = observed[k];
    const i1 = observed[(k + 1) % observed.length];
    const span = (i1 - i0 + n) % n;
    const z0 = rawZ[i0],
      z1 = rawZ[i1];
    for (let step = 1; step < span; step++) {
      rawZ[(i0 + step) % n] = z0 + ((z1 - z0) * step) / span;
    }
  }

  const ds = lapLength / n;
  const sigmaStations = Math.max(2, Math.round(30 / ds));
  const radius = sigmaStations * 3;
  const weights: number[] = [];
  for (let d = -radius; d <= radius; d++) weights.push(Math.exp(-(d * d) / (2 * sigmaStations * sigmaStations)));

  const smoothZ = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0,
      wSum = 0;
    for (let d = -radius; d <= radius; d++) {
      const w = weights[d + radius];
      acc += rawZ[(i + d + n) % n] * w;
      wSum += w;
    }
    smoothZ[i] = acc / wSum;
  }

  if (circuitID === "monaco") {
    // Anchor lowest Port Hercule harbor road at +2.2 m above Mediterranean Sea level (y = 0 m)
    let minZ = Infinity;
    for (let i = 0; i < n; i++) if (smoothZ[i] < minZ) minZ = smoothZ[i];
    for (let i = 0; i < n; i++) stations[i].elevation = smoothZ[i] - minZ + 2.2;
  } else {
    // Anchor Start/Finish (station 0) at y = 0 m so cars and gantry start cleanly at ground origin.
    const z0 = smoothZ[0];
    for (let i = 0; i < n; i++) stations[i].elevation = smoothZ[i] - z0;
  }
  return `OpenF1 3D Z-profile (scale=${metersPerUnit.toFixed(4)} m/unit, RMS=${rms.toFixed(1)} m, Gaussian sigma=30 m)`;
}

export function nearestStation(x: number, z: number, stations: TrackStation[]): TrackStation {
  let best = stations[0];
  let bestD = Infinity;
  for (const s of stations) {
    const d = (s.centerX - x) * (s.centerX - x) + (s.centerZ - z) * (s.centerZ - z);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

/** Builds a smooth asphalt ribbon with 5 lateral vertices (crown camber + rubber/wet vertex color masks). */
function buildAsphaltMesh(stations: TrackStation[], lapLength: number): MeshBuilder {
  const mesh = new MeshBuilder("Track_Asphalt", "M_Asphalt_Main");
  const n = stations.length;
  const us = [0.0, 0.14, 0.5, 0.86, 1.0];
  const crowns = [0.0, 0.025, 0.065, 0.025, 0.0]; // realistic ~1% road camber for drainage
  const rubber = [0.15, 0.55, 0.92, 0.55, 0.15]; // R channel: darker rubber groove in center
  const wetness = [0.85, 0.45, 0.25, 0.45, 0.85]; // G channel: water pools slightly more near edges

  const rings: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const s = stations[i % n];
    const vCoord = (i === n ? lapLength : s.distance) / 10.0;
    const row: number[] = [];
    for (let j = 0; j < us.length; j++) {
      const u = us[j];
      const x = s.leftX + (s.rightX - s.leftX) * u;
      const z = s.leftZ + (s.rightZ - s.leftZ) * u;
      const y = s.elevation + crowns[j];
      // Subtle normal tilt following road crown + longitudinal grade
      const sNext = stations[(i + 1) % n];
      const sPrev = stations[(i - 1 + n) % n];
      const dyDs = (sNext.elevation - sPrev.elevation) / Math.max(0.5, (2 * lapLength) / n);
      const crownSlope = (j === 0 ? -0.015 : j === 4 ? 0.015 : 0);
      const nx = -s.fwdX * dyDs + s.rightDirX * crownSlope;
      const nz = -s.fwdZ * dyDs + s.rightDirZ * crownSlope;
      row.push(mesh.addVertex(x, y, z, nx, 1.0, nz, u, vCoord, [rubber[j], wetness[j], 1.0, 1.0]));
    }
    rings.push(row);
  }

  for (let i = 0; i < n; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    for (let j = 0; j < us.length - 1; j++) {
      addUpQuadIndices(mesh, r0[j], r1[j], r1[j + 1], r0[j + 1]);
    }
  }
  return mesh;
}

/** Builds crisp 0.18 m painted white track-limit lines on both sides of the asphalt. */
function buildWhiteLinesMesh(stations: TrackStation[], lapLength: number): MeshBuilder {
  const mesh = new MeshBuilder("Track_WhiteLines", "M_WhiteLine_Edge");
  const n = stations.length;
  const lineWidth = 0.18;
  const yLift = 0.012;

  for (const side of ["left", "right"] as const) {
    const rows: Array<[number, number]> = [];
    for (let i = 0; i <= n; i++) {
      const s = stations[i % n];
      const vCoord = (i === n ? lapLength : s.distance) / 5.0;
      const ex = side === "left" ? s.leftX : s.rightX;
      const ez = side === "left" ? s.leftZ : s.rightZ;
      const inSign = side === "left" ? 1 : -1;
      const ix = ex + s.rightDirX * inSign * lineWidth;
      const iz = ez + s.rightDirZ * inSign * lineWidth;
      const y = s.elevation + yLift;
      const vOuter = mesh.addVertex(ex, y, ez, 0, 1, 0, 0, vCoord);
      const vInner = mesh.addVertex(ix, y, iz, 0, 1, 0, 1, vCoord);
      rows.push([vOuter, vInner]);
    }
    for (let i = 0; i < n; i++) {
      addUpQuadIndices(mesh, rows[i][0], rows[i + 1][0], rows[i + 1][1], rows[i][1]);
    }
  }
  return mesh;
}

/** Builds checkered Start/Finish line + 20 staggered F1 starting grid boxes. */
function buildStartGridMesh(stations: TrackStation[], lapLength: number): MeshBuilder {
  const mesh = new MeshBuilder("Track_StartGrid", "M_StartGrid");
  const n = stations.length;
  const ds = lapLength / n;

  const sampleAtOffset = (metersOffset: number): TrackStation => {
    const idx = ((Math.round(metersOffset / ds) % n) + n) % n;
    return stations[idx];
  };

  // Checkered start/finish line across station 0 (2 rows x 12 columns)
  const s0 = stations[0];
  const cols = 12;
  const rows = 2;
  const depth = 1.8;
  const y0 = s0.elevation + 0.08;
  for (let r = 0; r < rows; r++) {
    const d0 = -depth * 0.5 + (r / rows) * depth;
    const d1 = -depth * 0.5 + ((r + 1) / rows) * depth;
    for (let c = 0; c < cols; c++) {
      const u0 = c / cols;
      const u1 = (c + 1) / cols;
      const isWhite = (r + c) % 2 === 0;
      const col: [number, number, number, number] = isWhite ? [0.96, 0.96, 0.96, 1] : [0.06, 0.06, 0.06, 1];
      const pt = (u: number, d: number): [number, number, number] => [
        s0.leftX + (s0.rightX - s0.leftX) * u + s0.fwdX * d,
        y0,
        s0.leftZ + (s0.rightZ - s0.leftZ) * u + s0.fwdZ * d,
      ];
      addUpFlatQuad(mesh, pt(u0, d0), pt(u0, d1), pt(u1, d1), pt(u1, d0), [0, 0], [0, 1], [1, 1], [1, 0], col);
    }
  }

  // 20 staggered F1 starting grid brackets behind start line (every 8 m)
  const white: [number, number, number, number] = [0.96, 0.96, 0.96, 1];
  for (let slot = 0; slot < 20; slot++) {
    const backDist = -(12 + slot * 8);
    const s = sampleAtOffset(backDist);
    const laneU = slot % 2 === 0 ? 0.30 : 0.70;
    const bx = s.leftX + (s.rightX - s.leftX) * laneU;
    const bz = s.leftZ + (s.rightZ - s.leftZ) * laneU;
    const by = s.elevation + 0.075;
    const halfW = 1.25;
    const bar = 0.16;
    const pt = (rightOff: number, fwdOff: number): [number, number, number] => [
      bx + s.rightDirX * rightOff + s.fwdX * fwdOff,
      by,
      bz + s.rightDirZ * rightOff + s.fwdZ * fwdOff,
    ];
    // Front crossbar
    addUpFlatQuad(mesh, pt(-halfW, 0), pt(-halfW, bar), pt(halfW, bar), pt(halfW, 0), [0, 0], [0, 1], [1, 1], [1, 0], white);
    // Left & right side ticks (1.4 m back)
    for (const sideSign of [-1, 1]) {
      const x0 = sideSign * (halfW - bar);
      const x1 = sideSign * halfW;
      addUpFlatQuad(mesh, pt(x0, -1.4), pt(x0, 0), pt(x1, 0), pt(x1, -1.4), [0, 0], [0, 1], [1, 1], [1, 0], white);
    }
  }
  return mesh;
}

/** Extrudes all reviewed kerb LineStrings into 3D beveled kerb strips with alternating stripe vertex colors. */
function buildKerbsMesh(
  surfaceGeoJSON: Record<string, unknown>,
  origin: WGS84Origin,
  stations: TrackStation[],
  circuitID?: string
): { mesh: MeshBuilder; kerbCount: number } {
  const mesh = new MeshBuilder("Track_Kerbs", "M_Kerb_Miami");
  const features = (surfaceGeoJSON.features as Array<Record<string, unknown>>) ?? [];
  const kerbs = features.filter((f) => (f.properties as Record<string, unknown>)?.kind === "kerb");

  const kerbWidth = 0.95;
  const kerbHeight = 0.055;
  const stripeLen = 1.2;

  for (const feat of kerbs) {
    const props = (feat.properties as Record<string, unknown>) ?? {};
    const geom = feat.geometry as { type: string; coordinates: number[][] };
    if (geom.type !== "LineString" || geom.coordinates.length < 2) continue;

    const stripeColors = props.stripeColors as string[] | undefined;
    const colorA = parseHexRGB(stripeColors?.[0], [0.96, 0.96, 0.96]);
    const colorB = parseHexRGB(stripeColors?.[1], [0.90, 0.13, 0.13]);

    // Project kerb polyline to glTF meters & resample cleanly every ~1.2 m (one stripe per segment!)
    const rawPts = geom.coordinates.map((c) => projectToGLTF(c[0], c[1], origin));
    const cum = [0];
    for (let i = 1; i < rawPts.length; i++) cum.push(cum[i - 1] + dist2(rawPts[i - 1][0], rawPts[i - 1][1], rawPts[i][0], rawPts[i][1]));
    const totalLen = cum[cum.length - 1];
    if (totalLen < 1.5) continue;

    const segs = Math.max(2, Math.round(totalLen / stripeLen));
    const pts: Array<{ x: number; z: number; y: number; outX: number; outZ: number }> = [];
    let rawIdx = 0;
    for (let i = 0; i <= segs; i++) {
      const d = (i / segs) * totalLen;
      while (rawIdx + 1 < rawPts.length - 1 && cum[rawIdx + 1] < d) rawIdx++;
      const span = Math.max(1e-6, cum[rawIdx + 1] - cum[rawIdx]);
      const t = Math.max(0, Math.min(1, (d - cum[rawIdx]) / span));
      const x = rawPts[rawIdx][0] + (rawPts[rawIdx + 1][0] - rawPts[rawIdx][0]) * t;
      const z = rawPts[rawIdx][1] + (rawPts[rawIdx + 1][1] - rawPts[rawIdx][1]) * t;
      const st = nearestStation(x, z, stations);
      // Outward vector points away from track centerline
      let ox = x - st.centerX;
      let oz = z - st.centerZ;
      const olen = Math.hypot(ox, oz);
      if (olen > 1e-4) {
        ox /= olen;
        oz /= olen;
      } else {
        ox = st.rightDirX;
        oz = st.rightDirZ;
      }
      pts.push({ x, z, y: st.elevation, outX: ox, outZ: oz });
    }

    // Emit beveled 3D kerb quads (inner ramp + flat top + outer drop) with crisp alternating stripe colors
    for (let i = 0; i < segs; i++) {
      const a = pts[i],
        b = pts[i + 1];
      const rgb = i % 2 === 0 ? colorA : colorB;
      const rgba: [number, number, number, number] = [rgb[0], rgb[1], rgb[2], 1];

      const pInA: [number, number, number] = [a.x, a.y + 0.006, a.z];
      const pInB: [number, number, number] = [b.x, b.y + 0.006, b.z];
      const pTop1A: [number, number, number] = [a.x + a.outX * 0.25, a.y + kerbHeight, a.z + a.outZ * 0.25];
      const pTop1B: [number, number, number] = [b.x + b.outX * 0.25, b.y + kerbHeight, b.z + b.outZ * 0.25];
      const pTop2A: [number, number, number] = [a.x + a.outX * (kerbWidth - 0.15), a.y + kerbHeight, a.z + a.outZ * (kerbWidth - 0.15)];
      const pTop2B: [number, number, number] = [b.x + b.outX * (kerbWidth - 0.15), b.y + kerbHeight, b.z + b.outZ * (kerbWidth - 0.15)];
      const pOutA: [number, number, number] = [a.x + a.outX * kerbWidth, a.y - 0.01, a.z + a.outZ * kerbWidth];
      const pOutB: [number, number, number] = [b.x + b.outX * kerbWidth, b.y - 0.01, b.z + b.outZ * kerbWidth];

      addUpFlatQuad(mesh, pInA, pInB, pTop1B, pTop1A, [0, i], [0, i + 1], [0.25, i + 1], [0.25, i], rgba);
      addUpFlatQuad(mesh, pTop1A, pTop1B, pTop2B, pTop2A, [0.25, i], [0.25, i + 1], [0.85, i + 1], [0.85, i], rgba);
      addUpFlatQuad(mesh, pTop2A, pTop2B, pOutB, pOutA, [0.85, i], [0.85, i + 1], [1, i + 1], [1, i], rgba);
    }
  }

  if (kerbs.length > 0) return { mesh, kerbCount: kerbs.length };

  // Fallback for circuits without explicit surface kerb LineStrings (e.g. Monaco):
  // synthesize crisp FIA 3D beveled kerbs along high-curvature corner apexes & exits.
  // On Monaco, alternate iconic Monte-Carlo yellow/red street curbs (Casino, Mirabeau,
  // Fairmont, Rascasse, Noghès) with classic crimson-red/white chicane kerbs!
  const n = stations.length;
  const isMonaco = circuitID === "monaco";
  const redCol: [number, number, number] = [0.88, 0.11, 0.08];
  const whiteCol: [number, number, number] = [0.96, 0.96, 0.95];
  const yellowCol: [number, number, number] = [0.96, 0.72, 0.03];
  const autoKerbW = 0.72;
  let synthCount = 0;

  for (const side of ["left", "right"] as const) {
    const outSign = side === "right" ? 1 : -1;
    const active = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const k = stations[i].curvature;
      // Inner apex kerb (turning strongly toward this side)
      const isApex = (side === "right" && k > 0.013) || (side === "left" && k < -0.013);
      if (isApex) {
        for (let d = -3; d <= 4; d++) active[(i + d + n) % n] = 1;
      }
      // Corner exit kerb (opposite side immediately after a tight bend)
      const prevK = stations[(i - 6 + n) % n].curvature;
      const isExit = (side === "left" && prevK > 0.018 && Math.abs(k) < 0.016) || (side === "right" && prevK < -0.018 && Math.abs(k) < 0.016);
      if (isExit) {
        for (let d = 0; d <= 5; d++) active[(i + d + n) % n] = 1;
      }
    }

    let i = 0;
    while (i < n) {
      if (!active[i]) {
        i++;
        continue;
      }
      const start = i;
      while (i < n && active[i]) i++;
      const runLen = i - start;
      if (runLen < 3) continue;
      synthCount++;

      // Monaco iconic yellow/red street curbs through Massenet/Casino/Mirabeau/Fairmont & Rascasse/Noghès
      const midFrac = ((start + i) * 0.5) / n;
      const useYellowRed = isMonaco && ((midFrac >= 0.20 && midFrac <= 0.46) || (midFrac >= 0.84 && midFrac <= 0.97));
      const stripeA = useYellowRed ? yellowCol : whiteCol;

      let stripeIdx = 0;
      for (let s = start; s < i; s++) {
        const a = stations[s % n];
        const b = stations[(s + 1) % n];
        const rgb = stripeIdx % 2 === 0 ? stripeA : redCol;
        const rgba: [number, number, number, number] = [rgb[0], rgb[1], rgb[2], 1];
        stripeIdx++;

        const ax = side === "left" ? a.leftX : a.rightX;
        const az = side === "left" ? a.leftZ : a.rightZ;
        const bx = side === "left" ? b.leftX : b.rightX;
        const bz = side === "left" ? b.leftZ : b.rightZ;
        const aox = a.rightDirX * outSign,
          aoz = a.rightDirZ * outSign;
        const box = b.rightDirX * outSign,
          boz = b.rightDirZ * outSign;

        const pInA: [number, number, number] = [ax, a.elevation + 0.008, az];
        const pInB: [number, number, number] = [bx, b.elevation + 0.008, bz];
        const pTop1A: [number, number, number] = [ax + aox * 0.2, a.elevation + kerbHeight, az + aoz * 0.2];
        const pTop1B: [number, number, number] = [bx + box * 0.2, b.elevation + kerbHeight, bz + boz * 0.2];
        const pTop2A: [number, number, number] = [ax + aox * (autoKerbW - 0.12), a.elevation + kerbHeight, az + aoz * (autoKerbW - 0.12)];
        const pTop2B: [number, number, number] = [bx + box * (autoKerbW - 0.12), b.elevation + kerbHeight, bz + boz * (autoKerbW - 0.12)];
        const pOutA: [number, number, number] = [ax + aox * autoKerbW, a.elevation - 0.01, az + aoz * autoKerbW];
        const pOutB: [number, number, number] = [bx + box * autoKerbW, b.elevation - 0.01, bz + boz * autoKerbW];

        addUpFlatQuad(mesh, pInA, pInB, pTop1B, pTop1A, [0, s], [0, s + 1], [0.25, s + 1], [0.25, s], rgba);
        addUpFlatQuad(mesh, pTop1A, pTop1B, pTop2B, pTop2A, [0.25, s], [0.25, s + 1], [0.85, s + 1], [0.85, s], rgba);
        addUpFlatQuad(mesh, pTop2A, pTop2B, pOutB, pOutA, [0.85, s], [0.85, s + 1], [1, s + 1], [1, s], rgba);
      }
    }
  }
  return { mesh, kerbCount: synthCount };
}

/**
 * Computes safe outward offset per station that respects local bend radius so aprons and barriers
 * never self-intersect on tight hairpins (e.g. Miami T11, T14–16, T17).
 */
function safeOffset(station: TrackStation, side: "left" | "right", desiredMeters: number): number {
  const turningTowardSide = (side === "right" && station.curvature > 0) || (side === "left" && station.curvature < 0);
  if (!turningTowardSide) return desiredMeters;
  const absK = Math.abs(station.curvature);
  if (absK < 1e-4) return desiredMeters;
  const maxSafe = Math.max(1.2, 0.55 / absK - station.width * 0.5);
  return Math.min(desiredMeters, maxSafe);
}

/** Builds runoff aprons bordering both sides of the asphalt (Miami turquoise or Monaco street concrete). */
function buildApronsMesh(stations: TrackStation[], lapLength: number, circuitID: string): MeshBuilder {
  const isMonaco = circuitID === "monaco";
  const mesh = new MeshBuilder(
    isMonaco ? "Track_StreetAprons" : "Track_TurquoiseAprons",
    isMonaco ? "M_Apron_Concrete" : "M_Apron_Turquoise"
  );
  const n = stations.length;
  for (const side of ["left", "right"] as const) {
    const outSign = side === "right" ? 1 : -1;
    const baseWidth = isMonaco ? 1.25 : side === "right" ? 4.4 : 3.6;
    const rows: Array<[number, number]> = [];
    for (let i = 0; i <= n; i++) {
      const s = stations[i % n];
      const vCoord = (i === n ? lapLength : s.distance) / 10.0;
      const ex = side === "left" ? s.leftX : s.rightX;
      const ez = side === "left" ? s.leftZ : s.rightZ;
      const w = safeOffset(s, side, baseWidth);
      const ox = ex + s.rightDirX * outSign * w;
      const oz = ez + s.rightDirZ * outSign * w;
      const vIn = mesh.addVertex(ex, s.elevation - 0.018, ez, 0, 1, 0, 0, vCoord);
      const vOut = mesh.addVertex(ox, s.elevation - 0.055, oz, 0, 1, 0, 1, vCoord);
      rows.push([vIn, vOut]);
    }
    for (let i = 0; i < n; i++) {
      addUpQuadIndices(mesh, rows[i][0], rows[i + 1][0], rows[i + 1][1], rows[i][1]);
    }
  }
  return mesh;
}

/** Builds continuous 3D concrete street-circuit safety walls + FIA catch fencing posts & mesh. */
function buildBarriersAndFences(
  stations: TrackStation[],
  lapLength: number,
  circuitID: string,
  skipFenceStations?: Set<number>
): { barriers: MeshBuilder; fences: MeshBuilder } {
  const barriers = new MeshBuilder("Track_Barriers", "M_Barrier_Concrete");
  const fences = new MeshBuilder("Track_CatchFences", "M_CatchFence");
  const isMonaco = circuitID === "monaco";
  const n = stations.length;
  const wallH = 1.15;
  const wallThick = 0.45;
  const fenceH = 3.0;
  const postInterval = 6.0;
  const ds = lapLength / n;
  const postStep = Math.max(1, Math.round(postInterval / ds));

  for (const side of ["left", "right"] as const) {
    const outSign = side === "right" ? 1 : -1;
    const baseOffset = isMonaco ? 1.25 : side === "right" ? 4.4 : 3.6;

    // Precompute smoothed barrier spine along this side
    const spine: Array<{ x: number; z: number; y: number; ox: number; oz: number; dist: number }> = [];
    for (let i = 0; i <= n; i++) {
      const s = stations[i % n];
      const ex = side === "left" ? s.leftX : s.rightX;
      const ez = side === "left" ? s.leftZ : s.rightZ;
      const w = safeOffset(s, side, baseOffset);
      const ox = s.rightDirX * outSign;
      const oz = s.rightDirZ * outSign;
      spine.push({
        x: ex + ox * w,
        z: ez + oz * w,
        y: s.elevation - 0.06,
        ox,
        oz,
        dist: i === n ? lapLength : s.distance,
      });
    }

    for (let i = 0; i < n; i++) {
      const a = spine[i],
        b = spine[i + 1];
      const v0 = a.dist / 4.0,
        v1 = b.dist / 4.0;
      const inBotA: [number, number, number] = [a.x, a.y, a.z];
      const inBotB: [number, number, number] = [b.x, b.y, b.z];
      const inTopA: [number, number, number] = [a.x, a.y + wallH, a.z];
      const inTopB: [number, number, number] = [b.x, b.y + wallH, b.z];
      const outTopA: [number, number, number] = [a.x + a.ox * wallThick, a.y + wallH, a.z + a.oz * wallThick];
      const outTopB: [number, number, number] = [b.x + b.ox * wallThick, b.y + wallH, b.z + b.oz * wallThick];
      const outBotA: [number, number, number] = [a.x + a.ox * wallThick, a.y, a.z + a.oz * wallThick];
      const outBotB: [number, number, number] = [b.x + b.ox * wallThick, b.y, b.z + b.oz * wallThick];

      // Track-facing inner face (double-sided material handles either side cleanly)
      barriers.addFlatQuad(inBotA, inBotB, inTopB, inTopA, [0, v0], [0, v1], [1, v1], [1, v0]);
      // Top cap (strictly +Y Up on both triangles)
      addUpFlatQuad(barriers, inTopA, inTopB, outTopB, outTopA, [0, v0], [0, v1], [1, v1], [1, v0]);
      // Outer back face
      barriers.addFlatQuad(outBotB, outBotA, outTopA, outTopB, [0, v1], [0, v0], [1, v0], [1, v1]);

      if (!skipFenceStations?.has(i)) {
        // Catch fence panel above concrete wall
        const fBotA: [number, number, number] = [a.x + a.ox * 0.2, a.y + wallH, a.z + a.oz * 0.2];
        const fBotB: [number, number, number] = [b.x + b.ox * 0.2, b.y + wallH, b.z + b.oz * 0.2];
        const fTopA: [number, number, number] = [a.x + a.ox * 0.2, a.y + wallH + fenceH, a.z + a.oz * 0.2];
        const fTopB: [number, number, number] = [b.x + b.ox * 0.2, b.y + wallH + fenceH, b.z + b.oz * 0.2];
        fences.addFlatQuad(fBotA, fBotB, fTopB, fTopA, [0, v0], [0, v1], [1, v1], [1, v0]);

        // Fence steel upright post every 6 m
        if (i % postStep === 0) {
          barriers.addBox(a.x + a.ox * 0.22, a.y + wallH + fenceH * 0.5, a.z + a.oz * 0.22, 0.14, fenceH, 0.14, 0, [0.35, 0.37, 0.4, 1]);
        }
      }
    }
  }
  return { barriers, fences };
}

/** Builds the Start/Finish timing gantry + 5 red FIA starting light housings at Station 0. */
function buildStartGantry(s0: TrackStation): { gantry: MeshBuilder; lights: MeshBuilder } {
  const gantry = new MeshBuilder("Track_StartGantry", "M_StartGantry");
  const lights = new MeshBuilder("Track_StartLights", "M_StartLights");
  const yaw = Math.atan2(s0.rightDirZ, s0.rightDirX);
  const span = s0.width + 8.5;
  const clearH = 6.8;
  const beamH = 1.6;
  const baseY = s0.elevation;

  // Left & right support towers outside the barriers
  for (const sideSign of [-1, 1]) {
    const px = s0.centerX + s0.rightDirX * sideSign * (span * 0.5);
    const pz = s0.centerZ + s0.rightDirZ * sideSign * (span * 0.5);
    gantry.addBox(px, baseY + (clearH + beamH) * 0.5, pz, 1.2, clearH + beamH, 1.4, yaw);
  }
  // Overhead timing bridge beam
  gantry.addBox(s0.centerX, baseY + clearH + beamH * 0.5, s0.centerZ, span + 1.4, beamH, 1.8, yaw);

  // 5 FIA start light pods hanging beneath the gantry
  for (let i = -2; i <= 2; i++) {
    const lx = s0.centerX + s0.rightDirX * (i * 1.45);
    const lz = s0.centerZ + s0.rightDirZ * (i * 1.45);
    gantry.addBox(lx, baseY + clearH - 0.45, lz, 0.55, 0.9, 0.35, yaw, [0.08, 0.08, 0.09, 1]);
    lights.addBox(lx - s0.fwdX * 0.2, baseY + clearH - 0.5, lz - s0.fwdZ * 0.2, 0.36, 0.55, 0.08, yaw);
  }
  return { gantry, lights };
}

/** Builds a 100% offline surrounding terrain grid smoothly sculpted around the track elevation. */
function buildOfflineTerrain(stations: TrackStation[]): MeshBuilder {
  const mesh = new MeshBuilder("Terrain_Ground", "M_Terrain_Ground");
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (const s of stations) {
    if (s.centerX < minX) minX = s.centerX;
    if (s.centerX > maxX) maxX = s.centerX;
    if (s.centerZ < minZ) minZ = s.centerZ;
    if (s.centerZ > maxZ) maxZ = s.centerZ;
  }
  const margin = 450;
  minX -= margin;
  maxX += margin;
  minZ -= margin;
  maxZ += margin;

  const cell = 18;
  const cols = Math.max(20, Math.ceil((maxX - minX) / cell));
  const rows = Math.max(20, Math.ceil((maxZ - minZ) / cell));

  // Subsample stations (~12 m spacing) for fast exact corridor elevation lookup
  const stride = Math.max(1, Math.floor(stations.length / 450));
  const coarse: TrackStation[] = [];
  let minTrackElev = Infinity;
  for (const s of stations) {
    if (s.elevation < minTrackElev) minTrackElev = s.elevation;
  }
  for (let i = 0; i < stations.length; i += stride) coarse.push(stations[i]);
  const farGroundY = Math.min(-0.45, minTrackElev - 0.55);

  const grid: number[][] = [];
  for (let r = 0; r <= rows; r++) {
    const z = minZ + (r / rows) * (maxZ - minZ);
    const row: number[] = [];
    for (let c = 0; c <= cols; c++) {
      const x = minX + (c / cols) * (maxX - minX);
      let bestD = Infinity;
      let bestElev = farGroundY;
      let minCorridorElev = Infinity;
      for (const st of coarse) {
        const d = Math.hypot(st.centerX - x, st.centerZ - z);
        if (d < bestD) {
          bestD = d;
          bestElev = st.elevation;
        }
        if (d < 45 && st.elevation < minCorridorElev) {
          minCorridorElev = st.elevation;
        }
      }
      // Keep the entire corridor strictly depressed >= 0.45 m below the lowest adjacent track station
      // so interpolated terrain triangles NEVER poke through asphalt, kerbs, or aprons.
      const corridorY = Number.isFinite(minCorridorElev) ? minCorridorElev - 0.45 : bestElev - 0.45;
      const blend = Math.max(0, Math.min(1, (bestD - 36) / 75));
      const smoothBlend = blend * blend * (3 - 2 * blend);
      const y = corridorY * (1 - smoothBlend) + farGroundY * smoothBlend;
      row.push(mesh.addVertex(x, y, z, 0, 1, 0, (x - minX) / 40, (z - minZ) / 40));
    }
    grid.push(row);
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = grid[r][c]; // (x0, z0)
      const b = grid[r + 1][c]; // (x0, z1) -> +Z
      const cc = grid[r + 1][c + 1]; // (x1, z1) -> +X, +Z
      const d = grid[r][c + 1]; // (x1, z0) -> +X
      // (b - a) x (cc - a) = (0, 0, +dz) x (+dx, 0, +dz) = (0, +dz*dx, 0) = +Y Up!
      mesh.addQuad(a, b, cc, d);
    }
  }
  return mesh;
}

/** Builds Miami-specific offline hero landmarks: Hard Rock Stadium + Turn 6–8 Marina & Yachts. */
function buildMiamiLandmarks(origin: WGS84Origin, stations: TrackStation[]): MeshBuilder[] {
  const stadium = new MeshBuilder("Miami_HardRockStadium", "M_HardRockStadium");
  const roof = new MeshBuilder("Miami_StadiumRoof", "M_StadiumRoof");
  const marina = new MeshBuilder("Miami_MarinaWater", "M_Marina_Water");
  const yachts = new MeshBuilder("Miami_MarinaYachts", "M_Yacht_Hull");

  // 1. Hard Rock Stadium at exact WGS-84 coordinates (25.957966, -80.238860)
  const [sx, sz] = projectToGLTF(-80.23886, 25.957966, origin);
  const stadiumBaseY = -2.2;
  const segs = 36;
  const rxOuter = 132,
    rzOuter = 106;
  const rxInner = 82,
    rzInner = 58;
  const bowlH = 29;
  const roofH = 34;

  // Elliptical tiered bowl + cantilevered canopy roof
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0),
      s0 = Math.sin(a0);
    const c1 = Math.cos(a1),
      s1 = Math.sin(a1);

    const ob0: [number, number, number] = [sx + c0 * rxOuter, stadiumBaseY, sz + s0 * rzOuter];
    const ob1: [number, number, number] = [sx + c1 * rxOuter, stadiumBaseY, sz + s1 * rzOuter];
    const ot0: [number, number, number] = [sx + c0 * rxOuter, bowlH, sz + s0 * rzOuter];
    const ot1: [number, number, number] = [sx + c1 * rxOuter, bowlH, sz + s1 * rzOuter];
    const it0: [number, number, number] = [sx + c0 * rxInner, roofH, sz + s0 * rzInner];
    const it1: [number, number, number] = [sx + c1 * rxInner, roofH, sz + s1 * rzInner];

    // Outer stadium facade wall
    stadium.addFlatQuad(ob0, ob1, ot1, ot0, [0, 0], [1, 0], [1, 1], [0, 1]);
    // Iconic cantilevered canopy roof ring
    addUpFlatQuad(roof, ot0, ot1, it1, it0, [0, 0], [1, 0], [1, 1], [0, 1]);
  }
  // 4 iconic white corner cable spires rising 60 m
  for (const [dx, dz] of [
    [-118, -90],
    [118, -90],
    [118, 90],
    [-118, 90],
  ]) {
    roof.addBox(sx + dx, 30, sz + dz, 3.2, 60, 3.2, 0.35);
  }

  // 2. Miami Marina at exact T6–T8 inner basin (25.956790, -80.243611; ~70 m clearance to surrounding turns)
  const [mx, mz] = projectToGLTF(-80.243611, 25.95679, origin);
  const marinaRef = nearestStation(mx, mz, stations);
  const marinaY = Math.max(-0.08, marinaRef.elevation - 0.14);
  const mw = 96,
    mh = 52;
  addUpFlatQuad(
    marina,
    [mx - mw * 0.5, marinaY, mz - mh * 0.5],
    [mx - mw * 0.5, marinaY, mz + mh * 0.5],
    [mx + mw * 0.5, marinaY, mz + mh * 0.5],
    [mx + mw * 0.5, marinaY, mz - mh * 0.5],
    [0, 0],
    [0, 1],
    [1, 1],
    [1, 0]
  );

  // 10 stylized moored white yachts along the marina boardwalk
  for (let i = 0; i < 10; i++) {
    const col = i % 5;
    const row = Math.floor(i / 5);
    const yx = mx - 34 + col * 17;
    const yz = mz - 12 + row * 24;
    const yaw = row === 0 ? 0.25 : -2.9;
    yachts.addBox(yx, marinaY + 0.9, yz, 13.5, 1.8, 4.2, yaw);
    yachts.addBox(yx - 1.0, marinaY + 2.5, yz, 7.2, 1.6, 3.1, yaw);
  }

  return [stadium, roof, marina, yachts];
}

/** Generates 20 positioned broadcast TV camera anchors distributed around the circuit. */
function buildBroadcastCameras(stations: TrackStation[], lapLength: number, circuitID: string): BroadcastCameraAnchor[] {
  const miamiNames = [
    "Main Straight & Start",
    "Turn 1 Braking",
    "Turn 2-3 Exit",
    "Turn 4-5 High-Speed Esses",
    "Marina Turn 6 Entry",
    "Marina Turn 7-8 Hairpin",
    "Turn 9-10 Sweeper",
    "Turn 11 Heavy Braking",
    "Turn 12 Stadium Section",
    "Turn 13 Overpass Approach",
    "Turn 14-15 Uphill Chicane",
    "Turn 16 Exit onto Back Straight",
    "Back Straight Mid",
    "Back Straight Speed Trap",
    "Turn 17 Hairpin Braking",
    "Turn 17 Apex",
    "Turn 18 Kink",
    "Turn 19 Final Corner",
    "Pit Entry & Finish",
    "Helicopter Overview",
  ];
  const monacoNames = [
    "Boulevard Albert 1er & Start",
    "Sainte Dévote (Turn 1)",
    "Beau Rivage Uphill Climb",
    "Massenet Sweeper (Turn 3)",
    "Casino Square (Turn 4)",
    "Mirabeau Haute (Turn 5)",
    "Fairmont Hairpin (Turn 6)",
    "Mirabeau Bas (Turn 7)",
    "Portier Entry (Turn 8)",
    "Tunnel Louis II Portal",
    "Inside Tunnel Louis II",
    "Tunnel Exit & Harbor Drop",
    "Nouvelle Chicane (Turn 10-11)",
    "Harbor Straight to Tabac",
    "Tabac Corner (Turn 12)",
    "Swimming Pool Entry (Turn 13-14)",
    "Swimming Pool Chicane (Turn 15-16)",
    "La Rascasse Hairpin (Turn 17)",
    "Anthony Noghès (Turn 18-19)",
    "Monte-Carlo Helicopter Overview",
  ];
  const count = 20;
  const cameras: BroadcastCameraAnchor[] = [];
  for (let i = 0; i < count; i++) {
    const dStart = (i / count) * lapLength;
    const dEnd = ((i + 1) / count) * lapLength;
    const midIdx = Math.floor(((i + 0.5) / count) * stations.length) % stations.length;
    const st = stations[midIdx];
    const side = st.curvature >= 0 ? -1 : 1; // outside of corner for wide broadcast sightline
    const isMonaco = circuitID === "monaco";
    // Keep Monaco street cameras close & dramatic (inside tunnel or harbor side), helicopter high over Port Hercule
    const inTunnelCam = isMonaco && i === 10;
    const offset = i === count - 1 ? (isMonaco ? 210 : 120) : inTunnelCam ? 2.8 : isMonaco ? 11 : 18;
    const height = i === count - 1 ? (isMonaco ? 140 : 95) : inTunnelCam ? 4.4 : isMonaco ? 6.2 : 8.5;
    const gx = st.centerX + st.rightDirX * side * offset;
    const gy = st.elevation + height;
    const gz = st.centerZ + st.rightDirZ * side * offset;
    cameras.push({
      id: `cam-${String(i + 1).padStart(2, "0")}`,
      name: circuitID === "miami" ? miamiNames[i] : isMonaco ? monacoNames[i] : `Broadcast Cam ${i + 1}`,
      trackDistanceStart: Math.round(dStart),
      trackDistanceEnd: Math.round(dEnd),
      gltfPositionMeters: [round3(gx), round3(gy), round3(gz)],
      gltfTargetMeters: [round3(st.centerX), round3(st.elevation + 1.0), round3(st.centerZ)],
      // Unreal Interchange mapping from glTF Y-up meters -> UE5 Z-up cm: (X*100, Z*100, Y*100)
      ue5PositionCm: [round1(gx * 100), round1(gz * 100), round1(gy * 100)],
      ue5TargetCm: [round1(st.centerX * 100), round1(st.centerZ * 100), round1((st.elevation + 1.0) * 100)],
      fovDegrees: i === count - 1 ? 48 : inTunnelCam ? 42 : 34,
    });
  }
  return cameras;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const round1 = (n: number) => Math.round(n * 10) / 10;

export const DEFAULT_UE5_MATERIALS: PBRMaterialSpec[] = [
  { name: "M_Asphalt_Main", baseColorFactor: [0.16, 0.165, 0.175, 1], metallicFactor: 0.0, roughnessFactor: 0.78 },
  { name: "M_WhiteLine_Edge", baseColorFactor: [0.95, 0.95, 0.95, 1], metallicFactor: 0.0, roughnessFactor: 0.55 },
  { name: "M_StartGrid", baseColorFactor: [1.0, 1.0, 1.0, 1], metallicFactor: 0.0, roughnessFactor: 0.50 },
  { name: "M_Kerb_Miami", baseColorFactor: [1.0, 1.0, 1.0, 1], metallicFactor: 0.0, roughnessFactor: 0.62 },
  { name: "M_Apron_Turquoise", baseColorFactor: [0.0, 0.68, 0.78, 1], metallicFactor: 0.0, roughnessFactor: 0.68 },
  { name: "M_Apron_Concrete", baseColorFactor: [0.52, 0.53, 0.54, 1], metallicFactor: 0.0, roughnessFactor: 0.86 },
  { name: "M_Barrier_Concrete", baseColorFactor: [0.72, 0.73, 0.74, 1], metallicFactor: 0.0, roughnessFactor: 0.85, doubleSided: true },
  { name: "M_CatchFence", baseColorFactor: [0.18, 0.20, 0.22, 0.28], metallicFactor: 0.65, roughnessFactor: 0.45, doubleSided: true, alphaMode: "BLEND" },
  { name: "M_StartGantry", baseColorFactor: [0.12, 0.13, 0.15, 1], metallicFactor: 0.75, roughnessFactor: 0.35 },
  { name: "M_StartLights", baseColorFactor: [0.95, 0.06, 0.04, 1], metallicFactor: 0.1, roughnessFactor: 0.2, emissiveFactor: [0.95, 0.05, 0.02] },
  { name: "M_Terrain_Ground", baseColorFactor: [0.24, 0.32, 0.21, 1], metallicFactor: 0.0, roughnessFactor: 0.94 },
  { name: "M_HardRockStadium", baseColorFactor: [0.78, 0.79, 0.81, 1], metallicFactor: 0.15, roughnessFactor: 0.70, doubleSided: true },
  { name: "M_StadiumRoof", baseColorFactor: [0.93, 0.94, 0.96, 1], metallicFactor: 0.2, roughnessFactor: 0.40, doubleSided: true },
  { name: "M_Marina_Water", baseColorFactor: [0.02, 0.56, 0.76, 1], metallicFactor: 0.1, roughnessFactor: 0.08 },
  { name: "M_Yacht_Hull", baseColorFactor: [0.96, 0.96, 0.97, 1], metallicFactor: 0.15, roughnessFactor: 0.25 },
  // Monaco street-circuit & Riviera architectural materials
  { name: "M_Monaco_Tunnel", baseColorFactor: [1.0, 1.0, 1.0, 1], metallicFactor: 0.05, roughnessFactor: 0.84, doubleSided: true },
  { name: "M_TunnelLights", baseColorFactor: [1.0, 0.94, 0.82, 1], metallicFactor: 0.0, roughnessFactor: 0.15, emissiveFactor: [1.0, 0.92, 0.76] },
  { name: "M_Monaco_Buildings", baseColorFactor: [1.0, 1.0, 1.0, 1], metallicFactor: 0.06, roughnessFactor: 0.76, doubleSided: true },
  { name: "M_Monaco_Roofs", baseColorFactor: [1.0, 1.0, 1.0, 1], metallicFactor: 0.04, roughnessFactor: 0.82 },
  { name: "M_Harbor_Water", baseColorFactor: [0.02, 0.36, 0.58, 1], metallicFactor: 0.12, roughnessFactor: 0.06 },
  { name: "M_Harbor_Pier", baseColorFactor: [1.0, 1.0, 1.0, 1], metallicFactor: 0.0, roughnessFactor: 0.88 },
  { name: "M_Pool_Water", baseColorFactor: [0.04, 0.74, 0.88, 1], metallicFactor: 0.08, roughnessFactor: 0.07 },
];

export function bakeTrackToUE5GLB(input: BakeTrackInput): BakeTrackResult {
  const spacing = input.stationSpacingMeters ?? 2.0;
  const { origin, stations, lapLength } = buildStations(input.circuitID, input.surfaceGeoJSON, input.centerlineGeoJSON, spacing);
  const elevationSource = applyOpenF1Elevation(input.circuitID, stations, lapLength, input.openF1Lap);

  const isMonaco = input.circuitID === "monaco";
  const monacoSea = isMonaco ? buildMonacoSeaClassifier(input.osmContext, origin) : undefined;
  const tunnelIndices = isMonaco ? detectMonacoTunnelStations(stations, input.osmContext, origin) : undefined;

  const asphalt = buildAsphaltMesh(stations, lapLength);
  const whiteLines = buildWhiteLinesMesh(stations, lapLength);
  const startGrid = buildStartGridMesh(stations, lapLength);
  const { mesh: kerbs, kerbCount } = buildKerbsMesh(input.surfaceGeoJSON, origin, stations, input.circuitID);
  const aprons = buildApronsMesh(stations, lapLength, input.circuitID);
  const { barriers, fences } = buildBarriersAndFences(stations, lapLength, input.circuitID, tunnelIndices);
  const { gantry, lights } = buildStartGantry(stations[0]);

  let terrain: MeshBuilder;
  const extraMeshes: MeshBuilder[] = [];

  if (isMonaco && monacoSea && tunnelIndices) {
    const sampleTerrainY = createMonacoTerrainSampler(stations, monacoSea, tunnelIndices);
    terrain = buildMonacoTerrainMesh(stations, sampleTerrainY);
    const { tunnel, tunnelLights } = buildMonacoTunnelMeshes(stations, tunnelIndices);
    const { buildings, roofs } = buildMonacoCityscape(input.osmContext, origin, stations, monacoSea, sampleTerrainY, tunnelIndices);
    const harborLandmarks = buildMonacoHarborAndLandmarks(input.osmContext, origin, stations, monacoSea);
    extraMeshes.push(tunnel, tunnelLights, buildings, roofs, ...harborLandmarks);
  } else {
    terrain = buildOfflineTerrain(stations);
    if (input.circuitID === "miami") {
      extraMeshes.push(...buildMiamiLandmarks(origin, stations));
    }
  }

  const meshes: MeshBuilder[] = [asphalt, whiteLines, startGrid, kerbs, aprons, barriers, fences, gantry, lights, terrain, ...extraMeshes];

  const glb = encodeGLB(
    meshes.map((m) => m.toData()),
    DEFAULT_UE5_MATERIALS,
    `Stint UE5 Track Baker (${input.circuitID})`
  );

  // Compute global bounds and elevation stats
  let minE = Infinity,
    maxE = -Infinity;
  for (const s of stations) {
    if (s.elevation < minE) minE = s.elevation;
    if (s.elevation > maxE) maxE = s.elevation;
  }
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const m of meshes) {
    for (let i = 0; i < m.positions.length; i += 3) {
      const x = m.positions[i],
        y = m.positions[i + 1],
        z = m.positions[i + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  }

  const sha256 = createHash("sha256").update(glb).digest("hex");
  const manifest: BakedTrackManifest = {
    version: 1,
    circuitID: input.circuitID,
    offline: true,
    targetEngine: "Unreal Engine 5.5+ (Apple Silicon Metal)",
    coordinateSystem: {
      glb: "Right-handed Y-up meters (+X East, +Y Up, +Z South)",
      ue5Import: "Left-handed Z-up centimeters (+X East, +Y South, +Z Up; Interchange auto-scales x100)",
    },
    origin,
    lapLengthMeters: round1(lapLength),
    stationCount: stations.length,
    elevationSource,
    elevationRangeMeters: { min: round3(minE), max: round3(maxE), span: round3(maxE - minE) },
    kerbCount,
    glbSHA256: sha256,
    glbBytes: glb.byteLength,
    boundsMeters: { min: [round1(minX), round1(minY), round1(minZ)], max: [round1(maxX), round1(maxY), round1(maxZ)] },
    boundsUE5Cm: {
      min: [round1(minX * 100), round1(minZ * 100), round1(minY * 100)],
      max: [round1(maxX * 100), round1(maxZ * 100), round1(maxY * 100)],
    },
    layers: meshes
      .filter((m) => m.triangleCount > 0)
      .map((m) => ({ name: m.name, material: m.materialName, vertices: m.vertexCount, triangles: m.triangleCount })),
    broadcastCameras: buildBroadcastCameras(stations, lapLength, input.circuitID),
  };

  return { glb, manifest, stations, meshes };
}
