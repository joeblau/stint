#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$PROJECT_DIR/../.." && pwd)"
UPROJECT="$PROJECT_DIR/StintUE5.uproject"
GLB_PATH="$REPO_ROOT/unreal/Assets/miami/MiamiVenue.glb"
IMPORT_SCRIPT="$PROJECT_DIR/Content/Python/import_miami.py"

REIMPORT=0
for arg in "$@"; do
  case "$arg" in
    --reimport) REIMPORT=1 ;;
  esac
done

# Ensure the offline Miami GLB exists before launching Unreal Engine
if [[ ! -f "$GLB_PATH" ]]; then
  echo "[Stint] Baked Miami GLB not found — baking now..."
  "$REPO_ROOT/unreal/Tools/bake-venue.sh"
fi

ENGINE="${UE5_ROOT:-/Users/Shared/Epic Games/UE_5.9}"
EDITOR_BIN="${UE5_EDITOR:-$ENGINE/Engine/Binaries/Mac/UnrealEditor.app/Contents/MacOS/UnrealEditor}"

if [[ -z "$EDITOR_BIN" || ! -x "$EDITOR_BIN" ]]; then
  echo "Unreal Engine 5.9 was not found in /Users/Shared/Epic Games/."
  echo ""
  echo "To install Unreal Engine 5.9 on Apple Silicon macOS:"
  echo "  1. Install Epic Games Launcher:  brew install --cask epic-games"
  echo "  2. Open Epic Games Launcher -> Unreal Engine -> Library -> Install Engine 5.9 (macOS)."
  echo "  3. Re-run this launcher (or double-click unreal/StintUE5/StintUE5.uproject):"
  echo "       $0"
  echo ""
  echo "If UE5 is installed in a custom directory, pass:"
  echo "  UE5_EDITOR=\"/path/to/UnrealEditor.app/Contents/MacOS/UnrealEditor\" $0"
  exit 1
fi

ENGINE="${EDITOR_BIN%%/Engine/Binaries/*}"
"$ENGINE/Engine/Build/BatchFiles/Mac/Build.sh" StintUE5Editor Mac Development -Project="$UPROJECT" -WaitMutex
echo "[Stint] Launching Unreal Engine: $EDITOR_BIN"
echo "[Stint] Project: $UPROJECT"

if [[ "$REIMPORT" -eq 1 ]]; then
  echo "[Stint] Running forced re-import of MiamiVenue.glb..."
  exec "$EDITOR_BIN" "$UPROJECT" -ExecutePythonScript="$IMPORT_SCRIPT"
else
  # First launch auto-runs Content/Python/init_unreal.py -> imports Miami & saves /Game/Maps/L_MiamiGP
  exec "$EDITOR_BIN" "$UPROJECT"
fi
