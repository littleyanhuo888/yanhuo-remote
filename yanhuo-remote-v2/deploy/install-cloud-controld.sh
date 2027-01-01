#!/usr/bin/env bash
# =============================================================================
# YanhuoRemote cloud controld — single-command installer/updater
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
# Safety properties (modeled on deploy/install-relay.sh):
#   * runs controld under a dedicated unprivileged system user (yanhuo-cloud);
#   * validates the binary (non-empty, >=1 MiB, Linux ELF) and web dist before
#     touching live files;
#   * atomically swaps controld / web while preserving controld.prev / web.prev;
#   * migrates existing root-owned DATA_DIR deployments cleanly;
#   * probes /healthz after restart and automatically rolls back on failure.
# =============================================================================
set -euo pipefail
umask 022

DOMAIN=""
WEB_DIST=""
APK=""
APK_META=""
VERSION_CODE=""
VERSION_NAME=""
INSTALL_ROOT="/opt/yanhuo-cloud"
DATA_DIR="/var/lib/yanhuo-cloud"
BIN_SOURCE=""
SERVICE_NAME="yanhuo-controld"
SERVICE_USER="yanhuo-cloud"
LISTEN_ADDR="127.0.0.1:4881"
ENV_FILE="/etc/yanhuo-cloud.env"

die() { echo "install-cloud-controld: error: $*" >&2; exit 1; }

usage() {
  sed -n '2,29p' "$0"
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --web-dist) WEB_DIST="$2"; shift 2 ;;
    --apk) APK="$2"; shift 2 ;;
    --apk-meta) APK_META="$2"; shift 2 ;;
    --version-code) VERSION_CODE="$2"; shift 2 ;;
    --version-name) VERSION_NAME="$2"; shift 2 ;;
    --install-root) INSTALL_ROOT="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --bin) BIN_SOURCE="$2"; shift 2 ;;
    --service-user) SERVICE_USER="$2"; shift 2 ;;
    --addr) LISTEN_ADDR="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done

[[ -n "$DOMAIN" ]] || die "--domain is required"
[[ -n "$WEB_DIST" && -f "$WEB_DIST/index.html" ]] || die "--web-dist must point at a built index.html"
[[ $EUID -eq 0 ]] || die "run as root (sudo)"
command -v systemctl >/dev/null 2>&1 || die "systemctl not found; this installer targets systemd hosts"

if [[ -z "$BIN_SOURCE" ]]; then
  BIN_SOURCE="$(command -v controld || true)"
fi
[[ -n "$BIN_SOURCE" && -f "$BIN_SOURCE" ]] || die "controld binary not found; pass --bin"
[[ -s "$BIN_SOURCE" ]] || die "controld binary '$BIN_SOURCE' is empty"
[[ $(stat -c %s "$BIN_SOURCE") -ge 1048576 ]] || die "controld binary '$BIN_SOURCE' is suspiciously small (<1 MiB)"
[[ $(head -c 4 "$BIN_SOURCE" | od -An -tx1 | tr -d ' \n') == 7f454c46 ]] || die "controld binary '$BIN_SOURCE' is not an ELF executable"

if [[ -n "$APK_META" && -z "$APK" ]]; then
  die "--apk-meta requires --apk"
fi

