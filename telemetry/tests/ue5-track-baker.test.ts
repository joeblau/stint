import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { encodeGLB, inspectGLB, MeshBuilder } from "../src/gltf-writer";
import { bakeTrackToUE5GLB } from "../src/ue5-track-baker";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function decodeGLBMesh(glb: Uint8Array, meshName: string): { positions: Float32Array; indices: Uint32Array } {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const meta = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)));
  const binOff = 20 + jsonLen + 8;

  const mesh = meta.meshes.find((m: { name: string }) => m.name === meshName);
  if (!mesh) throw new Error(`Mesh ${meshName} not found in GLB`);

  const prim = mesh.primitives[0];
  const posAcc = meta.accessors[prim.attributes.POSITION];
  const posBV = meta.bufferViews[posAcc.bufferView];
  const posStart = binOff + (posBV.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
  const positions = new Float32Array(posAcc.count * 3);
  for (let i = 0; i < positions.length; i++) {
    positions[i] = view.getFloat32(posStart + i * 4, true);
  }

  const idxAcc = meta.accessors[prim.indices];
  const idxBV = meta.bufferViews[idxAcc.bufferView];
  const idxStart = binOff + (idxBV.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
  const indices = new Uint32Array(idxAcc.count);
  for (let i = 0; i < indices.length; i++) {
    indices[i] = view.getUint32(idxStart + i * 4, true);
  }
  return { positions, indices };
}

function countHorizontalWinding(positions: Float32Array, indices: Uint32Array): { up: number; down: number; nonFinite: number } {
  let nonFinite = 0;
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) nonFinite++;
  }
  let up = 0;
  let down = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ux = positions[ib] - positions[ia];
    const uy = positions[ib + 1] - positions[ia + 1];
    const uz = positions[ib + 2] - positions[ia + 2];
    const vx = positions[ic] - positions[ia];
    const vy = positions[ic + 1] - positions[ia + 1];
    const vz = positions[ic + 2] - positions[ia + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const mag = Math.hypot(nx, ny, nz);
    if (mag > 1e-8) {
      const nyNorm = ny / mag;
      if (Math.abs(nyNorm) > 0.5) {
        if (nyNorm > 0) up++;
        else down++;
      }
    }
  }
  return { up, down, nonFinite };
}

describe("glTF 2.0 binary GLB writer", () => {
  test("encodes spec-compliant 4-byte aligned GLB with bounds, normals, UVs, and PBR materials", () => {
    const mesh = new MeshBuilder("TestQuad", "M_Test");
    mesh.addFlatQuad(
      [0, 0, 0],
      [0, 0, 10],
      [10, 0, 10],
      [10, 0, 0],
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 0],
      [1, 0.2, 0.2, 1]
    );
    const glb = encodeGLB(
      [mesh.toData()],
      [{ name: "M_Test", baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.6 }],
      "UnitTest"
    );

    expect(glb.byteLength % 4).toBe(0);
    const info = inspectGLB(glb);
    expect(info.version).toBe(2);
    expect(info.totalBytes).toBe(glb.byteLength);
    expect(info.binBytes % 4).toBe(0);
    expect(info.json.asset.version).toBe("2.0");
    expect(info.json.meshes.length).toBe(1);
    expect(info.json.materials.length).toBe(1);
    const posAcc = info.json.accessors[info.json.meshes[0].primitives[0].attributes.POSITION];
    expect(posAcc.count).toBe(4);
    expect(posAcc.min).toEqual([0, 0, 0]);
    expect(posAcc.max).toEqual([10, 0, 10]);

    const decoded = decodeGLBMesh(glb, "TestQuad");
    const winding = countHorizontalWinding(decoded.positions, decoded.indices);
    expect(winding.nonFinite).toBe(0);
    expect(winding.up).toBe(2);
    expect(winding.down).toBe(0);
  });
});

