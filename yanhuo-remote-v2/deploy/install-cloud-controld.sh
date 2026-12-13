#!/usr/bin/env bash
# =============================================================================
# YanhuoRemote V2 cloud controld installer/updater (Linux, systemd, root).
#
# Expected payload layout (as produced in out/yanhuo-cloud-controld-linux-amd64.tar.gz):
#   ./controld-linux-amd64     Linux x86_64 controld binary
#   ./web-dist/                built mobile PWA (must contain index.html + sw.js)
#   ./deploy/controld.service  systemd unit template
#
# Optional overrides:
#   CONTROLD_BIN=/path/bin WEB_DIST=/path/web bash deploy/install-cloud-controld.sh
#   RELEASE_JSON=/path/mobile-release.json   install/update release metadata atomically
#
# Safety properties mirror install-relay.sh:
#   * payload validation happens before touching /opt/yanhuo-cloud;
#   * binary and web tree are swapped atomically on one filesystem;
#   * previous binary/web are retained as controld.prev / web.prev;
#   * the program and static assets stay root-owned read-only; only data/ is
#     writable by the least-privileged yanhuo service user;
#   * OAuth secrets are never read or printed by this script.
# =============================================================================
set -euo pipefail
umask 022

INSTALL_DIR=/opt/yanhuo-cloud
SERVICE_NAME=yanhuo-controld.service
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}"
ENV_DIR=/etc/yanhuo-cloud
ENV_FILE="${ENV_DIR}/controld.env"
CONTROLD_BIN=${CONTROLD_BIN:-controld-linux-amd64}
WEB_DIST=${WEB_DIST:-web-dist}
RELEASE_JSON=${RELEASE_JSON:-}
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)