APK_SHA256=""
META_FILE=""
if [[ -n "$APK" ]]; then
  [[ -f "$APK" ]] || die "--apk does not exist: $APK"
  APK_SHA256="$(sha256sum "$APK" | awk '{print $1}')"
  META_FILE="$APK_META"
  if [[ -z "$META_FILE" ]]; then
    CANDIDATE_META="${APK%.*}.json"
    if [[ -f "$CANDIDATE_META" ]]; then
      META_FILE="$CANDIDATE_META"
    fi
  fi
  META_VERSION_CODE=""
  META_VERSION_NAME=""
  META_SHA256=""
  if [[ -n "$META_FILE" ]]; then
    [[ -f "$META_FILE" ]] || die "--apk-meta does not exist: $META_FILE"
    META_LINE=""
    if command -v node >/dev/null 2>&1; then
      META_LINE="$(node -e '
        const fs = require("fs");
        const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const vc = j.versionCode ?? j.apk?.versionCode ?? "";
        const vn = j.versionName ?? j.apk?.versionName ?? "";
        const sh = j.sha256 ?? j.apk?.sha256 ?? "";
        console.log([vc, vn, sh].join(" "));
      ' "$META_FILE" | tr -d '\r')" || die "failed to parse APK metadata JSON: $META_FILE"
    elif command -v python3 >/dev/null 2>&1; then
      META_LINE="$(python3 -c '
import json, sys
j = json.load(open(sys.argv[1], encoding="utf-8"))
apk = j.get("apk") if isinstance(j.get("apk"), dict) else {}
print(j.get("versionCode", apk.get("versionCode", "")), j.get("versionName", apk.get("versionName", "")), j.get("sha256", apk.get("sha256", "")))
' "$META_FILE" | tr -d '\r')" || die "failed to parse APK metadata JSON: $META_FILE"
    elif command -v jq >/dev/null 2>&1; then
      META_LINE="$(jq -r '[(.versionCode // .apk.versionCode // ""), (.versionName // .apk.versionName // ""), (.sha256 // .apk.sha256 // "")] | join(" ")' "$META_FILE" | tr -d '\r')" || die "failed to parse APK metadata JSON: $META_FILE"
    else
      die "node, python3, or jq is required to read APK metadata JSON: $META_FILE"
    fi
    read -r META_VERSION_CODE META_VERSION_NAME META_SHA256 <<< "$META_LINE"
    if [[ -n "$META_SHA256" && "${META_SHA256,,}" != "${APK_SHA256,,}" ]]; then
      die "APK sha256 mismatch: file=$APK_SHA256 meta=$META_SHA256 ($META_FILE)"
    fi
    if [[ -n "$VERSION_CODE" && "$VERSION_CODE" != "$META_VERSION_CODE" ]]; then
      die "--version-code ($VERSION_CODE) does not match APK metadata versionCode ($META_VERSION_CODE)"
    fi
    if [[ -n "$VERSION_NAME" && "$VERSION_NAME" != "$META_VERSION_NAME" ]]; then
      die "--version-name ($VERSION_NAME) does not match APK metadata versionName ($META_VERSION_NAME)"
    fi
    VERSION_CODE="${VERSION_CODE:-$META_VERSION_CODE}"
    VERSION_NAME="${VERSION_NAME:-$META_VERSION_NAME}"
  fi
  [[ -n "$VERSION_CODE" && "$VERSION_CODE" =~ ^[1-9][0-9]*$ ]] || die "valid positive --version-code (or APK metadata JSON) is required when installing --apk"
  [[ -n "$VERSION_NAME" ]] || die "non-empty --version-name (or APK metadata JSON) is required when installing --apk"
fi

# --- dedicated system user & directories -------------------------------------
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home "$INSTALL_ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

install -d -m 0755 -o root -g root "$INSTALL_ROOT" "$INSTALL_ROOT/download"
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
# Migrate machines that previously ran controld as root.
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
chmod 0700 "$DATA_DIR"

