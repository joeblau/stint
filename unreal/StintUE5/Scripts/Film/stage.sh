#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
work="$PWD/build/raidillon"
scripts="$PWD/unreal/StintUE5/Scripts/Film"
engine="${UE5_ROOT:-/Users/Shared/Epic Games/UE_5.9}/Engine"
project="$work/project/StintUE5/StintUE5.uproject"
if [[ "${1:-}" != cook ]]; then
    bash "$scripts/project.sh"
    uv run "$scripts/set.py"
    : > "$work/imported.txt"
    "$engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor" "$project" \
        -unattended -nosplash -NoSound -RenderOffscreen -stdout -FullStdOutLogOutput \
        -ExecutePythonScript="$scripts/import_set.py" > "$work/import.log" 2>&1
    test -s "$work/imported.txt"
fi
store="$work/project/StintUE5/Saved/Cooked/Mac/ue.projectstore"
# Keep the cook store alive through packaging, including a fresh stage.
if [[ ! -s "$store" ]]; then
    "$engine/Build/BatchFiles/RunUAT.sh" BuildCookRun -project="$project" -platform=Mac -clientconfig=Shipping \
        -build -cook -map=/Game/Maps/L_SpafrancorchampsGP -unattended -noP4 > "$work/initial.log" 2>&1
fi
if [[ -s "$store" ]]; then
    "$engine/Binaries/Mac/UnrealPak" "$project" IoStore -StartZenServerForStage -SponsorProcessID="$$" -ProjectStore="$store" -unattended
fi
"$engine/Build/BatchFiles/RunUAT.sh" BuildCookRun -project="$project" -platform=Mac -clientconfig=Shipping \
    -build -cook -stage -pak -map=/Game/Maps/L_SpafrancorchampsGP -unattended -noP4 > "$work/cook.log" 2>&1
tail -6 "$work/cook.log"