die() { echo "install-cloud-controld: error: $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root: sudo bash deploy/install-cloud-controld.sh"
command -v systemctl >/dev/null 2>&1 || die "systemctl not found; this installer targets systemd hosts"

# --- payload validation (before touching the target) -------------------------
[[ -f $CONTROLD_BIN ]] || die "controld binary not found at '$CONTROLD_BIN' (or set CONTROLD_BIN)"
[[ -s $CONTROLD_BIN ]] || die "controld binary '$CONTROLD_BIN' is empty (truncated copy?)"
[[ $(stat -c %s "$CONTROLD_BIN") -ge 1048576 ]] || die "controld binary '$CONTROLD_BIN' is suspiciously small (<1 MiB)"
[[ $(head -c 4 "$CONTROLD_BIN" | od -An -tx1 | tr -d ' \n') == 7f454c46 ]] || die "controld binary '$CONTROLD_BIN' is not an ELF executable"

[[ -d $WEB_DIST ]] || die "web-dist directory not found at '$WEB_DIST' (or set WEB_DIST)"
[[ -f $WEB_DIST/index.html ]] || die "'$WEB_DIST' has no index.html; it does not look like a built web app"
[[ -f $WEB_DIST/sw.js ]] || die "'$WEB_DIST' has no sw.js; mobile web-version detection requires the built service worker"
[[ -f $SCRIPT_DIR/controld.service ]] || die "deploy/controld.service not found next to this script"
if [[ -n $RELEASE_JSON ]]; then
  [[ -f $RELEASE_JSON ]] || die "RELEASE_JSON '$RELEASE_JSON' does not exist"
  python3 - "$RELEASE_JSON" <<'PY' >/dev/null 2>&1 || die "RELEASE_JSON is not valid JSON with apk.versionCode/versionName/downloadUrl"
import json, sys
with open(sys.argv[1], encoding='utf-8') as fh:
    data = json.load(fh)
apk = data.get('apk', data)
assert int(apk.get('versionCode', 0)) > 0
assert str(apk.get('versionName', '')).strip()
assert str(apk.get('downloadUrl', '')).strip()
PY
fi

echo "install-cloud-controld: payload checks passed (binary $(stat -c %s "$CONTROLD_BIN") bytes, web-dist present)"

# --- user + directories -------------------------------------------------------
if ! id -u yanhuo >/dev/null 2>&1; then
  useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin yanhuo
fi
install -d -m 0755 -o root -g root "$INSTALL_DIR"
install -d -m 0700 -o yanhuo -g yanhuo "$INSTALL_DIR/data"
install -d -m 0755 -o root -g root "$INSTALL_DIR/download"
install -d -m 0755 -o root -g root "$ENV_DIR"
if [[ ! -f $ENV_FILE ]]; then
  install -m 0600 -o root -g root /dev/null "$ENV_FILE"
  cat >>"$ENV_FILE" <<'ENVEOF'
# Required for public cloud OAuth login:
# YH_CONTROLD_PUBLIC_URL=https://cloud.example.com
# YH_OAUTH_CLIENT_ID=replace-me
# YH_OAUTH_CLIENT_SECRET=replace-me-if-confidential
# Optional when the issuer differs:
# YH_OAUTH_ISSUER=https://yanhuo888.top
# Optional comma-separated extra browser origins:
# YH_CONTROLD_TRUSTED_ORIGINS=https://admin.example.com
# Emergency recovery only; keep unset/0 in normal cloud operation:
# YH_CONTROLD_ALLOW_LOCAL_AUTH=0
ENVEOF
  chmod 0600 "$ENV_FILE"
fi

# --- release metadata: optional, atomic, never required for app startup -------
if [[ -n $RELEASE_JSON ]]; then
  release_stage="$INSTALL_DIR/.mobile-release.json.new.$$"
  install -m 0644 -o root -g root "$RELEASE_JSON" "$release_stage"
  mv -T "$release_stage" "$INSTALL_DIR/mobile-release.json"
elif [[ ! -f $INSTALL_DIR/mobile-release.json ]]; then
  printf '{}\n' >"$INSTALL_DIR/.mobile-release.json.empty.$$"
  install -m 0644 -o root -g root "$INSTALL_DIR/.mobile-release.json.empty.$$" "$INSTALL_DIR/mobile-release.json"
  rm -f "$INSTALL_DIR/.mobile-release.json.empty.$$"
fi

# --- binary: staged install + atomic rename, previous kept as controld.prev ---
stage="$INSTALL_DIR/.controld.new.$$"
trap 'rm -rf "$stage" "$INSTALL_DIR/.web.new.$$" "$INSTALL_DIR/.web.link.$$" "$INSTALL_DIR/.mobile-release.json.new.$$" 2>/dev/null || true' EXIT
install -m 0755 -o root -g root "$CONTROLD_BIN" "$stage"
if [[ -f $INSTALL_DIR/controld ]]; then
  rm -f "$INSTALL_DIR/controld.prev"
  cp -a "$INSTALL_DIR/controld" "$INSTALL_DIR/controld.prev"
fi
mv -T "$stage" "$INSTALL_DIR/controld"

# --- web assets: versioned tree + atomic symlink swap ------------------------
# Linux rename(2) replaces a symlink atomically. Serving "web" through that
# symlink avoids the small outage window of `mv web web.prev && mv new web`.
web_stage="$INSTALL_DIR/.web.new.$$"
cp -a "$WEB_DIST" "$web_stage"
chown -R root:root "$web_stage"
chmod -R u=rwX,go=rX "$web_stage"
web_release="$INSTALL_DIR/.web-release-$(date +%Y%m%d%H%M%S).$$"
mv -T "$web_stage" "$web_release"

previous_web_target=""
if [[ -L $INSTALL_DIR/web ]]; then
  previous_web_target=$(readlink "$INSTALL_DIR/web")
elif [[ -d $INSTALL_DIR/web ]]; then
  # First migration from the direct-directory layout used by early installs.
  previous_web_target="$INSTALL_DIR/.web-release-legacy.$$"
  mv -T "$INSTALL_DIR/web" "$previous_web_target"
fi

web_link_stage="$INSTALL_DIR/.web.link.$$"
ln -s "$web_release" "$web_link_stage"
mv -T "$web_link_stage" "$INSTALL_DIR/web"

# Keep exactly one concrete rollback copy at the documented path. web itself is
# the live symlink; web.prev is a real directory so operators can inspect/copy
# it even if the previous release directory has already been cleaned manually.
rm -rf "$INSTALL_DIR/web.prev"
if [[ -n $previous_web_target && -d $previous_web_target ]]; then
  cp -a "$previous_web_target" "$INSTALL_DIR/web.prev"
fi
for old_release in "$INSTALL_DIR"/.web-release-*; do
  [[ -e $old_release ]] || continue
  [[ $old_release == "$web_release" ]] && continue
  rm -rf "$old_release"
done

# --- systemd unit --------------------------------------------------------------
install -m 0644 -o root -g root "$SCRIPT_DIR/controld.service" "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
if ! systemctl restart "$SERVICE_NAME"; then
  echo "install-cloud-controld: error: systemctl restart failed; recent unit output:" >&2
  journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
  exit 1
fi

sleep 1
if ! systemctl is-active --quiet "$SERVICE_NAME"; then
  echo "install-cloud-controld: error: $SERVICE_NAME is not active after restart; recent unit output:" >&2
  systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
  journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
  exit 1
fi

systemctl --no-pager --full status "$SERVICE_NAME" | sed -n '1,12p' || true

if command -v curl >/dev/null 2>&1; then
  healthy=0
  for _ in 1 2 3 4 5; do
    if curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:4881/healthz 2>/dev/null; then
      echo "install-cloud-controld: healthz probe ok on 127.0.0.1:4881"
      healthy=1
      break
    fi
    sleep 1
  done
  [[ $healthy -eq 1 ]] || echo "install-cloud-controld: warning: local healthz probe did not succeed yet" >&2
fi

# Explicit deploy trigger: connected phones refresh /api/mobile/release immediately.
# Periodic startup/visibility checks remain the correctness fallback if no client
# is connected at this exact second.
systemctl kill --signal=HUP "$SERVICE_NAME" 2>/dev/null || true

cat <<'EOF'

install-cloud-controld: done.
  * configure OAuth once in /etc/yanhuo-cloud/controld.env (mode 0600):
      YH_CONTROLD_PUBLIC_URL=https://<your-domain>
      YH_OAUTH_CLIENT_ID=...
      YH_OAUTH_CLIENT_SECRET=...   # only for a confidential client
    then: systemctl restart yanhuo-controld
  * rollback assets if needed: controld.prev / web.prev sit next to the live files
  * upload APKs into /opt/yanhuo-cloud/download and update
    /opt/yanhuo-cloud/mobile-release.json atomically, then:
      systemctl kill --signal=HUP yanhuo-controld
  * front only 127.0.0.1:4881 with HTTPS using deploy/Caddyfile or
    deploy/nginx-relay.conf; expose only 80/443 publicly

EOF