UNIT_FILE="/etc/systemd/system/$SERVICE_NAME.service"
BIN_STAGE="$INSTALL_ROOT/.controld.new.$$"
WEB_STAGE="$INSTALL_ROOT/.web.new.$$"
APK_DEST="$INSTALL_ROOT/download/YanhuoRemote-latest.apk"
APK_PREV="$INSTALL_ROOT/download/.YanhuoRemote-latest.apk.prev"
APK_STAGE="$INSTALL_ROOT/download/.YanhuoRemote-latest.apk.new.$$"
RELEASE_FILE="$INSTALL_ROOT/mobile-release.json"
RELEASE_PREV="$INSTALL_ROOT/.mobile-release.json.prev"
RELEASE_STAGE="$INSTALL_ROOT/.mobile-release.json.new.$$"
UNIT_PREV="$INSTALL_ROOT/.$SERVICE_NAME.service.prev"
HAD_PREV_BIN=0
HAD_PREV_WEB=0
HAD_PREV_UNIT=0
HAD_PREV_APK=0
HAD_PREV_RELEASE=0
WROTE_APK=0
WROTE_RELEASE=0

cleanup_stage() {
  rm -rf "$BIN_STAGE" "$WEB_STAGE" "$APK_STAGE" "$RELEASE_STAGE" 2>/dev/null || true
}
trap cleanup_stage EXIT

rollback() {
  echo "install-cloud-controld: rolling back to previous version..." >&2
  if [[ $HAD_PREV_BIN -eq 1 && -f "$INSTALL_ROOT/controld.prev" ]]; then
    mv -f "$INSTALL_ROOT/controld.prev" "$INSTALL_ROOT/controld"
  fi
  if [[ $HAD_PREV_WEB -eq 1 && -d "$INSTALL_ROOT/web.prev" ]]; then
    rm -rf "$INSTALL_ROOT/web"
    mv "$INSTALL_ROOT/web.prev" "$INSTALL_ROOT/web"
  fi
  if [[ $HAD_PREV_APK -eq 1 && -f "$APK_PREV" ]]; then
    mv -f "$APK_PREV" "$APK_DEST"
  elif [[ $WROTE_APK -eq 1 ]]; then
    rm -f "$APK_DEST"
  fi
  if [[ $HAD_PREV_RELEASE -eq 1 && -f "$RELEASE_PREV" ]]; then
    mv -f "$RELEASE_PREV" "$RELEASE_FILE"
  elif [[ $WROTE_RELEASE -eq 1 ]]; then
    rm -f "$RELEASE_FILE"
  fi
  if [[ $HAD_PREV_UNIT -eq 1 && -f "$UNIT_PREV" ]]; then
    install -m 0644 -o root -g root "$UNIT_PREV" "$UNIT_FILE"
  fi
  systemctl daemon-reload || true
  if [[ $HAD_PREV_BIN -eq 1 ]]; then
    systemctl restart "$SERVICE_NAME" || true
  fi
}

# --- stage binary, web, APK & release metadata before swapping ---------------
install -m 0755 -o root -g root "$BIN_SOURCE" "$BIN_STAGE"
cp -a "$WEB_DIST" "$WEB_STAGE"
chown -R root:root "$WEB_STAGE"
chmod -R u=rwX,go=rX "$WEB_STAGE"

if [[ -n "$APK" ]]; then
  install -m 0644 -o root -g root "$APK" "$APK_STAGE"
  PUBLISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cat > "$RELEASE_STAGE" <<JSON
{
  "apk": {
    "versionCode": $VERSION_CODE,
    "versionName": "$VERSION_NAME",
    "minSupportedVersionCode": 1,
    "mandatory": false,
    "downloadUrl": "/download/YanhuoRemote-latest.apk",
    "sha256": "$APK_SHA256",
    "changelog": "云端更新",
    "publishedAt": "$PUBLISHED_AT"
  }
}
JSON
  chmod 0644 "$RELEASE_STAGE"
fi

if [[ -f "$INSTALL_ROOT/controld" ]]; then
  rm -f "$INSTALL_ROOT/controld.prev"
  cp -a "$INSTALL_ROOT/controld" "$INSTALL_ROOT/controld.prev"
  HAD_PREV_BIN=1
fi
mv -T "$BIN_STAGE" "$INSTALL_ROOT/controld"

