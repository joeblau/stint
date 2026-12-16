# 2026 circuit films

Each of the 23 Unreal venues has a 30-second sequence generated from a recorded race. For a quick review of the captured app windows, open `build/season-film/review/index.html` in a browser. The MP4s, posters and page stay together. `report.json` records the replay window, driver, field size, media checks and terrain source for each venue.

## In the Mac app

Open a race from the season calendar, enter 3D and select the film button beside the camera name. The button appears once the recorded replay, matching Unreal helper and camera plan are ready. Reduce Motion disables the scripted sequence. The normal player provides scrubbing, pause and speed changes. Switching drivers or cameras ends the edit. The app restores the normal vehicle display as soon as the playhead leaves the 30-second range.

Launch an installed race directly from the repository root after building Stint.

```sh
open -n --env STINT_VENUE_VIEW=1 --env STINT_CIRCUIT=melbourne --env STINT_FILM=1 \
    apple/build/Build/Products/Release/Stint.app --args -engine-sound YES
```

`STINT_CIRCUIT` accepts the `id` column from `telemetry/reports/season-2026/tracks.csv`. The existing `STINT_SPA_TAKE=1` path still opens Eau Rouge. The film is a timeline over live rendering. The app does not play back the review MP4.

## Preparing data on another Mac

Use Stint's ordinary race downloads, or prefetch missing events with the following tools. Run commands from the repository root with Xcode, uv, Python 3 and FFmpeg installed.

```sh
season=unreal/StintUE5/Scripts/Film/Season
uv run "$season/fetch.py"
bash "$season/packs.sh"
```

`fetch.py` accepts optional circuit IDs. It uses the local reference laps and retrieves the missing OpenF1 event streams in bounded time windows. Per-driver responses are sorted by time and deduplicated. The pack builder uses Stint's replay downloader, validation, motion correction and storage. Both steps skip saved replays. Each event has a separate response cache under `build/season-film/responses`.

The 2026 Monaco bulk feed used for this build lacked full race coverage. If the archive still fails complete validation, `bash "$season/opening.sh" monaco` builds a separately validated preview of up to five minutes from the first cached window. Stint labels it **Opening laps** and keeps the full download available. A complete replay always takes precedence.

## Geometry and cameras

`unreal/StintUE5/Scripts/build-stint-venues.sh` runs the geometry, import, cook and packaging steps. It needs the season reference files, the existing venue assets and UE 5.9. For the other 22 circuits, `Season/bake.py` generates a coordinated road, pit lane, camera, geometry and instance set. The importer checks the meshes and the Mac app reads the matching sidecar data from the embedded helper. The app falls back to the existing road for older helpers.

Relative OpenF1 heights supplement coarse terrain only where the reference lap registers well and passes the gap, slope and elevation checks. The manifest records the original source, fit errors, applied weight and elevation span. Registration residuals compare a driven trajectory to the road centerline. They do not measure the absolute accuracy of the road. The camera towers and bridge details are virtual. Building facades, barriers, vegetation and inferred racing lines remain reconstructions.

The app preflights the proposed section against the replay and racing line at 8 Hz, independently of presentation rate. It looks for moving cars on the circuit without large position or heading discontinuities, and tries nearby windows when needed. It selects a compatible group with no detected intersections at the sample times. Lateral corrections are estimates. Substitute entrants use the available chassis from their recorded team, which can retain the original painted driver markings. The featured car uses its own model. Spa keeps its original hand-selected field and towers.

## Verifying the release

```sh
season=unreal/StintUE5/Scripts/Film/Season
export STINT_RAYS="$PWD/build/season-film/rays"
export STINT_AUDIO="$PWD/build/season-film/mix"
bash "$season/check.sh"
uv run "$season/sightlines.py"
swiftc -parse-as-library "$season/Window.swift" -o build/season-film/window
python3 "$season/verify.py" all
python3 "$season/gallery.py"
open build/season-film/review/index.html
```

With `STINT_AUDIO` set, the plan check also renders a stereo 48 kHz soundtrack for each chosen driver and start time. It uses the app's engine samples, throttle, RPM, gear, weather, spatial microphone and camera effects. It updates the mix 120 times per second and includes a one-second preroll. This lets recordings keep their sound when Stint loses focus and mutes its live output. The encoded video remains the captured app window. With the variable unset, the verifier uses the app audio captured by ScreenCaptureKit. The gallery checks both decoded channels at each cut and reports the levels in dBFS.

The plan check requires a saved race or preview per selected circuit and validates distinct models for the recorded field. The visibility tool samples both trackside shots against the generated triangles for the 22 new sets. It reports obstructed rays and possible alternate positions. Check the actual footage as well, especially moving cars, scenery instances and overhead structures.

