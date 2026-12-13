#!/usr/bin/env bash
# Real Islo ACP smoke test for Yanhuo Remote V2.
#
# Builds hostd / relayd / yhctl into a scratch directory (never the repo's
# bin/), then runs internal/islo TestRealIsloEndToEnd: its own relayd and
# hostd on free loopback ports, a temporary pairing and config directory, and
# one new real Islo conversation. Produces a redacted report under
# .tmp-test/islo-e2e-artifacts/<timestamp>/.
#
# It only starts and stops processes it launched itself. It needs the web
# build (web/dist) because relayd serves it; the script builds it if missing.
#
# Usage (Git Bash, from yanhuo-remote-v2/):
#   scripts/islo-e2e.sh --cli <islo.exe> --factory <factory key> --model <model> \
#       [--harness codex] [--provider islo_inference] [--out <dir>]
#
# The host must be logged in to Islo first (`islo login`). The script refuses
# to run otherwise instead of burning a run on an auth failure.

set -euo pipefail

GO="${GO:-/c/Go/bin/go.exe}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI=""; FACTORY=""; MODEL=""; HARNESS="codex"; PROVIDER="islo_inference"; OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cli) CLI="$2"; shift 2 ;;
    --factory) FACTORY="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --harness) HARNESS="$2"; shift 2 ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$CLI" ] && [ -n "$FACTORY" ] && [ -n "$MODEL" ] || { echo "--cli, --factory and --model are required" >&2; exit 2; }
CLI_WIN="$CLI"
case "$CLI" in
  /*) CLI_WIN="$(cygpath -w "$CLI")" ;;
esac
[ -f "$CLI_WIN" ] || { echo "islo CLI not found: $CLI" >&2; exit 2; }

# The login session lives in the user profile, so any copy of the CLI can
# report it. Nothing here reads or prints the credential itself. (The output
# is captured first: a `grep -q` that exits early would break the pipe and,
# under pipefail, read as a failure.)
LOGIN_STATUS="$("$CLI_WIN" status 2>/dev/null || true)"
case "$LOGIN_STATUS" in
  *"Status: Logged in"*) ;;
  *) echo "Islo is not logged in on this host. Run: \"$CLI_WIN\" login" >&2; exit 3 ;;
esac

[ -n "$OUT" ] || OUT="$ROOT/.tmp-test/islo-e2e-artifacts/$(date +%Y%m%d-%H%M%S)"
BIN="$ROOT/.tmp-test/islo-e2e-bin"
mkdir -p "$OUT" "$BIN"
cd "$ROOT"
if [ ! -f web/dist/index.html ]; then
  (cd web && npm run build)
fi
"$GO" build -o "$BIN/hostd.exe" ./cmd/hostd
"$GO" build -o "$BIN/relayd.exe" ./cmd/relayd
"$GO" build -o "$BIN/yhctl.exe" ./cmd/yhctl

echo "artifacts: $OUT"
set +e
YANHUO_ISLO_E2E=1 \
YANHUO_ISLO_BIN_DIR="$(cygpath -w "$BIN")" \
YANHUO_ISLO_CLI="$CLI_WIN" \
YANHUO_ISLO_FACTORY="$FACTORY" \
YANHUO_ISLO_MODEL="$MODEL" \
YANHUO_ISLO_HARNESS="$HARNESS" \
YANHUO_ISLO_MODEL_PROVIDER="$PROVIDER" \
YANHUO_ISLO_E2E_OUT="$(cygpath -w "$OUT")" \
"$GO" test ./internal/islo/ -run TestRealIsloEndToEnd -v -count=1 -timeout 25m 2>&1 | tee "$OUT/test-output.log"
STATUS=${PIPESTATUS[0]}
set -e
# The test output repeats host paths; keep the shareable copy redacted.
sed -e "s#$(cygpath -w "$ROOT" | sed 's/[\/&]/\\&/g')#<repo>#g" -e "s#$HOME#<home>#g" "$OUT/test-output.log" > "$OUT/test-output.redacted.log"
echo "report: $OUT/islo-e2e-report.md"
exit "$STATUS"
