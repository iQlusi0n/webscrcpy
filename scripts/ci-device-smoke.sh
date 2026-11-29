#!/usr/bin/env bash
# Device-path check: start the built binary next to an attached device or emulator, run the smoke
# against it, and print the server log either way. Expects dist/webscrcpy (bun run build) and adb
# on PATH or in ADB_PATH. Used by .github/workflows/ci.yml; works the same locally.
set -euo pipefail

cd "$(dirname "$0")/.."
port="${PORT:-8000}"
data_root="$(mktemp -d)"
log="$data_root/server.log"

PORT="$port" DATA_ROOT="$data_root" ./dist/webscrcpy >"$log" 2>&1 &
server=$!

cleanup() {
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  echo "--- server log"
  cat "$log"
  rm -rf "$data_root"
}
trap cleanup EXIT

for _ in $(seq 1 100); do
  curl -fsS -o /dev/null "http://127.0.0.1:$port/api/config" && break
  sleep 0.2
done

bun run smoke --url "http://127.0.0.1:$port"
