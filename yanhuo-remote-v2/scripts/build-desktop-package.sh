#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v go >/dev/null 2>&1 && [ -x /c/Go/bin/go.exe ]; then
  export PATH="/c/Go/bin:$PATH"
fi

printf '%s\n' '==> building Go binaries'
go build -o bin/relayd.exe ./cmd/relayd
go build -o bin/hostd.exe ./cmd/hostd
go build -o bin/yhctl.exe ./cmd/yhctl

printf '%s\n' '==> building web console'
if [ ! -d web/node_modules ]; then
  (cd web && npm install)
fi
(cd web && npm run build)

printf '%s\n' '==> assembling desktop package'
PKG="$ROOT/dist/desktop-package"
rm -rf "$PKG"
mkdir -p "$PKG/app/bin" "$PKG/app/web"
cp desktop/package.json desktop/main.js "$PKG/app/"
cp bin/relayd.exe bin/hostd.exe bin/yhctl.exe "$PKG/app/bin/"
cp -R web/dist/. "$PKG/app/web/"
cp scripts/install-desktop-package.ps1 scripts/rollback-desktop-package.ps1 "$PKG/"

GIT_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$PKG/package-info.json" <<EOF
{
  "name": "yanhuo-remote-v2-desktop",
  "gitCommit": "$GIT_COMMIT",
  "builtAt": "$BUILD_TIME",
  "target": "windows-x64"
}
EOF

ZIP="$ROOT/dist/yanhuo-remote-v2-desktop-package.zip"
rm -f "$ZIP"
PKG_WIN="$(cygpath -w "$PKG" 2>/dev/null || printf '%s' "$PKG")"
ZIP_WIN="$(cygpath -w "$ZIP" 2>/dev/null || printf '%s' "$ZIP")"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Compress-Archive -LiteralPath '$PKG_WIN' -DestinationPath '$ZIP_WIN' -Force" >/dev/null

printf 'package directory: %s\n' "$PKG"
printf 'package zip: %s\n' "$ZIP"
