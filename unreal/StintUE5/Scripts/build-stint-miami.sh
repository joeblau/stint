#!/usr/bin/env bash
# Build and cook the actual Unreal renderer for the local, unsigned Mac app.
set -euo pipefail
cd "$(dirname "$0")/../../.."
ROOT="$PWD"
GAME="$ROOT/unreal/StintUE5"
PROJECT="$GAME/StintUE5.uproject"
STAGE="$GAME/Saved/StagedBuilds/Mac"
ENGINE="${UE5_ROOT:-}"
if [[ -z "$ENGINE" && -n "${UE5_EDITOR:-}" ]]; then
    ENGINE="${UE5_EDITOR%%/Engine/Binaries/*}"
fi
if [[ -z "$ENGINE" ]]; then
    ENGINE="/Users/Shared/Epic Games/UE_5.9"
fi
if [[ ! -x "$ENGINE/Engine/Build/BatchFiles/RunUAT.sh" ]]; then
    echo "Install Unreal Engine 5.9 from Epic Games Launcher, or set UE5_ROOT to the installation." >&2
    exit 2
fi
for file in MiamiVenue.glb MiamiFleet.glb MiamiInstances.json MiamiRoad.bin MiamiPit.bin MiamiSky.hdr; do
    if [[ ! -s "$ROOT/unreal/Assets/miami/$file" ]]; then
        "$ROOT/unreal/Tools/bake-venue.sh"
        break
    fi
done
if [[ ! -s "$ROOT/build/monaco/monaco_ortho.jpg" ]]; then
    uv run "$ROOT/unreal/Tools/fetch-monaco-ortho.py"
fi
if [[ ! -s "$ROOT/build/monaco/monaco_armco_diffuse.jpg" || "$ROOT/unreal/Tools/bake_realism_textures.py" -nt "$ROOT/build/monaco/monaco_armco_diffuse.jpg" ]]; then
    uv run --offline "$ROOT/unreal/Tools/bake_realism_textures.py"
fi
for file in MonacoVenue.glb MonacoInstances.json MonacoRoad.bin MonacoPit.bin; do
    if [[ ! -s "$ROOT/unreal/Assets/monaco/$file" ]]; then
        # Monaco comes from the generic circuit builder (circuits/monaco.json); the legacy baker is retired.
        uv run "$ROOT/unreal/Tools/circuit_builder/build_circuit.py" monaco
        break
    fi
done
HALO_SRC="$ROOT/unreal/Assets/miami/MiamiCockpit.glb"
if [[ ! -s "$HALO_SRC" || "$ROOT/unreal/Tools/bake-cockpit.py" -nt "$HALO_SRC" ]]; then
    uv run "$ROOT/unreal/Tools/bake-cockpit.py"
fi
BATCH="$ENGINE/Engine/Build/BatchFiles"
"$BATCH/Mac/Build.sh" StintUE5Editor Mac Development -Project="$PROJECT" -WaitMutex
mkdir -p "$ROOT/build/miami"
LEVEL="$GAME/Content/Maps/L_MiamiGP.umap"
STAMP="$ROOT/build/miami/last-import.txt"
SOURCE="$ROOT/unreal/Assets/miami"
IMPORT="$GAME/Content/Python/import_miami.py"
if [[ ! -s "$LEVEL" || ! -s "$STAMP" || ! -d "$GAME/Content/Stint/Fleet/Articulated" || ! -d "$GAME/Content/Stint/Miami" ||
      "$IMPORT" -nt "$STAMP" || "$SOURCE/MiamiVenue.glb" -nt "$STAMP" || "$SOURCE/MiamiFleet.glb" -nt "$STAMP" ||
      "$SOURCE/MiamiInstances.json" -nt "$STAMP" || "$SOURCE/miami-track-manifest.json" -nt "$STAMP" ]]; then
    MARKER="$(mktemp "$ROOT/build/miami/import.XXXXXX")"
    STINT_IMPORT_MARKER="$MARKER" "$ENGINE/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor" "$PROJECT" \
        -unattended -nosplash -NoSound -RenderOffscreen -ExecutePythonScript="$IMPORT"
    if [[ ! -s "$MARKER" || ! -s "$LEVEL" ]]; then
        echo "Unreal did not save the new Miami level. See ~/Library/Logs/Unreal Engine/StintUE5Editor." >&2
        exit 1
    fi
    mv "$MARKER" "$STAMP"
fi
mkdir -p "$ROOT/build/monaco"
MONACO_LEVEL="$GAME/Content/Maps/L_MonacoGP.umap"
MONACO_STAMP="$ROOT/build/monaco/last-import.txt"
MONACO_SOURCE="$ROOT/unreal/Assets/monaco"
MONACO_IMPORT="$GAME/Content/Python/import_monaco.py"
if [[ ! -s "$MONACO_LEVEL" || ! -s "$MONACO_STAMP" || ! -d "$GAME/Content/Stint/Monaco" ||
      "$MONACO_IMPORT" -nt "$MONACO_STAMP" || "$MONACO_SOURCE/MonacoVenue.glb" -nt "$MONACO_STAMP" ||
      "$MONACO_SOURCE/MonacoInstances.json" -nt "$MONACO_STAMP" || "$MONACO_SOURCE/monaco-track-manifest.json" -nt "$MONACO_STAMP" ]]; then
    MARKER="$(mktemp "$ROOT/build/monaco/import.XXXXXX")"
    STINT_IMPORT_MARKER="$MARKER" "$ENGINE/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor" "$PROJECT" \
        -unattended -nosplash -NoSound -RenderOffscreen -ExecutePythonScript="$MONACO_IMPORT"
    if [[ ! -s "$MARKER" || ! -s "$MONACO_LEVEL" ]]; then
        echo "Unreal did not save the new Monaco level. See ~/Library/Logs/Unreal Engine/StintUE5Editor." >&2
        exit 1
    fi
    mv "$MARKER" "$MONACO_STAMP"
