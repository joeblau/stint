# Stint

A native, map-first F1-style race viewer for **Mac and iPad**, built with SwiftUI, Apple MapKit, and procedural SceneKit cars. XcodeGen is the source of truth for the Xcode project.

## Run

Requires Xcode 26 or newer and XcodeGen. Targets macOS 15+ and iPadOS 18+.

With Bun installed, generate the project, build, and launch either app:

```sh
bun mac:stint
bun ipad:stint      # physical 13-inch iPad Pro
bun ipad:stint:sim  # iPad simulator
```

The Mac and physical iPad commands use optimized **Release** builds. Use `STINT_CONFIGURATION=Debug bun mac:stint` or `STINT_CONFIGURATION=Debug bun ipad:stint` when debugging.

The iPad command finds your paired physical **13-inch iPad Pro**, builds with automatic development signing, installs Stint, and launches it. Connect/trust the iPad and enable Developer Mode before the first deployment. It never falls back to a simulator. To target a particular physical iPad, use `bun ipad:stint <UDID>` or `STINT_DEVICE=<UDID> bun ipad:stint`. The project uses team `K78G42H4U2`; override it with `STINT_DEVELOPMENT_TEAM` if needed.

For a simulator, use `bun ipad:stint:sim`. It prefers an already booted iPad; select another with `bun ipad:stint:sim 'iPad Pro 11-inch (M5)'` or its UDID.

To open the project in Xcode instead:

```sh
brew install xcodegen # if needed
xcodegen generate
open Stint.xcodeproj
```

Choose the **Stint** scheme, select **My Mac** or an **iPad simulator**, and Run. For a physical iPad, select your development team under Signing & Capabilities. No API key is needed; Apple Maps imagery requires a network connection.

```sh
# Build Mac without signing
xcodebuild -project Stint.xcodeproj -scheme Stint \
  -destination 'platform=macOS' -derivedDataPath build CODE_SIGNING_ALLOWED=NO build

# Build iPad simulator without signing
xcodebuild -project Stint.xcodeproj -scheme Stint \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO build

# Model tests and Mac UI smoke test
xcodebuild -project Stint.xcodeproj -scheme Stint \
  -destination 'platform=macOS' -derivedDataPath build CODE_SIGNING_ALLOWED=NO test

# iPad UI smoke test (replace the simulator name with one installed locally)
xcodebuild -project Stint.xcodeproj -scheme Stint-iPad \
  -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' \
  -derivedDataPath build-ipad CODE_SIGNING_ALLOWED=NO test
```

## Use

- A centered floating **Calendar / Race** segmented control switches between the season globe and the race viewer. The native top bar is removed on both platforms, and the iPad status bar is hidden. The standings and gauge share the segmented control’s top edge; the standings and right-side controls share the player’s bottom edge. Race and Calendar panels share a consistent 16-point outer inset, without an extra bottom safe-area gap on iPad. Fading the controls does not shift the map. Calendar pauses replay progression while you browse. Switching modes flies the camera continuously between the globe and the track, preserving follow/overview mode. Reduce Motion skips the camera flight.
- Calendar opens at globe scale with arcs joining consecutive rounds of the 2026 season. Completed weekends use lime markers and solid arcs; upcoming weekends use muted markers and dashed arcs. Drag the globe to see other continents. Nearby venues cluster; click a cluster to zoom into its races.
- Choose a venue on the globe, a race-weekend date in the month calendar, or a track in the ordered schedule. Clicking a city pin selects that venue without flying the jet; clicking the selected pin again (or **Fly over circuit** on the race card) runs a cinematic pass: the camera settles above the track, follows one lap at 20 m/s (72 km/h) while requesting MapKit’s closest supported perspective (10-meter distance and 55° pitch, looking 35° downward toward the track, clamped by MapKit for local terrain and imagery, with the close-follow perspective fallback if an extreme zoom becomes overhead-only), then pulls back to a three-quarter view. Lap duration scales with circuit length. **Fly over circuit** is a full-width secondary button directly above replay. Dragging, pinching, scrolling, or rotating releases the automatic flyover at the displayed camera so the map can be explored freely. Any new selection ends the pass. **Open race** loads that circuit’s simulated replay. Swipe left/right across the month calendar to advance or go back a month; the arrow buttons remain available. **Entire globe** resets the camera. Calendar controls remain visible while browsing.
- Picking a neighboring round from a city pin, the list, or month grid flies a private jet directly between those two cities along their geodesic route, in either direction. Selecting a nonadjacent round cancels any flight and moves directly to that track without a jet or intermediate stops. Flight time is compressed to one second per hour at 900 km/h, with a three-second minimum per leg so short hops remain visible. The camera first frames departure over 0.8 seconds, then follows the exact same constant-speed geodesic position as the G650 on every display frame. It holds its arrival camera without a second zoom. Selecting a neighboring round mid-flight redirects from the displayed jet position; Entire globe or leaving Calendar cancels the trip. The camera follows the jet, a red trail follows the same geographic path and ends at the jet’s current position, and the race card shows the leg from the previous round with its distance and flight time. Reduce Motion skips the flight. The jet is the bundled Gulfstream G650ER model (see Credits).
- Weekend dates use the venue’s local time zone. Completion follows the end of the scheduled weekend; calendar data is a bundled snapshot rather than a live results feed.

