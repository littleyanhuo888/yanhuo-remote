#!/usr/bin/env bash
set -euo pipefail

# One-shot Linux cloud build for YanhuoRemote V2:
#   1. Web PWA (web/dist + auto-hashed sw.js)
#   2. Go binaries (legacy relayd/hostd/yhctl + cloud controld) + VPS deploy archives
#   3. Capacitor 7 Android APK (debug by default; MODE=release requires signing env vars)
#
# Optional env vars:
#   MODE=debug|release                 (default: debug)
#   YH_MOBILE_SERVER_URL=https://...   (unset = offline bundled web/dist APK)
#   SKIP_APK=1                         (skip Android APK step)
#   SKIP_TESTS=1                       (skip go test / vitest)
#   YH_APK_DOWNLOAD_URL=https://...    (default /download/<apk-name> for mobile-release.json)
#   YH_APK_MIN_SUPPORTED_VERSION_CODE=1
#   YH_APK_MANDATORY=0|1
#   YH_APK_CHANGELOG=text              (default concise Chinese text)

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
V2_DIR="${SCRIPT_DIR}/yanhuo-remote-v2"
OUT_DIR="${SCRIPT_DIR}/out"
MODE="${MODE:-debug}"
mkdir -p "${OUT_DIR}"

die() {
  echo "build-cloud: error: $*" >&2
  exit 1
}

echo "==> [1/4] Checking toolchain"
node --version
npm --version
GOTOOLCHAIN=auto go version
node - <<'NODE'
const [major, minor] = process.versions.node.split('.').map(Number);
if (!(major > 22 || (major === 22 && minor >= 13))) {
  console.error(`build-cloud: error: Node >= 22.13 is required, current ${process.versions.node}`);
  process.exit(1);
}
NODE
command -v gcc >/dev/null 2>&1 || die "gcc not found; install build-essential"
command -v make >/dev/null 2>&1 || die "make not found; install build-essential"

echo "==> [2/4] Building Web PWA"
cd "${V2_DIR}/web"
npm ci --no-audit --no-fund
npm run typecheck
if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  npm test
fi
npm run build

echo "==> [3/4] Building Go binaries + VPS deploy archives"
cd "${V2_DIR}"
if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  GOTOOLCHAIN=auto go vet ./...
  GOTOOLCHAIN=auto go test -count=1 ./...
fi
GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o "${OUT_DIR}/relayd-linux-amd64" ./cmd/relayd
GOTOOLCHAIN=auto CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o "${OUT_DIR}/controld-linux-amd64" ./cmd/controld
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

STAGE_CLOUD="${OUT_DIR}/.stage-cloud-controld"
rm -rf "${STAGE_CLOUD}"
mkdir -p "${STAGE_CLOUD}"
cp "${OUT_DIR}/controld-linux-amd64" "${STAGE_CLOUD}/controld-linux-amd64"
cp -a "${V2_DIR}/web/dist" "${STAGE_CLOUD}/web-dist"
cp -a "${V2_DIR}/deploy" "${STAGE_CLOUD}/deploy"
tar -C "${STAGE_CLOUD}" -czf "${OUT_DIR}/yanhuo-cloud-controld-linux-amd64.tar.gz" controld-linux-amd64 web-dist deploy
rm -rf "${STAGE_CLOUD}"

run_gradle_with_mirror_fallback() {
  local log_file
  log_file="$(mktemp)"
  if "$@" 2>&1 | tee "${log_file}"; then
    rm -f "${log_file}"
    return 0
  fi
  if grep -Eiq '429|too many requests|maven central|repo\.maven\.apache\.org|read timed out|connect timed out' "${log_file}"; then
    echo "build-cloud: Gradle dependency download failed; retrying once with YH_GRADLE_MIRROR=1 fallback mirrors" >&2
    if YH_GRADLE_MIRROR=1 "$@"; then
      rm -f "${log_file}"
      return 0
    fi
  fi
  rm -f "${log_file}"
  return 1
}

write_mobile_release_json() {
  local apk_path="$1"
  local apk_name version_code version_name sha256 published_at download_url min_supported mandatory changelog
  apk_name="$(basename "${apk_path}")"
  version_code="$(awk '/versionCode/ { print $2; exit }' "${V2_DIR}/mobile/android/app/build.gradle")"
  version_name="$(sed -n 's/.*versionName[[:space:]]*"\([^"]*\)".*/\1/p' "${V2_DIR}/mobile/android/app/build.gradle" | head -1)"
  sha256="$(sha256sum "${apk_path}" | awk '{ print $1 }')"
  published_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  download_url="${YH_APK_DOWNLOAD_URL:-/download/${apk_name}}"
  min_supported="${YH_APK_MIN_SUPPORTED_VERSION_CODE:-1}"
  mandatory="${YH_APK_MANDATORY:-0}"
  changelog="${YH_APK_CHANGELOG:-云端同步与稳定性更新。}"
  python3 - "${OUT_DIR}/mobile-release.json" "${version_code}" "${version_name}" "${min_supported}" "${mandatory}" "${download_url}" "${sha256}" "${changelog}" "${published_at}" <<'PY'
import json
import sys

path, version_code, version_name, minimum, mandatory, url, sha256, changelog, published_at = sys.argv[1:]
payload = {
    "versionCode": int(version_code),
    "versionName": version_name,
    "minSupportedVersionCode": int(minimum),
    "mandatory": mandatory.lower() in {"1", "true", "yes"},
    "downloadUrl": url,
    "sha256": sha256,
    "changelog": changelog,
    "publishedAt": published_at,
}
with open(path, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY
  echo "==> wrote ${OUT_DIR}/mobile-release.json"
}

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
    run_gradle_with_mirror_fallback ./gradlew assembleRelease --no-daemon
    cp app/build/outputs/apk/release/app-release.apk "${OUT_DIR}/yanhuo-remote-v2-release.apk"
    write_mobile_release_json "${OUT_DIR}/yanhuo-remote-v2-release.apk"
  else
    run_gradle_with_mirror_fallback ./gradlew assembleDebug --no-daemon
    cp app/build/outputs/apk/debug/app-debug.apk "${OUT_DIR}/yanhuo-remote-v2-debug.apk"
    write_mobile_release_json "${OUT_DIR}/yanhuo-remote-v2-debug.apk"
  fi
  rm -f local.properties
else
  echo "==> [4/4] Skipping Android APK (SKIP_APK=1)"
fi

echo "==> Build complete! Artifacts in ${OUT_DIR}:"
ls -lh "${OUT_DIR}"