fi
build_effect() {
    local asset="$GAME/Content/Stint/Effects/$1.uasset" builder="$GAME/Content/Python/$2.py"
    if [[ ! -s "$asset" || "$builder" -nt "$asset" || ( -n "${3:-}" && "$3" -nt "$asset" ) ]]; then
        "$ENGINE/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor" "$PROJECT" \
            -unattended -nosplash -NoSound -RenderOffscreen -ExecutePythonScript="$builder"
        if [[ ! -s "$asset" || "$builder" -nt "$asset" || ( -n "${3:-}" && "$3" -nt "$asset" ) ]]; then
            echo "Failed to build $1." >&2
            exit 1
        fi
    fi
}
build_effect M_SkidSpark build_spark
build_effect M_ReplayShutter build_shutter
build_effect Halo/MiamiCockpit/StaticMeshes/MiamiCockpit import_cockpit "$HALO_SRC"
WEAR="$ROOT/build/miami/T_MiamiWear.png"
MONACO_WEAR="$ROOT/build/monaco/T_MonacoWear.png"
BAKE="$ROOT/unreal/Tools/bake-rubber.py"
if [[ ! -s "$WEAR" || ! -s "$SOURCE/MiamiRubber.jpg" || ! -s "$GAME/Content/Stint/Effects/T_MiamiWear.uasset" ||
      "$BAKE" -nt "$WEAR" || "$STAMP" -nt "$WEAR" || "$SOURCE/MiamiRoad.bin" -nt "$WEAR" ||
      "$SOURCE/MiamiVenue.glb" -nt "$WEAR" ]]; then
    uv run "$BAKE" --circuit miami
fi
if [[ ! -s "$MONACO_WEAR" || ! -s "$MONACO_SOURCE/MonacoRubber.jpg" || ! -s "$GAME/Content/Stint/Effects/T_MonacoWear.uasset" ||
      "$BAKE" -nt "$MONACO_WEAR" || "$MONACO_STAMP" -nt "$MONACO_WEAR" || "$MONACO_SOURCE/MonacoRoad.bin" -nt "$MONACO_WEAR" ||
      "$MONACO_SOURCE/MonacoVenue.glb" -nt "$MONACO_WEAR" ]]; then
    uv run "$BAKE" --circuit monaco
fi
for surface in M_RacingSurface M_MonacoRacingSurface M_Bodywork M_RoadPaint M_Practical M_Harbor; do
    build_effect "$surface" build_surfaces "$MONACO_WEAR"
done
# Keep the local cook store alive between the editor exiting and staging.
# Otherwise an incremental package can stall waiting for the Zen oplog.
STORE="$GAME/Saved/Cooked/Mac/ue.projectstore"
if [[ -s "$STORE" ]]; then
    "$ENGINE/Engine/Binaries/Mac/UnrealPak" "$PROJECT" IoStore -StartZenServerForStage \
        -SponsorProcessID="$$" -ProjectStore="$STORE" -unattended
fi
"$BATCH/RunUAT.sh" BuildCookRun -project="$PROJECT" -platform=Mac -clientconfig=Shipping \
    -build -cook -stage -pak -map=/Game/Maps/L_MiamiGP+/Game/Maps/L_MonacoGP -unattended -noP4
# Xcode stages the complete game here. The Mac archive can contain only
# the executable from Binaries/Mac, without the cooked level.
BUNDLE="$STAGE/StintUE5-Mac-Shipping.app"
if [[ ! -s "$BUNDLE/Contents/UE/StintUE5/Content/Paks/StintUE5-Mac.pak" ]]; then
    echo 'Unreal did not stage the cooked Mac game.' >&2
    exit 1
fi
python3 "$GAME/Scripts/check-renderer.py" "$BUNDLE" miami
python3 "$GAME/Scripts/check-renderer.py" "$BUNDLE" monaco
# Stage before switching the helper used by subsequent Stint builds.
mkdir -p "$ROOT/apple/build/Unreal"
ditto "$BUNDLE" "$ROOT/apple/build/Unreal/StintUE5.app"
cd "$ROOT/apple"
xcodegen generate
xcodebuild -quiet -project Stint.xcodeproj -scheme Stint -configuration Release \
    -destination "platform=macOS,arch=$(uname -m)" -derivedDataPath build ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build
bash Scripts/embed-miami.sh build/Build/Products/Release/Stint.app
if [[ "${1:-}" == "--run-monaco" ]]; then
    open -n --env STINT_CIRCUIT=monaco --env STINT_MIAMI_VIEW=1 build/Build/Products/Release/Stint.app
elif [[ "${1:-}" == "--run" ]]; then
    open -n --env STINT_CIRCUIT=miami --env STINT_MIAMI_VIEW=1 build/Build/Products/Release/Stint.app
else
    echo "Ready. Run STINT_CIRCUIT=monaco STINT_MIAMI_VIEW=1 bun run mac:stint from apple/."
fi