if [[ -d "$INSTALL_ROOT/web" ]]; then
  rm -rf "$INSTALL_ROOT/web.prev"
  mv "$INSTALL_ROOT/web" "$INSTALL_ROOT/web.prev"
  HAD_PREV_WEB=1
fi
mv -T "$WEB_STAGE" "$INSTALL_ROOT/web"

if [[ -f "$UNIT_FILE" ]]; then
  cp -a "$UNIT_FILE" "$UNIT_PREV"
  HAD_PREV_UNIT=1
fi

if [[ -n "$APK" ]]; then
  if [[ -f "$APK_DEST" ]]; then
    rm -f "$APK_PREV"
    cp -a "$APK_DEST" "$APK_PREV"
    HAD_PREV_APK=1
  fi
  mv -f "$APK_STAGE" "$APK_DEST"
  WROTE_APK=1

  if [[ -f "$RELEASE_FILE" ]]; then
    rm -f "$RELEASE_PREV"
    cp -a "$RELEASE_FILE" "$RELEASE_PREV"
    HAD_PREV_RELEASE=1
  fi
  mv -f "$RELEASE_STAGE" "$RELEASE_FILE"
  WROTE_RELEASE=1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<ENV
# Fill these values, then: systemctl restart $SERVICE_NAME
YH_OAUTH_ISSUER=https://yanhuo888.top
YH_OAUTH_CLIENT_ID=
YH_OAUTH_CLIENT_SECRET=
YH_CONTROLD_TRUSTED_ORIGINS=https://$DOMAIN
ENV
fi
chown root:root "$ENV_FILE"
chmod 0600 "$ENV_FILE"

cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=YanhuoRemote cloud control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
EnvironmentFile=$ENV_FILE
ExecStart=$INSTALL_ROOT/controld \\
  -mode cloud \\
  -addr $LISTEN_ADDR \\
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
chmod 0644 "$UNIT_FILE"

systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
if ! systemctl restart "$SERVICE_NAME"; then
  journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2 || true
  rollback
  die "systemctl restart failed"
fi

if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2 || true
  rollback
  die "$SERVICE_NAME is not active after restart"
fi

# --- health check with automatic rollback ------------------------------------
if command -v curl >/dev/null 2>&1; then
  HEALTH_OK=0
  for _ in $(seq 1 15); do
    if curl -fsS -o /dev/null --max-time 3 "http://$LISTEN_ADDR/healthz" 2>/dev/null; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
  if [[ $HEALTH_OK -ne 1 ]]; then
    echo "install-cloud-controld: error: /healthz probe failed on http://$LISTEN_ADDR/healthz" >&2
    journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2 || true
    rollback
    die "health check failed; rolled back"
  fi
else
  echo "install-cloud-controld: warning: curl not found; skipping /healthz probe" >&2
fi

cat <<DONE
Installed $SERVICE_NAME for https://$DOMAIN (user: $SERVICE_USER)

  data:      $DATA_DIR (owned by $SERVICE_USER)
  web:       $INSTALL_ROOT/web (previous: $INSTALL_ROOT/web.prev)
  binary:    $INSTALL_ROOT/controld (previous: $INSTALL_ROOT/controld.prev)
  downloads: $INSTALL_ROOT/download
  release:   $INSTALL_ROOT/mobile-release.json
  env:       $ENV_FILE (mode 0600, read by systemd before dropping privileges)

Next:
  1. Fill $ENV_FILE (OAuth client id/secret) and restart $SERVICE_NAME.
  2. Point nginx/Caddy at $LISTEN_ADDR using deploy/nginx-relay.conf or
     deploy/Caddyfile (cloud.example.com block).
  3. Register https://$DOMAIN/auth/yanhuo/callback as an OAuth redirect URI.
  4. Reload release metadata after a new build: systemctl reload $SERVICE_NAME
     (SIGHUP re-reads web/dist/sw.js and mobile-release.json, then broadcasts
     app.update_available to online phones).
DONE
