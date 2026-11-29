#!/bin/bash
# Double-click to play: starts a tiny local web server and opens the game.
cd "$(dirname "$0")"
PORT=8765
python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1 &
SERVER=$!
trap "kill $SERVER 2>/dev/null" EXIT
sleep 1
open "http://localhost:$PORT/"
echo "Tirol Jet is running at http://localhost:$PORT  (close this window to stop)"
wait $SERVER
