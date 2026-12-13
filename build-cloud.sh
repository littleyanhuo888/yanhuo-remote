#!/usr/bin/env bash
set -euo pipefail

# One-shot Linux cloud build for YanhuoRemote V2:
#   1. Web PWA (web/dist + auto-hashed sw.js)
#   2. Go binaries (relayd-linux-amd64, hostd.exe, yhctl.exe) + VPS deploy archive
#   3. Capacitor 7 Android APK (debug by default; MODE=release requires signing env vars)
#
# Optional env vars:
#   MODE=debug|release                 (default: debug)
#   YH_MOBILE_SERVER_URL=https://...   (unset = offline bundled web/dist APK)
#   SKIP_APK=1                         (skip Android APK step)
#   SKIP_TESTS=1                       (skip go test / vitest)

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
V2_DIR="${SCRIPT_DIR}/yanhuo-remote-v2"
OUT_DIR="${SCRIPT_DIR}/out"
MODE="${MODE:-debug}"
mkdir -p "${OUT_DIR}"

echo "==> [1/4] Checking toolchain"
node --version
npm --version
GOTOOLCHAIN=auto go version

echo "==> [2/4] Building Web PWA"
cd "${V2_DIR}/web"
npm ci --no-audit --no-fund
npm run typecheck
if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  npm test
fi
npm run build

echo "==> [3/4] Building Go binaries + VPS deploy archive"
cd "${V2_DIR}"
if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  GOTOOLCHAIN=auto go vet ./...
  GOTOOLCHAIN=auto go test -count=1 ./...
fi
GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o "${OUT_DIR}/relayd-linux-amd64" ./cmd/relayd
GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o "${OUT_DIR}/hostd.exe" ./cmd/hostd
GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o "${OUT_DIR}/yhctl.exe" ./cmd/yhctl

STAGE_VPS="${OUT_DIR}/.stage-vps"
rm -rf "${STAGE_VPS}"
mkdir -p "${STAGE_VPS}"
cp "${OUT_DIR}/relayd-linux-amd64" "${STAGE_VPS}/relayd-linux-amd64"
cp -a "${V2_DIR}/web/dist" "${STAGE_VPS}/web-dist"
cp -a "${V2_DIR}/deploy" "${STAGE_VPS}/deploy"
tar -C "${STAGE_VPS}" -czf "${OUT_DIR}/yanhuo-relay-linux-amd64.tar.gz" relayd-linux-amd64 web-dist deploy
rm -rf "${STAGE_VPS}"

if [[ "${SKIP_APK:-0}" != "1" ]]; then
  echo "==> [4/4] Building Android Capacitor APK (MODE=${MODE})"
  export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/android-sdk}}"
  export ANDROID_SDK_ROOT="${ANDROID_HOME}"
  if [[ ! -d "${ANDROID_HOME}/platforms/android-35" ]]; then
    echo "ERROR: Android SDK 35 not found at ${ANDROID_HOME}/platforms/android-35" >&2
    exit 1
  fi
  cd "${V2_DIR}/mobile"
  npm ci --no-audit --no-fund
  npx cap sync android
  cd "${V2_DIR}/mobile/android"
  chmod +x ./gradlew
  printf 'sdk.dir=%s\n' "${ANDROID_HOME}" > local.properties
  if [[ "${MODE}" == "release" ]]; then
    ./gradlew assembleRelease --no-daemon
    cp app/build/outputs/apk/release/app-release.apk "${OUT_DIR}/yanhuo-remote-v2-release.apk"
  else
    ./gradlew assembleDebug --no-daemon
    cp app/build/outputs/apk/debug/app-debug.apk "${OUT_DIR}/yanhuo-remote-v2-debug.apk"
  fi
  rm -f local.properties
else
  echo "==> [4/4] Skipping Android APK (SKIP_APK=1)"
fi

echo "==> Build complete! Artifacts in ${OUT_DIR}:"
ls -lh "${OUT_DIR}"
