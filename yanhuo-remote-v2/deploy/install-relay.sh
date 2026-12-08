#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "run as root: sudo bash deploy/install-relay.sh" >&2
  exit 1
fi

install -d -m 0755 /opt/yanhuo-remote
install -d -m 0700 /opt/yanhuo-remote/data
if ! id -u yanhuo >/dev/null 2>&1; then
  useradd --system --home /opt/yanhuo-remote --shell /usr/sbin/nologin yanhuo
fi

if [[ ! -f relayd-linux-amd64 ]]; then
  echo "copy relayd-linux-amd64 into this directory first" >&2
  exit 1
fi
install -m 0755 relayd-linux-amd64 /opt/yanhuo-remote/relayd
if [[ -d web-dist ]]; then
  rm -rf /opt/yanhuo-remote/web
  cp -a web-dist /opt/yanhuo-remote/web
fi
install -m 0644 deploy/relay.service /etc/systemd/system/yanhuo-relayd.service
chown -R yanhuo:yanhuo /opt/yanhuo-remote
systemctl daemon-reload
systemctl enable --now yanhuo-relayd
systemctl --no-pager --full status yanhuo-relayd | sed -n '1,12p'
echo
echo "first bootstrap owner token is printed once in: journalctl -u yanhuo-relayd"
