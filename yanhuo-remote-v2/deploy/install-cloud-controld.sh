#!/usr/bin/env bash
# =============================================================================
# YanhuoRemote cloud controld — single-command installer
#
# Installs the public multi-tenant control plane plus the mobile PWA and the
# APK download directory. It never touches a desktop installation and never
# copies yanhuo-remote-v2/web into %LOCALAPPDATA%\Programs\YanhuoRemote.
#
# Usage:
#   sudo ./install-cloud-controld.sh \
#     --domain cloud.example.com \
#     --web-dist /path/to/yanhuo-remote-v2/web/dist \
#     --apk /path/to/YanhuoRemote-latest.apk \
#     --version-code 2 --version-name 1.1.0
#
# Required environment (written to /etc/yanhuo-cloud.env, mode 0600):
#   YH_OAUTH_ISSUER=https://yanhuo888.top
#   YH_OAUTH_CLIENT_ID=...
#   YH_OAUTH_CLIENT_SECRET=...          # confidential client; optional for PKCE public clients
#   YH_CONTROLD_TRUSTED_ORIGINS=https://cloud.example.com
#
# The installer prints the environment file path; fill secrets there and run
# `systemctl restart yanhuo-controld`. Do not commit that file.
# =============================================================================
set -euo pipefail

DOMAIN=""
WEB_DIST=""
APK=""
VERSION_CODE=""
VERSION_NAME=""
INSTALL_ROOT="/opt/yanhuo-cloud"
DATA_DIR="/var/lib/yanhuo-cloud"
BIN_SOURCE=""
SERVICE_NAME="yanhuo-controld"

usage() {
  sed -n '2,26p' "$0"
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --web-dist) WEB_DIST="$2"; shift 2 ;;
    --apk) APK="$2"; shift 2 ;;
    --version-code) VERSION_CODE="$2"; shift 2 ;;
    --version-name) VERSION_NAME="$2"; shift 2 ;;
    --install-root) INSTALL_ROOT="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --bin) BIN_SOURCE="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done

[[ -n "$DOMAIN" ]] || { echo "--domain is required" >&2; exit 1; }
[[ -n "$WEB_DIST" && -f "$WEB_DIST/index.html" ]] || { echo "--web-dist must point at a built index.html" >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }

if [[ -z "$BIN_SOURCE" ]]; then
  BIN_SOURCE="$(command -v controld || true)"
fi
[[ -n "$BIN_SOURCE" && -f "$BIN_SOURCE" ]] || { echo "controld binary not found; pass --bin" >&2; exit 1; }

install -d -m 0755 "$INSTALL_ROOT" "$INSTALL_ROOT/web" "$INSTALL_ROOT/download"
install -d -m 0700 "$DATA_DIR"
install -m 0755 "$BIN_SOURCE" "$INSTALL_ROOT/controld"
rm -rf "$INSTALL_ROOT/web"
cp -a "$WEB_DIST" "$INSTALL_ROOT/web"

if [[ -n "$APK" ]]; then
  [[ -f "$APK" ]] || { echo "--apk does not exist" >&2; exit 1; }
  install -m 0644 "$APK" "$INSTALL_ROOT/download/YanhuoRemote-latest.apk"
  SHA256="$(sha256sum "$INSTALL_ROOT/download/YanhuoRemote-latest.apk" | awk '{print $1}')"
  PUBLISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cat > "$INSTALL_ROOT/mobile-release.json" <<JSON
{
  "apk": {
    "versionCode": ${VERSION_CODE:-1},
    "versionName": "${VERSION_NAME:-1.0.0}",
    "minSupportedVersionCode": 1,
    "mandatory": false,
    "downloadUrl": "/download/YanhuoRemote-latest.apk",
    "sha256": "$SHA256",
    "changelog": "云端更新",
    "publishedAt": "$PUBLISHED_AT"
  }
}
JSON
fi

ENV_FILE="/etc/yanhuo-cloud.env"
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<ENV
# Fill these values, then: systemctl restart $SERVICE_NAME
YH_OAUTH_ISSUER=https://yanhuo888.top
YH_OAUTH_CLIENT_ID=
YH_OAUTH_CLIENT_SECRET=
YH_CONTROLD_TRUSTED_ORIGINS=https://$DOMAIN
ENV
  chmod 0600 "$ENV_FILE"
fi

cat > "/etc/systemd/system/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=YanhuoRemote cloud control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
EnvironmentFile=$ENV_FILE
ExecStart=$INSTALL_ROOT/controld \\
  -mode cloud \\
  -addr 127.0.0.1:4881 \\
  -public-url https://$DOMAIN \\
  -data $DATA_DIR \\
  -web $INSTALL_ROOT/web \\
  -downloads $INSTALL_ROOT/download \\
  -release $INSTALL_ROOT/mobile-release.json
Restart=always
RestartSec=3
LimitNOFILE=65536
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR
ExecReload=/bin/kill -HUP \$MAINPID

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

cat <<DONE
Installed $SERVICE_NAME for https://$DOMAIN

  data:      $DATA_DIR
  web:       $INSTALL_ROOT/web
  downloads: $INSTALL_ROOT/download
  release:   $INSTALL_ROOT/mobile-release.json
  env:       $ENV_FILE (mode 0600)

Next:
  1. Fill $ENV_FILE (OAuth client id/secret) and restart $SERVICE_NAME.
  2. Point nginx/Caddy at 127.0.0.1:4881 using deploy/nginx-relay.conf or
     deploy/Caddyfile (cloud.example.com block).
  3. Register https://$DOMAIN/auth/yanhuo/callback as an OAuth redirect URI.
  4. Reload release metadata after a new build: systemctl reload $SERVICE_NAME
     (SIGHUP re-reads web/dist/sw.js and mobile-release.json, then broadcasts
     app.update_available to online phones).
DONE
