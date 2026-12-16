#!/usr/bin/env bash
# Run a command while holding one of N machine-wide build slots, or an exclusive named lock.
#
#   bash unreal/Tools/buildslot.sh uv run unreal/Tools/circuit_builder/build_circuit.py monaco
#       heavy geometry builds: at most STINT_BUILD_SLOTS (default 5) run at once
#   STINT_LOCK=ue-project bash unreal/Tools/buildslot.sh <UnrealEditor or Build.sh command>
#       anything that opens or writes the Unreal project: one at a time
#   STINT_LOCK=ue-render  bash unreal/Tools/buildslot.sh <cook/stage command>
#       hold the renderer lock that trackshot.py uses, so nobody captures a half-staged game
#
# The command's exit status is returned. Locks live under build/ and are released on exit.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LOCKS="$ROOT/build"
mkdir -p "$LOCKS"
[[ $# -gt 0 ]] || { echo "usage: buildslot.sh command [args...]" >&2; exit 64; }

if [[ -n "${STINT_LOCK:-}" ]]; then
  echo "[buildslot] waiting for lock $STINT_LOCK" >&2
  exec /usr/bin/lockf -k "$LOCKS/.${STINT_LOCK}.lock" "$@"
fi

SLOTS="${STINT_BUILD_SLOTS:-5}"
announced=0
while :; do
  for ((i = 0; i < SLOTS; i++)); do
    /usr/bin/lockf -s -t 0 "$LOCKS/.build-slot-$i.lock" "$@"
    rc=$?
    # lockf(1) exits 75 (EX_TEMPFAIL) only when the lock is busy.
    [[ $rc -ne 75 ]] && exit $rc
  done
  if [[ $announced -eq 0 ]]; then echo "[buildslot] all $SLOTS slots busy, waiting" >&2; announced=1; fi
  /bin/sleep 3
done
