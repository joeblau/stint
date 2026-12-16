#!/usr/bin/env bash
# Reproducible full 2026 season (all 23 F1 venues) build, UE 5.9 import/cook, and macOS Stint.app packaging.
set -euo pipefail
cd "$(dirname "$0")/../../.."
ROOT="$PWD"
GAME="$ROOT/unreal/StintUE5"
PROJECT="$GAME/StintUE5.uproject"
STAGE="$GAME/Saved/StagedBuilds/Mac"
ENGINE="${UE5_ROOT:-/Users/Shared/Epic Games/UE_5.9}"
EDITOR="$ENGINE/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor"
BATCH="$ENGINE/Engine/Build/BatchFiles"

# Keep the offscreen editor active while it replaces meshes. Let the cook
# build the distance fields once, from the final geometry and project settings.
run_import() {
  "$EDITOR" "$PROJECT" '-ini:Engine:[/Script/Engine.RendererSettings]:r.GenerateMeshDistanceFields=False' \
    -NSAppSleepDisabled YES -unattended -nosplash -NoSound -RenderOffscreen "$@"
}

ALL_CIRCUITS=(
  melbourne shanghai suzuka miami montreal monaco barcelona spielberg
  silverstone spafrancorchamps budapest zandvoort monza madrid baku
  sepang singapore austin mexicocity interlagos lasvegas lusail yasmarina
)

# Optional subset, e.g. STINT_CIRCUITS="monaco,suzuka": passed to build_circuit.py, bake-ground.py --only and
# Film/Season/bake.py, and limits the venue import batches. Unset or "all" = every circuit. bake-cinema.py
# always regenerates all 23 (cheap; the shared tables list every circuit). The UE season-set import below
# still checks all 22 FilmRoads manifests and refreshes their material bindings.
SELECTED=()
if [[ -n "${STINT_CIRCUITS:-}" && "${STINT_CIRCUITS}" != "all" ]]; then
  IFS=',' read -r -a SELECTED <<< "${STINT_CIRCUITS// /}"
  for cid in "${SELECTED[@]}"; do
    [[ " ${ALL_CIRCUITS[*]} " == *" $cid "* ]] || { echo "Unknown circuit in STINT_CIRCUITS: $cid" >&2; exit 1; }
  done
  BUILD_ARGS=("${SELECTED[@]}")
  GROUND_ARGS=(--only "${SELECTED[@]}")
  FILM_ARGS=("${SELECTED[@]}")
  echo "Circuit subset: ${SELECTED[*]}"
else
  BUILD_ARGS=(--all)
  GROUND_ARGS=()
  FILM_ARGS=()
