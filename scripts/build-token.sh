#!/usr/bin/env bash
set -euo pipefail
# Cap concurrent heavy dotnet builds to max(2, cores/6) using numbered flock slots.
CORES="$(nproc 2>/dev/null || echo 8)"
MAX_SLOTS=$(( CORES / 6 ))
if [ "$MAX_SLOTS" -lt 2 ]; then MAX_SLOTS=2; fi
if [ "$MAX_SLOTS" -gt 8 ]; then MAX_SLOTS=8; fi
LOCK_DIR="${XDG_RUNTIME_DIR:-/tmp}/noe-build-locks"
mkdir -p "$LOCK_DIR"
acquired=""
for attempt in $(seq 1 600); do
  for i in $(seq 1 "$MAX_SLOTS"); do
    exec 9>"$LOCK_DIR/slot-$i.lock"
    if flock -n 9; then
      acquired="$i"
      break 2
    fi
  done
  sleep 0.5
done
if [ -z "$acquired" ]; then
  echo "build-token: timed out waiting for build slot" >&2
  exit 1
fi
"$@"
