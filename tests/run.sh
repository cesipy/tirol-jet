#!/usr/bin/env bash
# Tirol Jet test runner.
#   tests/run.sh              unit tests (node) + browser smoke test
#   tests/run.sh --unit       unit tests only (fast, no browser)
#   tests/run.sh --shots      also run the screenshot tour (for CRITIQUE.md)
#   tests/run.sh --swiftshader  render with SwiftShader instead of the GPU (very slow: < 1 fps)
# Screenshots + smoke-results.json go to $QA_OUT (default: the QA scratchpad).
set -u
cd "$(dirname "$0")"
ROOT="$(cd .. && pwd)"
PORT=8766
UNIT_ONLY=0; SMOKE_ARGS=()
for a in "$@"; do case "$a" in --unit) UNIT_ONLY=1 ;; *) SMOKE_ARGS+=("$a") ;; esac; done

[ -d node_modules/puppeteer-core ] && [ -d node_modules/three ] || npm install --silent >/dev/null 2>&1 || { echo "npm install failed"; exit 2; }

echo "== unit tests (node --test)"
UNIT_OUT=$(node --test --test-reporter=spec unit/*.test.mjs 2>&1); UNIT_RC=$?
echo "$UNIT_OUT" | grep -vE '^\s+at |^\s*$' | sed -n '1,400p' | grep -E '✔|✖|﹣|^\s{2}[a-z].*:|ℹ (tests|pass|fail|skipped)|AssertionError|Error:' | grep -v 'failing tests:' | awk '!seen[$0]++'
UNIT_PASS=$(echo "$UNIT_OUT" | sed -n 's/^ℹ pass //p' | tail -1); UNIT_FAIL=$(echo "$UNIT_OUT" | sed -n 's/^ℹ fail //p' | tail -1); UNIT_SKIP=$(echo "$UNIT_OUT" | sed -n 's/^ℹ skipped //p' | tail -1)

SMOKE_RC=0; SMOKE_SUM="(not run)"
if [ $UNIT_ONLY = 0 ]; then
  echo; echo "== browser smoke test"
  if ! curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then
    echo "starting python3 -m http.server $PORT in $ROOT"
    (cd "$ROOT" && python3 -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1 &) ; sleep 1
  fi
  if pgrep -f "node smoke/smoke.mjs" >/dev/null; then echo "another smoke run is active – skipping (one Chrome at a time)"; SMOKE_SUM="(skipped: already running)";
  else
    node smoke/smoke.mjs "${SMOKE_ARGS[@]+"${SMOKE_ARGS[@]}"}" 2>&1 | tee /tmp/tj-smoke-$$.log | grep -vE '^\s+at '; SMOKE_RC=${PIPESTATUS[0]}
    SMOKE_SUM=$(grep '^smoke:' /tmp/tj-smoke-$$.log | tail -1); rm -f /tmp/tj-smoke-$$.log
  fi
fi
echo
echo "================ SUMMARY ================"
echo "unit : ${UNIT_PASS:-0} pass, ${UNIT_FAIL:-?} fail, ${UNIT_SKIP:-0} skipped"
echo "${SMOKE_SUM}"
[ $UNIT_RC = 0 ] && [ $SMOKE_RC = 0 ] && echo "RESULT: PASS" || echo "RESULT: FAIL"
[ $UNIT_RC = 0 ] && [ $SMOKE_RC = 0 ]
