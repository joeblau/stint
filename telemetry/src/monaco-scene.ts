import { MeshBuilder } from "./gltf-writer";
import { addUpFlatQuad, nearestStation, projectToGLTF, type TrackStation, type WGS84Origin } from "./ue5-track-baker";

export interface OSMBuilding {
  id: number;
  name?: string;
  kind: string;
  heightMeters: number;
  minHeightMeters: number;
  ring: Array<[number, number]>;
}

export interface OSMCircuitContext {
  circuit: string;
  source?: string;
  buildings?: OSMBuilding[];
  tunnels?: Array<{ id: number; name?: string; coords: Array<[number, number]> }>;
  pools?: Array<{ id: number; name?: string; ring: Array<[number, number]> }>;
  piers?: Array<{ id: number; name?: string; coords: Array<[number, number]> }>;
  coastlines?: Array<{ id: number; coords: Array<[number, number]> }>;
}

interface CoastSeg {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  dx: number;
  dz: number;
  lenSq: number;
}

export interface MonacoSeaClassifier {
  isSea(x: number, z: number): boolean;
  distToCoast(x: number, z: number): number;
}

/**
 * Classifies Sea vs Land directly from OpenStreetMap `natural=coastline` ways.
 * Per OSM specification, land is always on the LEFT of a directed coastline way and sea is on the RIGHT.
 */
export function buildMonacoSeaClassifier(osm: OSMCircuitContext | undefined, origin: WGS84Origin): MonacoSeaClassifier {
  const segs: CoastSeg[] = [];
  for (const way of osm?.coastlines ?? []) {
    const pts = way.coords.map(([lon, lat]) => projectToGLTF(lon, lat, origin));
    for (let i = 0; i + 1 < pts.length; i++) {
      const ax = pts[i][0],
        az = pts[i][1];
      const bx = pts[i + 1][0],
        bz = pts[i + 1][1];
      const dx = bx - ax,
        dz = bz - az;
      const lenSq = dx * dx + dz * dz;
      if (lenSq > 1e-4) segs.push({ ax, az, bx, bz, dx, dz, lenSq });
    }
  }

  function query(x: number, z: number): { dist: number; sea: boolean } {
    if (segs.length === 0) {
      // Fallback approximate Port Hercule harbor boundary east/south of quays
      const sea = x > 105 && z > -240 && z < 480;
      return { dist: Math.abs(x - 105), sea };
    }
    let bestDSq = Infinity;
    let bestCross = -1;
    // Accumulate weighted side votes across very close segments (handles sharp pier corners cleanly)
    let nearSeaVote = 0;
    let nearWeight = 0;
    for (const s of segs) {
      const px = x - s.ax,
        pz = z - s.az;
      const t = Math.max(0, Math.min(1, (px * s.dx + pz * s.dz) / s.lenSq));
      const cx = s.ax + s.dx * t,
        cz = s.az + s.dz * t;
      const dSq = (x - cx) * (x - cx) + (z - cz) * (z - cz);
      // In glTF (+X East, +Z South), right-hand side of directed segment A->B has (dx*pz - dz*px) > 0
      const cross = s.dx * pz - s.dz * px;
      if (dSq < bestDSq) {
        bestDSq = dSq;
        bestCross = cross;
      }
      if (dSq < 60 * 60) {
        const w = 1 / (dSq + 4);
        nearSeaVote += (cross > 0 ? 1 : -1) * w;
        nearWeight += w;
      }
    }
    const dist = Math.sqrt(bestDSq);
    // Far southeast of Monaco is open Mediterranean Sea
    if (x > 850 && z > -250) return { dist, sea: true };
    if (x < -120 && z < 260) return { dist, sea: false };
    const sea = nearWeight > 0 && dist < 35 ? nearSeaVote > 0 : bestCross > 0;
    return { dist, sea };
  }

  return {
    isSea: (x, z) => query(x, z).sea,
    distToCoast: (x, z) => query(x, z).dist,
  };
}