`verify.py` accepts individual IDs instead of `all`. It starts a new process for each test and closes that process after the sequence. ScreenCaptureKit records that Stint window and app audio, with the microphone disabled. macOS screen recording permission is required. The script checks the shot order, selected car, model slots, replay clock, IOSurface transport, sound level, channel count and duration. It checks the handoff to the standard camera, whose visible car count can vary as cars enter or leave the circuit. The output includes a contact sheet per circuit and a local player. Reprocess an existing run with `python3 "$season/verify.py" finish=monaco`. Window recordings have variable frame rates. Renderer submissions per second and encoded frame counts are separate measurements and neither establishes a guaranteed display rate.

## Original Eau Rouge / Raidillon pilot


A 30-second offline Stint pilot for macOS. The review folder contains a standalone MP4 and a local player. Open Spa.html alongside Raidillon.mp4, Spa.jpg and Credits.txt. Use the arrow keys to step, Shift and an arrow to move one second, or the camera menu to jump to a shot.

## Play it in Stint on macOS

Open the saved 2026 Spa replay, enter the Unreal race view and select **Eau Rouge** beside the camera label. The edit follows NOR from 00:14 to 00:44 at the selected playback speed. It uses 14 cars. The standings still show the full race. Select **Replay** to restart. Change camera or driver, or seek outside the edit, to return to the full field. Engine audio follows the usual speaker control. Reduce Motion keeps the regular cameras.

To launch directly from the repository root with the Spa pack saved locally, run the following command.

```sh
STINT_SPA_TAKE=1 bash apple/Scripts/run-mac.sh
```

The season build in `unreal/StintUE5/Scripts/build-stint-venues.sh` bakes the road, pit lane, stationary cameras, scenery and trees together using `set.py --live`. It imports the new meshes and stages the matching road files under `SpaSurvey` in the Mac helper. Rebuild the helper first if using an older install. The app reads this profile for both car placement and the racing line. The live presentation uses the adaptive Unreal renderer, a single Metal lens pass and a stereo delay line driven by camera distance.

For a smoke test, pause at 21.8 seconds, seek to 33.3 and back. Check the onboard and Kemmel views, then change drivers while paused. The time should stay at 21.8 seconds and the full field should return. Play the edit through 44 seconds to check that the normal chase camera takes over without a time reset.

## Recreate the offline take

Use the project root, the existing UE 5.9 installation, Xcode, uv and FFmpeg with libx264. Inputs include the local 2026 Spa stintpack, the generated Spa assets, build/cinema/art/{Ground,VenueDetail}.glb, and the project's imported Unreal content. The working copy and raw frames go in build/raidillon and need about 30 GB free. No app install is involved.

```sh
film=unreal/StintUE5/Scripts/Film
bash "$film/stage.sh"
bash "$film/export.sh"
uv run "$film/camera.py"
uv run "$film/capture.py" --proof
uv run "$film/capture.py"
bash "$film/finish.sh"
uv run "$film/check.py"
```

The stage uses an APFS copy of the Unreal project. Delete or archive that generated stage before a rebuild if the base project's imported assets change. Source files are refreshed each time. To redo only an individual shot, run capture with --start and --stop in frames. Stop is exclusive. The final pass checks for short or repeated frames before encoding.

## Interpretation

- Lap one, replay seconds 14 through 44. The hero is the NOR car. The soundtrack is the app's sample bank and engine model, with two fixed microphones simulated from the field's position and speed of sound. The surrounding engine voices in those shots reuse the main mix with different time offsets.
- The field is reduced from 21 to 14 throughout the cut. LEC, HAM and BEA have discontinuous positions. LIN, ALB, HUL and SAI have overlapping paths. The underlying saved replay remains unchanged.
- The film uses the track's existing plan view, banking and racing line. The whole lap follows SPW MNT LiDAR 2021–2022: spa-profile.json (132 Eau Rouge–Les Combes points) and telemetry/reports/season-2026/data/spafrancorchamps/dtm-spw-lap.json (every 10 m), both keyed by lon/lat and projected onto the current centreline; heights use the 368 m offset. The set dressing, camera placements, warm light and cloud cover are artistic estimates. Track conditions are dry in the replay.
- The opt-in film transport uses 4 KiB input poses, a roll angle at byte 4092 and a BGRA output with a 16-byte header. The STF1 header includes the GPU submission's pose sequence. The interactive renderer retains its original transport and adaptive budget.
- [SPW terrain model](https://geoportail.wallonie.be/catalogue/a004e570-99d6-4fe5-b83d-49b774409278.html) and [SPW orthophotography](https://geoportail.wallonie.be/catalogue/a12b5915-e56e-4827-8e4c-1f774934a2b1.html). Audio, vehicle and project credits accompany the export.
