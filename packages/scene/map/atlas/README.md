# Circuit map extracts

The 23 season extracts are derived from the **Overture Maps Foundation**
2026-11-18.0 release and © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
The map data is distributed under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
The individual extracts preserve additional source names and license identifiers in
`sources`, including TomTom, Microsoft ML Buildings and Google Open Buildings when present.
See [Overture attribution](https://docs.overturemaps.org/attribution/) and the
[season source register](../../../../telemetry/reports/season-2026/sources/README.md).

Run `python3 packages/scene/map/export.py` to expand the maps. To regenerate them
from the GeoParquet survey, see [export.py](../export.py). Each JSON file records a
circuit ID, WGS84 origin, coordinate scales, source list and feature groups.
Lines use interleaved delta-coded east and south coordinates in decimeters relative to
that origin. Polygon rings close and restart at the origin. Building entries begin
with an approximate height in meters, using floors or a default when unknown.

The unpacked JSON resource used by the viewer is also linked in its map credits.
No images are present in these extracts. A local build with the separate geospatial
cache also supplies the original orthophotos, locations and per-image attributions.

## Portable terrain images

After preparing vector maps and extracting venue bundles, call
`populateMapImagery(dataDirectory)` from [portable.ts](../portable.ts). It verifies
the venue JPEG against its manifest and publishes it with the same bounds and
source credits at the map URL. Native map images take precedence. Each portable
source image lives only in its venue bundle.

[imagery.json](imagery.json) records local meter bounds and credits for those
textures. Rebuild it from the same geospatial cache as the venue bundles using
`python3 packages/scene/map/export.py --calibration`. The Spa venue uses the
Service public de Wallonie (SPW) 2024 orthophoto. The [Spa image exporter](../../../../unreal/Tools/fetch-spa.py)
resamples it into the `ortho_2048_v1` survey bounds. Its attribution comes from
the [Spa source register](../../../../unreal/Tools/circuit_builder/circuits/spafrancorchamps.json).


## Archive circuits

The 17 additional local maps use © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/), via [OpenFreeMap](https://openfreemap.org/) and the [OpenMapTiles](https://openmaptiles.org/) schema (CC BY 4.0). Each `.json.gz` extract contains roads, buildings and local land features clipped to the circuit bounds plus 1,300 m on each side. Building heights use supplied values or a 6 m default with a 110 m ceiling.

The `.jpg` underlays contain modified Copernicus Sentinel data 2025–2026. Each accompanying JSON file records the L2A scene identifier, local metre bounds and SHA-256. The imagery illustrates current surroundings even for a historical layout. Jacarepaguá overlays Rio Olympic Park. Individual scene metadata can be retrieved from the [Earth Search Sentinel-2 L2A catalog](https://earth-search.aws.element84.com/v1/collections/sentinel-2-l2a).

After generating tracks with `bun tools/web-export/catalog.ts`, run `python3 packages/scene/map/export.py --archive` or `--all-40` to stage archived clips and verified underlays offline. The Bun-only fallback is `bun packages/scene/map/archive.ts`. Maintainers can refetch missing files with `uv run packages/scene/map/archive.py`, or rebuild all 17 with `--force`. This authoring step uses the network and caches vector tiles and scene listings under `build/archive-surveys`. Regenerating against a newer tile release can change the geometry.

Archive lighting uses the race days in [Formula 1 season results](https://www.formula1.com/en/results/2025/races), using the season in each circuit's `referenceDate`. The hour is a local lighting preset. These dates do not create calendar events.
