#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { bakeTrackToUE5GLB, type BakedTrackManifest } from "../src/ue5-track-baker";

function buildImportGuide(m: BakedTrackManifest): string {
  return `# Unreal Engine 5.5 (Apple Silicon Metal) Import Guide — \`${m.circuitID}\`

100% offline procedural 3D circuit baked directly from Stint's measured track surface and telemetry elevation.

## Generated Assets
- **3D Circuit Mesh**: \`${m.circuitID}-track.glb\` (${(m.glbBytes / 1024 / 1024).toFixed(2)} MB, SHA-256 \`${m.glbSHA256.slice(0, 16)}…\`)
- **Georeference & Camera Manifest**: \`${m.circuitID}-track-manifest.json\`
- **Lap Length**: \`${m.lapLengthMeters} m\` across \`${m.stationCount}\` stations
- **Elevation**: \`${m.elevationSource}\` (range \`${m.elevationRangeMeters.min} m .. ${m.elevationRangeMeters.max} m\`, span \`${m.elevationRangeMeters.span} m\`)
- **3D Beveled Kerbs**: \`${m.kerbCount}\` reviewed kerb strips

## Step-by-Step UE 5.5 Import (Apple Silicon Mac)

1. Open Unreal Engine **5.5+** on macOS (Metal) and create or open \`unreal/StintUE5\`.
2. Drag \`${m.circuitID}-track.glb\` into \`Content/Tracks/${m.circuitID}/\`.
3. In the **Interchange glTF Import Dialog**:
   - **Import as Scene / Actors** (or keep **Combine Meshes = OFF** so each layer stays its own StaticMesh for collision & material swaps).
   - **Convert Scene**: ON, **Force Front X Axis**: **OFF** (preserves exact \`X = East\`, \`Y = South\`, \`Z = Up\` alignment with the \`WGS84ToUE5\` formula and broadcast camera manifest below; if your project pipeline enables \`Force Front X Axis = ON\`, rotate the imported root actor \`Yaw = +90°\` or apply \`(X_ue = Y_cm, Y_ue = -X_cm)\`).
   - **Build Nanite**: Enable on \`Track_Asphalt\`, \`Track_Barriers\`, \`Terrain_Ground\`, and \`Miami_HardRockStadium\` (leave OFF on translucent \`Track_CatchFences\`).
   - **Generate Lightmap UVs**: ON (UV Channel 1; Channel 0 holds our longitudinal distance UVs).
   - **Vertex Color Import Option**: **Replace** (preserves asphalt racing-line rubber/wetness masks in \`R\`/\`G\` and alternating kerb stripe colors!).
   - Place all imported actors at World Transform \`(0, 0, 0)\` — Start/Finish sits at exact Unreal world origin!

## Material Slot Upgrade Map

| Slot Name | Vertices | Triangles | Suggested UE5 Master Material Upgrade |
| --- | ---: | ---: | --- |
${m.layers.map((l) => `| \`${l.material}\` (\`${l.name}\`) | ${l.vertices.toLocaleString()} | ${l.triangles.toLocaleString()} | ${materialHint(l.material)} |`).join("\n")}

## Coordinate Conversion Formula (\`.stintpack\` → UE5)

Use the exact origin stored in \`${m.circuitID}-track-manifest.json\`:
- \`OriginLat = ${m.origin.latitude}\`
- \`OriginLon = ${m.origin.longitude}\`
- \`LatMetersPerDeg = ${m.origin.latMetersPerDeg.toFixed(6)}\`
- \`LonMetersPerDeg = ${m.origin.lonMetersPerDeg.toFixed(6)}\`

\`\`\`cpp
// Convert any .stintpack WGS-84 (Lat, Lon) to Unreal Engine 5 cm (X=East, Y=South, Z=Up):
FVector WGS84ToUE5(double Lat, double Lon, double ElevationMeters = 0.0) {
    const double X_cm = (Lon - OriginLon) * LonMetersPerDeg * 100.0;
    const double Y_cm = -(Lat - OriginLat) * LatMetersPerDeg * 100.0;
    const double Z_cm = ElevationMeters * 100.0;
    return FVector(X_cm, Y_cm, Z_cm);
}
\`\`\`

## Apple Silicon Metal Recommended Project Settings
- **Default RHI**: Metal (macOS)
- **Anti-Aliasing**: TSR (Temporal Super Resolution)
- **Global Illumination**: Lumen Software Ray Tracing (smooth 60+ fps on M2/M3/M4 Pro/Max)
- **Reflections**: Lumen Reflections (gives realistic wet-asphalt reflections when \`MPC_RaceWeather.Wetness > 0\`)
`;
}

