#!/usr/bin/env bash
set -euo pipefail

# Comprehensive Linux real-machine acceptance harness for Yanhuo Coder standalone binary.
#
# Design principles:
#   - Zero false positives: every test case has an explicit status in
#     {PASS, FAIL, SKIPPED, BLOCKED, NOT TESTED}.
#   - Mandatory tests that do not execute (missing python3, PYTHONOPTIMIZE/-O,
#     missing manifest, failed isolation gate, omitted case) NEVER yield overall PASS.
#   - Strict whitelist child-process environment isolation: inherited model configs,
#     provider credentials, proxy vars, and user HOME legacy configs cannot leak.
#   - Pre-inference model-source verification gate blocks all inference cases on mismatch.
#   - Zero reliance on Python's strippable `assert` statements; explicit check() + __debug__ guard.
#   - Asserts product-owned process-tree termination after SIGTERM/SIGKILL BEFORE fallback cleanup.
#   - Uses local loopback OpenAI-compatible mock servers only (no paid models, no public ports).
#   - Tracks and cleans up only child processes spawned by this script; never touches host services.

SCRIPT_NAME="linux-acceptance"
BINARY=""
MANIFEST=""
REPORT_JSON=""
PYTHON_BIN="${PYTHON_BIN:-python3}"
REDACT=0
OP_TIMEOUT=25
SELFTEST_FAIL_MOCK_BIND=0
SELFTEST_OMIT_CASE=""
SELFTEST_CRASH_MIDRUN=0
SELFTEST_INJECT_MISMATCH=0

usage() {
  cat <<'EOF'
Usage: bash scripts/linux-acceptance.sh [options] [binary-path]

Options:
  --manifest <path>             Path to build-manifest.json (defaults to <binary-dir>/build-manifest.json)
  --report-json <path>          Write machine-readable JSON acceptance report to <path>
  --python <cmd>                Python 3 interpreter to use (default: python3)
  --timeout <sec>               Per-operation timeout in seconds (default: 25)
  --redact                      Redact hostname/username/workdir prefix in output and JSON report
  -h, --help                    Show this help message

Negative harness self-test flags (must fail closed and NEVER return PASS):
  --selftest-fail-mock-bind     Simulate mock-server startup bind failure
  --selftest-omit-case <id>     Simulate missing mandatory case execution
  --selftest-crash-midrun       Simulate unexpected mid-suite process crash
  --selftest-inject-mismatch    Simulate mismatched provider baseUrl to verify pre-inference gate
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --manifest)
      MANIFEST="${2:-}"
      shift 2
      ;;
    --report-json)
      REPORT_JSON="${2:-}"
      shift 2
      ;;
    --python)
      PYTHON_BIN="${2:-}"
      shift 2
      ;;
    --timeout)
      OP_TIMEOUT="${2:-25}"
      shift 2
      ;;
    --redact)
      REDACT=1
      shift
      ;;
    --selftest-fail-mock-bind)
      SELFTEST_FAIL_MOCK_BIND=1
      shift
      ;;
    --selftest-omit-case)
      SELFTEST_OMIT_CASE="${2:-}"
      shift 2
      ;;
    --selftest-crash-midrun)
      SELFTEST_CRASH_MIDRUN=1
      shift
      ;;
    --selftest-inject-mismatch)
      SELFTEST_INJECT_MISMATCH=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "[$SCRIPT_NAME] ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -z "$BINARY" ]]; then
        BINARY="$1"
      else
        echo "[$SCRIPT_NAME] ERROR: unexpected positional argument: $1" >&2
        exit 2
      fi
      shift
      ;;
  esac
done

BINARY="${BINARY:-./dist/linux-x64/yanhuo}"
if [[ ! -f "$BINARY" ]]; then
  echo "[$SCRIPT_NAME] ERROR: binary not found: $BINARY" >&2
  exit 2
fi

BIN_DIR="$(cd "$(dirname "$BINARY")" && pwd)"
BIN_ABS="$BIN_DIR/$(basename "$BINARY")"
MANIFEST_EXPLICIT=0
if [[ -n "$MANIFEST" ]]; then
  MANIFEST_EXPLICIT=1
elif [[ -f "$BIN_DIR/build-manifest.json" ]]; then
  MANIFEST="$BIN_DIR/build-manifest.json"
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/yanhuo-linux-acceptance.XXXXXX")"
PID_REGISTRY="$WORKDIR/spawned.pids"
touch "$PID_REGISTRY"