/** Detects contiguous station index set covered by Tunnel Louis II from OSM tunnel coordinates. */
export function detectMonacoTunnelStations(
  stations: TrackStation[],
  osm: OSMCircuitContext | undefined,
  origin: WGS84Origin
): Set<number> {
  const tunnelIndices = new Set<number>();
  const louisWays = (osm?.tunnels ?? []).filter((t) => (t.name ?? "").toLowerCase().includes("louis ii"));
  const tunnelPts: Array<[number, number]> = [];
  for (const w of louisWays) {
    for (const [lon, lat] of w.coords) tunnelPts.push(projectToGLTF(lon, lat, origin));
  }
  if (tunnelPts.length >= 2) {
    const rawHits = new Set<number>();
    for (const st of stations) {
      let minDSq = Infinity;
      for (const [tx, tz] of tunnelPts) {
        const dSq = (st.centerX - tx) * (st.centerX - tx) + (st.centerZ - tz) * (st.centerZ - tz);
        if (dSq < minDSq) minDSq = dSq;
      }
      if (minDSq <= 16 * 16) rawHits.add(st.index);
    }
    // Keep only the single longest contiguous tunnel run (drops disconnected Portier ramp spur)
    let bestRun: number[] = [];
    let curRun: number[] = [];
    for (let i = 0; i < stations.length; i++) {
      if (rawHits.has(i)) {
        curRun.push(i);
      } else {
        if (curRun.length > bestRun.length) bestRun = curRun;
        curRun = [];
      }
    }
    if (curRun.length > bestRun.length) bestRun = curRun;
    for (const idx of bestRun) tunnelIndices.add(idx);
  }
  // Fallback using known Monaco lap distance (Portier exit ~1470 m -> Tunnel exit ~1810 m) if OSM absent
  if (tunnelIndices.size < 40) {
    tunnelIndices.clear();
    for (const st of stations) {
      if (st.distance >= 1470 && st.distance <= 1810) tunnelIndices.add(st.index);
    }
  }
  return tunnelIndices;
}

/** Smooth hillside elevation sampler for Monaco (Port Hercule sea at 0 m, Casino hillside at +43 m+). */
export function createMonacoTerrainSampler(
  stations: TrackStation[],
  sea: MonacoSeaClassifier,
  tunnelIndices?: Set<number>
): (x: number, z: number) => number {
  const stride = Math.max(1, Math.floor(stations.length / 800));
  const coarse: TrackStation[] = [];
  for (let i = 0; i < stations.length; i += stride) coarse.push(stations[i]);
  const tunnelStations: TrackStation[] = [];
  if (tunnelIndices && tunnelIndices.size > 0) {
    for (let i = 0; i < stations.length; i++) {
      if (tunnelIndices.has(i)) tunnelStations.push(stations[i]);
    }
  }

  return (x: number, z: number): number => {
    let bestD = Infinity;
    let minRoad24 = Infinity;
    let minCorridor42 = Infinity;
    let idwSum = 0;
    let idwW = 0;

    for (const st of coarse) {
      const dx = st.centerX - x;
      const dz = st.centerZ - z;
      const dSq = dx * dx + dz * dz;
      const d = Math.sqrt(dSq);
      if (d < bestD) bestD = d;
      if (d <= 24 && st.elevation < minRoad24) minRoad24 = st.elevation;
      if (d <= 42 && st.elevation < minCorridor42) minCorridor42 = st.elevation;
      const w = 1.0 / (dSq + 55 * 55);
      idwSum += st.elevation * w;
      idwW += w;
    }

    let minTunnel28 = Infinity;
    for (const st of tunnelStations) {
      const dx = st.centerX - x;
      const dz = st.centerZ - z;
      const dSq = dx * dx + dz * dz;
      if (dSq <= 28 * 28 && st.elevation < minTunnel28) minTunnel28 = st.elevation;
    }

    const isWater = sea.isSea(x, z);
    const coastD = sea.distToCoast(x, z);

    // Anchor coastal terrain near sea level so seawalls beside Port Hercule / Tunnel colonnade
    // never pull up to +15 m from Casino/Fairmont behind them.
    if (!isWater && coastD < 36) {
      const seaW = 1.8 / (coastD * coastD + 10 * 10);
      idwSum += 1.4 * seaW;
      idwW += seaW;
    }

    const idwElev = idwW > 0 ? idwSum / idwW : 2.0;
    // Gentle inland cliff rise northwest of Beau Rivage / Casino Square
    const inlandBoost = Math.max(0, Math.min(28, (-z - 320) * 0.045 + (-x - 80) * 0.035));
    let y = Math.max(0.55, idwElev + inlandBoost * Math.max(0, Math.min(1, (bestD - 25) / 90)));

    if (isWater && bestD > 12) {
      const t = Math.max(0, Math.min(1, coastD / 16));
      const smooth = t * t * (3 - 2 * t);
      y = 0.45 * (1 - smooth) + -2.4 * smooth;
    } else if (!isWater && coastD < 24 && bestD > 14) {
      // Keep harbor promenade & tunnel seawall low and natural right beside the sea
      const maxCoastY = 1.8 + coastD * 0.24;
      if (y > maxCoastY) y = maxCoastY;
    }

    // Smooth corridor taper between 24 m and 42 m from any road station
    if (Number.isFinite(minCorridor42) && bestD >= 24 && bestD < 42) {
      const t = (bestD - 24) / 18;
      const smooth = t * t * (3 - 2 * t);
      const corridorY = Math.max(0.3, minCorridor42 - 0.65);
      y = Math.min(y, corridorY * (1 - smooth) + y * smooth);
    }

    // Convexity-guaranteed road ceiling: with cell = 10 m (diag 14.1 m) + half-width 7 m = 21.1 m < 24 m,
    // clamping every vertex within 24 m strictly below minRoad24 - 0.65 m guarantees NO terrain triangle
    // can EVER poke above ANY part of Track_Asphalt!
    if (Number.isFinite(minRoad24)) {
      y = Math.min(y, minRoad24 - 0.65);
    }
    // Extra deep depression beneath Tunnel Louis II floor & colonnade piers
    if (Number.isFinite(minTunnel28)) {
      y = Math.min(y, minTunnel28 - 1.65);
    }

    return y;
  };
}

