#!/bin/bash
# Linux: play in the browser on the fast graphics card. Starts the tiny local web server and opens the game in Chrome /
# Chromium (or Firefox) with the PRIME offload variables set, because browsers on Linux ignore the game's wish for the fast GPU.
#   ./play.sh            local copy (this folder)
#   ./play.sh online     the published game (https://cesipy.github.io/tirol-combat/), no local server
# The browser runs as its own instance with its own profile (~/.local/share/tirol-jet-browser): a browser that is already
# open would otherwise take over the tab and keep rendering on the integrated GPU. Einstellungen -> Grafik shows the card in use.
cd "$(dirname "$0")"
PORT=8765
URL="http://localhost:$PORT/"
if [ "$1" = "online" ]; then URL="https://cesipy.github.io/tirol-combat/"
else
  python3 tools/serve.py $PORT >/dev/null 2>&1 &
  SERVER=$!
  trap 'kill $SERVER 2>/dev/null' EXIT
  sleep 1
fi
if [ -e /proc/driver/nvidia/version ]; then   # proprietary NVIDIA driver
  export __NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia __VK_LAYER_NV_optimus=NVIDIA_only
  echo "Graphics: NVIDIA (PRIME render offload)"
else
  export DRI_PRIME=1                          # Mesa drivers: second card if there is one, otherwise no effect
  echo "Graphics: DRI_PRIME=1 (second card if present)"
fi
PROFILE="${XDG_DATA_HOME:-$HOME/.local/share}/tirol-jet-browser"
mkdir -p "$PROFILE"
for B in google-chrome google-chrome-stable chromium chromium-browser brave-browser; do
  if command -v "$B" >/dev/null 2>&1; then
    echo "Tirol Jet: $URL in $B  (close the browser window to stop)"
    "$B" --user-data-dir="$PROFILE/chromium" --no-first-run --ignore-gpu-blocklist --new-window "$URL" >/dev/null 2>&1
    exit 0
  fi
done
if command -v firefox >/dev/null 2>&1; then
  echo "Tirol Jet: $URL in firefox  (close the browser window to stop)"
  mkdir -p "$PROFILE/firefox"
  firefox --new-instance --profile "$PROFILE/firefox" "$URL" >/dev/null 2>&1
  exit 0
fi
echo "No browser found (google-chrome, chromium, brave-browser, firefox). Open $URL yourself, started like this:"
echo "  __NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia <browser> $URL"
[ -n "$SERVER" ] && wait $SERVER