describe("UE5 offline track baker", () => {
  test("bakes Miami International Autodrome with 14 layers, real 2026 elevation, 100% +Y surface winding, and clear landmarks", () => {
    const surfacePath = resolve(REPO_ROOT, "apple/Stint/Resources/miami.surface.geojson");
    const centerlinePath = resolve(REPO_ROOT, "apple/Stint/Resources/miami.geojson");
    const openF1Path = resolve(REPO_ROOT, "telemetry/geometry/imagery/_openf1/miami_lap.json");
    expect(existsSync(surfacePath)).toBe(true);

    const surfaceGeoJSON = JSON.parse(readFileSync(surfacePath, "utf8"));
    const centerlineGeoJSON = JSON.parse(readFileSync(centerlinePath, "utf8"));
    const openF1Lap = existsSync(openF1Path) ? JSON.parse(readFileSync(openF1Path, "utf8")) : undefined;

    const result = bakeTrackToUE5GLB({
      circuitID: "miami",
      surfaceGeoJSON,
      centerlineGeoJSON,
      openF1Lap,
      stationSpacingMeters: 2.0,
    });

    const { glb, manifest, stations } = result;
    const info = inspectGLB(glb);
    expect(info.version).toBe(2);
    expect(info.totalBytes).toBe(glb.byteLength);
    expect(info.json.meshes.length).toBe(14);
    expect(manifest.offline).toBe(true);
    expect(manifest.lapLengthMeters).toBeGreaterThan(5350);
    expect(manifest.lapLengthMeters).toBeLessThan(5480);
    expect(manifest.kerbCount).toBe(26);
    expect(manifest.broadcastCameras.length).toBe(20);

    // Verify all 14 Miami layers are present
    const layerNames = new Set(manifest.layers.map((l) => l.name));
    for (const expected of [
      "Track_Asphalt",
      "Track_WhiteLines",
      "Track_StartGrid",
      "Track_Kerbs",
      "Track_TurquoiseAprons",
      "Track_Barriers",
      "Track_CatchFences",
      "Track_StartGantry",
      "Track_StartLights",
      "Terrain_Ground",
      "Miami_HardRockStadium",
      "Miami_StadiumRoof",
      "Miami_MarinaWater",
      "Miami_MarinaYachts",
    ]) {
      expect(layerNames.has(expected)).toBe(true);
    }

    // Verify real 2026 OpenF1 elevation fit when cached lap is present
    if (openF1Lap) {
      expect(manifest.elevationSource).toContain("OpenF1");
      expect(manifest.elevationRangeMeters.span).toBeGreaterThan(2.0);
      expect(manifest.elevationRangeMeters.span).toBeLessThan(8.0);
      // Max grade around the lap must remain smooth (no vertical spikes)
      const ds = manifest.lapLengthMeters / stations.length;
      let maxGrade = 0;
      for (let i = 0; i < stations.length; i++) {
        const next = stations[(i + 1) % stations.length];
        maxGrade = Math.max(maxGrade, Math.abs(next.elevation - stations[i].elevation) / ds);
      }
      expect(maxGrade).toBeLessThan(0.12);
    }

    // Verify 100% +Y upward winding & finite positions on EVERY ground/road surface layer
    for (const surfaceLayer of [
      "Track_Asphalt",
      "Track_WhiteLines",
      "Track_StartGrid",
      "Track_Kerbs",
      "Track_TurquoiseAprons",
      "Terrain_Ground",
      "Miami_MarinaWater",
    ]) {
      const decoded = decodeGLBMesh(glb, surfaceLayer);
      const w = countHorizontalWinding(decoded.positions, decoded.indices);
      expect(w.nonFinite).toBe(0);
      expect(w.up).toBeGreaterThan(0);
      expect(w.down).toBe(0);
    }

    // Verify UE5 camera conversion matches glTF -> UE5 (X*100, Z*100, Y*100)
    for (const cam of manifest.broadcastCameras) {
      expect(cam.ue5PositionCm[0]).toBeCloseTo(cam.gltfPositionMeters[0] * 100, 0);
      expect(cam.ue5PositionCm[1]).toBeCloseTo(cam.gltfPositionMeters[2] * 100, 0);
      expect(cam.ue5PositionCm[2]).toBeCloseTo(cam.gltfPositionMeters[1] * 100, 0);
    }

    // Verify Miami Marina sits strictly clear of the track asphalt
    const marina = decodeGLBMesh(glb, "Miami_MarinaWater");
    for (let i = 0; i < marina.positions.length; i += 3) {
      const mx = marina.positions[i];
      const mz = marina.positions[i + 2];
      let minD = Infinity;
      for (let s = 0; s < stations.length; s += 5) {
        const d = Math.hypot(stations[s].centerX - mx, stations[s].centerZ - mz);
        if (d < minD) minD = d;
      }
      expect(minD).toBeGreaterThan(15);
    }

    // Verify offline terrain stays below the asphalt corridor (never pokes through the track)
    const terrain = decodeGLBMesh(glb, "Terrain_Ground");
    for (let s = 0; s < stations.length; s += 50) {
      const st = stations[s];
      let bestTerrainY = -Infinity;
      let bestD = Infinity;
      for (let i = 0; i < terrain.positions.length; i += 3) {
        const d = Math.hypot(terrain.positions[i] - st.centerX, terrain.positions[i + 2] - st.centerZ);
        if (d < bestD) {
          bestD = d;
          bestTerrainY = terrain.positions[i + 1];
        }
      }
      expect(bestTerrainY).toBeLessThan(st.elevation - 0.15);
    }
  });

  test("generalizes cleanly to non-Miami circuits without emitting Miami landmarks", () => {
    // Build a clean synthetic 2-ring elliptical test circuit
    const outer: number[][] = [];
    const inner: number[][] = [];
    const N = 160;
    const baseLat = 45.62;
    const baseLon = 9.28;
    for (let i = 0; i <= N; i++) {
      const th = (i / N) * Math.PI * 2;
      const rxOut = 0.0045;
      const ryOut = 0.0025;
      const rxIn = 0.0043;
      const ryIn = 0.00235;
      outer.push([baseLon + Math.cos(th) * rxOut, baseLat + Math.sin(th) * ryOut]);
      inner.push([baseLon + Math.cos(-th) * rxIn, baseLat + Math.sin(-th) * ryIn]);
    }
    const syntheticSurface = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { kind: "road_surface" },
          geometry: { type: "Polygon", coordinates: [outer, inner] },
        },
      ],
    };

    const result = bakeTrackToUE5GLB({
      circuitID: "synthetic_oval",
      surfaceGeoJSON: syntheticSurface,
      stationSpacingMeters: 4.0,
    });

    const layerNames = new Set(result.manifest.layers.map((l) => l.name));
    expect(layerNames.has("Track_Asphalt")).toBe(true);
    expect(layerNames.has("Track_Barriers")).toBe(true);
    expect(layerNames.has("Terrain_Ground")).toBe(true);
    expect(layerNames.has("Miami_HardRockStadium")).toBe(false);
    expect(layerNames.has("Miami_MarinaWater")).toBe(false);
    expect(result.manifest.elevationSource).toBe("flat (0 m)");

    const asphalt = decodeGLBMesh(result.glb, "Track_Asphalt");
    const w = countHorizontalWinding(asphalt.positions, asphalt.indices);
    expect(w.up).toBeGreaterThan(0);
    expect(w.down).toBe(0);
  });

  test("bakes Circuit de Monaco with 41 m real elevation, Tunnel Louis II, OSM Monte-Carlo cityscape, Port Hercule harbor, and 100% +Y surface winding", () => {
    const surfacePath = resolve(REPO_ROOT, "apple/Stint/Resources/monaco.surface.geojson");
    const centerlinePath = resolve(REPO_ROOT, "apple/Stint/Resources/monaco.geojson");
    const openF1Path = resolve(REPO_ROOT, "telemetry/geometry/imagery/_openf1/monaco_lap.json");
    const osmPath = resolve(REPO_ROOT, "telemetry/geometry/imagery/_osm/monaco_osm.json");
    expect(existsSync(surfacePath)).toBe(true);

    const surfaceGeoJSON = JSON.parse(readFileSync(surfacePath, "utf8"));
    const centerlineGeoJSON = JSON.parse(readFileSync(centerlinePath, "utf8"));
    const openF1Lap = existsSync(openF1Path) ? JSON.parse(readFileSync(openF1Path, "utf8")) : undefined;
    const osmContext = existsSync(osmPath) ? JSON.parse(readFileSync(osmPath, "utf8")) : undefined;

    const result = bakeTrackToUE5GLB({
      circuitID: "monaco",
      surfaceGeoJSON,
      centerlineGeoJSON,
      openF1Lap,
      osmContext,
      stationSpacingMeters: 2.0,
    });

    const { glb, manifest, stations } = result;
    const info = inspectGLB(glb);
    expect(info.version).toBe(2);
    expect(manifest.offline).toBe(true);
    expect(manifest.lapLengthMeters).toBeGreaterThan(3280);
    expect(manifest.lapLengthMeters).toBeLessThan(3380);
    expect(manifest.kerbCount).toBeGreaterThan(20);
    expect(manifest.broadcastCameras.length).toBe(20);
    expect(manifest.broadcastCameras[0].name).toContain("Boulevard Albert 1er");

    // Verify all 18 Monaco layers are present
    const layerNames = new Set(manifest.layers.map((l) => l.name));
    for (const expected of [
      "Track_Asphalt",
      "Track_WhiteLines",
      "Track_StartGrid",
      "Track_Kerbs",
      "Track_StreetAprons",
      "Track_Barriers",
      "Track_CatchFences",
      "Track_StartGantry",
      "Track_StartLights",
      "Terrain_Ground",
      "Monaco_Tunnel",
      "Monaco_TunnelLights",
      "Monaco_HarborWater",
      "Monaco_SwimmingPool",
      "Monaco_Superyachts",
    ]) {
      expect(layerNames.has(expected)).toBe(true);
    }
    if (osmContext) {
      expect(layerNames.has("Monaco_Buildings")).toBe(true);
      expect(layerNames.has("Monaco_Roofs")).toBe(true);
      expect(layerNames.has("Monaco_HarborPiers")).toBe(true);
    }

    // Verify real ~41 m elevation climb from Port Hercule (+2.2 m) up to Casino Square (+43 m)
    if (openF1Lap) {
      expect(manifest.elevationSource).toContain("OpenF1");
      expect(manifest.elevationRangeMeters.min).toBeGreaterThanOrEqual(2.0);
      expect(manifest.elevationRangeMeters.span).toBeGreaterThan(35.0);
      expect(manifest.elevationRangeMeters.span).toBeLessThan(48.0);
    }

    // Verify 100% +Y upward winding & finite vertices on every horizontal surface layer
    for (const surfaceLayer of [
      "Track_Asphalt",
      "Track_WhiteLines",
      "Track_StartGrid",
      "Track_Kerbs",
      "Track_StreetAprons",
      "Terrain_Ground",
      "Monaco_HarborWater",
      "Monaco_SwimmingPool",
      ...(osmContext ? ["Monaco_Roofs"] : []),
    ]) {
      const decoded = decodeGLBMesh(glb, surfaceLayer);
      const w = countHorizontalWinding(decoded.positions, decoded.indices);
      expect(w.nonFinite).toBe(0);
      expect(w.up).toBeGreaterThan(0);
      expect(w.down).toBe(0);
    }

    // Verify hillside terrain stays below road asphalt across sampled stations
    const terrain = decodeGLBMesh(glb, "Terrain_Ground");
    for (let s = 0; s < stations.length; s += 40) {
      const st = stations[s];
      let bestTerrainY = -Infinity;
      let bestD = Infinity;
      for (let i = 0; i < terrain.positions.length; i += 3) {
        const d = Math.hypot(terrain.positions[i] - st.centerX, terrain.positions[i + 2] - st.centerZ);
        if (d < bestD) {
          bestD = d;
          bestTerrainY = terrain.positions[i + 1];
        }
      }
      expect(bestTerrainY).toBeLessThan(st.elevation - 0.15);
    }
  });
});