/** Builds Monaco's sculpted cliffside terrain + submerged Port Hercule seabed. */
export function buildMonacoTerrainMesh(
  stations: TrackStation[],
  sampleTerrainY: (x: number, z: number) => number
): MeshBuilder {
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
  minX -= 420;
  maxX += 460;
  minZ -= 420;
  maxZ += 420;

  const cell = 10;
  const cols = Math.max(24, Math.ceil((maxX - minX) / cell));
  const rows = Math.max(24, Math.ceil((maxZ - minZ) / cell));

  const heights: number[][] = [];
  for (let r = 0; r <= rows; r++) {
    const z = minZ + (r / rows) * (maxZ - minZ);
    const hRow: number[] = [];
    for (let c = 0; c <= cols; c++) {
      const x = minX + (c / cols) * (maxX - minX);
      hRow.push(sampleTerrainY(x, z));
    }
    heights.push(hRow);
  }

  const grid: number[][] = [];
  const dx = (maxX - minX) / cols;
  const dz = (maxZ - minZ) / rows;
  for (let r = 0; r <= rows; r++) {
    const z = minZ + r * dz;
    const row: number[] = [];
    for (let c = 0; c <= cols; c++) {
      const x = minX + c * dx;
      const y = heights[r][c];
      const hL = heights[r][Math.max(0, c - 1)];
      const hR = heights[r][Math.min(cols, c + 1)];
      const hU = heights[Math.max(0, r - 1)][c];
      const hD = heights[Math.min(rows, r + 1)][c];
      const nx = -(hR - hL) / (2 * dx);
      const nz = -(hD - hU) / (2 * dz);
      // Calibrated linear PBR Riviera terrain: deep seabed -> coastal limestone quay -> Mediterranean olive hillside
      const elevT = Math.max(0, Math.min(1, y / 42));
      const col: [number, number, number, number] =
        y < 0.0
          ? [0.04, 0.08, 0.11, 1]
          : [0.23 - 0.12 * elevT, 0.22 - 0.06 * elevT, 0.19 - 0.12 * elevT, 1];
      row.push(mesh.addVertex(x, y, z, nx, 1.0, nz, (x - minX) / 40, (z - minZ) / 40, col));
    }
    grid.push(row);
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      mesh.addQuad(grid[r][c], grid[r + 1][c], grid[r + 1][c + 1], grid[r][c + 1]);
    }
  }
  return mesh;
}

