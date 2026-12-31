#!/usr/bin/env bash
# Usage:
#   ./build.sh aot   build native AOT executable into as3compiler/temp/templates/air-window/aot/
#   ./build.sh air   compile AIR SWF with mxmlc into .../air/ (set AIRSDK_HOME first)
# Window apps loop forever: use the printed bounded background-PID smoke command
# (works on macOS/Linux without GNU `timeout`); BOOT OK in run.log/adl.log is a pass.
set -euo pipefail

MODE="${1:-aot}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"

if [[ "$MODE" == "aot" ]]; then
  OUT="$ROOT/temp/templates/air-window/aot"
  mkdir -p "$OUT"
  cd "$ROOT"
  node src/index.ts \
    --air-app "$DIR/app.xml" \
    --main-class pkg.Main \
    -o "$OUT/AotWin"
  echo "Built $OUT/AotWin"
  echo "Smoke run: (cd \"$OUT\"; ./AotWin > run.log 2>&1 & p=\$!; sleep 7; kill -9 \$p 2>/dev/null; wait \$p 2>/dev/null; cat run.log)"
elif [[ "$MODE" == "air" ]]; then
  SDK="${AIRSDK_HOME:-}"
  if [[ -z "$SDK" || ! -x "$SDK/bin/mxmlc" ]]; then
    echo "error: set AIRSDK_HOME to an AIR SDK root containing bin/mxmlc and bin/adl" >&2
    exit 1
  fi
  OUT="$ROOT/temp/templates/air-window/air"
  mkdir -p "$OUT"
  cp "$DIR/app.xml" "$OUT/app.xml"
  "$SDK/bin/mxmlc" \
    -external-library-path+="$SDK/frameworks/libs/air/airglobal.swc" \
    -source-path+="$DIR/src" \
    -output="$OUT/AotWin.swf" \
    "$DIR/src/pkg/Main.as"
  echo "Built $OUT/AotWin.swf"
  echo "Smoke run: (cd \"$OUT\"; \"$SDK/bin/adl\" app.xml > adl.log 2>&1 & p=\$!; sleep 8; kill -9 \$p 2>/dev/null; wait \$p 2>/dev/null; cat adl.log)"
else
  echo "usage: $0 [aot|air]" >&2
  exit 1
fi
