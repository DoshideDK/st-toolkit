#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

UNIT_LOG="$TMP_DIR/unit.log"
UI_LOG="$TMP_DIR/ui.log"

pnpm run --silent test:unit >"$UNIT_LOG" 2>&1 &
PID_UNIT=$!
pnpm run --silent test:ui >"$UI_LOG" 2>&1 &
PID_UI=$!

RC_UNIT=0
RC_UI=0
wait "$PID_UNIT" || RC_UNIT=$?
wait "$PID_UI" || RC_UI=$?

echo "[unit]"
cat "$UNIT_LOG"
echo "[ui]"
cat "$UI_LOG"

if [ "$RC_UNIT" -ne 0 ] || [ "$RC_UI" -ne 0 ]; then
  exit 1
fi