fi
selected() { [[ ${#SELECTED[@]} -eq 0 || " ${SELECTED[*]} " == *" $1 "* ]]; }

if [[ "${SKIP_GEOSPATIAL:-0}" != "1" ]]; then
  echo "=== 1/6 Baking F1 fleet & reconstructing the 2026 circuits ==="
  uv run --with trimesh --with numpy --with Pillow --with scipy "$ROOT/apple/Scripts/bake-car.py"
  uv run --with trimesh --with numpy --with Pillow --with scipy "$ROOT/unreal/Tools/bake-fleet.py"
  uv run --with numpy --with Pillow --with trimesh --with shapely --with pyproj --with pyarrow \
    --with rasterio --with laspy --with lazrs --with fast-simplification --with scipy \
    "$ROOT/unreal/Tools/circuit_builder/build_circuit.py" "${BUILD_ARGS[@]}"
fi

if [[ "${SKIP_IMPORT:-0}" != "1" ]]; then
  python3 -c "import runpy; h=runpy.run_path('unreal/Tools/fetch-venue.py'); [h['download'](k) for k in (*h['GROUND'], *h['WOODS'], h['CLOUDS'])]"
  uv run "$ROOT/unreal/Tools/bake-cinema.py"
  uv run "$ROOT/unreal/Tools/fetch-spa.py"
  uv run "$ROOT/unreal/Tools/bake-canopies.py"
  uv run "$ROOT/unreal/Tools/bake-ground.py" ${GROUND_ARGS[@]+"${GROUND_ARGS[@]}"}
  uv run "$GAME/Scripts/Film/set.py" --live
  uv run "$GAME/Scripts/Film/Season/bake.py" ${FILM_ARGS[@]+"${FILM_ARGS[@]}"}
  uv run "$GAME/Scripts/Film/contact_surface.py" --check "${ALL_CIRCUITS[@]}"
  uv run "$ROOT/unreal/Tools/bake-spectators.py"
fi

echo "=== 2/6 Building StintUE5Editor C++ module ==="
"$BATCH/Mac/Build.sh" StintUE5Editor Mac Development -Project="$PROJECT" -WaitMutex

if [[ "${SKIP_IMPORT:-0}" != "1" && "${STINT_DETAILS_ONLY:-0}" != "1" ]]; then
  echo "=== 3/6 Importing selected venues & shared fleet into UE 5.9 ==="
  mkdir -p "$ROOT/build/season-import"
  BATCHES=(
    "miami,monaco,melbourne,shanghai,suzuka,montreal,barcelona,spielberg"
    "silverstone,spafrancorchamps,budapest,zandvoort,monza,madrid,baku"
    "sepang,singapore,austin,mexicocity,interlagos,lasvegas,lusail,yasmarina"
  )
  REIMP=1
  for idx in 0 1 2; do
    BATCH_IDS=()
    IFS=',' read -r -a ALL_IN_BATCH <<< "${BATCHES[$idx]}"
    for cid in "${ALL_IN_BATCH[@]}"; do selected "$cid" && BATCH_IDS+=("$cid"); done
    [[ ${#BATCH_IDS[@]} -gt 0 ]] || continue
    BATCH_LIST="$(IFS=','; echo "${BATCH_IDS[*]}")"
    MARKER="$ROOT/build/season-import/repro-$idx.txt"
    rm -f "$MARKER"
    STINT_CIRCUITS="$BATCH_LIST" STINT_REIMPORT_FLEET="$REIMP" STINT_IMPORT_MARKER="$MARKER" \
      run_import \
      -ExecutePythonScript="$GAME/Content/Python/import_venue.py"
    test -s "$MARKER"
    REIMP=0
  done
  run_import \
    -ExecutePythonScript="$GAME/Content/Python/build_shutter.py"
fi

if [[ "${SKIP_IMPORT:-0}" != "1" ]]; then
  echo "Importing the seasonal detail layers and shaders"
  # Shared CC0 texture library (manifest.json) used by import_details.py; a no-op when it is complete.
  (cd "$ROOT/unreal/Tools" && uv run --with numpy --with pillow --with scipy --with pyproj python -m circuit_builder.textures --shared)
  rm -f "$ROOT/build/cinema/art/imported.txt" "$ROOT/build/cinema/art/materials.txt"
  run_import \
    -ExecutePythonScript="$GAME/Content/Python/import_details.py"
  test -s "$ROOT/build/cinema/art/imported.txt"
  run_import \
    -ExecutePythonScript="$GAME/Content/Python/build_surfaces.py"
  test -s "$ROOT/build/cinema/art/materials.txt"
  # The set imports set LOD0 use_full_precision_u_vs through StaticMeshEditorSubsystem, an editor
  # subsystem that is None under the -run=pythonscript commandlet, so they run in the full editor
  # (offscreen, like build_surfaces.py). The marker files gate success.
  : > "$ROOT/build/raidillon/live/imported.txt"
  run_import \
    -ExecutePythonScript="$GAME/Scripts/Film/import_set.py"
  test -s "$ROOT/build/raidillon/live/imported.txt"
  : > "$ROOT/build/season-film/sets-imported.json"
  # import_sets.py re-imports Film<Stem>/Trim<Stem> AFTER build_surfaces.py, so it sets and asserts
  # LOD0 use_full_precision_u_vs itself (FILM_UV32 log lines, sets-uv32.json).
  run_import \
    -ExecutePythonScript="$GAME/Scripts/Film/Season/import_sets.py"
  test -s "$ROOT/build/season-film/sets-imported.json"
  python3 - "$ROOT/build/season-film/sets-imported.json" "$ROOT/build/season-film/sets-uv32.json" <<'PY'
import json, sys
sets = json.load(open(sys.argv[1]))
uv32 = json.load(open(sys.argv[2]))
short = {k: (v, uv32.get(k)) for k, v in sets.items() if uv32.get(k) != v}
print(f"Season sets imported: {len(sets)} ({sum(sets.values())} meshes, {sum(uv32.values())} with 32-bit UVs)")
if len(sets) < 22 or short:
    sys.exit(f"season set import incomplete: {len(sets)} sets (need 22), UV32 mismatches {short}")
PY
fi

echo "=== 4/6 Cooking & staging all 23 maps into StintUE5-Mac-Shipping.app ==="
MAP_LIST=""
for cid in "${ALL_CIRCUITS[@]}"; do
  stem="$(tr '[:lower:]' '[:upper:]' <<< "${cid:0:1}")${cid:1}"
  MAP_LIST="${MAP_LIST:+${MAP_LIST}+}/Game/Maps/L_${stem}GP"
done
STORE="$GAME/Saved/Cooked/Mac/ue.projectstore"
if [[ -s "$STORE" ]]; then
  "$ENGINE/Engine/Binaries/Mac/UnrealPak" "$PROJECT" IoStore -StartZenServerForStage \
    -SponsorProcessID="$$" -ProjectStore="$STORE" -unattended || true
fi
"$BATCH/RunUAT.sh" BuildCookRun -project="$PROJECT" -platform=Mac -clientconfig=Shipping \
  -build -cook -stage -pak -map="$MAP_LIST" -unattended -noP4

BUNDLE="$STAGE/StintUE5-Mac-Shipping.app"
test -s "$BUNDLE/Contents/UE/StintUE5/Content/Paks/StintUE5-Mac.pak"
# Replay chooses one survey per venue. A stale loose file can silently put cars
# on a different surface from the geometry inside the cooked map.
for cid in "${ALL_CIRCUITS[@]}"; do
  stem="$(tr '[:lower:]' '[:upper:]' <<< "${cid:0:1}")${cid:1}"
  survey=FilmRoads
  if [[ "$cid" == spafrancorchamps ]]; then survey=SpaSurvey; fi
  for file in "${stem}Road.bin" "${stem}Pit.bin" "${stem}Contact.bin" "${stem}Signals.bin" "${stem}Layers.txt" "$cid-track-manifest.json"; do
    test -s "$GAME/Content/$survey/$file"
    cmp "$GAME/Content/$survey/$file" "$BUNDLE/Contents/UE/StintUE5/Content/$survey/$file"
  done
done

echo "=== 5/6 Staging StintUE5.app helper and building Stint.app ==="
mkdir -p "$ROOT/apple/build/Unreal"
ditto "$BUNDLE" "$ROOT/apple/build/Unreal/StintUE5.app"
cd "$ROOT/apple"
xcodegen generate
xcodebuild -quiet -project Stint.xcodeproj -scheme Stint -configuration Release \
  -destination "platform=macOS,arch=$(uname -m)" -derivedDataPath build ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build
bash Scripts/embed-miami.sh build/Build/Products/Release/Stint.app
codesign --force --sign - build/Build/Products/Release/Stint.app
codesign --verify --deep --strict build/Build/Products/Release/Stint.app
echo "=== 6/6 Done! Stint.app ready with all 23 2026 F1 venues ==="