/** Builds the iconic Tunnel Louis II with solid cliffside wall, concrete roof deck, harbor colonnade, and LED light bars. */
export function buildMonacoTunnelMeshes(
  stations: TrackStation[],
  tunnelIndices: Set<number>
): { tunnel: MeshBuilder; tunnelLights: MeshBuilder } {
  const tunnel = new MeshBuilder("Monaco_Tunnel", "M_Monaco_Tunnel");
  const tunnelLights = new MeshBuilder("Monaco_TunnelLights", "M_TunnelLights");
  const n = stations.length;
  const clearH = 6.2;
  const roofThick = 1.25;
  const sidePad = 1.85;
  const wallThick = 0.85;

  // Determine which side (left vs right) faces the sea (higher X / higher Z = harbor side!)
  const ordered = Array.from(tunnelIndices).sort((a, b) => a - b);
  if (ordered.length < 4) return { tunnel, tunnelLights };

  // Harbor side is on the LEFT or RIGHT of forward travel?
  // Tunnel runs roughly SW (Portier -> Nouvelle Chicane, decreasing X, increasing Z).
  // Facing SW, your LEFT hand points SE (MEDITERRANEAN SEA!), your RIGHT hand points NW (Fairmont cliff!).
  const midSt = stations[ordered[Math.floor(ordered.length / 2)]];
  const leftIsSea = midSt.rightDirX < 0 || midSt.rightDirZ < 0;
  const seaSign = leftIsSea ? -1 : 1;
  const cliffSign = -seaSign;

  let stepCount = 0;
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    if (!tunnelIndices.has(i) || !tunnelIndices.has(next)) continue;
    const a = stations[i];
    const b = stations[next];
    const halfWA = a.width * 0.5 + sidePad;
    const halfWB = b.width * 0.5 + sidePad;

    const cliffInA: [number, number, number] = [
      a.centerX + a.rightDirX * cliffSign * halfWA,
      a.elevation - 0.25,
      a.centerZ + a.rightDirZ * cliffSign * halfWA,
    ];
    const cliffInB: [number, number, number] = [
      b.centerX + b.rightDirX * cliffSign * halfWB,
      b.elevation - 0.25,
      b.centerZ + b.rightDirZ * cliffSign * halfWB,
    ];
    const cliffTopA: [number, number, number] = [cliffInA[0], a.elevation + clearH, cliffInA[2]];
    const cliffTopB: [number, number, number] = [cliffInB[0], b.elevation + clearH, cliffInB[2]];

    const seaInA: [number, number, number] = [
      a.centerX + a.rightDirX * seaSign * halfWA,
      a.elevation - 0.25,
      a.centerZ + a.rightDirZ * seaSign * halfWA,
    ];
    const seaInB: [number, number, number] = [
      b.centerX + b.rightDirX * seaSign * halfWB,
      b.elevation - 0.25,
      b.centerZ + b.rightDirZ * seaSign * halfWB,
    ];
    const seaTopA: [number, number, number] = [seaInA[0], a.elevation + clearH, seaInA[2]];
    const seaTopB: [number, number, number] = [seaInB[0], b.elevation + clearH, seaInB[2]];

    const roofTopCliffA: [number, number, number] = [
      cliffInA[0] + a.rightDirX * cliffSign * wallThick,
      a.elevation + clearH + roofThick,
      cliffInA[2] + a.rightDirZ * cliffSign * wallThick,
    ];
    const roofTopCliffB: [number, number, number] = [
      cliffInB[0] + b.rightDirX * cliffSign * wallThick,
      b.elevation + clearH + roofThick,
      cliffInB[2] + b.rightDirZ * cliffSign * wallThick,
    ];
    const roofTopSeaA: [number, number, number] = [
      seaInA[0] + a.rightDirX * seaSign * wallThick,
      a.elevation + clearH + roofThick,
      seaInA[2] + a.rightDirZ * seaSign * wallThick,
    ];
    const roofTopSeaB: [number, number, number] = [
      seaInB[0] + b.rightDirX * seaSign * wallThick,
      b.elevation + clearH + roofThick,
      seaInB[2] + b.rightDirZ * seaSign * wallThick,
    ];

    const darkWall: [number, number, number, number] = [0.42, 0.43, 0.45, 1];
    const ceilingCol: [number, number, number, number] = [0.32, 0.34, 0.37, 1];
    const roofExtCol: [number, number, number, number] = [0.76, 0.74, 0.70, 1];

    // 1. Solid inner cliff wall
    tunnel.addFlatQuad(cliffInA, cliffInB, cliffTopB, cliffTopA, [0, 0], [1, 0], [1, 1], [0, 1], darkWall);
    // 2. Underside of ceiling slab
    tunnel.addFlatQuad(cliffTopA, cliffTopB, seaTopB, seaTopA, [0, 0], [1, 0], [1, 1], [0, 1], ceilingCol);
    // 3. Exterior top terrace roof (strictly +Y Up!)
    addUpFlatQuad(
      tunnel,
      roofTopCliffA,
      roofTopCliffB,
      roofTopSeaB,
      roofTopSeaA,
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      roofExtCol
    );
    // 4. Exterior sea-facing roof fascia beam
    tunnel.addFlatQuad(seaTopA, seaTopB, roofTopSeaB, roofTopSeaA, [0, 0], [1, 0], [1, 1], [0, 1], roofExtCol);

    // 5. Harbor-side rhythmic concrete colonnade piers every 4 stations (~8 m) — real Mediterranean daylight slots!
    if (stepCount % 4 === 0) {
      const yaw = Math.atan2(a.fwdZ, a.fwdX);
      tunnel.addBox(
        seaInA[0] + a.rightDirX * seaSign * 0.45,
        a.elevation + clearH * 0.5,
        seaInA[2] + a.rightDirZ * seaSign * 0.45,
        1.5,
        clearH + 0.4,
        0.9,
        yaw,
        roofExtCol
      );
    }

    // 6. Overhead glowing warm-white LED light strips down the tunnel ceiling every 5 stations (~10 m)
    if (stepCount % 5 === 1) {
      const yaw = Math.atan2(a.fwdZ, a.fwdX);
      tunnelLights.addBox(a.centerX, a.elevation + clearH - 0.14, a.centerZ, 3.6, 0.14, 0.55, yaw);
    }
    stepCount++;
  }

  return { tunnel, tunnelLights };
}

