#!/usr/bin/env bash
#
# testAllDev.sh — start all docx-toolkit apps in dev mode at once.
# Runs the equivalent of `npm run dev:ai`, `dev:converter`, and `dev:shell`
# concurrently. Ctrl+C stops all of them together.
#
# Works on macOS and Linux.

set -uo pipefail

# Always run from the repo root (dir this script lives in).
cd "$(dirname "$0")"

# On exit, signal the whole process group so vite/tsx watchers and every
# node process they spawned get torn down together — no orphans.
cleanup() {
  trap - INT TERM EXIT
  echo ""
  echo "[testAllDev] stopping all apps..."
  kill 0 2>/dev/null || true
}
trap cleanup INT TERM EXIT

start() {
  local name="$1" script="$2"
  echo "[testAllDev] starting $name (npm run $script)"
  npm run "$script" 2>&1 | sed "s/^/[$name] /" &
}

start "ai"        dev:ai
start "converter" dev:converter
start "shell"     dev:shell

echo "[testAllDev] all apps launched — press Ctrl+C to stop them all."
wait
