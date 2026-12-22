#!/usr/bin/env bash
# Renders every concept in src/ to shots/ (desktop + phone). Needs Python and Microsoft Edge.
# Usage: bash ui-concepts/render.sh [concept-file-prefix]
set -euo pipefail
cd "$(dirname "$0")"
EDGE="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
PORT=3311
mkdir -p shots
python -m http.server $PORT --directory src >/dev/null 2>&1 &
SRV=$!
trap 'kill $SRV' EXIT
sleep 1
PROFILE="$(cygpath -w "${TMPDIR:-/tmp}/snipekom-edge-profile")" # own profile, or Edge hands off to a running browser
shot() { # url out w h
  rm -f "shots/$2"
  "$EDGE" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --user-data-dir="$PROFILE" --window-size="$3,$4" \
    --virtual-time-budget=25000 --run-all-compositor-stages-before-draw --screenshot="$(cygpath -w "$PWD/shots/$2")" "$1" >/dev/null 2>&1
  for _ in $(seq 1 30); do [[ -s "shots/$2" ]] && return; sleep 1; done
  echo "  (no output for $2)"
}
for f in src/${1:-}*.html; do
  name=$(basename "$f" .html)
  [[ $name == phone ]] && continue
  title=$(grep -o '<title>[^<]*' "$f" | sed 's/<title>//')
  desc=$(grep -o '<meta name="description" content="[^"]*' "$f" | sed 's/.*content="//' || true)
  shot "http://localhost:$PORT/$name.html" "$name-desktop.png" 1440 900
  enc() { python -c "import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))" "$1"; }
  shot "http://localhost:$PORT/phone.html?c=$name.html&t=$(enc "$title")&d=$(enc "$desc")" "$name-mobile.png" 1100 920
  echo "rendered $name"
done
