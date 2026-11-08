#!/bin/sh
# Set the primary group of one passwd entry. The username is left as it is.
#
# An earlier rewrite matched "user:pass:uid:" and replaced it with "pass:gid:",
# which deleted the username. That crashed startup whenever PUID already
# belonged to someone in the image (the default 1000 is Alpine's node user).
#
# Usage: sync-gid.sh USER GID PASSWD_FILE
set -eu

user=$1
gid=$2
file=$3

case "$user" in
  ''|*[:\ ]*|*[!A-Za-z0-9._-]*) echo "sync-gid: invalid user" >&2; exit 2 ;;
esac
case "$gid" in
  ''|*[!0-9]*) echo "sync-gid: invalid gid" >&2; exit 2 ;;
esac
if [ ! -f "$file" ]; then
  echo "sync-gid: no such file: $file" >&2
  exit 2
fi

tmp="${file}.tmp.$$"
# Rebuild the record with awk so a gid like 1000 cannot be read as a
# back-reference. Fields are rejoined with ":", which is how passwd stores them.
awk -F: -v user="$user" -v gid="$gid" '
  BEGIN { OFS = ":" }
  $1 == user { $4 = gid }
  { print }
' "$file" > "$tmp"
mv "$tmp" "$file"
