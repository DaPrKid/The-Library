#!/bin/sh
# Runs as root, makes the volume folders writable by PUID:PGID, then drops privileges.
# Mirrors the linuxserver.io convention Unraid users expect.
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
UMASK="${UMASK:-022}"
APP_HOME=/app

# adduser and the passwd rewrite both interpolate these. Anything that is not
# a number is refused before it can be treated as a flag or a sed expression.
case "$PUID" in
  ''|*[!0-9]*) echo "Shelfarr: PUID must be a number (got '${PUID}')" >&2; exit 1 ;;
esac
case "$PGID" in
  ''|*[!0-9]*) echo "Shelfarr: PGID must be a number (got '${PGID}')" >&2; exit 1 ;;
esac

umask "$UMASK"

if [ "$(id -u)" = "0" ]; then
  RUN_GROUP="$(awk -F: -v g="$PGID" '$3 == g { print $1; exit }' /etc/group)"
  if [ -z "$RUN_GROUP" ]; then
    RUN_GROUP=shelfarr
    addgroup -g "$PGID" "$RUN_GROUP"
  fi

  RUN_USER="$(awk -F: -v u="$PUID" '$3 == u { print $1; exit }' /etc/passwd)"
  if [ -z "$RUN_USER" ]; then
    RUN_USER=shelfarr
    adduser -D -H -u "$PUID" -G "$RUN_GROUP" -h "$APP_HOME" -s /sbin/nologin "$RUN_USER"
  elif [ "$RUN_USER" != "root" ]; then
    # Keep the primary group in sync with PGID (e.g. the image's node user).
    /usr/local/bin/sync-gid.sh "$RUN_USER" "$PGID" /etc/passwd
  fi

  mkdir -p /data /books /audiobooks /downloads
  # /data is the appdata folder (small), so fix it recursively.
  chown -R "$PUID:$PGID" /data
  # Library and downloads can be huge or on a slow array: only fix the roots.
  chown "$PUID:$PGID" /books /audiobooks /downloads

  echo "Shelfarr: running as ${RUN_USER} (${PUID}:${PGID}), umask ${UMASK}"
  exec su-exec "$RUN_USER" "$@"
fi

echo "Shelfarr: container started as uid $(id -u); PUID/PGID are ignored (not running as root)"
exec "$@"