- The download button beside each calendar race fetches its historical replay from **OpenF1**. A determinate progress ring shows download completion; its center button cancels the download. When saved, the button becomes **Play saved replay**; opening that race uses the local copy. Drivers whose OpenF1 location feed is missing or incomplete are left out of the replay rather than blocking it; the progress label lists them. Failed downloads can be retried and never replace the current race. Upcoming or unavailable sessions cannot be downloaded. JSON file import has been removed.
- Pan, pinch to zoom, rotate, and tilt the Apple Map using native gestures. Pinching releases the follow camera at its current position so it does not fight manual zoom; use Follow car to resume tracking. Pinch zoom also works on the calendar globe. The 2D/3D control eases the camera pitch in either direction, including during paused playback; reversing a transition starts from the current view. Reduce Motion switches immediately.
- The standard map with buildings is the default; satellite imagery is available in Map appearance.
- The lighting button beside Layers offers **Day**, **Night**, and **Race time**. Every race selection defaults to Race time, independent of the current clock. Race time uses the bundled [published local start times](https://www.formula1.com/en/latest/article/official-grand-prix-start-times-for-2026-f1-season-confirmed.2UgPfArqH76tzlOYh21jSG.2UgPfArqH76tzlOYh21jSG) plus replay elapsed time and estimates solar elevation at the circuit. The standard map crossfades between its day and night appearance while the car lighting fades with it; Apple imagery is not a historical sky/weather simulation. Unknown start times (including relocated Sepang) and demos without calendar metadata use a labeled 15:00 demo fallback. For circuits outside the calendar, the fallback uses September 7, 2026 and an approximate local offset from longitude.
- Follow/overview changes use a 1.8-second eased camera flight, including while replay is paused. Reversing the toggle mid-flight starts from the current camera. Reduce Motion switches immediately.
- The row of five icons above the standings switches the last column. Four favorites (**Gap**, **Interval**, **Tyres**, and **Time** by default) sit beside a fifth button that opens the full list: **Sectors** (purple for the session's fastest, green for a personal best, yellow otherwise), **Best**, **Pit**, **Diff** (positions gained or lost from the grid), and **Laps**. Tap a row to show that column; drag rows to reorder them, and the top four become the favorite buttons. Choices persist.
- Select a driver in the full-width left standings list or tap their car. Follow/overview mode and the selected driver persist when switching circuits (a missing driver falls back to the new replay’s first driver). The button beneath Layers on the right toggles between **Follow car** and **Zoom out** to the whole circuit. Follow enters the closest low-angle view supported by MapKit and turns behind the driver; zoom and tilt remain adjustable. Disable **Rotate with followed driver** in Map appearance to hold a fixed heading.
- The compact bottom-center player supports play/pause (Space on Mac), scrubbing, restart, and cycling 0.5×–4× speed.
- Use the **speaker** at the lower left of the gauge to hear the selected car in Race. Sound starts muted and the choice is saved. Switching drivers changes the sound in both overview and follow mode. Pause, scrubbing, Calendar, and backgrounding silence it. Playback speed changes the timing of events while pitch follows engine RPM.
- Click the gauge speed readout to switch between km/h and mph; both the number and outer scale change, and the preference is saved. The circular gauge uses the same Liquid Glass material as the other panels. Speed labels sit inside the blue-to-cyan outer band, while throttle and brake labels follow their own inner bands; throttle fills green-to-lime. Pedal fills animate in proportion to their values (Reduce Motion disables animation).
- The bottom-right eye button toggles **Auto-hide HUD**, and the choice is saved across launches. With auto-hide enabled, the segmented control, panels, car labels, selection rings, and app controls fade after five seconds without input. With auto-hide off, the full HUD stays visible. Move the mouse or touch the map to reveal them. Popovers, scrubbing, and VoiceOver keep controls visible. The native map scale and compass stay hidden. Apple Maps attribution remains visible.
- The Stint palette reserves red (`#E10600`) for primary actions, the active tab, and race selection; black, asphalt, pit gray, and off-white support lightly tinted glass, silver telemetry, and neutral globe routes. Team colors and green throttle/DRS indicators retain their meaning.
- Front wheels steer from replay-path curvature, with a tighter angle on the inside wheel. The hinged rear-wing flap follows the same DRS state as the gauge, including recorded telemetry overrides. Seeking snaps the articulation to the replay position; normal playback eases steering and wing movement.
- Panels use native Liquid Glass on macOS/iPadOS 26+, with a translucent material fallback on older supported systems. Race glass, text, and gauges follow the map’s daylight state, including manual Day/Night changes and replay sunsets. The calendar retains its dark appearance.

## Data sources

Bundled demos use geographic circuit outlines and a **simulated** field. A repeating lap profile limits speed in bends and accounts for braking and acceleration. All cars share the profile with time offsets to maintain their gaps. Simulated gear changes use approximate RPM per km/h from the 2026 Monza OpenF1 data, with separate thresholds for shifting up and down. A closed centripetal Catmull–Rom spline adds points roughly every two meters, including through corners and across the start/finish seam. Demo positions are sampled at 30 Hz and interpolated during playback. This smooths the approximate demo centerline; downloaded car positions retain their recorded path after geographic alignment. The field includes all 22 drivers across the 11 official 2026 teams, with team names, car numbers, and distinct team colors. Race order, gaps, and lap times are simulated; these are not actual race results. No live feed is connected.

The circuit library includes all 23 venues on the [current 2026 calendar](https://www.formula1.com/en/racing/2026), plus 17 additional/historic venues, including Sakhir and Jeddah. Calendar membership is a snapshot as of September 7, 2026. Geographic outlines are community-maintained and may represent older configurations. The grid follows the [official teams](https://www.formula1.com/en/teams) and [2026 driver numbers](https://www.formula1.com/en/latest/article/all-the-2026-f1-driver-numbers-confirmed-in-full.5rh7o9mPntG7NerzVk9onc).

Downloaded replays are saved atomically in the app’s Application Support directory under `Stint/Replays/2026-<circuit>.json`. Each file includes its OpenF1 session key, year, circuit ID, download date, actual race start time, geographic circuit, and converted replay. Saved replay data reopens without contacting OpenF1; Apple Maps imagery still depends on MapKit’s network/cache.

Historical data is available without authentication after OpenF1’s live window (30 minutes after a session ends). The downloader spaces requests by 2.1 seconds and retries rate limits/server errors. It matches the exact season, weekend, and venue, excludes cancelled sessions, and never substitutes another year’s race. A full field can take several minutes to download. Car-location coverage must reach each driver’s final recorded lap, with no gaps longer than a minute; incomplete feeds are reported as unavailable and are not saved.

The internal replay payload uses this format:

```json
{
  "version": 1,
  "title": "My race replay",
  "circuit": [
    {"latitude": 43.739404, "longitude": 7.427191},
    {"latitude": 43.739494, "longitude": 7.427171},
    {"latitude": 43.739575, "longitude": 7.427199}
  ],
  "recordings": [{
    "driver": {"id": "CAR", "name": "Example Driver", "number": 7, "color": "#FF8700"},
    "samples": [
      {"time": 0, "latitude": 43.739404, "longitude": 7.427191, "heading": 350, "speedKPH": 180},
      {"time": 1, "latitude": 43.739494, "longitude": 7.427171, "heading": 10, "speedKPH": 180}
    ]
  }]
}
```

Time is seconds from session start. Every driver starts at zero and has at least two strictly increasing timestamps. Heading is clockwise degrees from geographic north in `[0, 360)`. Speed is optional. Coordinates are WGS84 latitude/longitude (latitude restricted to ±85° for the map). Maximums: 24 drivers, 200,000 samples per driver, 24 hours, with validated local cache files. Positions and headings interpolate between samples; drivers with shorter recordings hold their final position until the session ends. Cache read and download failures preserve the current session.

Replay samples may supply optional `throttle` and `brake` fractions from 0 to 1 (for example, `0.75` means 75%). Recorded values interpolate between samples and drive the gauge directly. When absent, pedal values are estimated from acceleration. An optional Boolean `drs` field controls the DRS indicator directly; enabled DRS glows lime. Without it DRS is estimated. Optional `gear` and `rpm` fields take precedence over speed-based estimates. Within the same gear, positive RPM samples up to one second apart interpolate for both gauge and audio. Gear changes take effect at the sample timestamp.

Optional timing metadata per recording: `gridPosition` (1–24), `stints` (`[{"startLap": 1, "compound": "M"}]` with compounds S, M, H, I, W) and `pitStops` (`[{"lap": 12, "entryTime": 1180.5, "exitTime": 1203.2, "stationary": 2.4}]`, times in session seconds). The replay may also carry `totalLaps`. Laps, lap times, sectors, gaps, and intervals are derived from track progress: the first circuit point is the start/finish line, sectors split the lap into three equal distances, and gaps compare when two cars reached the same track distance. `gapToLeader` in samples takes precedence when present. Without stints or pit stops the Tyres and Pit columns show a dash.

**OpenF1 map alignment:** OpenF1 supplies approximate Cartesian car positions, not map tiles or latitude/longitude. The adapter fits a complete non-pit lap to the bundled circuit outline, accounting for translation, scale, rotation, outline direction, and start-point offset. A fit with RMS error of 50 meters or more is rejected. Positions remain approximate; older circuit outlines may prevent a download from being converted. Recorded speed, pedals, DRS, gear, RPM, positions, gaps, and tyre stints are retained when supplied. Lap and sector timing remains derived from geographic track progress, rather than official timing. Source: [OpenF1 API documentation](https://openf1.org/docs/).

## Engine audio

Stint synthesizes a mono onboard sound locally at 48 kHz. The model covers [all eight forward gears](https://www.fia.com/system/files/documents/fia_2026_f1_regulations_-_section_c_technical_-_iss_16_-_2026-02-27.pdf#page=104). A four-stroke V6 fires six times per two crankshaft revolutions. The firing frequency in hertz is RPM divided by 20. The synthesizer blends low- and high-RPM harmonic profiles with throttle, gear-dependent transmission whine, turbo spool and road noise. Upshifts briefly cut engine torque. Downshifts add a rev-matching blip. A jump over multiple gears in a sparse replay produces one shift at the reported change. Seeking or switching drivers resets the sound without triggering a shift.

The [2026 team and supplier list](https://www.formula1.com/en/latest/article/how-many-power-unit-components-has-each-driver-used-in-2026-so-far.6DLZYWn0uEpsB0409mFRTF) determines which profile plays. The following onboard clips provided frequency references. For a trackside perspective, see [F1’s five-engine comparison](https://www.youtube.com/watch?v=Kv850vq4UcI).

| Supplier | Teams | Onboard reference |
| --- | --- | --- |
| Mercedes | Mercedes, McLaren, Williams, Alpine | [Antonelli in Miami](https://www.youtube.com/watch?v=7pGVugNI59c) |
| Ferrari | Ferrari, Haas, Cadillac | [Hamilton in Mexico City](https://www.youtube.com/watch?v=2J4PA64Gn3s) |
| Red Bull Ford | Red Bull Racing, Racing Bulls | [Verstappen in Singapore](https://www.youtube.com/watch?v=mQmE1m5Vz2c) |
| Honda | Aston Martin | [Alonso in Melbourne](https://www.youtube.com/watch?v=aiJz9Mp0iYc) |
| Audi | Audi | [Bortoleto in Melbourne](https://www.youtube.com/watch?v=oAoemE1Kb1I) |

The profiles approximate the relative strengths of harmonics in short windows of these recordings. Microphone position, broadcast processing and gearbox differences affect the sound. Cars sharing a supplier use one profile. All sound is generated on the device without recorded samples.

## Rendering

For recorded standings, samples may include optional `racePosition` (1–24) and `gapToLeader` (nonnegative seconds). Position changes take effect at the sample timestamp; gaps interpolate between samples. Missing standings values appear as dashes. Demo standings use the simulated field order and gaps, not real race results.

`RaceMapSurface` places one transparent SceneKit scene above an `MKMapView`. Each car’s contact point uses MapKit’s native screen conversion. Four ground samples define a shared Mercator-to-screen projective transform for the local orientation, with analytic tangents that avoid distortion from large forward samples at chase zoom. Map-movement callbacks coalesce into a projection update in the current run-loop turn, so paused pans and gestures do not wait for the next playback tick. A vertical orthographic camera aligns the scene with the map's logical pixels on both platforms. Cars use the bundled 2026 concept model (see Credits); the original procedural meshes with bodywork, wings, open wheels, suspension, cockpit, and halo remain as a fallback.

Cars are deliberately enlarged at circuit zoom to remain legible. The scene passes gestures through to the map; map taps select the nearest car. Miami requests Apple's realistic terrain; other race maps retain flat elevation. This is a screen-composited 3D overlay: buildings/terrain do not occlude cars, and the car scene does not model circuit elevation. SceneKit is deprecated in the newest Apple SDKs but remains available at the deployment targets; the isolated renderer can later be replaced with RealityKit or Metal.

Miami now loads `miami.surface.geojson` in race and calendar flyover maps, replacing its constant-width fallback with boundaries extracted from approved Miami-Dade County aerial imagery. One continuous neutral asphalt polygon uses smoothed independent widths, interpolating obscured or weak sections; cyan/magenta/yellow official sector colors appear only on 2-pixel edge lines. Red/white striped kerbs use a 25-strip inventory reviewed across all 19 turns against county imagery and F1’s 2026 onboard, rendered at 6 pixels. Geographic positions remain approximate; bridge interpolation and uncertain endpoints are recorded. About 89% of edges and 80% of road intervals have source observations; the visualization closes the full lap and retains the original evidence plus inferred-station provenance. MapKit places `.aboveRoads` overlays on its map with realistic terrain requested; no elevation is supplied. Other circuits retain their existing fallback. See [the Miami extraction workflow](../telemetry/SURFACE-OVERLAYS.md) and `Resources/MiamiSurface-SOURCE.txt` for provenance and limitations.

Both map renderers remain mounted across mode switches so their tiles and camera state can be reused. Inactive views stop rendering. Globe arcs cache their spherical coordinates; pin labels and accessibility metadata update only when group membership changes, and drawing runs at most once per native display refresh when dirty. Demo generation for calendar-to-race transitions runs off the main thread.

`RaceSession` owns playback and source changes. A native `CADisplayLink` targets 60 Hz for cars and camera on both platforms, independently of SwiftUI. HUD snapshots publish at 10 Hz; seeking is immediate and pause publishes the exact displayed time. Positions, classification, and timing rows are reused within a HUD snapshot. Follow-to-overview flights reuse the saved fitted camera instead of temporarily repositioning the live map. Map callbacks coalesce before scene submission, and paused, unchanged scenes do no projection work. Background windows suspend playback.

Downloaded replays build a playback-only motion index when opened, including existing saved downloads. A centered one-second average of distance traveled reduces pulsing from uneven location timestamps. Cars interpolate along the original recorded polyline, preserving corners; stops and feed gaps longer than one second bound the filter. Endpoint reflection preserves arrival/departure times. Displayed positions may shift slightly along that path within the smoothing window; saved coordinates, timestamps, telemetry, and race timing remain unchanged. Simulated replays retain their original linear interpolation.

Cars are also placed side by side when the recording cannot tell them apart. Public position feeds record cars within a few meters of each other on the same line (in the saved Monza race, two cars less than 12 m apart differ laterally by a median of 0.2 m), so the map drew them on top of one another. Once timing is derived, each car carries its track distance from the recording as the only longitudinal authority plus an inferred `lateralOffset` in meters, which is a display value and never telemetry. Two cars closer than 9 m along the lap take distinct lanes 2 m apart (a pair at ±1 m, three abreast at −2, 0, +2 m); the offset fades in as they close from 14 m and out again as they separate, so cars converge back to center after a battle. Sides are decided once per encounter: a pair that met within the last 20 s keeps its previous sides, otherwise the attacking car takes the inside of the next corner, and lane changes ease over 0.9 s. Wider groups (a standing start) squeeze into the track width rather than clamping. Cars whose recorded positions sit more than 5 m apart across the track, such as one in the pit lane, are never separated. The renderer applies the offset in car units, so it scales with the exaggerated model size at circuit zoom. Placement is deterministic when seeking, and saved coordinates, timestamps, telemetry, and timing are unchanged.

The car overlay explicitly uses Metal. Fixed chassis parts are batched, small curved parts use bounded tessellation, and driver labels are single textured quads. Front-wheel and DRS poses update at 20 Hz for visible cars and interpolate in SceneKit. Wheel yaw is visually amplified 1.8×, capped at 35°, with an 80 ms response. The main thread submits only the newest projected snapshot to a short locked mailbox. SceneKit applies scene and articulation changes in one outer transaction on its own render callback, so map interaction never waits on per-car scene commits. Continuous rendering runs during playback and camera flights; paused views render on scene changes and animations. Lap/sector indexing, replay decoding, and validation run off the main actor. No hidden map preloads the entire season while racing; MapKit loads the visible region normally.

Instruments Points of Interest include `Race display frame` and `Project cars` intervals. Set `STINT_RENDER_STATS=1` in the Xcode scheme environment to show SceneKit renderer statistics. Profile a Release build with playback running, testing overview, follow, pinch, and calendar flights separately; tile/network loading and display resolution affect frame rates. There are no third-party Swift dependencies.

OpenF1 conversion and download tests use a recorded lap fixture and stubbed HTTP responses, including unavailable races, cancellation, failed downloads, retries, and reopening the local cache. To run an optional full-field download against the live historical API:

```sh
TEST_RUNNER_STINT_OPENF1_LIVE=1 xcodebuild -project Stint.xcodeproj -scheme Stint \
  -destination 'platform=macOS' -derivedDataPath build CODE_SIGNING_ALLOWED=NO \
  -only-testing:StintTests/OpenF1DownloadTests/testLiveOpenF1DownloadWhenRequested test
```

The UI smoke tests exercise pause/play state, circuit switching, driver selection, follow/overview mode, and appearance controls. They retain screenshots in the test result bundle. The app icon is generated by `swift Scripts/generate-icon.swift`, which writes both the Icon Composer bundle (`Stint/Resources/AppIcon.icon`, rendered as Liquid Glass on iOS/macOS 26+) and the flat PNG fallbacks in the asset catalog for iOS 18 / macOS 15.

## Releasing the Mac app

`bun release:mac` archives a Release build, signs it with the Developer ID Application certificate, notarizes and staples it, zips it as `Stint-macOS.zip`, and publishes it as a GitHub Release tagged `v<version>` (the version comes from `MARKETING_VERSION` in `project.yml`; pass one as an argument to bump it). Store notary credentials once with `xcrun notarytool store-credentials stint-notary --apple-id <email> --team-id K78G42H4U2 --password <app-specific-password>`; without them the build is published signed but not notarized. `bun release:mac -- --dry-run` builds and signs without uploading. The website's **Download for Mac** button links to `https://github.com/joeblau/stint/releases/latest/download/Stint-macOS.zip`, which always resolves to the newest release asset; the repository must be public for that link to work for visitors.

## Credits

Inspired by the spatial race-viewing concept of [Lapz](https://www.lapz.io/), with original UI and car geometry. Not affiliated with Lapz or Formula 1.

Car model: [“2026 Aston Martin AMR26”](https://sketchfab.com/3d-models/2026-aston-martin-amr26-be9fbc27a1fd4e97ad4302f5aa5125d5) by [Dave Love SketchFab](https://sketchfab.com/Tyler_Dave), licensed [CC-BY-4.0](http://creativecommons.org/licenses/by/4.0/). The license and credit line are in `Stint/Resources/Car/Car-LICENSE.txt`. Only the geometry is used: the livery textures are dropped, the bodywork is tinted with each team’s color, the cockpit interior is removed, and the mesh is decimated to about 25k triangles per car, split into body, DRS flap, and wheels (`Stint/Resources/Car/*.obj`). `CarModel` loads it; the original procedural car in `CarGeometry` remains as a fallback.

Jet model: [“Gulfstream G650ER”](https://sketchfab.com/3d-models/gulfstream-g650er-b88fa0194c2b49ef8560337ab96d7579) by [Luca Martina](https://sketchfab.com/LucaMartina), licensed [CC-BY-4.0](http://creativecommons.org/licenses/by/4.0/). The license is in `Stint/Resources/Plane/Plane-LICENSE.txt`; the mesh is decimated to 90k triangles, oriented nose-forward, and scaled to 30 m (`Stint/Resources/Plane/g650.obj`).

Circuit GeoJSON: [Tomislav Bacinger / f1-circuits](https://github.com/bacinger/f1-circuits), MIT. The license is included in `Stint/Resources/Circuit-LICENSE.txt`. Circuit outlines may represent historical layouts. Apple Maps retains its native attribution.

## Bundled soundtrack samples

The theme uses French horn and violas for the melody, violins for the upper octave, and bowed and plucked cellos and double basses for the rhythm. A centered low tone reinforces the bass. The stereo recordings come from [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e) by Sam Gossner and Simon Dalzell, released under [CC0](https://versilian-studios.com/vsco-community/). Drum hits come from the original recording.