/** Simple robust 2D ear-clipping triangulator for concave OSM building & pool footprints (in X,Z plane). */
function triangulatePolygonXZ(pts: Array<[number, number]>): Array<[number, number, number]> {
  const n = pts.length;
  if (n < 3) return [];
  // Compute signed area in (X, Z) — ensure consistent winding
  let area = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1];
  }
  if (Math.abs(area) < 0.25) return [];

  const idx = Array.from({ length: n }, (_, i) => i);
  if (area < 0) idx.reverse();

  const cross2 = (a: [number, number], b: [number, number], c: [number, number]) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

  const pointInTri = (p: [number, number], a: [number, number], b: [number, number], c: [number, number]) => {
    const c1 = cross2(a, b, p);
    const c2 = cross2(b, c, p);
    const c3 = cross2(c, a, p);
    return c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6;
  };

  const tris: Array<[number, number, number]> = [];
  let guard = n * n;
  while (idx.length > 3 && guard-- > 0) {
    let earFound = false;
    const m = idx.length;
    for (let i = 0; i < m; i++) {
      const iPrev = idx[(i - 1 + m) % m];
      const iCurr = idx[i];
      const iNext = idx[(i + 1) % m];
      const a = pts[iPrev],
        b = pts[iCurr],
        c = pts[iNext];
      if (cross2(a, b, c) <= 1e-6) continue;
      let containsAny = false;
      for (let k = 0; k < m; k++) {
        const ik = idx[k];
        if (ik === iPrev || ik === iCurr || ik === iNext) continue;
        if (pointInTri(pts[ik], a, b, c)) {
          containsAny = true;
          break;
        }
      }
      if (!containsAny) {
        tris.push([iPrev, iCurr, iNext]);
        idx.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) break;
  }
  if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

/** Deterministic Riviera facade & terracotta/limestone roof palette (physical linear PBR albedo for UE5). */
function monacoBuildingColors(b: OSMBuilding): {
  wall: [number, number, number, number];
  roof: [number, number, number, number];
} {
  const wallPalette: Array<[number, number, number, number]> = [
    [0.42, 0.34, 0.25, 1], // Warm Monte-Carlo limestone
    [0.48, 0.31, 0.16, 1], // Belle Époque ochre cream
    [0.37, 0.28, 0.21, 1], // Soft Riviera sandstone
    [0.24, 0.28, 0.33, 1], // Modern coastal tower glass/concrete
    [0.46, 0.24, 0.15, 1], // Mediterranean terracotta peach stucco
    [0.39, 0.35, 0.28, 1], // Pale travertine
  ];
  const roofPalette: Array<[number, number, number, number]> = [
    [0.30, 0.09, 0.04, 1], // Classic Riviera terracotta tile
    [0.24, 0.08, 0.04, 1], // Aged clay roof
    [0.14, 0.16, 0.18, 1], // Modern slate / gravel deck
    [0.10, 0.20, 0.19, 1], // Belle Époque verdigris / zinc
  ];
  const h = Math.abs(b.id * 2654435761) >>> 0;
  // Highlight Casino/Opera & Hotel de Paris
  const nm = (b.name ?? "").toLowerCase();
  if (nm.includes("casino") || nm.includes("opéra") || nm.includes("paris")) {
    return { wall: [0.50, 0.42, 0.29, 1], roof: [0.09, 0.27, 0.21, 1] };
  }
  if (b.heightMeters >= 34) {
    return { wall: [0.22, 0.26, 0.31, 1], roof: [0.14, 0.16, 0.19, 1] };
  }
  return {
    wall: wallPalette[h % wallPalette.length],
    roof: roofPalette[(h >>> 4) % roofPalette.length],
  };
}

/** Extrudes all real downloaded OpenStreetMap Monte-Carlo & La Condamine buildings onto the hillside. */
export function buildMonacoCityscape(
  osm: OSMCircuitContext | undefined,
  origin: WGS84Origin,
  stations: TrackStation[],
  sea: MonacoSeaClassifier,
  sampleTerrainY: (x: number, z: number) => number,
  tunnelIndices: Set<number>
): { buildings: MeshBuilder; roofs: MeshBuilder } {
  const buildings = new MeshBuilder("Monaco_Buildings", "M_Monaco_Buildings");
  const roofs = new MeshBuilder("Monaco_Roofs", "M_Monaco_Roofs");
  if (!osm?.buildings?.length) return { buildings, roofs };

  const stride = Math.max(1, Math.floor(stations.length / 420));
  const coarse: TrackStation[] = [];
  for (let i = 0; i < stations.length; i += stride) coarse.push(stations[i]);

  for (const b of osm.buildings) {
    // Strip closing duplicate & simplify tiny redundant edges (< 0.8 m)
    const rawPts = b.ring.map(([lon, lat]) => projectToGLTF(lon, lat, origin));
    if (rawPts.length > 2) {
      const f = rawPts[0],
        l = rawPts[rawPts.length - 1];
      if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.2) rawPts.pop();
    }
    const pts: Array<[number, number]> = [];
    for (const p of rawPts) {
      if (pts.length === 0 || Math.hypot(p[0] - pts[pts.length - 1][0], p[1] - pts[pts.length - 1][1]) >= 0.8) {
        pts.push(p);
      }
    }
    if (pts.length < 3 || pts.length > 64) continue;

    let cx = 0,
      cz = 0;
    for (const p of pts) {
      cx += p[0];
      cz += p[1];
    }
    cx /= pts.length;
    cz /= pts.length;

    // Limit cityscape to 880 m radius around circuit for crisp performance & tight GLB bounds
    if (cx < -550 || cx > 1150 || cz < -1050 || cz > 650) continue;
    if (sea.isSea(cx, cz)) continue;

    // Check EVERY vertex & edge midpoint against ALL nearby road stations so no large polygon
    // (such as Fairmont terraces) can clip across an open road or hang inside Tunnel Louis II!
    const samples: Array<[number, number]> = [[cx, cz], ...pts];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i],
        bn = pts[(i + 1) % pts.length];
      samples.push([0.5 * (a[0] + bn[0]), 0.5 * (a[1] + bn[1])]);
    }

    let clipsOpenRoad = false;
    let clipsTunnel = false;
    let tunnelClearRoofY = -Infinity;
    for (const st of coarse) {
      if (Math.abs(st.centerX - cx) > 120 || Math.abs(st.centerZ - cz) > 120) continue;
      const limit = st.width * 0.5 + 3.8;
      const limitSq = limit * limit;
      for (const [sx, sz] of samples) {
        const dx = st.centerX - sx,
          dz = st.centerZ - sz;
        if (dx * dx + dz * dz < limitSq) {
          if (tunnelIndices.has(st.index)) {
            clipsTunnel = true;
            tunnelClearRoofY = Math.max(tunnelClearRoofY, st.elevation + 7.6);
          } else {
            clipsOpenRoad = true;
            break;
          }
        }
      }
      if (clipsOpenRoad) break;
    }

    if (clipsOpenRoad) continue; // Never obstruct open-air racetrack, kerbs, or tunnel portals!

    let baseY: number;
    if (clipsTunnel) {
      if (b.heightMeters < 12) continue;
      // Fairmont Monte Carlo & terraces sit cleanly ABOVE the Tunnel Louis II concrete roof slab!
      baseY = tunnelClearRoofY;
    } else {
      baseY = Math.max(0.6, sampleTerrainY(cx, cz));
    }

    const tris = triangulatePolygonXZ(pts);
    if (tris.length === 0) continue;

    const topY = baseY + Math.max(4, Math.min(72, b.heightMeters));
    const skirtY = clipsTunnel ? baseY : baseY - 3.5; // Embed hillside skirt on slopes, NEVER drop below tunnel roof!
    const { wall, roof } = monacoBuildingColors(b);

    // Side facade quads
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const bn = pts[(i + 1) % pts.length];
      const edgeLen = Math.hypot(bn[0] - a[0], bn[1] - a[1]);
      buildings.addFlatQuad(
        [a[0], skirtY, a[1]],
        [bn[0], skirtY, bn[1]],
        [bn[0], topY, bn[1]],
        [a[0], topY, a[1]],
        [0, 0],
        [edgeLen / 6, 0],
        [edgeLen / 6, (topY - skirtY) / 6],
        [0, (topY - skirtY) / 6],
        wall
      );
    }

    // Roof cap triangles (guaranteed strictly +Y Up!)
    for (const [ia, ib, ic] of tris) {
      const pa = pts[ia],
        pb = pts[ib],
        pc = pts[ic];
      const ny = (pb[1] - pa[1]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[1] - pa[1]);
      const p1 = ny >= 0 ? pb : pc;
      const p2 = ny >= 0 ? pc : pb;
      const v0 = roofs.addVertex(pa[0], topY, pa[1], 0, 1, 0, pa[0] / 12, pa[1] / 12, roof);
      const v1 = roofs.addVertex(p1[0], topY, p1[1], 0, 1, 0, p1[0] / 12, p1[1] / 12, roof);
      const v2 = roofs.addVertex(p2[0], topY, p2[1], 0, 1, 0, p2[0] / 12, p2[1] / 12, roof);
      roofs.addTriangle(v0, v1, v2);
    }
  }

  return { buildings, roofs };
}

