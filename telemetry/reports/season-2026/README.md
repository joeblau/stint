# Stint · 2026 track data for Neon

Research snapshot from 12 December 2026. Covers all 23 race venues on the [2026 Formula 1 calendar](https://www.formula1.com/en/racing/2026). Round 16 used Sepang for the Bahrain Grand Prix in Malaysia. Preseason tests and cancelled rounds are excluded. Track generation is paused.

## Start here

- [tracks.csv](tracks.csv) and [tracks.json](tracks.json) give one record per circuit. Each has a build brief, selected 2026 changes to check, direct FIA map and competition notes links, telemetry session, geospatial bounds, layer counts and a next source or missing survey. Follow-up leads still need coverage and licensing checks.
- [season.sqlite](season.sqlite) holds the same information in `tracks`, a `files` inventory and ordered `route_points` in WGS84. Join on `id`. Use [files.csv](files.csv) for relative paths, SHA-256, sizes, feature counts or pixel counts, coordinate systems, raster spacing in native units and source links. Adjacent JSON files retain tile and mosaic metadata.
- [data](data/) holds the actual layers by circuit. [local-reference](local-reference/) contains separate research copies of event documents and sample OpenF1 responses. Keep reference material out of game builds and public distributions unless rights are confirmed. Both large folders are local and Git-ignored. A checkout alone misses them. Transfer the whole directory to move the working set.
- [Sources and attribution](sources/README.md) lists terms by layer. [Lidar metadata](sources/lidar.json) records point counts, bounds and provider information. [Motion findings](motion/README.md) include the lap benchmarks and the verification limits.

## Reading the data

Use the FIA centreline length in `fia_m` as the event check. The open route length, previous Stint fit and prior target are independent measurements. Madrid's event map gives 5,414 m against the old 5,470 m target. Singapore gives 4,927 m against 4,940 m. Resolve geometry at landmarks instead of scaling a whole lap to force agreement. The audit's imagery percentage describes the earlier generator, not survey accuracy.

Each venue has a candidate route, a road extract, GeoParquet layers, a surface grid, land cover and dated 2026 optical imagery with classification mask. Counts use the bounding rectangle around a 300 m route buffer. Features can extend past the rectangle. The 22,027 building records include 7,214 with positive heights. Verify their provenance before using them for rooflines. The event date and imagery offsets use UTC. Las Vegas starts on the previous local evening. The obscured percentage is a route sample quality flag. Optical imagery at 10 m can help establish land use and large structures. It cannot establish a barrier opening.

### Where the detail is strongest

- **Monaco** has a 2024 orthophoto on a 5 cm grid, five IGN point clouds mainly acquired in 2021, nine CC0 chicane photos from May 2022, June 5 radar and June 7 optical imagery. Use Lambert-93 and IGN69 metres. The [2026 notes](https://www.fia.com/system/files/decision-document/2026_monaco_grand_prix_-_race_directors_competition_notes_v3.pdf) describe T10–11 escape-road use in §28 and the narrower rail opening in §30. Keep the escape route open. Exact endpoints still need race-week evidence.
- **Miami** has November 17, 2025 NAIP imagery at 30 cm, USGS Miami-Dade point clouds, May 2 radar and May 9 optical imagery. Check the lidar CRS and vertical datum before merging. EPSG 6438 and NAVD88 use US survey feet in these files. Multiply feet by 1200/3937 for metres. The orthophoto uses a different projection. Separate permanent highway geometry from temporary stands and marina dressing.
- **Barcelona and Madrid** have PNOA imagery requested on a 25 cm grid. Confirm flight date and effective resolution before tracing. **Austin and Las Vegas** have 2024 NAIP at 60 cm and USGS one-metre terrain extracts. Check coverage at tile seams.
- Other venues have coarser context and individual leads in the catalog. No complete open as-built race-week survey was established for any venue. Record both date and supporting evidence for each road edge, escape road, wall end, pit connection, bridge deck and temporary object. Leave unverified gaps visible in the review data. Avoid constructing continuous walls by offsetting the route.