function materialHint(material: string): string {
  switch (material) {
    case "M_Asphalt_Main":
      return "PBR Asphalt + WorldAligned aggregate normal + VertexColor.R rubber groove + MPC_RaceWeather Wetness puddle roughness";
    case "M_Kerb_Miami":
      return "Multiply VertexColor (exact red/white stripe bands) with subtle concrete bump & rubber scuff mask";
    case "M_WhiteLine_Edge":
    case "M_StartGrid":
      return "High-roughness painted road thermo-plastic using VertexColor";
    case "M_Apron_Turquoise":
      return "Miami teal painted tarmac (#00ADC7) + subtle Wetness reflection response";
    case "M_Apron_Concrete":
      return "Monaco street curb concrete + sidewalk paver normal";
    case "M_Monaco_Tunnel":
      return "Concrete tunnel walls/ceiling with subtle exhaust soot weathering";
    case "M_TunnelLights":
      return "Warm-white Emissive LED overhead tunnel light strips (Lumen emissive illumination!)";
    case "M_Monaco_Buildings":
      return "Multiply VertexColor (Monte-Carlo limestone/ochre) + procedural architectural window grid";
    case "M_Monaco_Roofs":
      return "Multiply VertexColor (Riviera terracotta/slate) + tiled roof bump";
    case "M_Harbor_Water":
    case "M_Pool_Water":
    case "M_Marina_Water":
      return "SingleLayerWater or glossy rippled Mediterranean water shader";
    case "M_Harbor_Pier":
      return "Weathered concrete quay seawall & harbor timber bollards";
    case "M_Barrier_Concrete":
      return "Tri-planar concrete + weathering grime near base";
    case "M_CatchFence":
      return "Masked/Translucent chain-link wire pattern";
    case "M_StartLights":
      return "Dynamic Emissive scalar driven by RaceControl lights-out state";
    case "M_Terrain_Ground":
      return "Landscape/grass + coastal asphalt parking lot blend";
    default:
      return "Standard PBR architectural material";
  }
}

async function main() {
  const args = process.argv.slice(2);
  const circuitID = (args.find((a) => !a.startsWith("-")) ?? "miami").toLowerCase();
  const spacingArgIdx = args.indexOf("--spacing");
  const spacing = spacingArgIdx >= 0 && args[spacingArgIdx + 1] ? Number(args[spacingArgIdx + 1]) : 2.0;

  const repoRoot = resolve(import.meta.dir, "../..");
  const resourcesDir = join(repoRoot, "apple/Stint/Resources");
  const surfacePath = join(resourcesDir, `${circuitID}.surface.geojson`);
  const centerlinePath = join(resourcesDir, `${circuitID}.geojson`);
  const openF1Path = join(repoRoot, `telemetry/geometry/imagery/_openf1/${circuitID}_lap.json`);
  const osmPath = join(repoRoot, `telemetry/geometry/imagery/_osm/${circuitID}_osm.json`);

  if (!existsSync(surfacePath)) {
    console.error(`Missing surface GeoJSON: ${surfacePath}`);
    process.exit(1);
  }

  const surfaceGeoJSON = JSON.parse(await readFile(surfacePath, "utf8"));
  const centerlineGeoJSON = existsSync(centerlinePath) ? JSON.parse(await readFile(centerlinePath, "utf8")) : undefined;
  const openF1Lap = existsSync(openF1Path) ? JSON.parse(await readFile(openF1Path, "utf8")) : undefined;
  const osmContext = existsSync(osmPath) ? JSON.parse(await readFile(osmPath, "utf8")) : undefined;

  const t0 = performance.now();
  const { glb, manifest } = bakeTrackToUE5GLB({
    circuitID,
    surfaceGeoJSON,
    centerlineGeoJSON,
    openF1Lap,
    osmContext,
    stationSpacingMeters: spacing,
  });
  const dt = performance.now() - t0;

  const outDir = join(repoRoot, "unreal/Assets", circuitID);
  await mkdir(outDir, { recursive: true });
  const glbPath = join(outDir, `${circuitID}-track.glb`);
  const manifestPath = join(outDir, `${circuitID}-track-manifest.json`);
  const guidePath = join(outDir, "UE5_IMPORT_GUIDE.md");

  await writeFile(glbPath, glb);
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await writeFile(guidePath, buildImportGuide(manifest));

  const totalVerts = manifest.layers.reduce((a, l) => a + l.vertices, 0);
  const totalTris = manifest.layers.reduce((a, l) => a + l.triangles, 0);
  console.log(`Baked ${circuitID} for Unreal Engine 5 in ${dt.toFixed(0)} ms:`);
  console.log(`  GLB:      ${glbPath} (${(glb.byteLength / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`  Manifest: ${manifestPath}`);
  console.log(`  Guide:    ${guidePath}`);
  console.log(`  Geometry: ${manifest.layers.length} layers · ${totalVerts.toLocaleString()} vertices · ${totalTris.toLocaleString()} triangles`);
  console.log(`  Elevation: ${manifest.elevationSource} (span ${manifest.elevationRangeMeters.span} m)`);
  console.log(`  Kerbs:    ${manifest.kerbCount} 3D beveled strips · ${manifest.broadcastCameras.length} broadcast cameras`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