/** Builds Port Hercule Mediterranean Sea, OSM piers, Stade Nautique Rainier III Swimming Pool, and moored superyachts. */
export function buildMonacoHarborAndLandmarks(
  osm: OSMCircuitContext | undefined,
  origin: WGS84Origin,
  stations: TrackStation[],
  sea: MonacoSeaClassifier
): MeshBuilder[] {
  const harborWater = new MeshBuilder("Monaco_HarborWater", "M_Harbor_Water");
  const harborPiers = new MeshBuilder("Monaco_HarborPiers", "M_Harbor_Pier");
  const poolMesh = new MeshBuilder("Monaco_SwimmingPool", "M_Pool_Water");
  const yachts = new MeshBuilder("Monaco_Superyachts", "M_Yacht_Hull");

  // 1. Mediterranean Sea plane at exact sea level y = 0.0 m (subdivided for clean vertex fog & specular)
  const wMinX = -420,
    wMaxX = 1280,
    wMinZ = -1080,
    wMaxZ = 780;
  const wCols = 24,
    wRows = 24;
  const wGrid: number[][] = [];
  for (let r = 0; r <= wRows; r++) {
    const z = wMinZ + (r / wRows) * (wMaxZ - wMinZ);
    const row: number[] = [];
    for (let c = 0; c <= wCols; c++) {
      const x = wMinX + (c / wCols) * (wMaxX - wMinX);
      row.push(harborWater.addVertex(x, 0.0, z, 0, 1, 0, (x - wMinX) / 40, (z - wMinZ) / 40));
    }
    wGrid.push(row);
  }
  for (let r = 0; r < wRows; r++) {
    for (let c = 0; c < wCols; c++) {
      harborWater.addQuad(wGrid[r][c], wGrid[r + 1][c], wGrid[r + 1][c + 1], wGrid[r][c + 1]);
    }
  }

  // 2. Real OSM Port Hercule Piers extruded cleanly above sea level (+1.35 m)
  const pierCol: [number, number, number, number] = [0.76, 0.74, 0.70, 1];
  for (const pier of osm?.piers ?? []) {
    const pts = pier.coords.map(([lon, lat]) => projectToGLTF(lon, lat, origin));
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i],
        b = pts[i + 1];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1.5 || len > 350) continue;
      const mx = 0.5 * (a[0] + b[0]),
        mz = 0.5 * (a[1] + b[1]);
      if (mx < -320 || mx > 900 || mz < -700 || mz > 550) continue;
      const yaw = Math.atan2(b[1] - a[1], b[0] - a[0]);
      harborPiers.addBox(mx, 0.0, mz, len, 2.7, 3.8, yaw, pierCol);
    }
  }

  // 3. Real OSM Stade Nautique Rainier III Olympic Swimming Pool right beside the Swimming Pool Chicane!
  let poolBuilt = false;
  for (const p of osm?.pools ?? []) {
    const pts = p.ring.map(([lon, lat]) => projectToGLTF(lon, lat, origin));
    if (pts.length > 2) {
      const f = pts[0],
        l = pts[pts.length - 1];
      if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.2) pts.pop();
    }
    if (pts.length < 3) continue;
    const cx = pts.reduce((a, v) => a + v[0], 0) / pts.length;
    const cz = pts.reduce((a, v) => a + v[1], 0) / pts.length;
    // Focus on the iconic harbor-side Olympic Swimming Pool near (58, 32)
    if (Math.hypot(cx - 58, cz - 32) > 90) continue;
    const st = nearestStation(cx, cz, stations);
    const poolY = Math.max(1.3, st.elevation - 0.15);
    const tris = triangulatePolygonXZ(pts);
    for (const [ia, ib, ic] of tris) {
      const pa = pts[ia],
        pb = pts[ib],
        pc = pts[ic];
      const ny = (pb[1] - pa[1]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[1] - pa[1]);
      const p1 = ny >= 0 ? pb : pc;
      const p2 = ny >= 0 ? pc : pb;
      const v0 = poolMesh.addVertex(pa[0], poolY, pa[1], 0, 1, 0, 0, 0);
      const v1 = poolMesh.addVertex(p1[0], poolY, p1[1], 0, 1, 0, 1, 0);
      const v2 = poolMesh.addVertex(p2[0], poolY, p2[1], 0, 1, 0, 1, 1);
      poolMesh.addTriangle(v0, v1, v2);
    }
    poolBuilt = true;
  }
  if (!poolBuilt) {
    addUpFlatQuad(poolMesh, [44, 1.8, 6], [44, 1.8, 58], [72, 1.8, 58], [72, 1.8, 6], [0, 0], [0, 1], [1, 1], [1, 0]);
  }

  // 4. 26 Moored Multi-Deck Monaco Superyachts strictly inside Port Hercule open harbor water!
  const yachtCandidates: Array<[number, number, number, number]> = [
    // Along Quai Rainier / Tabac / Swimming Pool waterfront (facing east into Port Hercule)
    [168, -140, 0.12, 34],
    [172, -102, 0.08, 30],
    [176, -64, 0.05, 36],
    [182, -26, 0.02, 28],
    [186, 12, -0.05, 38],
    [192, 52, -0.08, 32],
    [196, 92, -0.10, 35],
    // Along northern Quai des États-Unis / Nouvelle Chicane waterfront (facing south into Port Hercule)
    [235, -172, 1.48, 36],
    [275, -168, 1.52, 42],
    [318, -162, 1.55, 38],
    [362, -155, 1.50, 46],
    [408, -148, 1.45, 40],
    // Mid-harbor mega-yachts moored at Port Hercule berths
    [265, -75, 0.20, 44],
    [315, -55, 0.18, 50],
    [368, -42, 0.15, 48],
    [420, -28, 0.10, 56],
    [278, 22, -0.12, 42],
    [332, 34, -0.15, 48],
    [386, 46, -0.18, 52],
    [442, 56, -0.22, 46],
    [292, 102, -0.20, 38],
    [350, 110, -0.25, 44],
    // Outer breakwater superyachts
    [505, -80, -0.75, 62],
    [555, -25, -0.82, 58],
    [595, -145, -0.60, 54],
    [645, -90, -0.70, 66],
  ];

  const deckAccent: [number, number, number, number] = [0.22, 0.27, 0.34, 1];
  const whiteHull: [number, number, number, number] = [0.96, 0.96, 0.97, 1];
  for (const [yx, yz, yaw, len] of yachtCandidates) {
    if (!sea.isSea(yx, yz)) continue;
    const st = nearestStation(yx, yz, stations);
    if (Math.hypot(st.centerX - yx, st.centerZ - yz) < 28) continue;
    const beam = Math.max(5.5, len * 0.2);
    // Main white hull
    yachts.addBox(yx, 1.15, yz, len, 2.3, beam, yaw, whiteHull);
    // Mid superstructure deck
    yachts.addBox(yx - Math.cos(yaw) * len * 0.08, 3.2, yz - Math.sin(yaw) * len * 0.08, len * 0.62, 2.0, beam * 0.78, yaw, whiteHull);
    // Dark tinted bridge glass band
    yachts.addBox(yx - Math.cos(yaw) * len * 0.05, 4.75, yz - Math.sin(yaw) * len * 0.05, len * 0.38, 1.3, beam * 0.62, yaw, deckAccent);
  }

  return [harborWater, harborPiers, poolMesh, yachts];
}
