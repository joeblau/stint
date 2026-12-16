#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Stint requires macOS and Xcode." >&2
  exit 1
fi

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "Install XcodeGen first: brew install xcodegen" >&2
  exit 1
fi

STINT_BUILD_CONFIGURATION="${STINT_CONFIGURATION:-Release}"

xcodegen generate
xcodebuild -quiet \
  -project Stint.xcodeproj \
  -scheme Stint \
  -configuration "$STINT_BUILD_CONFIGURATION" \
  -destination "platform=macOS,arch=$(uname -m)" \
  -derivedDataPath build \
  CODE_SIGNING_ALLOWED=NO \
  build

APP="build/Build/Products/$STINT_BUILD_CONFIGURATION/Stint.app"
bash Scripts/embed-miami.sh "$APP"
if pkill -x Stint 2>/dev/null; then
  sleep 0.3
fi

OPEN_ARGS=()
if [[ "${STINT_MIAMI_VIEW:-}" = 1 ]]; then
  OPEN_ARGS+=(--env STINT_MIAMI_VIEW=1)
fi
if [[ "${STINT_SPA_TAKE:-}" = 1 ]]; then
  STINT_CIRCUIT=spafrancorchamps
  OPEN_ARGS+=(--env STINT_SPA_TAKE=1 --env STINT_VENUE_VIEW=1)
fi
if [[ "${STINT_FILM:-}" = 1 ]]; then
  OPEN_ARGS+=(--env STINT_FILM=1 --env STINT_VENUE_VIEW=1)
fi
if [[ -n "${STINT_CIRCUIT:-}" ]]; then
  OPEN_ARGS+=(--env "STINT_CIRCUIT=$STINT_CIRCUIT")
fi
if [[ -n "${STINT_RENDER_STATS:-}" ]]; then
  OPEN_ARGS+=(--env "STINT_RENDER_STATS=$STINT_RENDER_STATS")
fi

open -n ${OPEN_ARGS[@]+"${OPEN_ARGS[@]}"} "$APP"
