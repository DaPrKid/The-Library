#!/bin/sh
# Probe /api/health. BusyBox wget is usual on Alpine; node is the fallback so a
# slimmer base image still reports a real status instead of "unhealthy".
set -eu

port="${PORT:-8787}"
url="http://127.0.0.1:${port}/api/health"

if command -v wget >/dev/null 2>&1; then
  wget -qO- "$url" >/dev/null
  exit 0
fi

exec node --input-type=module -e \
  "const res = await fetch(process.argv[1]); if (!res.ok) process.exit(1)" \
  "$url"
