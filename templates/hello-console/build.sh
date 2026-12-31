#!/usr/bin/env bash
# Compile and run hello-console with AOT. All outputs land in as3compiler/temp/.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
OUT="$ROOT/temp/templates/hello-console"

mkdir -p "$OUT"
cd "$ROOT"
node src/index.ts \
  "$DIR/util.as" \
  "$DIR/main.as" \
  -o "$OUT/app" \
  --run