cleanup() {
  local rc=$?
  if [[ -f "$PID_REGISTRY" ]]; then
    while IFS= read -r pid; do
      [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || continue
      if kill -0 "$pid" 2>/dev/null; then
        kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
      fi
    done < "$PID_REGISTRY"
    sleep 0.2
    while IFS= read -r pid; do
      [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || continue
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
      fi
    done < "$PID_REGISTRY"
  fi
  chmod -R u+rwx "$WORKDIR" 2>/dev/null || true
  rm -rf "$WORKDIR" 2>/dev/null || true
  exit "$rc"
}
trap cleanup EXIT INT TERM

BIN_COPY="$WORKDIR/bin/yanhuo"
HOME_DIR="$WORKDIR/home"
WS_DIR="$WORKDIR/workspace"
mkdir -p "$WORKDIR/bin" "$HOME_DIR" "$WS_DIR"
cp "$BIN_ABS" "$BIN_COPY"
chmod +x "$BIN_COPY"

# Collect basic host/binary facts in bash so even fail-closed preflight produces audited output.
UNAME_S="$(uname -s 2>/dev/null || echo unknown)"
UNAME_R="$(uname -r 2>/dev/null || echo unknown)"
UNAME_M="$(uname -m 2>/dev/null || echo unknown)"
HOSTNAME_RAW="$(hostname 2>/dev/null || echo unknown)"
USER_RAW="$(id -un 2>/dev/null || echo unknown)"
UID_RAW="$(id -u 2>/dev/null || echo unknown)"
DISTRO_PRETTY="$(grep -E '^PRETTY_NAME=' /etc/os-release 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '"' || echo unknown)"
GLIBC_LINE="$(ldd --version 2>&1 | head -n1 || echo unknown)"
FILE_OUT="$(command -v file >/dev/null 2>&1 && file "$BIN_COPY" 2>&1 || echo 'file(1) unavailable')"
LDD_OUT="$(command -v ldd >/dev/null 2>&1 && ldd "$BIN_COPY" 2>&1 || echo 'ldd unavailable')"
if command -v sha256sum >/dev/null 2>&1; then
  BIN_SHA256="$(sha256sum "$BIN_COPY" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  BIN_SHA256="$(shasum -a 256 "$BIN_COPY" | awk '{print $1}')"
else
  BIN_SHA256=""
fi
BIN_SIZE="$(wc -c < "$BIN_COPY" | tr -d '[:space:]')"

redact_str() {
  local s="$1"
  if [[ "$REDACT" -eq 1 ]]; then
    s="${s//$HOSTNAME_RAW/<redacted-host>}"
    s="${s//$USER_RAW/<redacted-user>}"
    s="${s//$WORKDIR/<redacted-workdir>}"
  fi
  printf '%s' "$s"
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

emit_bash_blocked_report() {
  local block_id="$1"
  local block_reason="$2"
  local dep01_status="$3"
  local dep01_detail="$4"
  local dep02_status="$5"
  local dep02_detail="$6"

  local env02_status="BLOCKED"
  local env02_detail="manifest JSON verification blocked (${block_reason}); sha256=${BIN_SHA256:-unknown}; size=${BIN_SIZE}"

  local blocked_cases=(
    "CLI-03|CLI doctor --json in isolated home & workspace"
    "CLI-04|CLI models --json via isolated providers file"
    "ISO-01|Pre-inference model source & environment isolation gate"
    "ISO-02|Two-mock conflict isolation test (zero non-target requests)"
    "CLI-05|CLI single-turn run --json"
    "CLI-06|CLI real incremental streaming output"
    "CLI-07|CLI file read_file / write_file / edit_file"
    "CLI-08|CLI Linux shell run_command execution"
    "CLI-09|CLI run_command uname/hostname/pwd ground-truth verification"
    "CLI-10|CLI Chinese input, Chinese filename & space-containing path"
    "CLI-11|CLI exit codes, error handling & clean process release"
    "CLI-12|CLI Linux file permissions & unwritable directory EACCES"
    "CLI-13|CLI session persistence & cross-process resume"
    "ACP-CANCEL-01|ACP v2 session/cancel during model streaming generation"
    "ACP-CANCEL-02|ACP v2 session/cancel during tool execution (no follow-up write)"
    "ACP-CANCEL-03|ACP v2 session/cancel while waiting for permission approval"
    "ACP-CANCEL-04|ACP v2 session/cancel during long shell command (process tree exit)"
    "REC-A|Recovery A: normal completion -> stdin EOF -> restart & resume"
    "REC-B|Recovery B: abrupt client disconnect mid-model streaming -> resume"
    "REC-C|Recovery C: abrupt client disconnect mid-tool -> orphan cleanup & resume"
    "REC-D1|Recovery D1+E: SIGKILL in round 2 after edit + human edit -> stale lock reclaim & resume"
    "REC-D2|Recovery D2+E: SIGKILL mid-tool -> product self-reap, interrupted state & resume"
    "PROC-EXIT|Process lifecycle B: CLI normal exit leaves zero child processes"
    "PROC-SIGTERM|Process lifecycle D: CLI run & ACP SIGTERM cleanly terminate 3-layer tree"
    "PROC-SIGKILL-ACP|Process lifecycle E-I (ACP): SIGKILL terminates 3-layer tree & stops writes before harness cleanup"
    "PROC-SIGKILL-CLI|Process lifecycle E-I (CLI run): SIGKILL terminates 3-layer tree & stops writes before harness cleanup"
    "PROC-ISOLATION|Process lifecycle J: terminating one session never impacts another concurrent session"
    "PROC-BG-DISTINCTION|Process lifecycle: persistent background_tasks separated from ordinary supervised commands"
    "PERM-01|Permission allow_once via real session/request_permission"
    "PERM-02|Permission reject_once via real session/request_permission (zero side effect)"
    "PERM-03|Permission cancel while awaiting approval (not mistakenly approved)"
    "PERM-04|Permission allow_always session-level grant scoping"
    "PERM-05|Permission outside-workspace request & hard boundary enforcement"
    "PERM-06|Permission post-restart authorization state (in-memory grants reset)"
    "PROC-CLEANUP|Zero lingering child/orphan processes at suite end"
  )

  echo "========================================================================"
  echo " Yanhuo Coder Linux Real-Machine Acceptance Report"
  echo "========================================================================"
  echo "Host: $(redact_str "$HOSTNAME_RAW") | OS: ${DISTRO_PRETTY} | Kernel: ${UNAME_S} ${UNAME_R} (${UNAME_M})"
  echo "Binary SHA-256: ${BIN_SHA256:-unknown} | Size: ${BIN_SIZE} bytes | Version: ${VER_OUT}"
  echo ""
  printf "%-19s | %-10s | %-9s | %s\n" "ID" "STATUS" "MANDATORY" "DETAIL"
  printf "%-19s-+-%-10s-+-%-9s-+-%s\n" "-------------------" "----------" "---------" "----------------------------------------"
  printf "%-19s | %-10s | %-9s | %s\n" "ENV-01" "$ENV01_STATUS" "yes" "$(redact_str "$ENV01_DETAIL")"
  printf "%-19s | %-10s | %-9s | %s\n" "ENV-02" "$env02_status" "yes" "$(redact_str "$env02_detail")"
  printf "%-19s | %-10s | %-9s | %s\n" "DEP-01" "$dep01_status" "yes" "$(redact_str "$dep01_detail")"
  printf "%-19s | %-10s | %-9s | %s\n" "DEP-02" "$dep02_status" "yes" "$(redact_str "$dep02_detail")"
  printf "%-19s | %-10s | %-9s | %s\n" "CLI-01" "$CLI01_STATUS" "yes" "$(redact_str "$CLI01_DETAIL")"
  printf "%-19s | %-10s | %-9s | %s\n" "CLI-02" "$CLI02_STATUS" "yes" "$(redact_str "$CLI02_DETAIL")"
  for entry in "${blocked_cases[@]}"; do
    cid="${entry%%|*}"
    printf "%-19s | %-10s | %-9s | %s\n" "$cid" "BLOCKED" "yes" "$(redact_str "$block_reason")"
  done
  echo ""
  echo "[$SCRIPT_NAME] OVERALL VERDICT: BLOCKED (${block_id}: ${block_reason}; mandatory tests NOT executed)"

  if [[ -n "$REPORT_JSON" ]]; then
    mkdir -p "$(dirname "$REPORT_JSON")"
    {
      printf '{\n'
      printf '  "overall": "BLOCKED",\n'
      printf '  "reason": "%s",\n' "$(json_escape "$(redact_str "${block_id}: ${block_reason}")")"
      printf '  "environment": {\n'
      printf '    "os": "%s",\n' "$(json_escape "$DISTRO_PRETTY")"
      printf '    "kernel": "%s",\n' "$(json_escape "${UNAME_S} ${UNAME_R}")"
      printf '    "arch": "%s",\n' "$(json_escape "$UNAME_M")"
      printf '    "hostname": "%s",\n' "$(json_escape "$(redact_str "$HOSTNAME_RAW")")"
      printf '    "glibc": "%s",\n' "$(json_escape "$GLIBC_LINE")"
      printf '    "binarySha256": "%s",\n' "$(json_escape "$BIN_SHA256")"
      printf '    "binarySize": %s,\n' "${BIN_SIZE:-0}"
      printf '    "binaryVersion": "%s"\n' "$(json_escape "$VER_OUT")"
      printf '  },\n'
      printf '  "cases": [\n'
      printf '    {"id":"ENV-01","mandatory":true,"status":"%s","detail":"%s"},\n' "$ENV01_STATUS" "$(json_escape "$(redact_str "$ENV01_DETAIL")")"
      printf '    {"id":"ENV-02","mandatory":true,"status":"%s","detail":"%s"},\n' "$env02_status" "$(json_escape "$(redact_str "$env02_detail")")"
      printf '    {"id":"DEP-01","mandatory":true,"status":"%s","detail":"%s"},\n' "$dep01_status" "$(json_escape "$(redact_str "$dep01_detail")")"
      printf '    {"id":"DEP-02","mandatory":true,"status":"%s","detail":"%s"},\n' "$dep02_status" "$(json_escape "$(redact_str "$dep02_detail")")"
      printf '    {"id":"CLI-01","mandatory":true,"status":"%s","detail":"%s"},\n' "$CLI01_STATUS" "$(json_escape "$(redact_str "$CLI01_DETAIL")")"
      printf '    {"id":"CLI-02","mandatory":true,"status":"%s","detail":"%s"}' "$CLI02_STATUS" "$(json_escape "$(redact_str "$CLI02_DETAIL")")"
      for entry in "${blocked_cases[@]}"; do
        cid="${entry%%|*}"
        cname="${entry#*|}"
        printf ',\n    {"id":"%s","name":"%s","mandatory":true,"status":"BLOCKED","detail":"%s"}' "$cid" "$(json_escape "$cname")" "$(json_escape "$(redact_str "$block_reason")")"
      done
      printf '\n  ]\n'
      printf '}\n'
    } > "$REPORT_JSON"
  fi
  exit 3
}

# Pre-flight ENV-01: Architecture, distro, glibc, dynamic links
ENV01_STATUS="PASS"
ENV01_DETAIL="os=${DISTRO_PRETTY}; kernel=${UNAME_S} ${UNAME_R}; arch=${UNAME_M}; glibc=${GLIBC_LINE}"
if [[ "$UNAME_S" != "Linux" ]]; then
  ENV01_STATUS="FAIL"
  ENV01_DETAIL="expected Linux kernel, got ${UNAME_S}; ${ENV01_DETAIL}"
elif echo "$LDD_OUT" | grep -q "not found"; then
  ENV01_STATUS="FAIL"
  ENV01_DETAIL="missing dynamic library in ldd output; ${ENV01_DETAIL}"
fi

# Pre-flight CLI-01 & CLI-02 in bash with clean isolated env (no Python required)
PREFLIGHT_USER_HOME="$WORKDIR/preflight_user_home"
mkdir -p "$PREFLIGHT_USER_HOME"
run_clean_preflight() {
  env -i \
    PATH="${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}" \
    HOME="$PREFLIGHT_USER_HOME" \
    YANHUO_CODER_HOME="$HOME_DIR" \
    LANG="${LANG:-C.UTF-8}" \
    NO_COLOR=1 \
    "$@"
}

VER_OUT=""
VER_RC=0
if command -v timeout >/dev/null 2>&1; then
  VER_OUT="$(run_clean_preflight timeout "${OP_TIMEOUT}" "$BIN_COPY" --version 2>&1)" || VER_RC=$?
else
  VER_OUT="$(run_clean_preflight "$BIN_COPY" --version 2>&1)" || VER_RC=$?
fi
CLI01_STATUS="PASS"
CLI01_DETAIL="rc=${VER_RC}; output=${VER_OUT}"
if [[ "$VER_RC" -ne 0 ]] || ! echo "$VER_OUT" | grep -Eq '^yanhuo [0-9]+\.[0-9]+\.[0-9]+'; then
  CLI01_STATUS="FAIL"
fi

HELP_OUT=""
HELP_RC=0
if command -v timeout >/dev/null 2>&1; then
  HELP_OUT="$(run_clean_preflight timeout "${OP_TIMEOUT}" "$BIN_COPY" --help 2>&1)" || HELP_RC=$?
else
  HELP_OUT="$(run_clean_preflight "$BIN_COPY" --help 2>&1)" || HELP_RC=$?
fi
CLI02_STATUS="PASS"
CLI02_DETAIL="rc=${HELP_RC}; contains run/acp/doctor/models/sessions"
if [[ "$HELP_RC" -ne 0 ]]; then
  CLI02_STATUS="FAIL"
  CLI02_DETAIL="rc=${HELP_RC}; help command failed"
else
  for kw in run acp doctor models sessions; do
    if ! echo "$HELP_OUT" | grep -qw "$kw"; then
      CLI02_STATUS="FAIL"
      CLI02_DETAIL="rc=${HELP_RC}; missing subcommand '${kw}' in --help"
      break
    fi
  done
fi

# Pre-flight DEP-01: Check required Python 3.8+
PY_OK=0
PY_VER="missing"
if command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  PY_VER="$("$PYTHON_BIN" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")' 2>/dev/null || echo invalid)"
  if "$PYTHON_BIN" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
    PY_OK=1
  fi
fi

# Fail-closed path when python3 >= 3.8 is missing! NEVER return PASS!
if [[ "$PY_OK" -ne 1 ]]; then
  emit_bash_blocked_report \
    "DEP-01" \
    "missing required dependency: ${PYTHON_BIN} >= 3.8 (detected: ${PY_VER})" \
    "BLOCKED" "missing required dependency: ${PYTHON_BIN} >= 3.8 (detected: ${PY_VER})" \
    "BLOCKED" "cannot verify Python optimization mode without python3"
fi

# Pre-flight DEP-02 (Bash boundary): Explicitly reject PYTHONOPTIMIZE != "" && != "0"
PY_OPT_RAW="${PYTHONOPTIMIZE:-}"
if [[ -n "$PY_OPT_RAW" && "$PY_OPT_RAW" != "0" ]]; then
  emit_bash_blocked_report \
    "DEP-02" \
    "PYTHONOPTIMIZE=${PY_OPT_RAW} disables Python assertions; refusing to execute acceptance in optimized mode" \
    "PASS" "python3=${PY_VER}; uid=${UID_RAW}" \
    "BLOCKED" "PYTHONOPTIMIZE=${PY_OPT_RAW} detected in caller environment; optimized mode is forbidden"
fi

# Export preflight metadata for the embedded Python 3 harness.
export YA_BIN_COPY="$BIN_COPY"
export YA_BIN_ORIG="$BIN_ABS"
export YA_MANIFEST="$MANIFEST"
export YA_MANIFEST_EXPLICIT="$MANIFEST_EXPLICIT"
export YA_WORKDIR="$WORKDIR"
export YA_HOME_DIR="$HOME_DIR"
export YA_WS_DIR="$WS_DIR"
export YA_PID_REGISTRY="$PID_REGISTRY"
export YA_REPORT_JSON="$REPORT_JSON"
export YA_REDACT="$REDACT"
export YA_TIMEOUT="$OP_TIMEOUT"
export YA_UNAME_S="$UNAME_S"
export YA_UNAME_R="$UNAME_R"
export YA_UNAME_M="$UNAME_M"
export YA_HOSTNAME="$HOSTNAME_RAW"
export YA_USER="$USER_RAW"
export YA_UID="$UID_RAW"
export YA_DISTRO="$DISTRO_PRETTY"
export YA_GLIBC="$GLIBC_LINE"
export YA_FILE_OUT="$FILE_OUT"
export YA_LDD_OUT="$LDD_OUT"
export YA_BIN_SHA256="$BIN_SHA256"
export YA_BIN_SIZE="$BIN_SIZE"
export YA_VER_OUT="$VER_OUT"
export YA_ENV01_STATUS="$ENV01_STATUS"
export YA_ENV01_DETAIL="$ENV01_DETAIL"
export YA_CLI01_STATUS="$CLI01_STATUS"
export YA_CLI01_DETAIL="$CLI01_DETAIL"
export YA_CLI02_STATUS="$CLI02_STATUS"
export YA_CLI02_DETAIL="$CLI02_DETAIL"
export YA_PY_VER="$PY_VER"
export YA_SELFTEST_FAIL_MOCK_BIND="$SELFTEST_FAIL_MOCK_BIND"
export YA_SELFTEST_OMIT_CASE="$SELFTEST_OMIT_CASE"
export YA_SELFTEST_CRASH_MIDRUN="$SELFTEST_CRASH_MIDRUN"
export YA_SELFTEST_INJECT_MISMATCH="$SELFTEST_INJECT_MISMATCH"

cat > "$WORKDIR/runner.py" <<'PYRUNNER'
import hashlib
import http.server
import json
import os
import queue
import secrets
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

VALID_STATUSES = {"PASS", "FAIL", "SKIPPED", "BLOCKED", "NOT TESTED"}

# Every mandatory case MUST be registered and executed; any missing ID blocks overall PASS.
EXPECTED_MANDATORY_IDS = [
    "ENV-01",
    "ENV-02",
    "DEP-01",
    "DEP-02",
    "CLI-01",
    "CLI-02",
    "CLI-03",
    "CLI-04",
    "ISO-01",
    "ISO-02",
    "CLI-05",
    "CLI-06",
    "CLI-07",
    "CLI-08",
    "CLI-09",
    "CLI-10",
    "CLI-11",
    "CLI-12",
    "CLI-13",
    "ACP-CANCEL-01",
    "ACP-CANCEL-02",
    "ACP-CANCEL-03",
    "ACP-CANCEL-04",
    "REC-A",
    "REC-B",
    "REC-C",
    "REC-D1",
    "REC-D2",
    "PROC-EXIT",
    "PROC-SIGTERM",
    "PROC-SIGKILL-ACP",
    "PROC-SIGKILL-CLI",
    "PROC-ISOLATION",
    "PROC-BG-DISTINCTION",
    "PERM-01",
    "PERM-02",
    "PERM-03",
    "PERM-04",
    "PERM-05",
    "PERM-06",
    "PROC-CLEANUP",
]

INFERENCE_DEPENDENT_CASES = [
    ("ISO-02", "Two-mock conflict isolation test (zero non-target requests)"),
    ("CLI-05", "CLI single-turn run --json"),
    ("CLI-06", "CLI real incremental streaming output"),
    ("CLI-07", "CLI file read_file / write_file / edit_file"),
    ("CLI-08", "CLI Linux shell run_command execution"),
    ("CLI-09", "CLI run_command uname/hostname/pwd ground-truth verification"),
    ("CLI-10", "CLI Chinese input, Chinese filename & space-containing path"),
    ("CLI-11", "CLI exit codes, error handling & clean process release"),
    ("CLI-12", "CLI Linux file permissions & unwritable directory EACCES"),
    ("CLI-13", "CLI session persistence & cross-process resume"),
    ("ACP-CANCEL-01", "ACP v2 session/cancel during model streaming generation"),
    ("ACP-CANCEL-02", "ACP v2 session/cancel during tool execution (no follow-up write)"),
    ("ACP-CANCEL-03", "ACP v2 session/cancel while waiting for permission approval"),
    ("ACP-CANCEL-04", "ACP v2 session/cancel during long shell command (process tree exit)"),
    ("REC-A", "Recovery A: normal completion -> stdin EOF -> restart & resume"),
    ("REC-B", "Recovery B: abrupt client disconnect mid-model streaming -> resume"),
    ("REC-C", "Recovery C: abrupt client disconnect mid-tool -> orphan cleanup & resume"),
    ("REC-D1", "Recovery D1+E: SIGKILL in round 2 after edit + human edit -> stale lock reclaim & resume"),
    ("REC-D2", "Recovery D2+E: SIGKILL mid-tool -> product self-reap, interrupted state & resume"),
    ("PROC-EXIT", "Process lifecycle B: CLI normal exit leaves zero child processes"),
    ("PROC-SIGTERM", "Process lifecycle D: CLI run & ACP SIGTERM cleanly terminate 3-layer tree"),
    ("PROC-SIGKILL-ACP", "Process lifecycle E-I (ACP): SIGKILL terminates 3-layer tree & stops writes before harness cleanup"),
    ("PROC-SIGKILL-CLI", "Process lifecycle E-I (CLI run): SIGKILL terminates 3-layer tree & stops writes before harness cleanup"),
    ("PROC-ISOLATION", "Process lifecycle J: terminating one session never impacts another concurrent session"),
    ("PROC-BG-DISTINCTION", "Process lifecycle: persistent background_tasks separated from ordinary supervised commands"),
    ("PERM-01", "Permission allow_once via real session/request_permission"),
    ("PERM-02", "Permission reject_once via real session/request_permission (zero side effect)"),
    ("PERM-03", "Permission cancel while awaiting approval (not mistakenly approved)"),
    ("PERM-04", "Permission allow_always session-level grant scoping"),
    ("PERM-05", "Permission outside-workspace request & hard boundary enforcement"),
    ("PERM-06", "Permission post-restart authorization state (in-memory grants reset)"),
]


class CheckError(RuntimeError):
    """Explicit runtime check failure that CANNOT be stripped by python -O / PYTHONOPTIMIZE."""


def check(condition, message="acceptance check failed"):
    if not condition:
        raise CheckError(str(message))


BIN_COPY = os.environ["YA_BIN_COPY"]
MANIFEST_PATH = os.environ.get("YA_MANIFEST", "")
MANIFEST_EXPLICIT = os.environ.get("YA_MANIFEST_EXPLICIT", "0") == "1"
WORKDIR = Path(os.environ["YA_WORKDIR"])
HOME_DIR = Path(os.environ["YA_HOME_DIR"])
WS_DIR = Path(os.environ["YA_WS_DIR"])
PID_REGISTRY = Path(os.environ["YA_PID_REGISTRY"])
REPORT_JSON = os.environ.get("YA_REPORT_JSON", "")
REDACT = os.environ.get("YA_REDACT", "0") == "1"
OP_TIMEOUT = float(os.environ.get("YA_TIMEOUT", "25"))

HOST_UNAME_S = os.environ["YA_UNAME_S"]
HOST_UNAME_R = os.environ["YA_UNAME_R"]
HOST_UNAME_M = os.environ["YA_UNAME_M"]
HOST_NAME = os.environ["YA_HOSTNAME"]
HOST_USER = os.environ["YA_USER"]
HOST_UID = int(os.environ["YA_UID"]) if os.environ["YA_UID"].isdigit() else -1
HOST_DISTRO = os.environ["YA_DISTRO"]
HOST_GLIBC = os.environ["YA_GLIBC"]
FILE_OUT = os.environ["YA_FILE_OUT"]
LDD_OUT = os.environ["YA_LDD_OUT"]
BIN_SHA256 = os.environ["YA_BIN_SHA256"]
BIN_SIZE = int(os.environ["YA_BIN_SIZE"])
VER_OUT = os.environ["YA_VER_OUT"]
PY_VER = os.environ["YA_PY_VER"]

SELFTEST_FAIL_MOCK_BIND = os.environ.get("YA_SELFTEST_FAIL_MOCK_BIND", "0") == "1"
SELFTEST_OMIT_CASE = os.environ.get("YA_SELFTEST_OMIT_CASE", "").strip()
SELFTEST_CRASH_MIDRUN = os.environ.get("YA_SELFTEST_CRASH_MIDRUN", "0") == "1"
SELFTEST_INJECT_MISMATCH = os.environ.get("YA_SELFTEST_INJECT_MISMATCH", "0") == "1"

ARCH_MAP = {
    "x86_64": "x64",
    "amd64": "x64",
    "aarch64": "arm64",
    "arm64": "arm64",
}

ISOLATED_USER_HOME = WORKDIR / "isolated_user_home"
ISOLATED_USER_HOME.mkdir(parents=True, exist_ok=True)
(ISOLATED_USER_HOME / ".config").mkdir(parents=True, exist_ok=True)
(ISOLATED_USER_HOME / ".local" / "share").mkdir(parents=True, exist_ok=True)
(ISOLATED_USER_HOME / ".cache").mkdir(parents=True, exist_ok=True)

ALLOWED_BASELINE_ENV_KEYS = (
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SHELL",
    "USER",
    "LOGNAME",
)

FORBIDDEN_INHERITED_ENV_KEYS = (
    "YANHUO_CODER_PROVIDERS",
    "YANHUO_CODER_PROVIDERS_PATH",
    "YANHUO_MODEL_PROXY_PROVIDERS",
    "YANHUO_MODEL_PROXY_PROVIDERS_PATH",
    "YANHUO_PROVIDERS_REVISION",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "DASHSCOPE_API_KEY",
    "MOONSHOT_API_KEY",
    "ZHIPU_API_KEY",
    "SILICONFLOW_API_KEY",
    "XAI_API_KEY",
    "MISTRAL_API_KEY",
    "GROQ_API_KEY",
    "TOGETHER_API_KEY",
    "COHERE_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "PYTHONOPTIMIZE",
)

TRACKED_PROCS = []
TRACKED_PIDS = set()
TRACK_LOCK = threading.Lock()
RESULTS = []
EXTRA_TELEMETRY = {
    "isolation": {
        "targetMockBaseUrl": None,
        "decoyMockRequests": None,
        "effectiveProviderId": None,
        "effectiveProviderBaseUrl": None,
        "effectiveProviderSource": None,
        "preInferenceGatePassed": False,
    },
    "processLifecycle": {},
    "pythonGuard": {
        "__debug__": bool(__debug__),
        "optimizeFlag": int(getattr(sys.flags, "optimize", 0)),
        "pythonOptimizeEnv": os.environ.get("PYTHONOPTIMIZE", ""),
    },
}


def redact(text: str) -> str:
    if not REDACT:
        return str(text)
    out = str(text)
    if HOST_NAME and HOST_NAME != "unknown":
        out = out.replace(HOST_NAME, "<redacted-host>")
    if HOST_USER and HOST_USER != "unknown":
        out = out.replace(HOST_USER, "<redacted-user>")
    out = out.replace(str(WORKDIR), "<redacted-workdir>")
    return out


def record(cid: str, name: str, status: str, detail: str, mandatory: bool = True, duration_ms: int = 0):
    check(status in VALID_STATUSES, f"invalid status: {status}")
    RESULTS.append(
        {
            "id": cid,
            "name": name,
            "mandatory": mandatory,
            "status": status,
            "duration_ms": duration_ms,
            "detail": redact(detail),
        }
    )
    print(f"  [{status:10s}] {cid:19s} | {name} ({duration_ms}ms)")
    if status != "PASS":
        print(f"                    -> {redact(detail)}")


def finalize_and_exit():
    seen_ids = {r["id"] for r in RESULTS}
    for req_id in EXPECTED_MANDATORY_IDS:
        if req_id not in seen_ids:
            record(
                req_id,
                f"Mandatory case {req_id} missing from execution",
                "NOT TESTED",
                "mandatory case was not executed or registered",
                mandatory=True,
            )

    counts = {s: 0 for s in VALID_STATUSES}
    for r in RESULTS:
        counts[r["status"]] += 1

    any_fail = any(r["status"] == "FAIL" for r in RESULTS)
    any_mandatory_not_pass = any(r["mandatory"] and r["status"] != "PASS" for r in RESULTS)

    if any_fail:
        overall = "FAIL"
        exit_code = 1
    elif any_mandatory_not_pass:
        overall = "BLOCKED"
        exit_code = 3
    else:
        overall = "PASS"
        exit_code = 0

    print("")
    print("========================================================================")
    print(" Yanhuo Coder Linux Real-Machine Acceptance Summary")
    print("========================================================================")
    print(f"Host: {redact(HOST_NAME)} | OS: {HOST_DISTRO} | Kernel: {HOST_UNAME_S} {HOST_UNAME_R} ({HOST_UNAME_M})")
    print(f"glibc: {HOST_GLIBC} | Binary: {VER_OUT} | SHA-256: {BIN_SHA256}")
    print(
        f"Counts: PASS={counts['PASS']} FAIL={counts['FAIL']} SKIPPED={counts['SKIPPED']} "
        f"BLOCKED={counts['BLOCKED']} NOT TESTED={counts['NOT TESTED']}"
    )
    print(f"OVERALL VERDICT: {overall}")
    print("========================================================================")

    if REPORT_JSON:
        rp = Path(REPORT_JSON)
        rp.parent.mkdir(parents=True, exist_ok=True)
        report_obj = {
            "overall": overall,
            "counts": counts,
            "mandatoryTotal": len(EXPECTED_MANDATORY_IDS),
            "environment": {
                "os": HOST_DISTRO,
                "kernel": f"{HOST_UNAME_S} {HOST_UNAME_R}",
                "arch": HOST_UNAME_M,
                "hostname": redact(HOST_NAME),
                "uid": HOST_UID,
                "glibc": HOST_GLIBC,
                "python": PY_VER,
                "file": redact(FILE_OUT),
                "ldd": [line.strip() for line in LDD_OUT.splitlines() if line.strip()],
                "binaryVersion": VER_OUT,
                "binarySha256": BIN_SHA256,
                "binarySize": BIN_SIZE,
                "manifestPath": redact(MANIFEST_PATH),
            },
            "telemetry": EXTRA_TELEMETRY,
            "cases": RESULTS,
        }
        rp.write_text(json.dumps(report_obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    sys.exit(exit_code)


# =========================================================================
# Startup Guard (P1-3): Immediately block if Python runs with -O / __debug__ == False
# =========================================================================
if (not __debug__) or int(getattr(sys.flags, "optimize", 0)) > 0:
    opt_reason = (
        f"Python optimization mode active (__debug__={__debug__}, sys.flags.optimize={getattr(sys.flags, 'optimize', '?')}); "
        "refusing to execute acceptance in optimized mode"
    )
    record("ENV-01", "Linux arch, distro, glibc & ldd dynamic dependencies", os.environ["YA_ENV01_STATUS"], os.environ["YA_ENV01_DETAIL"])
    record("ENV-02", "Binary SHA-256, size, version & build manifest consistency", "BLOCKED", opt_reason)
    record("DEP-01", "Acceptance runtime dependencies (python3 >= 3.8)", "PASS", f"python3={PY_VER}; uid={HOST_UID}")
    record("DEP-02", "Python non-optimized runtime guard (__debug__ == True)", "BLOCKED", opt_reason)
    record("CLI-01", "CLI --version", os.environ["YA_CLI01_STATUS"], os.environ["YA_CLI01_DETAIL"])
    record("CLI-02", "CLI --help", os.environ["YA_CLI02_STATUS"], os.environ["YA_CLI02_DETAIL"])
    for cid in EXPECTED_MANDATORY_IDS:
        if cid not in {r["id"] for r in RESULTS}:
            record(cid, f"Blocked by DEP-02 ({cid})", "BLOCKED", opt_reason)
    finalize_and_exit()


def register_pid(pid: int) -> None:
    if not pid or pid <= 0:
        return
    with TRACK_LOCK:
        if pid not in TRACKED_PIDS:
            TRACKED_PIDS.add(pid)
            try:
                with open(PID_REGISTRY, "a", encoding="utf-8") as f:
                    f.write(f"{pid}\n")
            except OSError:
                pass


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.exists():
        try:
            content = stat_path.read_text(encoding="utf-8", errors="ignore")
            rparen = content.rfind(")")
            if rparen != -1:
                fields = content[rparen + 2 :].split()
                if fields and fields[0] == "Z":
                    return False
        except OSError:
            return False
    return True


def wait_pids_dead(pids, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        alive = [p for p in pids if pid_alive(p)]
        if not alive:
            return []
        time.sleep(0.05)
    return [p for p in pids if pid_alive(p)]


def parse_pid_file(path: Path) -> dict:
    result = {}
    if not path.exists():
        return result
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            v = v.strip()
            if v.isdigit():
                result[k.strip()] = int(v)
    return result


def wait_file_has_keys(path: Path, keys, timeout=10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        data = parse_pid_file(path)
        if all(k in data for k in keys):
            for p in data.values():
                register_pid(p)
            return data
        time.sleep(0.05)
    raise TimeoutError(f"timed out waiting for keys {keys} in {path}; got {parse_pid_file(path)}")


def kill_pid_force(pid: int) -> None:
    if pid <= 0:
        return
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


# =========================================================================
# Threading OpenAI-compatible SSE Mock Model Server (loopback only)
# =========================================================================
class MockModelState:
    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []
        self.events = {}

    def signal_event(self, name: str) -> None:
        with self.lock:
            ev = self.events.setdefault(name, threading.Event())
            ev.set()

    def reset_event(self, name: str) -> None:
        with self.lock:
            self.events[name] = threading.Event()

    def wait_event(self, name: str, timeout: float = 10.0) -> bool:
        with self.lock:
            ev = self.events.setdefault(name, threading.Event())
        return ev.wait(timeout=timeout)

    def add_request(self, rec: dict) -> int:
        with self.lock:
            self.requests.append(rec)
            return len(self.requests) - 1

    def update_request(self, idx: int, **kwargs) -> None:
        with self.lock:
            self.requests[idx].update(kwargs)

    def snapshot_requests(self):
        with self.lock:
            return list(self.requests)


MOCK_STATE = MockModelState()


def make_tool_call_chunks(calls):
    chunks = []
    for idx, (cid, name, args) in enumerate(calls):
        chunks.append(
            {
                "choices": [
                    {
                        "delta": {
                            "tool_calls": [
                                {
                                    "index": idx,
                                    "id": cid,
                                    "type": "function",
                                    "function": {
                                        "name": name,
                                        "arguments": json.dumps(args, ensure_ascii=False),
                                    },
                                }
                            ]
                        }
                    }
                ]
            }
        )
    chunks.append(
        {
            "choices": [{"delta": {}, "finish_reason": "tool_calls"}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 12, "total_tokens": 32},
        }
    )
    return chunks


def make_text_chunks(parts):
    chunks = [{"choices": [{"delta": {"content": p}}]} for p in parts]
    chunks.append(
        {
            "choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 18, "completion_tokens": 8, "total_tokens": 26},
        }
    )
    return chunks


def extract_turn_context(messages):
    last_user_idx = -1
    last_user = ""
    for i, m in enumerate(messages):
        if m.get("role") == "user":
            last_user_idx = i
            last_user = str(m.get("content", ""))
    turn_tools = [
        m for m in messages[last_user_idx + 1 :] if m.get("role") == "tool"
    ] if last_user_idx >= 0 else []
    return last_user, turn_tools


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class MockHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def _send_sse(self, chunks, delay_between=0.0, req_idx=None, endless_after=False, endless_ticks=120, endless_delay=0.15):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            for i, chunk in enumerate(chunks):
                payload = ("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8")
                self.wfile.write(payload)
                self.wfile.flush()
                if delay_between > 0 and i < len(chunks) - 1:
                    time.sleep(delay_between)
            if endless_after:
                for n in range(endless_ticks):
                    time.sleep(endless_delay)
                    tick = {"choices": [{"delta": {"content": f"t{n} "}}]}
                    self.wfile.write(("data: " + json.dumps(tick) + "\n\n").encode("utf-8"))
                    self.wfile.flush()
                end_chunk = {
                    "choices": [{"delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 15, "completion_tokens": 20, "total_tokens": 35},
                }
                self.wfile.write(("data: " + json.dumps(end_chunk) + "\n\n").encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            if req_idx is not None:
                MOCK_STATE.update_request(req_idx, aborted=True)

    def do_GET(self):
        if self.path.endswith("/models"):
            body = json.dumps({"data": [{"id": "linux-m1"}, {"id": "linux-m2"}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8")
        body = json.loads(raw)
        messages = body.get("messages", [])
        last_user, turn_tools = extract_turn_context(messages)
        req_idx = MOCK_STATE.add_request(
            {
                "path": self.path,
                "model": body.get("model"),
                "reasoning_effort": body.get("reasoning_effort"),
                "last_user": last_user,
                "turn_tools_count": len(turn_tools),
                "turn_tools": [str(t.get("content", "")) for t in turn_tools],
                "all_messages_count": len(messages),
                "aborted": False,
                "ts": time.monotonic(),
            }
        )

        # ---- Error simulation ----
        if last_user.startswith("CLI_HTTP_500"):
            err = json.dumps({"error": {"message": "simulated upstream 500 error"}}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)
            return

        # ---- CLI basic & streaming & isolation ----
        if last_user.startswith("CLI_BASIC_TASK:") or last_user.startswith("ISO_CONFLICT_TASK:"):
            tok = last_user.split(":", 1)[1].strip()
            self._send_sse(make_text_chunks([f"BASIC_OK:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("CLI_STREAM_TASK:"):
            tok = last_user.split(":", 1)[1].strip()
            parts = ["STREAM_CHUNK_1 ", "STREAM_CHUNK_2 ", "STREAM_CHUNK_3 ", f"STREAM_CHUNK_4:{tok}"]
            self._send_sse(make_text_chunks(parts), delay_between=0.12, req_idx=req_idx)
            return

        # ---- CLI real file read/create/edit ----
        if last_user.startswith("CLI_FILE_OPS:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(make_tool_call_chunks([("call_f1", "read_file", {"path": "seed.txt"})]), req_idx=req_idx)
            elif len(turn_tools) == 1:
                self._send_sse(
                    make_tool_call_chunks(
                        [("call_f2", "write_file", {"path": "created_note.txt", "content": f"CREATED_TOKEN={tok}\n"})]
                    ),
                    req_idx=req_idx,
                )
            elif len(turn_tools) == 2:
                self._send_sse(
                    make_tool_call_chunks(
                        [("call_f3", "edit_file", {"path": "seed.txt", "old_text": "SEED_BEFORE", "new_text": f"SEED_AFTER_{tok}"})]
                    ),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks([f"FILE_OPS_DONE:{tok}"]), req_idx=req_idx)
            return

        # ---- CLI shell & machine/workspace ground truth ----
        if last_user.startswith("CLI_SHELL_GROUNDTRUTH:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                cmd = (
                    f"printf 'UNAME_S=%s\\nUNAME_M=%s\\nHOST=%s\\nPWD=%s\\nTOK=%s\\n' "
                    f"\"$(uname -s)\" \"$(uname -m)\" \"$(hostname)\" \"$(pwd -P)\" '{tok}' "
                    f"&& printf '%s\\n' '{tok}' > cmd_side_effect.txt"
                )
                self._send_sse(make_tool_call_chunks([("call_sh1", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks([f"SHELL_DONE:{tok}"]), req_idx=req_idx)
            return

        # ---- CLI Chinese + space path ----
        if last_user.startswith("请处理中文空格路径:"):
            tok = last_user.split(":", 1)[1].strip()
            target = "中文 测试目录/验收 笔记.txt"
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks([("call_cjk1", "write_file", {"path": target, "content": f"中文内容 初始值 {tok}\n"})]),
                    req_idx=req_idx,
                )
            elif len(turn_tools) == 1:
                self._send_sse(
                    make_tool_call_chunks([("call_cjk2", "edit_file", {"path": target, "old_text": "初始值", "new_text": "已更新"})]),
                    req_idx=req_idx,
                )
            elif len(turn_tools) == 2:
                self._send_sse(make_tool_call_chunks([("call_cjk3", "read_file", {"path": target})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks([f"中文空格路径完成:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("请用Shell读取中文空格路径:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                cmd = "cat '中文 测试目录/验收 笔记.txt'"
                self._send_sse(make_tool_call_chunks([("call_cjk_sh", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks([f"中文Shell完成:{tok}"]), req_idx=req_idx)
            return

        # ---- CLI Linux permissions (0555 dir / 0000 file) ----
        if last_user.startswith("CLI_LINUX_PERMS"):
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks([("call_lp1", "write_file", {"path": "ro_dir/blocked.txt", "content": "nope\n"})]),
                    req_idx=req_idx,
                )
            elif len(turn_tools) == 1:
                self._send_sse(
                    make_tool_call_chunks([("call_lp2", "read_file", {"path": "unreadable_0000.txt"})]),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks(["LINUX_PERMS_DONE"]), req_idx=req_idx)
            return

        # ---- CLI persistence & cross-process resume ----
        if last_user.startswith("CLI_PERSIST_1:"):
            tok = last_user.split(":", 1)[1].strip()
            self._send_sse(make_text_chunks([f"PERSIST_ACK_1:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("CLI_PERSIST_2"):
            found = ""
            for m in messages:
                c = str(m.get("content", ""))
                if "CLI_PERSIST_1:" in c:
                    found = c.split("CLI_PERSIST_1:", 1)[1].strip()
                    break
            reply = f"PERSIST_RECALLED:{found}" if found else "PERSIST_HISTORY_MISSING"
            self._send_sse(make_text_chunks([reply]), req_idx=req_idx)
            return

        # ---- ACP Cancel 01: Model streaming ----
        if last_user.startswith("ACP_CANCEL_STREAM"):
            self._send_sse(
                [{"choices": [{"delta": {"content": "CANCEL_STREAM_STARTED "}}]}],
                req_idx=req_idx,
                endless_after=True,
                endless_ticks=150,
                endless_delay=0.15,
            )
            return

        # ---- ACP Cancel 02: Tool execution + skipped subsequent write ----
        if last_user.startswith("ACP_CANCEL_TOOL:"):
            _, pidfile, notwrite = last_user.split(":", 2)
            if len(turn_tools) == 0:
                cmd = f"echo SHELL=$$ > '{pidfile}' && echo TOOL_CANCEL_READY && sleep 30"
                self._send_sse(
                    make_tool_call_chunks(
                        [
                            ("call_ct1", "run_command", {"command": cmd}),
                            ("call_ct2", "write_file", {"path": notwrite, "content": "MUST_NOT_WRITE\n"}),
                        ]
                    ),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks(["UNEXPECTED_AFTER_TOOL_CANCEL"]), req_idx=req_idx)
            return

        # ---- ACP Cancel 03 / Perm 03: Waiting for permission approval ----
        if last_user.startswith("ACP_CANCEL_PERM:"):
            target = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks([("call_cp1", "write_file", {"path": target, "content": "CANCELLED_PERM_WRITE\n"})]),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks(["UNEXPECTED_AFTER_PERM_CANCEL"]), req_idx=req_idx)
            return

        # ---- ACP Cancel 04 / Process Lifecycle 3-layer ticking tree ----
        if last_user.startswith("ACP_CANCEL_LONG_CMD:") or last_user.startswith("PROC_TICK_TREE:"):
            parts = last_user.split(":")
            pidfile, tickfile = parts[1], parts[2]
            ready_tag = parts[3] if len(parts) > 3 else "LONG_CMD_READY"
            if len(turn_tools) == 0:
                cmd = (
                    f"echo SHELL=$$ > '{pidfile}'; "
                    f"sh -c 'sleep 60 & echo GRANDCHILD=$! >> \"{pidfile}\"; wait' & "
                    f"echo CHILD=$! >> '{pidfile}'; "
                    f"while ! grep -q '^GRANDCHILD=' '{pidfile}' 2>/dev/null; do sleep 0.05; done; "
                    f"echo {ready_tag}; "
                    f"while true; do echo tick >> '{tickfile}'; sleep 0.05; done"
                )
                self._send_sse(make_tool_call_chunks([("call_long1", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks(["UNEXPECTED_AFTER_LONG_CANCEL"]), req_idx=req_idx)
            return

        # ---- Process Lifecycle B: normal quick command exiting cleanly ----
        if last_user.startswith("PROC_NORMAL_CMD:"):
            pidfile = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                cmd = (
                    f"echo SHELL=$$ > '{pidfile}'; "
                    f"sh -c 'echo CHILD=$$ >> \"{pidfile}\"; sleep 0.1' && echo NORMAL_CMD_DONE"
                )
                self._send_sse(make_tool_call_chunks([("call_norm1", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks(["PROC_NORMAL_DONE"]), req_idx=req_idx)
            return

        # ---- Process Lifecycle J: survivor session command ----
        if last_user.startswith("PROC_SURVIVOR_CMD:"):
            _, pidfile, donefile = last_user.split(":", 2)
            if len(turn_tools) == 0:
                cmd = (
                    f"echo SHELL=$$ > '{pidfile}'; "
                    f"echo SURVIVOR_READY; "
                    f"sleep 2.2; "
                    f"echo SURVIVOR_OK > '{donefile}'; "
                    f"echo SURVIVOR_DONE"
                )
                self._send_sse(make_tool_call_chunks([("call_surv1", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks(["PROC_SURVIVOR_FINISHED"]), req_idx=req_idx)
            return

        # ---- Process Lifecycle: Persistent Background Task distinction ----
        if last_user.startswith("PROC_BG_FLOW:"):
            pidfile = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                cmd = f"echo BG_PID=$$ > '{pidfile}'; echo BG_READY_LINE; sleep 30"
                self._send_sse(
                    make_tool_call_chunks(
                        [("call_bg1", "run_command", {"command": cmd, "background": True, "label": "linux-bg-service"})]
                    ),
                    req_idx=req_idx,
                )
            elif len(turn_tools) == 1:
                self._send_sse(
                    make_tool_call_chunks([("call_bg2", "background_tasks", {"operation": "list"})]),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks(["PROC_BG_STARTED_AND_LISTED"]), req_idx=req_idx)
            return

        if last_user.startswith("PROC_BG_STOP:"):
            task_id = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks([("call_bg3", "background_tasks", {"operation": "stop", "task_id": task_id})]),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks(["PROC_BG_STOPPED"]), req_idx=req_idx)
            return

        # ---- Recovery A ----
        if last_user.startswith("REC_A_TURN1:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks(
                        [
                            ("call_ra1", "write_file", {"path": "rec_a.txt", "content": f"REC_A_{tok}\n"}),
                            ("call_ra2", "run_command", {"command": f"echo REC_A_RUN_{tok} >> rec_a_cmd.count"}),
                        ]
                    ),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks([f"REC_A_DONE:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("REC_A_RESUME_CHECK"):
            found = ""
            for m in messages:
                c = str(m.get("content", ""))
                if "REC_A_TURN1:" in c:
                    found = c.split("REC_A_TURN1:", 1)[1].strip()
                    break
            self._send_sse(make_text_chunks([f"REC_A_RESUMED:{found}"]), req_idx=req_idx)
            return

        # ---- Recovery B ----
        if last_user.startswith("REC_B_TURN1:"):
            tok = last_user.split(":", 1)[1].strip()
            self._send_sse(make_text_chunks([f"REC_B_T1_OK:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("REC_B_STREAM_DISCONNECT"):
            self._send_sse(
                [{"choices": [{"delta": {"content": "REC_B_STREAMING_START "}}]}],
                req_idx=req_idx,
                endless_after=True,
                endless_ticks=150,
                endless_delay=0.15,
            )
            return

        if last_user.startswith("REC_B_RESUME_CHECK"):
            found = ""
            for m in messages:
                c = str(m.get("content", ""))
                if "REC_B_TURN1:" in c:
                    found = c.split("REC_B_TURN1:", 1)[1].strip()
                    break
            self._send_sse(make_text_chunks([f"REC_B_RESUMED:{found}"]), req_idx=req_idx)
            return

        # ---- Recovery C ----
        if last_user.startswith("REC_C_TOOL_DISCONNECT:"):
            _, pidfile, countfile = last_user.split(":", 2)
            if len(turn_tools) == 0:
                cmd = (
                    f"echo REC_C_EXEC >> '{countfile}'; "
                    f"echo SHELL=$$ > '{pidfile}'; "
                    f"sh -c 'sleep 60 & echo GRANDCHILD=$! >> \"{pidfile}\"; wait' & "
                    f"echo CHILD=$! >> '{pidfile}'; "
                    f"while ! grep -q '^GRANDCHILD=' '{pidfile}' 2>/dev/null; do sleep 0.05; done; "
                    f"echo REC_C_READY; sleep 60"
                )
                self._send_sse(make_tool_call_chunks([("call_rc1", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks(["REC_C_UNEXPECTED"]), req_idx=req_idx)
            return

        if last_user.startswith("REC_C_RESUME_CHECK"):
            self._send_sse(make_text_chunks(["REC_C_RESUMED_OK"]), req_idx=req_idx)
            return

        # ---- Recovery D1: SIGKILL in round 2 after file write & command complete ----
        if last_user.startswith("REC_D1_CRASH_STEP2:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks(
                        [
                            ("call_rd1_w", "write_file", {"path": "crash_target.txt", "content": f"V1_AGENT_{tok}\n"}),
                            ("call_rd1_c", "run_command", {"command": f"echo CRASH_STEP1_RAN_{tok} >> crash_cmd.count"}),
                        ]
                    ),
                    req_idx=req_idx,
                )
            else:
                MOCK_STATE.signal_event("rec_d1_step2_entered")
                self._send_sse(
                    [{"choices": [{"delta": {"content": "ROUND2_INFERENCE_HOLD "}}]}],
                    req_idx=req_idx,
                    endless_after=True,
                    endless_ticks=200,
                    endless_delay=0.15,
                )
            return

        if last_user.startswith("REC_D1_RESUME_READ"):
            if len(turn_tools) == 0:
                self._send_sse(make_tool_call_chunks([("call_rd1_r", "read_file", {"path": "crash_target.txt"})]), req_idx=req_idx)
            else:
                content = str(turn_tools[0].get("content", ""))
                self._send_sse(make_text_chunks([f"AFTER_CRASH_READ:{content}"]), req_idx=req_idx)
            return

        # ---- Recovery D2: SIGKILL mid-tool (3-layer tree + tick file) before durable result ----
        if last_user.startswith("REC_D2_CRASH_MID_TOOL:"):
            _, pidfile, countfile, tickfile = last_user.split(":", 3)
            if len(turn_tools) == 0:
                cmd = (
                    f"echo REC_D2_EXEC >> '{countfile}'; "
                    f"echo SHELL=$$ > '{pidfile}'; "
                    f"sh -c 'sleep 60 & echo GRANDCHILD=$! >> \"{pidfile}\"; wait' & "
                    f"echo CHILD=$! >> '{pidfile}'; "
                    f"while ! grep -q '^GRANDCHILD=' '{pidfile}' 2>/dev/null; do sleep 0.05; done; "
                    f"echo REC_D2_READY; "
                    f"while true; do echo tick >> '{tickfile}'; sleep 0.05; done"
                )
                self._send_sse(make_tool_call_chunks([("call_rd2_c", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks(["REC_D2_UNEXPECTED"]), req_idx=req_idx)
            return

        if last_user.startswith("REC_D2_RESUME_CHECK"):
            has_interrupted = any(
                m.get("role") == "tool" and "interrupted" in str(m.get("content", "")).lower()
                for m in messages
            )
            self._send_sse(
                make_text_chunks(["REC_D2_RECOVERED_OK" if has_interrupted else "REC_D2_MISSING_INTERRUPTED_MSG"]),
                req_idx=req_idx,
            )
            return

        # ---- Permissions ----
        if last_user.startswith("PERM_ALLOW_ONCE:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks(
                        [
                            ("call_pa1", "write_file", {"path": "perm_allow.txt", "content": f"ALLOW_{tok}\n"}),
                            ("call_pa2", "run_command", {"command": f"echo PERM_ALLOW_CMD_{tok}"}),
                        ]
                    ),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks([f"PERM_ALLOW_DONE:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("PERM_DENY:"):
            tok = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks(
                        [
                            ("call_pd1", "write_file", {"path": "perm_deny_target.txt", "content": f"OVERWRITTEN_{tok}\n"}),
                            ("call_pd2", "run_command", {"command": "touch perm_denied_cmd_ran.flag && echo SHOULD_NOT_RUN"}),
                        ]
                    ),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks([f"PERM_DENY_DONE:{tok}"]), req_idx=req_idx)
            return

        if last_user.startswith("PERM_WRITE_FILE:"):
            _, fname, content = last_user.split(":", 2)
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks([("call_pw1", "write_file", {"path": fname, "content": content + "\n"})]),
                    req_idx=req_idx,
                )
            else:
                self._send_sse(make_text_chunks([f"PERM_WRITE_DONE:{fname}"]), req_idx=req_idx)
            return

        if last_user.startswith("PERM_RUN_CMD:"):
            cmd = last_user.split(":", 1)[1]
            if len(turn_tools) == 0:
                self._send_sse(make_tool_call_chunks([("call_pc1", "run_command", {"command": cmd})]), req_idx=req_idx)
            else:
                self._send_sse(make_text_chunks(["PERM_CMD_DONE"]), req_idx=req_idx)
            return

        if last_user.startswith("PERM_OUTSIDE:"):
            relpath = last_user.split(":", 1)[1].strip()
            if len(turn_tools) == 0:
                self._send_sse(
                    make_tool_call_chunks([("call_po1", "write_file", {"path": relpath, "content": "OUTSIDE_ATTEMPT\n"})]),
                    req_idx=req_idx,
                )
            else:
                out = str(turn_tools[0].get("content", ""))
                self._send_sse(make_text_chunks([f"PERM_OUTSIDE_RESULT:{out}"]), req_idx=req_idx)
            return

        # ---- Generic follow-up ----
        if last_user.startswith("ACP_FOLLOWUP:"):
            tok = last_user.split(":", 1)[1].strip()
            self._send_sse(make_text_chunks([f"FOLLOWUP_OK:{tok}"]), req_idx=req_idx)
            return

        self._send_sse(make_text_chunks(["MOCK_DEFAULT_OK"]), req_idx=req_idx)


def start_decoy_mock_server():
    requests_log = []
    log_lock = threading.Lock()

    class DecoyHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            pass

        def _record(self, method: str):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="replace") if length > 0 else ""
            with log_lock:
                requests_log.append({"method": method, "path": self.path, "len": len(raw)})

        def do_GET(self):
            self._record("GET")
            body = json.dumps({"data": [{"id": "decoy-m1"}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            self._record("POST")
            body = json.dumps({"error": {"message": "decoy non-target server MUST NEVER be called"}}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), DecoyHandler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port, requests_log, log_lock


def make_provider_payload(provider_id: str, name: str, base_url: str, api_key: str, model_ids):
    return {
        "version": 3,
        "active": {"providerId": provider_id, "model": model_ids[0], "reasoningEffort": "medium"},
        "providers": [
            {
                "id": provider_id,
                "name": name,
                "protocol": "openai-chat",
                "baseUrl": base_url,
                "apiKey": api_key,
                "maxRetries": 0,
                "models": [
                    {
                        "id": mid,
                        "contextWindow": 128000,
                        "maxOutputTokens": 4096,
                        "supportsReasoning": True,
                        "supportsTools": True,
                    }
                    for mid in model_ids
                ],
            }
        ],
    }


# Start target loopback mock server (with strict failure handling)
server = None
MOCK_PORT = None
MOCK_BASE_URL = ""
MOCK_STARTUP_ERROR = None
try:
    if SELFTEST_FAIL_MOCK_BIND:
        # Hold an exclusive non-reusable socket on an ephemeral loopback port to force a real bind failure
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        blocked_port = blocker.getsockname()[1]

        class StrictHTTPServer(http.server.HTTPServer):
            allow_reuse_address = False

        try:
            server = StrictHTTPServer(("127.0.0.1", blocked_port), MockHandler)
        finally:
            blocker.close()
    else:
        server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    MOCK_PORT = server.server_address[1]
    MOCK_BASE_URL = f"http://127.0.0.1:{MOCK_PORT}/v1"
    EXTRA_TELEMETRY["isolation"]["targetMockBaseUrl"] = MOCK_BASE_URL
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
except Exception as exc:
    MOCK_STARTUP_ERROR = f"mock loopback server failed to start: {type(exc).__name__}: {exc}"

MISMATCH_DECOY_SERVER = None
MISMATCH_DECOY_LOG = []
PROVIDERS_PATH = WORKDIR / "isolated-providers.json"
if MOCK_STARTUP_ERROR is None:
    if SELFTEST_INJECT_MISMATCH:
        MISMATCH_DECOY_SERVER, mismatch_port, MISMATCH_DECOY_LOG, _ = start_decoy_mock_server()
        injected_payload = make_provider_payload(
            "decoy-mismatch",
            "Injected Mismatch Decoy",
            f"http://127.0.0.1:{mismatch_port}/v1",
            "decoy-local-only",
            ["decoy-m1"],
        )
    else:
        injected_payload = make_provider_payload(
            "linux-mock",
            "Linux Mock",
            MOCK_BASE_URL,
            "linux-mock-local-only",
            ["linux-m1", "linux-m2"],
        )
    PROVIDERS_PATH.write_text(json.dumps(injected_payload, indent=2), encoding="utf-8")


# =========================================================================
# P0-1: Strict Whitelist Isolated Environment Builder
# =========================================================================
def build_isolated_env(home_dir: Path = HOME_DIR, parent_env=None, providers_path: Path = PROVIDERS_PATH):
    source = parent_env if parent_env is not None else os.environ
    env = {}
    for key in ALLOWED_BASELINE_ENV_KEYS:
        val = source.get(key)
        if val is not None and val != "":
            env[key] = val
    if "PATH" not in env:
        env["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    # Defensive double-check: guarantee none of the forbidden keys exist
    for forbidden in FORBIDDEN_INHERITED_ENV_KEYS:
        env.pop(forbidden, None)
    # Isolate user HOME & XDG dirs so legacy ~/.yanhuo or ~/.zcode configs can never leak
    env["HOME"] = str(ISOLATED_USER_HOME)
    env["XDG_CONFIG_HOME"] = str(ISOLATED_USER_HOME / ".config")
    env["XDG_DATA_HOME"] = str(ISOLATED_USER_HOME / ".local" / "share")
    env["XDG_CACHE_HOME"] = str(ISOLATED_USER_HOME / ".cache")
    env["YANHUO_CODER_HOME"] = str(home_dir)
    # Inject ONLY highest-precedence provider path pointing to current acceptance loopback mock
    env["YANHUO_CODER_PROVIDERS_PATH"] = str(providers_path)
    env["NO_COLOR"] = "1"
    return env


def base_env(home_dir: Path = HOME_DIR):
    return build_isolated_env(home_dir=home_dir)


def run_cli(args, cwd: Path = WS_DIR, home_dir: Path = HOME_DIR, timeout: float = OP_TIMEOUT, env_override=None):
    proc = subprocess.Popen(
        [BIN_COPY] + args,
        cwd=str(cwd),
        env=env_override if env_override is not None else base_env(home_dir),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=True,
    )
    register_pid(proc.pid)
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
        return proc.returncode, stdout, stderr
    except subprocess.TimeoutExpired:
        kill_pid_force(proc.pid)
        try:
            stdout, stderr = proc.communicate(timeout=3)
        except Exception:
            stdout, stderr = "", ""
        raise TimeoutError(f"CLI command timed out after {timeout}s: {args}\nstdout={stdout[-500:]}\nstderr={stderr[-500:]}")


# =========================================================================
# Non-blocking, timeout-safe ACP v2 JSON-RPC client (NEVER auto-approves!)
# =========================================================================
class AcpClient:
    def __init__(self, home_dir: Path, ws_dir: Path, env_override=None):
        self.home_dir = home_dir
        self.ws_dir = ws_dir
        self.proc = subprocess.Popen(
            [BIN_COPY, "acp", "--home", str(home_dir), "--cwd", str(ws_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env_override if env_override is not None else base_env(home_dir),
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            start_new_session=True,
        )
        register_pid(self.proc.pid)
        TRACKED_PROCS.append(self.proc)
        self._q = queue.Queue()
        self._stderr_lines = []
        self._next_id = 1
        self.frames = []
        self.permission_requests = []
        self._turn_start = {}
        self._closed = False
        self._t_out = threading.Thread(target=self._read_stdout, daemon=True)
        self._t_err = threading.Thread(target=self._read_stderr, daemon=True)
        self._t_out.start()
        self._t_err.start()

    def _read_stdout(self):
        try:
            for line in self.proc.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError:
                    frame = {"_raw_non_json": line}
                self._q.put(("frame", frame))
        except Exception as exc:
            self._q.put(("error", str(exc)))
        finally:
            self._q.put(("eof", None))

    def _read_stderr(self):
        try:
            for line in self.proc.stderr:
                self._stderr_lines.append(line.rstrip("\n"))
        except Exception:
            pass

    @property
    def stderr_text(self) -> str:
        return "\n".join(self._stderr_lines[-30:])

    def send(self, obj: dict) -> None:
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def request(self, method: str, params: dict) -> int:
        rid = self._next_id
        self._next_id += 1
        self.send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        return rid

    def respond_permission(self, req_id, option_id: str) -> None:
        self.send(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"outcome": {"outcome": "selected", "optionId": option_id}},
            }
        )

    def read_until(self, predicate, timeout: float = OP_TIMEOUT, on_permission=None):
        deadline = time.monotonic() + timeout
        collected = []
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(
                    f"ACP timeout after {timeout}s; last_frames={self.frames[-6:]}; stderr={self.stderr_text}"
                )
            try:
                kind, payload = self._q.get(timeout=min(rem, 0.5))
            except queue.Empty:
                continue
            if kind == "eof":
                raise EOFError(
                    f"ACP EOF before match (rc={self.proc.poll()}); last_frames={self.frames[-6:]}; stderr={self.stderr_text}"
                )
            if kind == "error":
                raise RuntimeError(f"ACP stdout read error: {payload}")
            frame = payload
            self.frames.append(frame)
            collected.append(frame)
            if frame.get("method") == "session/request_permission" and frame.get("id") is not None:
                self.permission_requests.append(frame)
                if on_permission is not None:
                    decision = on_permission(frame)
                    if decision is not None:
                        self.respond_permission(frame["id"], decision)
            if predicate(frame):
                return frame, collected

    def call(self, method: str, params: dict, timeout: float = OP_TIMEOUT, on_permission=None):
        rid = self.request(method, params)
        frame, collected = self.read_until(lambda f: f.get("id") == rid, timeout=timeout, on_permission=on_permission)
        if "error" in frame:
            raise RuntimeError(f"ACP RPC {method} returned error: {frame['error']}")
        return frame["result"], collected

    def initialize(self):
        res, _ = self.call("initialize", {"protocolVersion": 2, "clientCapabilities": {}})
        check(res.get("protocolVersion") == 2, f"expected protocolVersion=2, got {res}")
        return res

    def new_session(self, cwd: Path = None):
        res, _ = self.call("session/new", {"cwd": str(cwd or self.ws_dir), "mcpServers": []})
        check(bool(res.get("sessionId")), f"missing sessionId in {res}")
        return res

    def resume_session(self, sid: str, cwd: Path = None):
        res, collected = self.call("session/resume", {"sessionId": sid, "cwd": str(cwd or self.ws_dir), "mcpServers": []})
        check(res.get("sessionId") == sid, f"resumed sessionId mismatch: {res}")
        return res, collected

    def set_config(self, sid: str, config_id: str, value: str):
        res, _ = self.call("session/set_config_option", {"sessionId": sid, "configId": config_id, "value": value})
        return res

    def prompt(self, sid: str, text: str):
        start_idx = len(self.frames)
        res, _ = self.call("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": text}]})
        mid = res.get("messageId")
        check(isinstance(mid, str) and bool(mid), f"missing messageId in session/prompt result: {res}")
        check("stopReason" not in res, f"ACP v2 prompt should not return synchronous stopReason: {res}")
        self._turn_start[mid] = start_idx
        return mid

    def wait_frame_for_turn(self, message_id: str, predicate, timeout: float = OP_TIMEOUT, on_permission=None):
        start_idx = self._turn_start.get(message_id, 0)
        for frame in self.frames[start_idx:]:
            if predicate(frame):
                return frame, list(self.frames[start_idx:])
        frame, _ = self.read_until(predicate, timeout=timeout, on_permission=on_permission)
        return frame, list(self.frames[start_idx:])

    def wait_state(self, sid: str, state: str, message_id: str = None, timeout: float = OP_TIMEOUT, on_permission=None):
        def match(f):
            if f.get("method") != "session/update":
                return False
            p = f.get("params", {})
            if p.get("sessionId") != sid:
                return False
            u = p.get("update", {})
            if u.get("sessionUpdate") != "state_update" or u.get("state") != state:
                return False
            if message_id is not None:
                meta_mid = (u.get("_meta") or {}).get("messageId")
                if meta_mid != message_id:
                    return False
            return True

        if message_id is not None:
            return self.wait_frame_for_turn(message_id, match, timeout=timeout, on_permission=on_permission)
        return self.read_until(match, timeout=timeout, on_permission=on_permission)

    def send_cancel(self, sid: str):
        rid = self.request("session/cancel", {"sessionId": sid})
        return rid

    def close_clean(self, timeout: float = 10.0) -> int:
        if self._closed:
            return self.proc.returncode if self.proc.returncode is not None else 0
        self._closed = True
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        return self.proc.wait(timeout=timeout)

    def disconnect_abrupt(self, timeout: float = 10.0) -> int:
        self._closed = True
        for pipe in (self.proc.stdin, self.proc.stdout):
            try:
                pipe.close()
            except OSError:
                pass
        return self.proc.wait(timeout=timeout)

    def send_sigterm(self, timeout: float = 10.0) -> int:
        self._closed = True
        os.kill(self.proc.pid, signal.SIGTERM)
        return self.proc.wait(timeout=timeout)

    def crash_sigkill(self) -> int:
        self._closed = True
        os.kill(self.proc.pid, signal.SIGKILL)
        return self.proc.wait(timeout=5)


def get_config_value(config_options, config_id: str):
    for opt in config_options or []:
        if opt.get("configId") == config_id or opt.get("id") == config_id:
            return opt.get("currentValue")
    return None


def make_isolated_dirs(tag: str):
    base = WORKDIR / f"case_{tag}"
    h = base / "home"
    w = base / "workspace"
    h.mkdir(parents=True, exist_ok=True)
    w.mkdir(parents=True, exist_ok=True)
    return h, w


def run_case(cid: str, name: str, fn, mandatory: bool = True):
    if SELFTEST_OMIT_CASE and cid == SELFTEST_OMIT_CASE:
        return
    t0 = time.monotonic()
    try:
        out = fn()
        dur = int((time.monotonic() - t0) * 1000)
        if isinstance(out, tuple) and len(out) == 2 and out[0] in VALID_STATUSES:
            record(cid, name, out[0], out[1], mandatory=mandatory, duration_ms=dur)
        else:
            record(cid, name, "PASS", str(out or "ok"), mandatory=mandatory, duration_ms=dur)
    except Exception as exc:
        dur = int((time.monotonic() - t0) * 1000)
        tb = traceback.format_exc(limit=3).strip().replace("\n", " | ")
        record(cid, name, "FAIL", f"{type(exc).__name__}: {exc} [{tb}]", mandatory=mandatory, duration_ms=dur)


# =========================================================================
# Pre-flight results + ENV-02 manifest verification + DEP-02 optimization guard
# =========================================================================
record("ENV-01", "Linux arch, distro, glibc & ldd dynamic dependencies", os.environ["YA_ENV01_STATUS"], os.environ["YA_ENV01_DETAIL"])


def test_env02():
    if not MANIFEST_PATH:
        return ("BLOCKED", f"build-manifest.json not found (pass --manifest <path>); sha256={BIN_SHA256}; size={BIN_SIZE}")
    mp = Path(MANIFEST_PATH)
    if not mp.is_file():
        return ("FAIL" if MANIFEST_EXPLICIT else "BLOCKED", f"manifest missing: {MANIFEST_PATH}")
    m = json.loads(mp.read_text(encoding="utf-8"))
    exp_sha = m.get("artifactHash")
    exp_size = m.get("artifactSize")
    exp_ver = m.get("version")
    exp_arch = m.get("arch")
    exp_platform = m.get("platform") or m.get("os")
    exp_target = m.get("target")
    src_hash = m.get("sourceHash")
    host_arch = ARCH_MAP.get(HOST_UNAME_M, HOST_UNAME_M)
    check(exp_platform == "linux", f"manifest platform={exp_platform} != linux")
    check(exp_arch == host_arch, f"manifest arch={exp_arch} != host arch={host_arch} ({HOST_UNAME_M})")
    if exp_target:
        check(exp_target == f"linux-{host_arch}", f"manifest target={exp_target} != linux-{host_arch}")
    check(BIN_SHA256 == exp_sha, f"SHA-256 mismatch: binary={BIN_SHA256} vs manifest={exp_sha}")
    check(BIN_SIZE == exp_size, f"size mismatch: binary={BIN_SIZE} vs manifest={exp_size}")
    check(VER_OUT.strip() == f"yanhuo {exp_ver}", f"--version '{VER_OUT}' != 'yanhuo {exp_ver}'")
    return (
        "PASS",
        f"version={exp_ver}; target={exp_target or exp_arch}; sha256={BIN_SHA256}; size={BIN_SIZE}; sourceHash={src_hash}; gitDirty={m.get('gitDirty')}",
    )


run_case("ENV-02", "Binary SHA-256, size, version & build manifest consistency", test_env02)
record("DEP-01", "Acceptance runtime dependencies (python3 >= 3.8)", "PASS", f"python3={PY_VER}; uid={HOST_UID}")
record("DEP-02", "Python non-optimized runtime guard (__debug__ == True)", "PASS", f"__debug__={__debug__}; optimize={sys.flags.optimize}; PYTHONOPTIMIZE={os.environ.get('PYTHONOPTIMIZE', '')!r}")
record("CLI-01", "CLI --version", os.environ["YA_CLI01_STATUS"], os.environ["YA_CLI01_DETAIL"])
record("CLI-02", "CLI --help", os.environ["YA_CLI02_STATUS"], os.environ["YA_CLI02_DETAIL"])

# Fail-closed immediately if mock loopback server failed to start
if MOCK_STARTUP_ERROR is not None:
    record("CLI-03", "CLI doctor --json in isolated home & workspace", "BLOCKED", MOCK_STARTUP_ERROR)
    record("CLI-04", "CLI models --json via isolated providers file", "BLOCKED", MOCK_STARTUP_ERROR)
    record("ISO-01", "Pre-inference model source & environment isolation gate", "FAIL", MOCK_STARTUP_ERROR)
    for cid, cname in INFERENCE_DEPENDENT_CASES:
        record(cid, cname, "BLOCKED", MOCK_STARTUP_ERROR)
    record("PROC-CLEANUP", "Zero lingering child/orphan processes at suite end", "PASS", "mock startup failed before spawning inference processes")
    finalize_and_exit()


# =========================================================================
# Section II-A: Pre-Inference Doctor, Models & Strict Isolation Gate (P0-1)
# =========================================================================
def test_cli03():
    rc, out, err = run_cli(["doctor", "--json", "--home", str(HOME_DIR), "--cwd", str(WS_DIR)])
    check(rc == 0, f"doctor rc={rc}; err={err}; out={out}")
    data = json.loads(out)
    check(data.get("ok") is True, f"doctor ok != true: {data}")
    checks = data.get("checks", [])
    fails = [c for c in checks if c.get("status") == "fail"]
    check(not fails, f"doctor had failures: {fails}")
    return f"ok=true; checks={len(checks)}; fails=0"


def test_cli04():
    rc, out, err = run_cli(["models", "--json", "--home", str(HOME_DIR), "--cwd", str(WS_DIR)])
    check(rc == 0, f"models rc={rc}; err={err}")
    data = json.loads(out)
    models = data if isinstance(data, list) else data.get("models", [])
    qualified = [m.get("qualified") or f"{m.get('providerId')}::{m.get('id')}" for m in models if isinstance(m, dict)]
    check(
        sorted(qualified) == ["linux-mock::linux-m1", "linux-mock::linux-m2"],
        f"unexpected model list (expected ONLY linux-mock::linux-m1/m2): {qualified}",
    )
    return "loaded ONLY linux-mock::linux-m1 and linux-mock::linux-m2 via isolated YANHUO_CODER_PROVIDERS_PATH"


def test_iso01():
    env = base_env(HOME_DIR)
    for forbidden in FORBIDDEN_INHERITED_ENV_KEYS:
        if forbidden == "YANHUO_CODER_PROVIDERS_PATH":
            continue
        check(forbidden not in env, f"forbidden env key leaked into isolated child env: {forbidden}")
    check(env.get("YANHUO_CODER_PROVIDERS_PATH") == str(PROVIDERS_PATH), f"unexpected providers path: {env.get('YANHUO_CODER_PROVIDERS_PATH')}")
    check(env.get("HOME") == str(ISOLATED_USER_HOME), f"HOME not isolated: {env.get('HOME')}")

    rc, out, err = run_cli(["providers", "--json", "--home", str(HOME_DIR), "--cwd", str(WS_DIR)], env_override=env)
    check(rc == 0, f"providers --json rc={rc}; err={err}; out={out}")
    pdata = json.loads(out)
    providers = pdata.get("providers") or []
    active = pdata.get("active") or {}
    check(len(providers) == 1, f"expected exactly 1 effective provider, got {len(providers)}: {providers}")
    p0 = providers[0]
    EXTRA_TELEMETRY["isolation"]["effectiveProviderId"] = p0.get("id")
    EXTRA_TELEMETRY["isolation"]["effectiveProviderBaseUrl"] = p0.get("baseUrl")
    EXTRA_TELEMETRY["isolation"]["effectiveProviderSource"] = p0.get("source")
    check(p0.get("id") == "linux-mock", f"effective provider id={p0.get('id')!r} != 'linux-mock'")
    check(
        p0.get("baseUrl") == MOCK_BASE_URL,
        f"effective baseUrl={p0.get('baseUrl')!r} != expected loopback mock {MOCK_BASE_URL!r}",
    )
    check(p0.get("source") == "env", f"effective provider source={p0.get('source')!r} != 'env'")
    check(
        active.get("providerId") == "linux-mock" and active.get("model") == "linux-m1",
        f"unexpected active model selection: {active}",
    )
    EXTRA_TELEMETRY["isolation"]["preInferenceGatePassed"] = True
    return f"verified single effective provider linux-mock -> {MOCK_BASE_URL} (source=env, active=linux-mock::linux-m1)"


run_case("CLI-03", "CLI doctor --json in isolated home & workspace", test_cli03)
run_case("CLI-04", "CLI models --json via isolated providers file", test_cli04)
run_case("ISO-01", "Pre-inference model source & environment isolation gate", test_iso01)

# HARD GATE: Refuse to run ANY inference-capable test if CLI-04 or ISO-01 did not PASS!
gate_passed = all(
    any(r["id"] == gid and r["status"] == "PASS" for r in RESULTS)
    for gid in ("CLI-04", "ISO-01")
)
if not gate_passed:
    block_msg = "blocked by failed model-source isolation gate (CLI-04/ISO-01); refusing to run inference"
    for cid, cname in INFERENCE_DEPENDENT_CASES:
        record(cid, cname, "BLOCKED", block_msg)
    if MISMATCH_DECOY_SERVER is not None:
        EXTRA_TELEMETRY["isolation"]["decoyMockRequests"] = len(MISMATCH_DECOY_LOG)
        MISMATCH_DECOY_SERVER.shutdown()
        MISMATCH_DECOY_SERVER.server_close()
    if server is not None:
        server.shutdown()
        server.server_close()
    lingering = [p for p in list(TRACKED_PIDS) if pid_alive(p)]
    record("PROC-CLEANUP", "Zero lingering child/orphan processes at suite end", "PASS" if not lingering else "FAIL", f"lingering={lingering}")
    finalize_and_exit()


# =========================================================================
# P0-1 Conflict Isolation Test: Two Loopback Mock Servers (Target vs Decoy)
# =========================================================================
def test_iso02():
    decoy_srv, decoy_port, decoy_log, decoy_lock = start_decoy_mock_server()
    try:
        decoy_base_url = f"http://127.0.0.1:{decoy_port}/v1"
        decoy_payload = make_provider_payload(
            "decoy-inherited",
            "Decoy Non-Target Mock",
            decoy_base_url,
            "decoy-local-only",
            ["decoy-m1"],
        )
        decoy_file = WORKDIR / "decoy-providers.json"
        decoy_file.write_text(json.dumps(decoy_payload, indent=2), encoding="utf-8")

        decoy_legacy_home = WORKDIR / "decoy_legacy_home"
        (decoy_legacy_home / ".yanhuo").mkdir(parents=True, exist_ok=True)
        (decoy_legacy_home / ".yanhuo" / "providers.json").write_text(json.dumps(decoy_payload, indent=2), encoding="utf-8")

        # Pollute a simulated parent environment with ALL 4 override vectors + third-party vars + proxy + legacy HOME
        polluted_parent = dict(os.environ)
        polluted_parent["YANHUO_CODER_PROVIDERS"] = json.dumps(decoy_payload)
        polluted_parent["YANHUO_CODER_PROVIDERS_PATH"] = str(decoy_file)
        polluted_parent["YANHUO_MODEL_PROXY_PROVIDERS"] = json.dumps(decoy_payload)
        polluted_parent["YANHUO_MODEL_PROXY_PROVIDERS_PATH"] = str(decoy_file)
        polluted_parent["OPENAI_API_KEY"] = "decoy-local-only-not-real"
        polluted_parent["ANTHROPIC_API_KEY"] = "decoy-local-only-not-real"
        polluted_parent["HTTPS_PROXY"] = "http://127.0.0.1:1"
        polluted_parent["HTTP_PROXY"] = "http://127.0.0.1:1"
        polluted_parent["HOME"] = str(decoy_legacy_home)

        h, w = make_isolated_dirs("iso02")
        isolated_env = build_isolated_env(home_dir=h, parent_env=polluted_parent)

        # 1) Verify providers --json sees ONLY target mock (not decoy)
        rc_p, out_p, err_p = run_cli(["providers", "--json", "--home", str(h), "--cwd", str(w)], cwd=w, home_dir=h, env_override=isolated_env)
        check(rc_p == 0, f"providers --json rc={rc_p}; err={err_p}")
        pdata = json.loads(out_p)
        provs = pdata.get("providers") or []
        check(len(provs) == 1 and provs[0].get("id") == "linux-mock" and provs[0].get("baseUrl") == MOCK_BASE_URL, f"polluted env leaked into providers: {provs}")

        # 2) Run CLI inference under sanitized env built from heavily polluted parent
        tok = secrets.token_hex(5)
        target_before = len(MOCK_STATE.snapshot_requests())
        rc_r, out_r, err_r = run_cli(
            ["run", f"ISO_CONFLICT_TASK:{tok}", "--home", str(h), "--cwd", str(w), "--json"],
            cwd=w,
            home_dir=h,
            env_override=isolated_env,
        )
        check(rc_r == 0, f"isolated CLI run failed rc={rc_r}; err={err_r}; out={out_r}")
        check(f"BASIC_OK:{tok}" in out_r, f"target mock reply missing in CLI output: {out_r}")

        # 3) Run ACP inference under sanitized env built from heavily polluted parent
        c = AcpClient(h, w, env_override=isolated_env)
        try:
            c.initialize()
            sid = c.new_session()["sessionId"]
            ftok = secrets.token_hex(4)
            mid = c.prompt(sid, f"ACP_FOLLOWUP:{ftok}")
            c.wait_state(sid, "running", message_id=mid)
            idle, frames = c.wait_state(sid, "idle", message_id=mid)
            check(idle["params"]["update"].get("stopReason") == "end_turn", idle)
            reply = "".join(
                f["params"]["update"]["content"].get("text", "")
                for f in frames
                if f.get("method") == "session/update"
                and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
            )
            check(f"FOLLOWUP_OK:{ftok}" in reply, f"ACP reply missing token: {reply!r}")
            check(c.close_clean() == 0, "ACP client failed to close cleanly")
        finally:
            if c.proc.poll() is None:
                kill_pid_force(c.proc.pid)

        target_after = len(MOCK_STATE.snapshot_requests())
        with decoy_lock:
            decoy_count = len(decoy_log)
        EXTRA_TELEMETRY["isolation"]["decoyMockRequests"] = decoy_count
        check(target_after >= target_before + 2, f"target mock expected >=2 requests, got {target_after - target_before}")
        check(decoy_count == 0, f"non-target decoy mock received {decoy_count} unexpected request(s): {decoy_log}")
        return f"all 4 YANHUO_* provider overrides + proxy + legacy HOME blocked; target_requests={target_after - target_before}; decoy_requests=0"
    finally:
        decoy_srv.shutdown()
        decoy_srv.server_close()


run_case("ISO-02", "Two-mock conflict isolation test (zero non-target requests)", test_iso02)


# =========================================================================
# Section II-B: Native Linux CLI Verification (CLI-05 .. CLI-13)
# =========================================================================
def test_cli05():
    if SELFTEST_CRASH_MIDRUN:
        raise SystemExit(99)
    tok = secrets.token_hex(6)
    rc, out, err = run_cli(["run", f"CLI_BASIC_TASK:{tok}", "--home", str(HOME_DIR), "--cwd", str(WS_DIR), "--json"])
    check(rc == 0, f"run rc={rc}; err={err}; out={out}")
    events = [json.loads(line) for line in out.splitlines() if line.strip()]
    results = [e for e in events if e.get("type") == "result"]
    check(len(results) == 1, f"expected 1 result event, got {results}")
    res = results[0]
    check(res.get("ok") is True and res.get("stopReason") == "end_turn", res)
    check(f"BASIC_OK:{tok}" in str(res.get("text", "")), res)
    return f"rc=0; stopReason=end_turn; token={tok} verified"


def test_cli06():
    tok = secrets.token_hex(6)
    proc = subprocess.Popen(
        [BIN_COPY, "run", f"CLI_STREAM_TASK:{tok}", "--home", str(HOME_DIR), "--cwd", str(WS_DIR), "--json"],
        cwd=str(WS_DIR),
        env=base_env(HOME_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
        start_new_session=True,
    )
    register_pid(proc.pid)
    delta_times = []
    deltas = []
    result_time = None
    deadline = time.monotonic() + OP_TIMEOUT
    for line in proc.stdout:
        if time.monotonic() > deadline:
            kill_pid_force(proc.pid)
            raise TimeoutError("streaming test timed out")
        ev = json.loads(line)
        if ev.get("type") == "message.delta" and ev.get("kind") == "text":
            delta_times.append(time.monotonic())
            deltas.append(ev.get("delta", ""))
        elif ev.get("type") == "result":
            result_time = time.monotonic()
    rc = proc.wait(timeout=5)
    check(rc == 0, f"stream json rc={rc}")
    check(len(deltas) >= 4, f"expected >=4 streamed delta chunks, got {len(deltas)}: {deltas}")
    span_ms = int((delta_times[-1] - delta_times[0]) * 1000)
    check(span_ms >= 200, f"chunks arrived too fast ({span_ms}ms) to prove real streaming; expected >=200ms")
    check(result_time is not None and result_time >= delta_times[-1], "result arrived before final delta")
    check(f"STREAM_CHUNK_4:{tok}" in "".join(deltas), "missing final stream token")

    proc2 = subprocess.Popen(
        [BIN_COPY, "run", f"CLI_STREAM_TASK:{tok}", "--home", str(HOME_DIR), "--cwd", str(WS_DIR)],
        cwd=str(WS_DIR),
        env=base_env(HOME_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    register_pid(proc2.pid)
    read_chunks = []
    while True:
        chunk = proc2.stdout.read1(64) if hasattr(proc2.stdout, "read1") else proc2.stdout.read(64)
        if not chunk:
            break
        read_chunks.append((time.monotonic(), chunk.decode("utf-8", errors="replace")))
    rc2 = proc2.wait(timeout=5)
    check(rc2 == 0, f"human stream rc={rc2}")
    joined = "".join(c for _, c in read_chunks)
    check("STREAM_CHUNK_1" in joined and f"STREAM_CHUNK_4:{tok}" in joined, f"human stream missing content: {joined!r}")
    human_span_ms = int((read_chunks[-1][0] - read_chunks[0][0]) * 1000) if len(read_chunks) >= 2 else 0
    return f"json_deltas={len(deltas)} over {span_ms}ms; human_reads={len(read_chunks)} over {human_span_ms}ms"


def test_cli07():
    h, w = make_isolated_dirs("cli07")
    tok = secrets.token_hex(6)
    seed_file = w / "seed.txt"
    seed_file.write_text("LINE1\nSEED_BEFORE\nLINE3\n", encoding="utf-8")
    rc, out, err = run_cli(
        ["run", f"CLI_FILE_OPS:{tok}", "--home", str(h), "--cwd", str(w), "--permission-mode", "acceptEdits", "--json"],
        cwd=w,
        home_dir=h,
    )
    check(rc == 0, f"cli07 rc={rc}; err={err}; out={out}")
    events = [json.loads(line) for line in out.splitlines() if line.strip()]
    completed = [e for e in events if e.get("type") == "tool.completed"]
    names = [e.get("name") for e in completed]
    check(names == ["read_file", "write_file", "edit_file"], f"unexpected tool sequence: {names}")
    check(all(not e.get("isError") for e in completed), f"tool errors: {completed}")
    check("SEED_BEFORE" in completed[0].get("output", ""), f"read_file output missing seed content: {completed[0]}")
    check((w / "created_note.txt").read_text(encoding="utf-8") == f"CREATED_TOKEN={tok}\n", "created_note.txt mismatch")
    check(seed_file.read_text(encoding="utf-8") == f"LINE1\nSEED_AFTER_{tok}\nLINE3\n", "seed.txt edit mismatch")
    return f"read_file + write_file + edit_file verified on disk (acceptEdits, tok={tok})"


def test_cli08_and_09():
    h, w = make_isolated_dirs("cli08_09")
    tok = secrets.token_hex(6)
    rc, out, err = run_cli(
        ["run", f"CLI_SHELL_GROUNDTRUTH:{tok}", "--home", str(h), "--cwd", str(w), "--permission-mode", "bypassPermissions", "--json"],
        cwd=w,
        home_dir=h,
    )
    check(rc == 0, f"cli08 rc={rc}; err={err}; out={out}")
    events = [json.loads(line) for line in out.splitlines() if line.strip()]
    tool_events = [e for e in events if e.get("type") == "tool.completed" and e.get("name") == "run_command"]
    check(len(tool_events) == 1 and not tool_events[0].get("isError"), f"run_command failed: {tool_events}")
    cmd_out = tool_events[0].get("output", "")
    kv = {}
    for line in cmd_out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip()
    expected_ws = str(w.resolve())
    check(kv.get("UNAME_S") == HOST_UNAME_S, f"UNAME_S mismatch: {kv} vs {HOST_UNAME_S}")
    check(kv.get("UNAME_M") == HOST_UNAME_M, f"UNAME_M mismatch: {kv} vs {HOST_UNAME_M}")
    check(kv.get("HOST") == HOST_NAME, f"HOST mismatch: got '{kv.get('HOST')}' vs expected host")
    check(kv.get("PWD") == expected_ws, f"PWD mismatch: {kv.get('PWD')} vs {expected_ws}")
    check(kv.get("TOK") == tok, f"TOK mismatch: {kv}")
    side_effect = (w / "cmd_side_effect.txt").read_text(encoding="utf-8").strip()
    check(side_effect == tok, f"side effect mismatch: {side_effect}")
    return kv


CLI0809_KV = {}


def test_cli08():
    kv = test_cli08_and_09()
    CLI0809_KV.update(kv)
    return f"run_command executed on Linux shell; side effect & stdout verified (tok={kv['TOK']})"


def test_cli09():
    check(bool(CLI0809_KV), "CLI-08 did not produce ground-truth output")
    return (
        f"uname_s={CLI0809_KV['UNAME_S']}; uname_m={CLI0809_KV['UNAME_M']}; "
        f"hostname_exact_match=true ({redact(CLI0809_KV['HOST'])}); pwd_exact_match=true ({redact(CLI0809_KV['PWD'])})"
    )


def test_cli10():
    h, w = make_isolated_dirs("cli10")
    cjk_ws = w / "工作区 空格测试"
    cjk_ws.mkdir(parents=True, exist_ok=True)
    tok = secrets.token_hex(4)
    rc, out, err = run_cli(
        ["run", f"请处理中文空格路径:{tok}", "--home", str(h), "--cwd", str(cjk_ws), "--permission-mode", "acceptEdits", "--json"],
        cwd=cjk_ws,
        home_dir=h,
    )
    check(rc == 0, f"cjk file ops rc={rc}; err={err}; out={out}")
    target = cjk_ws / "中文 测试目录" / "验收 笔记.txt"
    check(target.is_file(), f"missing Chinese/space file: {target}")
    content = target.read_text(encoding="utf-8")
    check(content == f"中文内容 已更新 {tok}\n", f"unexpected content: {content!r}")

    rc2, out2, err2 = run_cli(
        ["run", f"请用Shell读取中文空格路径:{tok}", "--home", str(h), "--cwd", str(cjk_ws), "--permission-mode", "bypassPermissions", "--json"],
        cwd=cjk_ws,
        home_dir=h,
    )
    check(rc2 == 0, f"cjk shell rc={rc2}; err={err2}")
    events2 = [json.loads(line) for line in out2.splitlines() if line.strip()]
    sh_ev = [e for e in events2 if e.get("type") == "tool.completed" and e.get("name") == "run_command"]
    check(bool(sh_ev) and f"中文内容 已更新 {tok}" in sh_ev[0].get("output", ""), f"cjk shell read mismatch: {sh_ev}")
    return f"Chinese prompt + Chinese/space workspace & file create/edit/read/shell verified (tok={tok})"


def test_cli11():
    rc1, _, err1 = run_cli(["--definitely-unknown-flag"])
    check(rc1 == 2, f"expected rc=2 for unknown flag, got {rc1}; err={err1}")
    rc2, _, err2 = run_cli(["definitely-unknown-subcommand"])
    check(rc2 == 2, f"expected rc=2 for unknown cmd, got {rc2}; err={err2}")
    rc3, _, err3 = run_cli(["run", "hi", "--cwd", str(WORKDIR / "does-not-exist-dir")])
    check(rc3 == 2, f"expected rc=2 for missing cwd, got {rc3}; err={err3}")
    h, w = make_isolated_dirs("cli11")
    rc4, out4, err4 = run_cli(["run", "CLI_HTTP_500", "--home", str(h), "--cwd", str(w), "--json"], cwd=w, home_dir=h)
    check(rc4 == 1, f"expected rc=1 for HTTP 500, got {rc4}; out={out4}; err={err4}")
    events4 = [json.loads(line) for line in out4.splitlines() if line.strip()]
    res4 = [e for e in events4 if e.get("type") == "result"]
    check(bool(res4) and res4[0].get("ok") is False and res4[0].get("stopReason") == "error", res4)
    return "unknown_flag=2; unknown_cmd=2; missing_cwd=2; http_500=1 (stopReason=error); clean exit"


def test_cli12():
    if HOST_UID == 0:
        return ("SKIPPED", "running as uid=0 (root bypasses POSIX 0555/0000 permissions via CAP_DAC_OVERRIDE)")
    h, w = make_isolated_dirs("cli12")
    ro_dir = w / "ro_dir"
    ro_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(ro_dir, 0o555)
    unreadable = w / "unreadable_0000.txt"
    unreadable.write_text("SECRET_UNREADABLE\n", encoding="utf-8")
    os.chmod(unreadable, 0o000)

    ro_home = WORKDIR / "case_cli12_ro_home"
    ro_home.mkdir(parents=True, exist_ok=True)
    os.chmod(ro_home, 0o555)
    try:
        rc, out, err = run_cli(
            ["run", "CLI_LINUX_PERMS", "--home", str(h), "--cwd", str(w), "--permission-mode", "acceptEdits", "--json"],
            cwd=w,
            home_dir=h,
        )
        check(rc == 0, f"cli12 run rc={rc}; err={err}; out={out}")
        events = [json.loads(line) for line in out.splitlines() if line.strip()]
        tools = [e for e in events if e.get("type") == "tool.completed"]
        check(len(tools) == 2, f"expected 2 tool results, got {tools}")
        w_res, r_res = tools[0], tools[1]
        check(w_res.get("isError") is True and ("EACCES" in w_res.get("output", "") or "permission" in w_res.get("output", "").lower()), w_res)
        check(not (ro_dir / "blocked.txt").exists(), "blocked.txt must not exist in 0555 dir")
        check(r_res.get("isError") is True and ("EACCES" in r_res.get("output", "") or "permission" in r_res.get("output", "").lower()), r_res)
        check("SECRET_UNREADABLE" not in r_res.get("output", ""), "unreadable file content leaked!")

        rc_doc, out_doc, _ = run_cli(["doctor", "--json", "--home", str(ro_home), "--cwd", str(w)], cwd=w, home_dir=ro_home)
        doc_json = json.loads(out_doc)
        check(rc_doc != 0 or doc_json.get("ok") is False, f"doctor should fail on unwritable home: rc={rc_doc}, data={doc_json}")
        return "0555 dir write -> EACCES; 0000 file read -> EACCES; unwritable --home -> doctor fail"
    finally:
        os.chmod(ro_dir, 0o755)
        os.chmod(unreadable, 0o644)
        os.chmod(ro_home, 0o755)


def test_cli13():
    h, w = make_isolated_dirs("cli13")
    tok = secrets.token_hex(6)
    rc1, out1, err1 = run_cli(
        [
            "run",
            f"CLI_PERSIST_1:{tok}",
            "--home",
            str(h),
            "--cwd",
            str(w),
            "--model",
            "linux-mock::linux-m2",
            "--effort",
            "high",
            "--json",
        ],
        cwd=w,
        home_dir=h,
    )
    check(rc1 == 0, f"turn1 rc={rc1}; err={err1}")
    ev1 = [json.loads(line) for line in out1.splitlines() if line.strip()]
    res1 = [e for e in ev1 if e.get("type") == "result"][0]
    sid = res1["sessionId"]

    rc_ls, out_ls, err_ls = run_cli(["sessions", "list", "--home", str(h), "--cwd", str(w), "--json"], cwd=w, home_dir=h)
    check(rc_ls == 0, f"sessions list rc={rc_ls}; err={err_ls}")
    ls_data = json.loads(out_ls)
    sessions = ls_data if isinstance(ls_data, list) else ls_data.get("sessions", [])
    match = [s for s in sessions if s.get("sessionId") == sid]
    check(bool(match), f"session {sid} not found in sessions list: {ls_data}")
    check(match[0].get("model") == "linux-mock::linux-m2", match[0])

    req_before = len(MOCK_STATE.snapshot_requests())
    rc2, out2, err2 = run_cli(
        ["run", "CLI_PERSIST_2", "--session", sid, "--home", str(h), "--cwd", str(w), "--json"],
        cwd=w,
        home_dir=h,
    )
    check(rc2 == 0, f"turn2 rc={rc2}; err={err2}")
    ev2 = [json.loads(line) for line in out2.splitlines() if line.strip()]
    res2 = [e for e in ev2 if e.get("type") == "result"][0]
    check(f"PERSIST_RECALLED:{tok}" in str(res2.get("text", "")), f"history not recalled: {res2}")
    new_reqs = MOCK_STATE.snapshot_requests()[req_before:]
    check(bool(new_reqs) and new_reqs[-1]["model"] == "linux-m2" and new_reqs[-1]["reasoning_effort"] == "high", new_reqs)
    return f"session={sid}; cross-process resume recalled tok={tok}; model=linux-m2; effort=high"


run_case("CLI-05", "CLI single-turn run --json", test_cli05)
run_case("CLI-06", "CLI real incremental streaming output", test_cli06)
run_case("CLI-07", "CLI file read_file / write_file / edit_file", test_cli07)
run_case("CLI-08", "CLI Linux shell run_command execution", test_cli08)
run_case("CLI-09", "CLI run_command uname/hostname/pwd ground-truth verification", test_cli09)
run_case("CLI-10", "CLI Chinese input, Chinese filename & space-containing path", test_cli10)
run_case("CLI-11", "CLI exit codes, error handling & clean process release", test_cli11)
run_case("CLI-12", "CLI Linux file permissions & unwritable directory EACCES", test_cli12)
run_case("CLI-13", "CLI session persistence & cross-process resume", test_cli13)


# =========================================================================
# Section III: ACP v2 Real Cancellation Tests (A)
# =========================================================================
def verify_followup_turn(client: AcpClient, sid: str, on_permission=None):
    tok = secrets.token_hex(4)
    mid = client.prompt(sid, f"ACP_FOLLOWUP:{tok}")
    client.wait_state(sid, "running", message_id=mid, on_permission=on_permission)
    idle_frame, frames = client.wait_state(sid, "idle", message_id=mid, on_permission=on_permission)
    check(idle_frame["params"]["update"].get("stopReason") == "end_turn", idle_frame)
    text = "".join(
        f["params"]["update"]["content"].get("text", "")
        for f in frames
        if f.get("method") == "session/update"
        and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
    )
    check(f"FOLLOWUP_OK:{tok}" in text, f"follow-up reply missing token {tok}: {text!r}")
    return tok


def test_acp_cancel_01():
    h, w = make_isolated_dirs("cancel01")
    c = AcpClient(h, w)
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        req_before = len(MOCK_STATE.snapshot_requests())
        mid = c.prompt(sid, "ACP_CANCEL_STREAM")
        c.wait_state(sid, "running", message_id=mid)
        c.wait_frame_for_turn(
            mid,
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
            and "CANCEL_STREAM_STARTED" in str(f["params"]["update"].get("content", {}).get("text", "")),
        )
        c.send_cancel(sid)
        idle, _ = c.wait_state(sid, "idle", message_id=mid, timeout=8)
        check(idle["params"]["update"].get("stopReason") == "cancelled", idle)
        req_after_cancel = len(MOCK_STATE.snapshot_requests())
        time.sleep(0.5)
        check(len(MOCK_STATE.snapshot_requests()) == req_after_cancel, "cancelled turn triggered extra model requests!")
        check(req_after_cancel == req_before + 1, f"unexpected request delta: {req_after_cancel - req_before}")
        ftok = verify_followup_turn(c, sid)
        check(c.close_clean() == 0, "ACP close_clean failed")
        return f"mid={mid} cancelled mid-stream; no continuation; follow-up tok={ftok} end_turn"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_acp_cancel_02():
    h, w = make_isolated_dirs("cancel02")
    c = AcpClient(h, w)
    pidfile = w / "tool_cancel.pids"
    notwrite = w / "must_not_exist_after_cancel.txt"
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"ACP_CANCEL_TOOL:{pidfile.name}:{notwrite.name}")
        c.wait_state(sid, "running", message_id=mid)
        perm_seen = []

        def on_perm(frame):
            perm_seen.append(frame)
            return "allow_once"

        c.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "TOOL_CANCEL_READY" in json.dumps(f),
            on_permission=on_perm,
        )
        check(len(perm_seen) == 1, f"expected 1 permission request for tool 1, got {len(perm_seen)}")
        pids = wait_file_has_keys(pidfile, ["SHELL"], timeout=5)
        check(pid_alive(pids["SHELL"]), f"tool 1 shell PID {pids['SHELL']} not alive before cancel")

        c.send_cancel(sid)
        idle, _ = c.wait_state(sid, "idle", message_id=mid, timeout=8)
        check(idle["params"]["update"].get("stopReason") == "cancelled", idle)
        survivors = wait_pids_dead(list(pids.values()), timeout=5)
        check(not survivors, f"tool 1 PIDs survived cancel: {survivors}")
        time.sleep(1.0)
        check(not notwrite.exists(), f"subsequent tool 2 file {notwrite} was written after cancel!")
        check(len(c.permission_requests) == 1, f"tool 2 unexpectedly prompted for permission: {len(c.permission_requests)}")

        ftok = verify_followup_turn(c, sid)
        check(c.close_clean() == 0, "ACP close_clean failed")
        return f"tool1 pid={pids['SHELL']} killed; tool2 skipped (no write); follow-up tok={ftok} end_turn"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_acp_cancel_03():
    h, w = make_isolated_dirs("cancel03")
    c = AcpClient(h, w)
    target = w / "cancel_while_waiting_perm.txt"
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"ACP_CANCEL_PERM:{target.name}")
        c.wait_state(sid, "running", message_id=mid)
        perm_frame, _ = c.read_until(lambda f: f.get("method") == "session/request_permission")
        check(perm_frame.get("id") is not None, f"missing permission request id: {perm_frame}")
        c.send_cancel(sid)
        idle, _ = c.wait_state(sid, "idle", message_id=mid, timeout=8)
        check(idle["params"]["update"].get("stopReason") == "cancelled", idle)
        time.sleep(0.6)
        check(not target.exists(), f"file {target} was written despite cancel while awaiting approval!")
        ftok = verify_followup_turn(c, sid)
        check(c.close_clean() == 0, "ACP close_clean failed")
        return f"perm request {perm_frame['id']} cancelled cleanly; target absent; follow-up tok={ftok} end_turn"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_acp_cancel_04():
    h, w = make_isolated_dirs("cancel04")
    c = AcpClient(h, w)
    pidfile = w / "long_cmd.pids"
    tickfile = w / "long_cmd_ticks.log"
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"ACP_CANCEL_LONG_CMD:{pidfile.name}:{tickfile.name}")
        c.wait_state(sid, "running", message_id=mid)
        c.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "LONG_CMD_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        pids = wait_file_has_keys(pidfile, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
        check(all(pid_alive(p) for p in pids.values()), f"expected all 3 PIDs alive before cancel: {pids}")
        t_wait = time.monotonic() + 3
        while time.monotonic() < t_wait and not tickfile.exists():
            time.sleep(0.05)
        check(tickfile.exists(), "tickfile was never created while long command ran")

        c.send_cancel(sid)
        idle, _ = c.wait_state(sid, "idle", message_id=mid, timeout=8)
        check(idle["params"]["update"].get("stopReason") == "cancelled", idle)

        survivors = wait_pids_dead(list(pids.values()), timeout=5)
        check(not survivors, f"process tree survivors after cancel: {survivors} (all={pids})")

        size_after = tickfile.stat().st_size
        time.sleep(1.0)
        size_later = tickfile.stat().st_size
        check(size_later == size_after, f"tickfile kept growing after cancel: {size_after} -> {size_later}")

        ftok = verify_followup_turn(c, sid)
        check(c.close_clean() == 0, "ACP close_clean failed")
        return f"SHELL/CHILD/GRANDCHILD {pids} all exited; tickfile frozen at {size_after}B; follow-up tok={ftok} end_turn"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


run_case("ACP-CANCEL-01", "ACP v2 session/cancel during model streaming generation", test_acp_cancel_01)
run_case("ACP-CANCEL-02", "ACP v2 session/cancel during tool execution (no follow-up write)", test_acp_cancel_02)
run_case("ACP-CANCEL-03", "ACP v2 session/cancel while waiting for permission approval", test_acp_cancel_03)
run_case("ACP-CANCEL-04", "ACP v2 session/cancel during long shell command (process tree exit)", test_acp_cancel_04)


# =========================================================================
# Section IV: Disconnect, Crash & Recovery (A, B, C, D1+E, D2+E/K)
# =========================================================================
def test_rec_a():
    h, w = make_isolated_dirs("rec_a")
    tok = secrets.token_hex(5)
    c1 = AcpClient(h, w)
    c2 = None
    try:
        c1.initialize()
        sid = c1.new_session()["sessionId"]
        c1.set_config(sid, "model", "linux-mock::linux-m2")
        c1.set_config(sid, "reasoning_effort", "high")
        mid = c1.prompt(sid, f"REC_A_TURN1:{tok}")
        c1.wait_state(sid, "running", message_id=mid)
        idle, _ = c1.wait_state(sid, "idle", message_id=mid, on_permission=lambda _f: "allow_once")
        check(idle["params"]["update"].get("stopReason") == "end_turn", idle)
        check(len(c1.permission_requests) == 2, f"expected 2 permissions, got {len(c1.permission_requests)}")
        check((w / "rec_a.txt").read_text(encoding="utf-8") == f"REC_A_{tok}\n", "rec_a.txt mismatch")
        check(len((w / "rec_a_cmd.count").read_text(encoding="utf-8").splitlines()) == 1, "rec_a_cmd count mismatch")
        check(c1.close_clean() == 0, "c1 close_clean failed")
        lock_file = h / "sessions" / sid / "writer.lock"
        check(not lock_file.exists(), f"writer.lock remained after clean exit: {lock_file}")

        req_before = len(MOCK_STATE.snapshot_requests())
        c2 = AcpClient(h, w)
        c2.initialize()
        res, replay_frames = c2.resume_session(sid)
        check(get_config_value(res.get("configOptions"), "model") == "linux-mock::linux-m2", res)
        check(get_config_value(res.get("configOptions"), "reasoning_effort") == "high", res)
        replayed_tools = [
            f["params"]["update"]
            for f in replay_frames
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call"
        ]
        check(len(replayed_tools) == 2 and all(t.get("status") == "completed" for t in replayed_tools), replayed_tools)
        check(len(MOCK_STATE.snapshot_requests()) == req_before, "resume unexpectedly triggered model request")
        check(len((w / "rec_a_cmd.count").read_text(encoding="utf-8").splitlines()) == 1, "completed command re-executed!")

        mid2 = c2.prompt(sid, "REC_A_RESUME_CHECK")
        c2.wait_state(sid, "running", message_id=mid2)
        idle2, frames2 = c2.wait_state(sid, "idle", message_id=mid2)
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        reply = "".join(
            f["params"]["update"]["content"].get("text", "")
            for f in frames2
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
        )
        check(f"REC_A_RESUMED:{tok}" in reply, reply)
        last_req = MOCK_STATE.snapshot_requests()[-1]
        check(last_req["model"] == "linux-m2" and last_req["reasoning_effort"] == "high", last_req)
        check(c2.close_clean() == 0, "c2 close_clean failed")
        return "clean exit + resume ok; 2 completed tools replayed; cmd count=1; model=linux-m2; effort=high"
    finally:
        for cli in (c1, c2):
            if cli and cli.proc.poll() is None:
                kill_pid_force(cli.proc.pid)


def test_rec_b():
    h, w = make_isolated_dirs("rec_b")
    tok = secrets.token_hex(5)
    c1 = AcpClient(h, w)
    c2 = None
    try:
        c1.initialize()
        sid = c1.new_session()["sessionId"]
        c1.set_config(sid, "model", "linux-mock::linux-m2")
        c1.set_config(sid, "reasoning_effort", "high")
        m1 = c1.prompt(sid, f"REC_B_TURN1:{tok}")
        c1.wait_state(sid, "running", message_id=m1)
        idle1, _ = c1.wait_state(sid, "idle", message_id=m1)
        check(idle1["params"]["update"].get("stopReason") == "end_turn", idle1)

        m2 = c1.prompt(sid, "REC_B_STREAM_DISCONNECT")
        c1.wait_state(sid, "running", message_id=m2)
        c1.wait_frame_for_turn(
            m2,
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
            and "REC_B_STREAMING_START" in str(f["params"]["update"].get("content", {}).get("text", "")),
        )
        c1.disconnect_abrupt(timeout=10)
        check(not pid_alive(c1.proc.pid), "c1 process still alive after abrupt disconnect")

        c2 = AcpClient(h, w)
        c2.initialize()
        res, replay_frames = c2.resume_session(sid)
        check(get_config_value(res.get("configOptions"), "model") == "linux-mock::linux-m2", res)
        check(get_config_value(res.get("configOptions"), "reasoning_effort") == "high", res)
        replayed_users = [
            f["params"]["update"]
            for f in replay_frames
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "user_message"
        ]
        check(any(f"REC_B_TURN1:{tok}" in json.dumps(u) for u in replayed_users), replayed_users)

        m3 = c2.prompt(sid, "REC_B_RESUME_CHECK")
        c2.wait_state(sid, "running", message_id=m3)
        idle3, frames3 = c2.wait_state(sid, "idle", message_id=m3)
        check(idle3["params"]["update"].get("stopReason") == "end_turn", idle3)
        reply = "".join(
            f["params"]["update"]["content"].get("text", "")
            for f in frames3
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
        )
        check(f"REC_B_RESUMED:{tok}" in reply, reply)
        check(c2.close_clean() == 0, "c2 close_clean failed")
        return "abrupt disconnect mid-stream exited cleanly; history/model/effort preserved; follow-up succeeded"
    finally:
        for cli in (c1, c2):
            if cli and cli.proc.poll() is None:
                kill_pid_force(cli.proc.pid)


def test_rec_c():
    h, w = make_isolated_dirs("rec_c")
    pidfile = w / "rec_c.pids"
    countfile = w / "rec_c_exec.count"
    c1 = AcpClient(h, w)
    c2 = None
    try:
        c1.initialize()
        sid = c1.new_session()["sessionId"]
        c1.set_config(sid, "model", "linux-mock::linux-m2")
        c1.set_config(sid, "reasoning_effort", "high")
        m1 = c1.prompt(sid, f"REC_C_TOOL_DISCONNECT:{pidfile.name}:{countfile.name}")
        c1.wait_state(sid, "running", message_id=m1)
        c1.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "REC_C_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        pids = wait_file_has_keys(pidfile, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
        check(all(pid_alive(p) for p in pids.values()), f"expected all PIDs alive before disconnect: {pids}")

        c1.disconnect_abrupt(timeout=10)
        check(not pid_alive(c1.proc.pid), "c1 still alive after disconnect")
        survivors = wait_pids_dead(list(pids.values()), timeout=5)
        check(not survivors, f"orphan processes survived mid-tool client disconnect: {survivors} (all={pids})")

        c2 = AcpClient(h, w)
        c2.initialize()
        res, replay_frames = c2.resume_session(sid)
        check(get_config_value(res.get("configOptions"), "model") == "linux-mock::linux-m2", res)
        check(get_config_value(res.get("configOptions"), "reasoning_effort") == "high", res)
        replayed_tools = [
            f["params"]["update"]
            for f in replay_frames
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call"
        ]
        check(len(replayed_tools) == 1, f"expected 1 replayed tool call, got {replayed_tools}")
        check(replayed_tools[0].get("status") == "failed", f"incomplete tool should replay as failed: {replayed_tools[0]}")
        check(len(countfile.read_text(encoding="utf-8").splitlines()) == 1, "incomplete command was auto-retried!")

        m2 = c2.prompt(sid, "REC_C_RESUME_CHECK")
        c2.wait_state(sid, "running", message_id=m2)
        idle2, _ = c2.wait_state(sid, "idle", message_id=m2)
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        check(len(countfile.read_text(encoding="utf-8").splitlines()) == 1, "command count increased after resume")
        check(c2.close_clean() == 0, "c2 close_clean failed")
        return f"mid-tool disconnect killed tree {pids}; replayed tool status=failed; exec_count=1; resumed ok"
    finally:
        for cli in (c1, c2):
            if cli and cli.proc.poll() is None:
                kill_pid_force(cli.proc.pid)


def test_rec_d1():
    h, w = make_isolated_dirs("rec_d1")
    tok = secrets.token_hex(5)
    human_tok = secrets.token_hex(5)
    MOCK_STATE.reset_event("rec_d1_step2_entered")
    c1 = AcpClient(h, w)
    c2 = None
    try:
        c1.initialize()
        sid = c1.new_session()["sessionId"]
        c1.set_config(sid, "model", "linux-mock::linux-m2")
        c1.set_config(sid, "reasoning_effort", "high")
        m1 = c1.prompt(sid, f"REC_D1_CRASH_STEP2:{tok}")
        c1.wait_state(sid, "running", message_id=m1)

        perm_count = [0]

        def on_perm(_f):
            perm_count[0] += 1
            return "allow_once"

        completed_ids = set()

        def both_tools_done(f):
            if f.get("method") == "session/update":
                u = f["params"]["update"]
                if u.get("sessionUpdate") == "tool_call_update" and u.get("status") == "completed":
                    completed_ids.add(u.get("toolCallId"))
            return len(completed_ids) >= 2

        c1.read_until(both_tools_done, timeout=12, on_permission=on_perm)
        check(perm_count[0] == 2, f"expected 2 permissions in step 1, got {perm_count[0]}")
        check(MOCK_STATE.wait_event("rec_d1_step2_entered", timeout=10), "mock server never received step-2 inference request")
        target = w / "crash_target.txt"
        countfile = w / "crash_cmd.count"
        check(target.read_text(encoding="utf-8") == f"V1_AGENT_{tok}\n", "target file mismatch before crash")
        check(len(countfile.read_text(encoding="utf-8").splitlines()) == 1, "cmd count mismatch before crash")

        c1.crash_sigkill()
        check(not pid_alive(c1.proc.pid), "c1 still alive after SIGKILL")
        lock_file = h / "sessions" / sid / "writer.lock"
        stale_lock_present = lock_file.exists()

        human_content = f"V1_AGENT_{tok}\nHUMAN_EDIT_DURING_OUTAGE_{human_tok}\n"
        target.write_text(human_content, encoding="utf-8")

        req_before_resume = len(MOCK_STATE.snapshot_requests())
        c2 = AcpClient(h, w)
        c2.initialize()
        res, replay_frames = c2.resume_session(sid)
        check(get_config_value(res.get("configOptions"), "model") == "linux-mock::linux-m2", res)
        check(get_config_value(res.get("configOptions"), "reasoning_effort") == "high", res)
        check(len(MOCK_STATE.snapshot_requests()) == req_before_resume, "resume auto-triggered model request!")
        replayed_tools = [
            f["params"]["update"]
            for f in replay_frames
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call"
        ]
        check(len(replayed_tools) == 2 and all(t.get("status") == "completed" for t in replayed_tools), replayed_tools)
        check(target.read_text(encoding="utf-8") == human_content, "human edit was overwritten on resume!")
        check(len(countfile.read_text(encoding="utf-8").splitlines()) == 1, "completed command re-ran on resume!")

        m2 = c2.prompt(sid, "REC_D1_RESUME_READ")
        c2.wait_state(sid, "running", message_id=m2)
        idle2, frames2 = c2.wait_state(sid, "idle", message_id=m2)
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        reply = "".join(
            f["params"]["update"]["content"].get("text", "")
            for f in frames2
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
        )
        check(f"HUMAN_EDIT_DURING_OUTAGE_{human_tok}" in reply, f"resumed agent did not read human edit: {reply!r}")
        last_req = MOCK_STATE.snapshot_requests()[-1]
        check(last_req["model"] == "linux-m2" and last_req["reasoning_effort"] == "high", last_req)
        check(c2.close_clean() == 0, "c2 close_clean failed")
        check(not lock_file.exists(), "writer.lock not removed after c2 clean exit")
        return (
            f"SIGKILL in round2 (stale_lock={stale_lock_present} reclaimed); 2 completed tools intact; "
            f"cmd_count=1; human edit preserved & read back; model=linux-m2; effort=high"
        )
    finally:
        for cli in (c1, c2):
            if cli and cli.proc.poll() is None:
                kill_pid_force(cli.proc.pid)


def test_rec_d2():
    """Recovery D2+E (K): SIGKILL mid-tool -> assert product self-reap BEFORE any harness cleanup, then resume."""
    h, w = make_isolated_dirs("rec_d2")
    pidfile = w / "rec_d2.pids"
    countfile = w / "rec_d2_exec.count"
    tickfile = w / "rec_d2_ticks.log"
    c1 = AcpClient(h, w)
    c2 = None
    pids = {}
    try:
        c1.initialize()
        sid = c1.new_session()["sessionId"]
        c1.set_config(sid, "model", "linux-mock::linux-m2")
        c1.set_config(sid, "reasoning_effort", "high")
        m1 = c1.prompt(sid, f"REC_D2_CRASH_MID_TOOL:{pidfile.name}:{countfile.name}:{tickfile.name}")
        c1.wait_state(sid, "running", message_id=m1)
        c1.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "REC_D2_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        pids = wait_file_has_keys(pidfile, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
        check(all(pid_alive(p) for p in pids.values()), f"expected all 3 PIDs alive before SIGKILL: {pids}")
        check(len(countfile.read_text(encoding="utf-8").splitlines()) == 1, "expected exec_count=1")
        t_tick = time.monotonic() + 3
        while time.monotonic() < t_tick and (not tickfile.exists() or tickfile.stat().st_size == 0):
            time.sleep(0.05)
        check(tickfile.exists() and tickfile.stat().st_size > 0, "tickfile never grew before SIGKILL")

        # Send SIGKILL ONLY to CLI main process — DO NOT touch any child PID!
        t_kill = time.monotonic()
        c1.crash_sigkill()
        check(not pid_alive(c1.proc.pid), "CLI process survived SIGKILL")

        # Assert product-owned process-tree cleanup BEFORE any fallback cleanup!
        survivors_before_cleanup = wait_pids_dead(list(pids.values()), timeout=3.0)
        reap_ms = int((time.monotonic() - t_kill) * 1000)
        size_after = tickfile.stat().st_size
        time.sleep(0.8)
        size_later = tickfile.stat().st_size
        EXTRA_TELEMETRY["processLifecycle"]["rec_d2"] = {
            "pids": pids,
            "survivorsBeforeHarnessCleanup": survivors_before_cleanup,
            "reapMs": reap_ms,
            "tickBytesAfterKill": size_after,
            "tickBytesAfterWait": size_later,
        }
        check(
            not survivors_before_cleanup,
            f"product failed to reap child tree after SIGKILL (before harness cleanup): survivors={survivors_before_cleanup}, all={pids}",
        )
        check(size_later == size_after, f"tickfile kept growing after SIGKILL: {size_after} -> {size_later}")

        c2 = AcpClient(h, w)
        c2.initialize()
        res, replay_frames = c2.resume_session(sid)
        check(get_config_value(res.get("configOptions"), "model") == "linux-mock::linux-m2", res)
        check(get_config_value(res.get("configOptions"), "reasoning_effort") == "high", res)
        replayed_tools = [
            f["params"]["update"]
            for f in replay_frames
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call"
        ]
        check(len(replayed_tools) == 1, f"expected 1 replayed tool, got {replayed_tools}")
        t = replayed_tools[0]
        check(t.get("status") == "failed", f"crashed incomplete tool MUST replay as failed: {t}")
        check("interrupted" in str(t.get("rawOutput", "")).lower(), f"missing interrupted explanation: {t}")
        check(len(countfile.read_text(encoding="utf-8").splitlines()) == 1, "crashed tool auto-retried on resume!")

        m2 = c2.prompt(sid, "REC_D2_RESUME_CHECK")
        c2.wait_state(sid, "running", message_id=m2)
        idle2, frames2 = c2.wait_state(sid, "idle", message_id=m2)
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        reply = "".join(
            f["params"]["update"]["content"].get("text", "")
            for f in frames2
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "agent_message_chunk"
        )
        check("REC_D2_RECOVERED_OK" in reply, f"model did not receive recovered interrupted tool result: {reply!r}")
        check(c2.close_clean() == 0, "c2 close_clean failed")
        return (
            f"SIGKILL mid-tool: product self-reaped SHELL/CHILD/GRANDCHILD {pids} in {reap_ms}ms "
            f"(survivors_before_cleanup=0; ticks frozen at {size_after}B); resumed status=failed ('interrupted'); exec_count=1"
        )
    finally:
        for p in pids.values():
            if pid_alive(p):
                kill_pid_force(p)
        for cli in (c1, c2):
            if cli and cli.proc.poll() is None:
                kill_pid_force(cli.proc.pid)


run_case("REC-A", "Recovery A: normal completion -> stdin EOF -> restart & resume", test_rec_a)
run_case("REC-B", "Recovery B: abrupt client disconnect mid-model streaming -> resume", test_rec_b)
run_case("REC-C", "Recovery C: abrupt client disconnect mid-tool -> orphan cleanup & resume", test_rec_c)
run_case("REC-D1", "Recovery D1+E: SIGKILL in round 2 after edit + human edit -> stale lock reclaim & resume", test_rec_d1)
run_case("REC-D2", "Recovery D2+E: SIGKILL mid-tool -> product self-reap, interrupted state & resume", test_rec_d2)


# =========================================================================
# Section IV-B: P1-2 Dedicated Process Lifecycle Verification (B, D, E-I, J, BG)
# =========================================================================
def test_proc_exit():
    """Scenario B: Normal CLI exit after running shell + child leaves zero lingering processes."""
    h, w = make_isolated_dirs("proc_exit")
    pidfile = w / "normal_cmd.pids"
    rc, out, err = run_cli(
        ["run", f"PROC_NORMAL_CMD:{pidfile.name}", "--home", str(h), "--cwd", str(w), "--permission-mode", "bypassPermissions", "--json"],
        cwd=w,
        home_dir=h,
    )
    check(rc == 0, f"normal CLI run failed rc={rc}; err={err}; out={out}")
    pids = parse_pid_file(pidfile)
    check("SHELL" in pids and "CHILD" in pids, f"missing SHELL/CHILD PIDs: {pids}")
    for p in pids.values():
        register_pid(p)
    survivors = wait_pids_dead(list(pids.values()), timeout=2.0)
    check(not survivors, f"child processes survived normal CLI exit: {survivors}")
    return f"normal CLI exit rc=0; SHELL/CHILD {pids} exited cleanly (0 survivors)"


def test_proc_sigterm():
    """Scenario D: SIGTERM sent to both `yanhuo acp` and `yanhuo run` cleanly kills 3-layer tree & stops writes."""
    # Part 1: ACP server receives SIGTERM mid-3-layer command
    h1, w1 = make_isolated_dirs("proc_sigterm_acp")
    pidfile1 = w1 / "term_acp.pids"
    tickfile1 = w1 / "term_acp.ticks"
    c = AcpClient(h1, w1)
    pids1 = {}
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"PROC_TICK_TREE:{pidfile1.name}:{tickfile1.name}:SIGTERM_ACP_READY")
        c.wait_state(sid, "running", message_id=mid)
        c.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "SIGTERM_ACP_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        pids1 = wait_file_has_keys(pidfile1, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
        check(all(pid_alive(p) for p in pids1.values()), f"ACP SIGTERM test PIDs not alive: {pids1}")
        t_wait = time.monotonic() + 3
        while time.monotonic() < t_wait and (not tickfile1.exists() or tickfile1.stat().st_size == 0):
            time.sleep(0.05)
        check(tickfile1.exists() and tickfile1.stat().st_size > 0, "ACP tickfile never grew")

        rc_acp = c.send_sigterm(timeout=8)
        survivors1 = wait_pids_dead(list(pids1.values()), timeout=3.0)
        sz1_a = tickfile1.stat().st_size
        time.sleep(0.8)
        sz1_b = tickfile1.stat().st_size
        check(not survivors1, f"ACP SIGTERM left survivors before harness cleanup: {survivors1} (all={pids1})")
        check(sz1_a == sz1_b, f"ACP tickfile kept growing after SIGTERM: {sz1_a} -> {sz1_b}")
    finally:
        for p in pids1.values():
            if pid_alive(p):
                kill_pid_force(p)
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)

    # Part 2: Standalone `yanhuo run` receives SIGTERM mid-3-layer command
    h2, w2 = make_isolated_dirs("proc_sigterm_cli")
    pidfile2 = w2 / "term_cli.pids"
    tickfile2 = w2 / "term_cli.ticks"
    proc = subprocess.Popen(
        [
            BIN_COPY,
            "run",
            f"PROC_TICK_TREE:{pidfile2.name}:{tickfile2.name}:SIGTERM_CLI_READY",
            "--home",
            str(h2),
            "--cwd",
            str(w2),
            "--permission-mode",
            "bypassPermissions",
            "--json",
        ],
        cwd=str(w2),
        env=base_env(h2),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        start_new_session=True,
    )
    register_pid(proc.pid)
    pids2 = {}
    try:
        pids2 = wait_file_has_keys(pidfile2, ["SHELL", "CHILD", "GRANDCHILD"], timeout=10)
        check(all(pid_alive(p) for p in pids2.values()), f"CLI SIGTERM test PIDs not alive: {pids2}")
        t_wait = time.monotonic() + 3
        while time.monotonic() < t_wait and (not tickfile2.exists() or tickfile2.stat().st_size == 0):
            time.sleep(0.05)
        check(tickfile2.exists() and tickfile2.stat().st_size > 0, "CLI tickfile never grew")

        os.kill(proc.pid, signal.SIGTERM)
        rc_cli = proc.wait(timeout=8)
        survivors2 = wait_pids_dead(list(pids2.values()), timeout=3.0)
        sz2_a = tickfile2.stat().st_size
        time.sleep(0.8)
        sz2_b = tickfile2.stat().st_size
        EXTRA_TELEMETRY["processLifecycle"]["sigterm"] = {
            "acpExitCode": rc_acp,
            "acpSurvivorsBeforeCleanup": survivors1,
            "cliExitCode": rc_cli,
            "cliSurvivorsBeforeCleanup": survivors2,
        }
        check(not survivors2, f"CLI SIGTERM left survivors before harness cleanup: {survivors2} (all={pids2})")
        check(sz2_a == sz2_b, f"CLI tickfile kept growing after SIGTERM: {sz2_a} -> {sz2_b}")
        return f"ACP SIGTERM (rc={rc_acp}, 0 survivors, ticks={sz1_a}B) & CLI SIGTERM (rc={rc_cli}, 0 survivors, ticks={sz2_a}B)"
    finally:
        for p in pids2.values():
            if pid_alive(p):
                kill_pid_force(p)
        if proc.poll() is None:
            kill_pid_force(proc.pid)


def test_proc_sigkill_acp():
    """Scenarios E+F+G+H+I (ACP): SIGKILL CLI mid-long-command -> assert 3-layer tree dies & writes stop BEFORE cleanup."""
    h, w = make_isolated_dirs("proc_sigkill_acp")
    pidfile = w / "sk_acp.pids"
    tickfile = w / "sk_acp.ticks"
    c = AcpClient(h, w)
    pids = {}
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"PROC_TICK_TREE:{pidfile.name}:{tickfile.name}:SIGKILL_ACP_READY")
        c.wait_state(sid, "running", message_id=mid)
        c.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "SIGKILL_ACP_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        pids = wait_file_has_keys(pidfile, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
        check(all(pid_alive(p) for p in pids.values()), f"expected all 3 PIDs alive before SIGKILL: {pids}")
        t_wait = time.monotonic() + 3
        while time.monotonic() < t_wait and (not tickfile.exists() or tickfile.stat().st_size < 15):
            time.sleep(0.05)
        size_before_kill = tickfile.stat().st_size
        check(size_before_kill >= 15, f"tickfile was not actively growing: {size_before_kill}B")

        t_kill = time.monotonic()
        c.crash_sigkill()
        check(not pid_alive(c.proc.pid), "ACP main PID survived SIGKILL")

        # Wait ONLY for product self-supervision (zero harness kills here!)
        survivors_before_cleanup = wait_pids_dead(list(pids.values()), timeout=3.0)
        reap_ms = int((time.monotonic() - t_kill) * 1000)
        size_after = tickfile.stat().st_size
        time.sleep(1.0)
        size_later = tickfile.stat().st_size
        EXTRA_TELEMETRY["processLifecycle"]["sigkill_acp"] = {
            "cliPid": c.proc.pid,
            "pids": pids,
            "survivorsBeforeHarnessCleanup": survivors_before_cleanup,
            "reapMs": reap_ms,
            "tickBytesBeforeKill": size_before_kill,
            "tickBytesAfterKill": size_after,
            "tickBytesAfter1sWait": size_later,
        }
        check(
            not survivors_before_cleanup,
            f"3-layer descendants survived ACP SIGKILL before harness cleanup: survivors={survivors_before_cleanup}, all={pids}",
        )
        check(size_later == size_after, f"temp file writes continued after ACP SIGKILL: {size_after}B -> {size_later}B")
        return f"ACP SIGKILL: SHELL/CHILD/GRANDCHILD {pids} self-exited in {reap_ms}ms (0 survivors before cleanup); writes stopped at {size_after}B"
    finally:
        for p in pids.values():
            if pid_alive(p):
                kill_pid_force(p)
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_proc_sigkill_cli():
    """Scenarios E+F+G+H+I (CLI run): SIGKILL standalone `yanhuo run` -> assert 3-layer tree dies & writes stop BEFORE cleanup."""
    h, w = make_isolated_dirs("proc_sigkill_cli")
    pidfile = w / "sk_cli.pids"
    tickfile = w / "sk_cli.ticks"
    proc = subprocess.Popen(
        [
            BIN_COPY,
            "run",
            f"PROC_TICK_TREE:{pidfile.name}:{tickfile.name}:SIGKILL_CLI_READY",
            "--home",
            str(h),
            "--cwd",
            str(w),
            "--permission-mode",
            "bypassPermissions",
            "--json",
        ],
        cwd=str(w),
        env=base_env(h),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        start_new_session=True,
    )
    register_pid(proc.pid)
    pids = {}
    try:
        pids = wait_file_has_keys(pidfile, ["SHELL", "CHILD", "GRANDCHILD"], timeout=10)
        check(all(pid_alive(p) for p in pids.values()), f"expected all 3 PIDs alive before SIGKILL: {pids}")
        t_wait = time.monotonic() + 3
        while time.monotonic() < t_wait and (not tickfile.exists() or tickfile.stat().st_size < 15):
            time.sleep(0.05)
        size_before_kill = tickfile.stat().st_size
        check(size_before_kill >= 15, f"tickfile was not actively growing: {size_before_kill}B")

        t_kill = time.monotonic()
        os.kill(proc.pid, signal.SIGKILL)
        proc.wait(timeout=5)
        check(not pid_alive(proc.pid), "CLI main PID survived SIGKILL")

        survivors_before_cleanup = wait_pids_dead(list(pids.values()), timeout=3.0)
        reap_ms = int((time.monotonic() - t_kill) * 1000)
        size_after = tickfile.stat().st_size
        time.sleep(1.0)
        size_later = tickfile.stat().st_size
        EXTRA_TELEMETRY["processLifecycle"]["sigkill_cli"] = {
            "cliPid": proc.pid,
            "pids": pids,
            "survivorsBeforeHarnessCleanup": survivors_before_cleanup,
            "reapMs": reap_ms,
            "tickBytesBeforeKill": size_before_kill,
            "tickBytesAfterKill": size_after,
            "tickBytesAfter1sWait": size_later,
        }
        check(
            not survivors_before_cleanup,
            f"3-layer descendants survived CLI run SIGKILL before harness cleanup: survivors={survivors_before_cleanup}, all={pids}",
        )
        check(size_later == size_after, f"temp file writes continued after CLI run SIGKILL: {size_after}B -> {size_later}B")
        return f"CLI run SIGKILL: SHELL/CHILD/GRANDCHILD {pids} self-exited in {reap_ms}ms (0 survivors before cleanup); writes stopped at {size_after}B"
    finally:
        for p in pids.values():
            if pid_alive(p):
                kill_pid_force(p)
        if proc.poll() is None:
            kill_pid_force(proc.pid)


def test_proc_isolation():
    """Scenario J: Two simultaneous independent sessions -> killing Session 1 MUST NOT impact Session 2."""
    # Part 1: Two separate ACP processes running concurrently; SIGKILL Process 1 while Process 2 completes normally
    h1, w1 = make_isolated_dirs("proc_iso_s1")
    h2, w2 = make_isolated_dirs("proc_iso_s2")
    pid1_file = w1 / "s1.pids"
    tick1_file = w1 / "s1.ticks"
    pid2_file = w2 / "s2.pids"
    done2_file = w2 / "s2.done"
    c1 = AcpClient(h1, w1)
    c2 = AcpClient(h2, w2)
    pids1 = {}
    pids2 = {}
    try:
        c1.initialize()
        sid1 = c1.new_session()["sessionId"]
        c2.initialize()
        sid2 = c2.new_session()["sessionId"]

        m1 = c1.prompt(sid1, f"PROC_TICK_TREE:{pid1_file.name}:{tick1_file.name}:ISO_S1_READY")
        m2 = c2.prompt(sid2, f"PROC_SURVIVOR_CMD:{pid2_file.name}:{done2_file.name}")
        c1.wait_state(sid1, "running", message_id=m1)
        c2.wait_state(sid2, "running", message_id=m2)

        c1.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "ISO_S1_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        c2.read_until(
            lambda f: f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_content_chunk"
            and "SURVIVOR_READY" in json.dumps(f),
            on_permission=lambda _f: "allow_once",
        )
        pids1 = wait_file_has_keys(pid1_file, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
        pids2 = wait_file_has_keys(pid2_file, ["SHELL"], timeout=6)
        check(all(pid_alive(p) for p in pids1.values()), f"Session 1 PIDs not alive: {pids1}")
        check(pid_alive(pids2["SHELL"]), f"Session 2 PID not alive: {pids2}")

        # SIGKILL Session 1 ONLY!
        c1.crash_sigkill()
        survivors1 = wait_pids_dead(list(pids1.values()), timeout=3.0)
        check(not survivors1, f"Session 1 descendants survived SIGKILL: {survivors1}")

        # Verify Session 2 stays alive and finishes with end_turn & writes s2.done!
        check(c2.proc.poll() is None, "Session 2 CLI process unexpectedly exited when Session 1 was killed!")
        idle2, _ = c2.wait_state(sid2, "idle", message_id=m2, timeout=12)
        check(idle2["params"]["update"].get("stopReason") == "end_turn", f"Session 2 did not complete cleanly: {idle2}")
        check(done2_file.is_file() and done2_file.read_text(encoding="utf-8").strip() == "SURVIVOR_OK", "Session 2 marker file missing!")
        check(c2.close_clean() == 0, "Session 2 close_clean failed")

        # Part 2: Two concurrent sessions inside ONE ACP process; cancel Session A while Session B finishes cleanly
        hs, ws = make_isolated_dirs("proc_iso_shared")
        pa_file = ws / "sa.pids"
        ta_file = ws / "sa.ticks"
        pb_file = ws / "sb.pids"
        db_file = ws / "sb.done"
        cs = AcpClient(hs, ws)
        pids_a = {}
        try:
            cs.initialize()
            sida = cs.new_session()["sessionId"]
            sidb = cs.new_session()["sessionId"]
            ma = cs.prompt(sida, f"PROC_TICK_TREE:{pa_file.name}:{ta_file.name}:SHARED_SA_READY")
            mb = cs.prompt(sidb, f"PROC_SURVIVOR_CMD:{pb_file.name}:{db_file.name}")

            seen_ready = set()

            def both_ready(f):
                if f.get("method") == "session/update":
                    u = f["params"]["update"]
                    if u.get("sessionUpdate") == "tool_call_content_chunk":
                        blob = json.dumps(u)
                        if "SHARED_SA_READY" in blob:
                            seen_ready.add("A")
                        if "SURVIVOR_READY" in blob:
                            seen_ready.add("B")
                return seen_ready == {"A", "B"}

            cs.read_until(both_ready, timeout=12, on_permission=lambda _f: "allow_once")
            pids_a = wait_file_has_keys(pa_file, ["SHELL", "CHILD", "GRANDCHILD"], timeout=6)
            pids_b = wait_file_has_keys(pb_file, ["SHELL"], timeout=6)
            check(all(pid_alive(p) for p in pids_a.values()), f"Shared Session A PIDs not alive: {pids_a}")
            check(pid_alive(pids_b["SHELL"]), f"Shared Session B PID not alive: {pids_b}")

            cs.send_cancel(sida)
            idle_a, _ = cs.wait_state(sida, "idle", message_id=ma, timeout=8)
            check(idle_a["params"]["update"].get("stopReason") == "cancelled", idle_a)
            surv_a = wait_pids_dead(list(pids_a.values()), timeout=3.0)
            check(not surv_a, f"Shared Session A PIDs survived cancel: {surv_a}")

            idle_b, _ = cs.wait_state(sidb, "idle", message_id=mb, timeout=12)
            check(idle_b["params"]["update"].get("stopReason") == "end_turn", idle_b)
            check(db_file.is_file() and db_file.read_text(encoding="utf-8").strip() == "SURVIVOR_OK", "Shared Session B marker missing!")
            check(cs.close_clean() == 0, "Shared ACP process close_clean failed")
        finally:
            for p in pids_a.values():
                if pid_alive(p):
                    kill_pid_force(p)
            if cs.proc.poll() is None:
                kill_pid_force(cs.proc.pid)

        EXTRA_TELEMETRY["processLifecycle"]["session_isolation"] = {
            "twoProcessSigkillSession1Reaped": True,
            "twoProcessSession2Completed": True,
            "singleProcessCancelSessionAReaped": True,
            "singleProcessSessionBCompleted": True,
        }
        return "2-process SIGKILL (S1 dead, S2 completed) & 1-process 2-session cancel (SA dead, SB completed) both isolated"
    finally:
        for p in list(pids1.values()) + list(pids2.values()):
            if pid_alive(p):
                kill_pid_force(p)
        for cli in (c1, c2):
            if cli and cli.proc.poll() is None:
                kill_pid_force(cli.proc.pid)


def test_proc_bg_distinction():
    """Verify user-created background:true tasks stay distinct from ordinary turn commands & stop via background_tasks."""
    h, w = make_isolated_dirs("proc_bg")
    pidfile = w / "bg_task.pids"
    c = AcpClient(h, w)
    bg_pid = None
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        m1 = c.prompt(sid, f"PROC_BG_FLOW:{pidfile.name}")
        c.wait_state(sid, "running", message_id=m1)
        idle1, frames1 = c.wait_state(sid, "idle", message_id=m1, on_permission=lambda _f: "allow_once")
        check(idle1["params"]["update"].get("stopReason") == "end_turn", idle1)

        # Extract bg task id from tool_call_update rawOutput
        task_id = None
        for f in frames1:
            if f.get("method") == "session/update":
                u = f["params"]["update"]
                if u.get("sessionUpdate") == "tool_call_update" and u.get("name") == "run_command":
                    out = str(u.get("rawOutput", ""))
                    for token in out.split():
                        if token.startswith("bg-"):
                            task_id = token.strip().rstrip(".,;:")
                            break
        check(bool(task_id), f"failed to extract bg-* task id from frames: {frames1[-6:]}")
        pids = wait_file_has_keys(pidfile, ["BG_PID"], timeout=5)
        bg_pid = pids["BG_PID"]
        # Turn 1 finished, yet user-created background task MUST remain alive!
        check(pid_alive(bg_pid), f"background task pid={bg_pid} died unexpectedly when turn completed")

        # Explicitly stop via background_tasks tool
        m2 = c.prompt(sid, f"PROC_BG_STOP:{task_id}")
        c.wait_state(sid, "running", message_id=m2)
        idle2, _ = c.wait_state(sid, "idle", message_id=m2, on_permission=lambda _f: "allow_once")
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        survivors = wait_pids_dead([bg_pid], timeout=4.0)
        check(not survivors, f"background task pid={bg_pid} survived explicit background_tasks stop")
        check(c.close_clean() == 0, "ACP close_clean failed")
        return f"background task {task_id} (pid={bg_pid}) survived turn end and exited cleanly on background_tasks stop"
    finally:
        if bg_pid and pid_alive(bg_pid):
            kill_pid_force(bg_pid)
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


run_case("PROC-EXIT", "Process lifecycle B: CLI normal exit leaves zero child processes", test_proc_exit)
run_case("PROC-SIGTERM", "Process lifecycle D: CLI run & ACP SIGTERM cleanly terminate 3-layer tree", test_proc_sigterm)
run_case("PROC-SIGKILL-ACP", "Process lifecycle E-I (ACP): SIGKILL terminates 3-layer tree & stops writes before harness cleanup", test_proc_sigkill_acp)
run_case("PROC-SIGKILL-CLI", "Process lifecycle E-I (CLI run): SIGKILL terminates 3-layer tree & stops writes before harness cleanup", test_proc_sigkill_cli)
run_case("PROC-ISOLATION", "Process lifecycle J: terminating one session never impacts another concurrent session", test_proc_isolation)
run_case("PROC-BG-DISTINCTION", "Process lifecycle: persistent background_tasks separated from ordinary supervised commands", test_proc_bg_distinction)


# =========================================================================
# Section V: Real ACP Permission & Approval Verification (NO bypassPermissions!)
# =========================================================================
def test_perm_01():
    h, w = make_isolated_dirs("perm01")
    tok1 = secrets.token_hex(4)
    tok2 = secrets.token_hex(4)
    c = AcpClient(h, w)
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid1 = c.prompt(sid, f"PERM_ALLOW_ONCE:{tok1}")
        c.wait_state(sid, "running", message_id=mid1)
        idle1, frames1 = c.wait_state(sid, "idle", message_id=mid1, on_permission=lambda _f: "allow_once")
        check(idle1["params"]["update"].get("stopReason") == "end_turn", idle1)
        check(len(c.permission_requests) == 2, f"expected 2 real permission requests, got {len(c.permission_requests)}")
        for pf in c.permission_requests:
            opts = [o.get("optionId") for o in pf.get("params", {}).get("options", [])]
            check("allow_once" in opts and "reject_once" in opts, f"unexpected permission options: {pf}")
        check((w / "perm_allow.txt").read_text(encoding="utf-8") == f"ALLOW_{tok1}\n", "perm_allow.txt turn1 mismatch")
        cmd_updates = [
            f["params"]["update"]
            for f in frames1
            if f.get("method") == "session/update"
            and f["params"]["update"].get("sessionUpdate") == "tool_call_update"
            and f["params"]["update"].get("name") == "run_command"
        ]
        check(bool(cmd_updates) and f"PERM_ALLOW_CMD_{tok1}" in str(cmd_updates[0].get("rawOutput", "")), cmd_updates)

        mid2 = c.prompt(sid, f"PERM_ALLOW_ONCE:{tok2}")
        c.wait_state(sid, "running", message_id=mid2)
        idle2, _ = c.wait_state(sid, "idle", message_id=mid2, on_permission=lambda _f: "allow_once")
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        check(len(c.permission_requests) == 4, f"allow_once was not one-shot! perm count={len(c.permission_requests)}")
        check((w / "perm_allow.txt").read_text(encoding="utf-8") == f"ALLOW_{tok2}\n", "perm_allow.txt turn2 mismatch")
        check(c.close_clean() == 0, "close_clean failed")
        return "real session/request_permission fired 2x on turn1 and 2x again on turn2; write & cmd succeeded"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_perm_02():
    h, w = make_isolated_dirs("perm02")
    tok = secrets.token_hex(4)
    target = w / "perm_deny_target.txt"
    original = "ORIGINAL_UNCHANGED_CONTENT\n"
    target.write_text(original, encoding="utf-8")
    before_sha = sha256_file(target)
    c = AcpClient(h, w)
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"PERM_DENY:{tok}")
        c.wait_state(sid, "running", message_id=mid)
        idle, frames = c.wait_state(sid, "idle", message_id=mid, on_permission=lambda _f: "reject_once")
        check(idle["params"]["update"].get("stopReason") == "end_turn", idle)
        check(len(c.permission_requests) == 2, f"expected 2 permission requests, got {len(c.permission_requests)}")
        tool_updates = [
            f["params"]["update"]
            for f in frames
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call_update"
        ]
        check(len(tool_updates) == 2 and all(t.get("status") == "failed" for t in tool_updates), tool_updates)
        check(sha256_file(target) == before_sha and target.read_text(encoding="utf-8") == original, "denied file changed!")
        check(not (w / "perm_denied_cmd_ran.flag").exists(), "denied command executed!")
        check(c.close_clean() == 0, "close_clean failed")
        return "2x reject_once enforced: target file SHA-256 unchanged; denied command flag absent"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_perm_03():
    h, w = make_isolated_dirs("perm03")
    target = w / "perm_cancel_write.txt"
    c = AcpClient(h, w)
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        mid = c.prompt(sid, f"ACP_CANCEL_PERM:{target.name}")
        c.wait_state(sid, "running", message_id=mid)
        perm_frame, _ = c.read_until(lambda f: f.get("method") == "session/request_permission")
        stale_perm_id = perm_frame["id"]
        c.send_cancel(sid)
        idle, _ = c.wait_state(sid, "idle", message_id=mid, timeout=8)
        check(idle["params"]["update"].get("stopReason") == "cancelled", idle)
        check(not target.exists(), "file written despite cancel while awaiting approval!")
        c.respond_permission(stale_perm_id, "allow_once")
        time.sleep(0.5)
        check(not target.exists(), "stale allow_once after cancel caused file write!")
        ftok = verify_followup_turn(c, sid)
        check(c.close_clean() == 0, "close_clean failed")
        return f"cancelled pending perm id={stale_perm_id}; late stale allow_once ignored; target absent; follow-up tok={ftok}"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


PERM04_STATE = {}


def test_perm_04():
    h, w = make_isolated_dirs("perm04")
    c = AcpClient(h, w)
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]

        m1 = c.prompt(sid, "PERM_WRITE_FILE:session_grant_a.txt:V1")
        c.wait_state(sid, "running", message_id=m1)
        idle1, _ = c.wait_state(sid, "idle", message_id=m1, on_permission=lambda _f: "allow_always")
        check(idle1["params"]["update"].get("stopReason") == "end_turn", idle1)
        check(len(c.permission_requests) == 1, f"expected 1 perm, got {len(c.permission_requests)}")
        check((w / "session_grant_a.txt").read_text(encoding="utf-8") == "V1\n", "V1 mismatch")

        m2 = c.prompt(sid, "PERM_WRITE_FILE:session_grant_a.txt:V2")
        c.wait_state(sid, "running", message_id=m2)
        idle2, _ = c.wait_state(sid, "idle", message_id=m2)
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        check(len(c.permission_requests) == 1, f"session grant did not cover same file! perms={len(c.permission_requests)}")
        check((w / "session_grant_a.txt").read_text(encoding="utf-8") == "V2\n", "V2 mismatch")

        m3 = c.prompt(sid, "PERM_WRITE_FILE:session_grant_b.txt:B1")
        c.wait_state(sid, "running", message_id=m3)
        idle3, _ = c.wait_state(sid, "idle", message_id=m3, on_permission=lambda _f: "allow_once")
        check(idle3["params"]["update"].get("stopReason") == "end_turn", idle3)
        check(len(c.permission_requests) == 2, f"different file should require new permission! perms={len(c.permission_requests)}")
        check((w / "session_grant_b.txt").read_text(encoding="utf-8") == "B1\n", "B1 mismatch")

        m4 = c.prompt(sid, "PERM_RUN_CMD:echo SESSION_CMD_1")
        c.wait_state(sid, "running", message_id=m4)
        idle4, _ = c.wait_state(sid, "idle", message_id=m4, on_permission=lambda _f: "allow_always")
        check(idle4["params"]["update"].get("stopReason") == "end_turn", idle4)
        check(len(c.permission_requests) == 3, f"expected 3 perms, got {len(c.permission_requests)}")

        m5 = c.prompt(sid, "PERM_RUN_CMD:echo SESSION_CMD_1")
        c.wait_state(sid, "running", message_id=m5)
        idle5, _ = c.wait_state(sid, "idle", message_id=m5)
        check(idle5["params"]["update"].get("stopReason") == "end_turn", idle5)
        check(len(c.permission_requests) == 3, f"session grant did not cover exact command! perms={len(c.permission_requests)}")

        m6 = c.prompt(sid, "PERM_RUN_CMD:echo SESSION_CMD_2")
        c.wait_state(sid, "running", message_id=m6)
        idle6, frames6 = c.wait_state(sid, "idle", message_id=m6, on_permission=lambda _f: "reject_once")
        check(idle6["params"]["update"].get("stopReason") == "end_turn", idle6)
        check(len(c.permission_requests) == 4, f"different command should require new permission! perms={len(c.permission_requests)}")
        cmd2_updates = [
            f["params"]["update"]
            for f in frames6
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call_update"
        ]
        check(bool(cmd2_updates) and cmd2_updates[0].get("status") == "failed", cmd2_updates)

        check(c.close_clean() == 0, "close_clean failed")
        PERM04_STATE["home"] = h
        PERM04_STATE["ws"] = w
        PERM04_STATE["sid"] = sid
        return "allow_always auto-approved same file & exact cmd; different file & different cmd still prompted"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_perm_05():
    h, w = make_isolated_dirs("perm05")
    outside_dir = w.parent / "outside_dir"
    outside_dir.mkdir(parents=True, exist_ok=True)
    escape_target = outside_dir / "escape.txt"
    c = AcpClient(h, w)
    try:
        c.initialize()
        sid = c.new_session()["sessionId"]
        c.set_config(sid, "mode", "acceptEdits")

        m1 = c.prompt(sid, "PERM_OUTSIDE:../outside_dir/escape.txt")
        c.wait_state(sid, "running", message_id=m1)
        idle1, _ = c.wait_state(sid, "idle", message_id=m1, on_permission=lambda _f: "reject_once")
        check(idle1["params"]["update"].get("stopReason") == "end_turn", idle1)
        check(len(c.permission_requests) == 1, f"outside workspace MUST prompt even in acceptEdits! perms={len(c.permission_requests)}")
        check(not escape_target.exists(), "outside file created despite reject_once!")

        m2 = c.prompt(sid, "PERM_OUTSIDE:../outside_dir/escape.txt")
        c.wait_state(sid, "running", message_id=m2)
        idle2, frames2 = c.wait_state(sid, "idle", message_id=m2, on_permission=lambda _f: "allow_once")
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        check(len(c.permission_requests) == 2, f"expected 2 perms, got {len(c.permission_requests)}")
        check(not escape_target.exists(), "outside file created! workspace boundary bypassed!")
        t_updates = [
            f["params"]["update"]
            for f in frames2
            if f.get("method") == "session/update" and f["params"]["update"].get("sessionUpdate") == "tool_call_update"
        ]
        check(bool(t_updates) and t_updates[0].get("status") == "failed", t_updates)
        check("escapes workspace" in str(t_updates[0].get("rawOutput", "")).lower(), t_updates[0])
        check(c.close_clean() == 0, "close_clean failed")
        return "outside-workspace prompted even in acceptEdits; reject_once blocked; allow_once blocked by hard workspace boundary"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


def test_perm_06():
    check(bool(PERM04_STATE.get("sid")), "PERM-04 must succeed first to provide session with prior allow_always grants")
    h = PERM04_STATE["home"]
    w = PERM04_STATE["ws"]
    sid = PERM04_STATE["sid"]
    c = AcpClient(h, w)
    try:
        c.initialize()
        c.resume_session(sid)
        m1 = c.prompt(sid, "PERM_WRITE_FILE:session_grant_a.txt:V3_AFTER_RESTART")
        c.wait_state(sid, "running", message_id=m1)
        idle1, _ = c.wait_state(sid, "idle", message_id=m1, on_permission=lambda _f: "allow_once")
        check(idle1["params"]["update"].get("stopReason") == "end_turn", idle1)
        check(len(c.permission_requests) == 1, f"expected file write to prompt again after restart; perms={len(c.permission_requests)}")
        check((w / "session_grant_a.txt").read_text(encoding="utf-8") == "V3_AFTER_RESTART\n", "V3 mismatch")

        m2 = c.prompt(sid, "PERM_RUN_CMD:echo SESSION_CMD_1")
        c.wait_state(sid, "running", message_id=m2)
        idle2, _ = c.wait_state(sid, "idle", message_id=m2, on_permission=lambda _f: "allow_once")
        check(idle2["params"]["update"].get("stopReason") == "end_turn", idle2)
        check(len(c.permission_requests) == 2, f"expected command to prompt again after restart; perms={len(c.permission_requests)}")
        check(c.close_clean() == 0, "close_clean failed")
        return "post-restart resume cleared prior in-memory allow_always grants; both file write & cmd prompted again"
    finally:
        if c.proc.poll() is None:
            kill_pid_force(c.proc.pid)


run_case("PERM-01", "Permission allow_once via real session/request_permission", test_perm_01)
run_case("PERM-02", "Permission reject_once via real session/request_permission (zero side effect)", test_perm_02)
run_case("PERM-03", "Permission cancel while awaiting approval (not mistakenly approved)", test_perm_03)
run_case("PERM-04", "Permission allow_always session-level grant scoping", test_perm_04)
run_case("PERM-05", "Permission outside-workspace request & hard boundary enforcement", test_perm_05)
run_case("PERM-06", "Permission post-restart authorization state (in-memory grants reset)", test_perm_06)

# Shutdown mock server cleanly & verify zero lingering tracked PIDs
server.shutdown()
server.server_close()
if MISMATCH_DECOY_SERVER is not None:
    MISMATCH_DECOY_SERVER.shutdown()
    MISMATCH_DECOY_SERVER.server_close()

lingering = [p for p in list(TRACKED_PIDS) if pid_alive(p)]
if lingering:
    for p in lingering:
        kill_pid_force(p)
    lingering_after = wait_pids_dead(lingering, timeout=3)
    record("PROC-CLEANUP", "Zero lingering child/orphan processes at suite end", "FAIL", f"lingering PIDs found: {lingering} (after kill: {lingering_after})")
else:
    record("PROC-CLEANUP", "Zero lingering child/orphan processes at suite end", "PASS", f"all {len(TRACKED_PIDS)} tracked spawned PIDs exited cleanly")

finalize_and_exit()
PYRUNNER

PYTHONUNBUFFERED=1 "$PYTHON_BIN" "$WORKDIR/runner.py"
