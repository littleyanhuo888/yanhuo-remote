#!/usr/bin/env bash
# =============================================================================
# YanhuoRemote V2 relayd installer/updater (Linux, systemd, root).
#
# Expected layout (run from the repository root):
#   ./relayd-linux-amd64    cross-compiled relayd binary
#                           (GOOS=linux GOARCH=amd64 go build -o relayd-linux-amd64 ./cmd/relayd)
#   ./web-dist/             built mobile PWA (must contain index.html)
#   ./deploy/relay.service  systemd unit installed to /etc/systemd/system
#
# Overrides: RELAYD_BIN=/path/bin WEB_DIST=/path/web bash deploy/install-relay.sh
#
# Safety properties:
#   * validates the payload before touching the target (ELF check, size floor,
#     web-dist/index.html presence), so a truncated or wrong-arch upload can
#     never replace a running installation;
#   * swaps the binary atomically (same-filesystem rename) and keeps the
#     previous binary/web tree as relayd.prev / web.prev for rollback;
#   * least privilege: program + web assets stay root-owned and read-only for
#     the service user; only the state directory belongs to yanhuo;
#   * never prints the owner token or any state content — the bootstrap token
#     is printed exactly once by relayd itself into journalctl.
# The script intentionally does NOT install or modify any reverse proxy; see
# the hint at the end for nginx/Caddy fronting.
# =============================================================================
set -euo pipefail
umask 022

INSTALL_DIR=/opt/yanhuo-remote
SERVICE_FILE=/etc/systemd/system/yanhuo-relayd.service
RELAYD_BIN=${RELAYD_BIN:-relayd-linux-amd64}
WEB_DIST=${WEB_DIST:-web-dist}
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)

die() { echo "install-relay: error: $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root: sudo bash deploy/install-relay.sh"
command -v systemctl >/dev/null 2>&1 || die "systemctl not found; this installer targets systemd hosts"

# --- payload validation (before touching the target) -------------------------
[[ -f $RELAYD_BIN ]] || die "relayd binary not found at '$RELAYD_BIN' — copy relayd-linux-amd64 next to the repo root first (or set RELAYD_BIN)"
[[ -s $RELAYD_BIN ]] || die "relayd binary '$RELAYD_BIN' is empty (truncated copy?)"
# relayd ships sqlite+yamux+the web server; a valid build is tens of MB. The
# 1 MiB floor catches truncated/unfinished transfers, not legitimate variance.
[[ $(stat -c %s "$RELAYD_BIN") -ge 1048576 ]] || die "relayd binary '$RELAYD_BIN' is suspiciously small (<1 MiB); refusing to install a probably truncated file"
# cheap wrong-artifact guard: the cloud target is Linux/ELF, not a Windows exe.
[[ $(head -c 4 "$RELAYD_BIN" | od -An -tx1 | tr -d ' \n') == 7f454c46 ]] || die "relayd binary '$RELAYD_BIN' is not an ELF executable (wrong platform artifact?)"

[[ -d $WEB_DIST ]] || die "web-dist directory not found at '$WEB_DIST' — build the mobile web app first (or set WEB_DIST)"
[[ -f $WEB_DIST/index.html ]] || die "'$WEB_DIST' has no index.html; it does not look like a built web app"
[[ -f $SCRIPT_DIR/relay.service ]] || die "deploy/relay.service not found next to this script"

echo "install-relay: payload checks passed (binary $(stat -c %s "$RELAYD_BIN") bytes, web-dist present)"

# --- user + directories -------------------------------------------------------
if ! id -u yanhuo >/dev/null 2>&1; then
  useradd --system --home "$INSTALL_DIR" --shell /usr/sbin/nologin yanhuo
fi
install -d -m 0755 -o root -g root "$INSTALL_DIR"
install -d -m 0700 -o yanhuo -g yanhuo "$INSTALL_DIR/data"

# --- binary: staged install + atomic rename, previous kept as relayd.prev -----
stage="$INSTALL_DIR/.relayd.new.$$"
trap 'rm -rf "$stage" "$INSTALL_DIR/.web.new.$$" 2>/dev/null || true' EXIT
install -m 0755 -o root -g root "$RELAYD_BIN" "$stage"
if [[ -f $INSTALL_DIR/relayd ]]; then
  rm -f "$INSTALL_DIR/relayd.prev"
  cp -a "$INSTALL_DIR/relayd" "$INSTALL_DIR/relayd.prev"
fi
mv -T "$stage" "$INSTALL_DIR/relayd"

# --- web assets: staged copy + swap, previous kept as web.prev -----------------
web_stage="$INSTALL_DIR/.web.new.$$"
cp -a "$WEB_DIST" "$web_stage"
chown -R root:root "$web_stage"
chmod -R u=rwX,go=rX "$web_stage"
if [[ -d $INSTALL_DIR/web ]]; then
  rm -rf "$INSTALL_DIR/web.prev"
  mv "$INSTALL_DIR/web" "$INSTALL_DIR/web.prev"
fi
mv -T "$web_stage" "$INSTALL_DIR/web"

# --- systemd unit --------------------------------------------------------------
install -m 0644 -o root -g root "$SCRIPT_DIR/relay.service" "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable yanhuo-relayd
# restart (not just start) so upgrades pick up the new binary.
if ! systemctl restart yanhuo-relayd; then
  echo "install-relay: error: systemctl restart failed; recent unit output:" >&2
  journalctl -u yanhuo-relayd -n 30 --no-pager >&2 || true
  exit 1
fi

sleep 1
if ! systemctl is-active --quiet yanhuo-relayd; then
  echo "install-relay: error: yanhuo-relayd is not active after restart; recent unit output:" >&2
  systemctl --no-pager --full status yanhuo-relayd >&2 || true
  journalctl -u yanhuo-relayd -n 30 --no-pager >&2 || true
  exit 1
fi

systemctl --no-pager --full status yanhuo-relayd | sed -n '1,12p' || true

# best-effort local health probe (curl is common but not guaranteed).
if command -v curl >/dev/null 2>&1; then
  for _ in 1 2 3 4 5; do
    if curl -fsS -o /dev/null --max-time 3 http://127.0.0.1:4735/healthz 2>/dev/null; then
      echo "install-relay: healthz probe ok on 127.0.0.1:4735"
      break
    fi
    sleep 1
  done
fi

cat <<'EOF'

install-relay: done.
  * first bootstrap owner token is printed exactly once in:
      journalctl -u yanhuo-relayd
    (grab it, store it in a password manager, never in the shell history of
    shared machines; this installer never reads or prints state secrets)
  * rollback if needed: relayd.prev / web.prev sit next to the live files
  * expose it to phones over HTTPS by fronting 127.0.0.1:4735 with nginx or
    Caddy — templates with correct WebSocket/SSE handling ship in this repo:
      deploy/nginx-relay.conf   (TLS termination, manual certificates)
      deploy/Caddyfile          (automatic HTTPS)
    then generate phone binding links with:
      yhctl mobile-link --relay https://<your-domain> --token <owner-token>
  * firewall note: relayd binds 127.0.0.1:4735 by default, so only the reverse
    proxy can reach it; if you intentionally override that binding, keep port
    4735 unreachable from the public internet and expose only 80/443
EOF
