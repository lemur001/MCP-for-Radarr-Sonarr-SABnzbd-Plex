#!/bin/bash
# Installs a media-mcp systemd user service (no sudo):
#   deploy/install-service.sh web    the recommendation feed page (see docs/feed.md)
#   deploy/install-service.sh http   MCP over HTTP for remote clients (see docs/remote-access.md)
# Settings are read from ~/.config/media-mcp/.env like every other setting.
set -euo pipefail
case "${1:-}" in
  web|http) NAME="media-mcp-$1" ;;
  *) echo "usage: $0 web|http" >&2; exit 2 ;;
esac
REPO=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node)
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
sed -e "s|@REPO@|$REPO|g" -e "s|@NODE@|$NODE|g" "$REPO/deploy/$NAME.service" > "$UNIT_DIR/$NAME.service"
systemctl --user daemon-reload
systemctl --user enable "$NAME"
systemctl --user restart "$NAME"
sleep 2
systemctl --user is-active "$NAME"
journalctl --user -u "$NAME" -n 3 --no-pager -o cat
# Without lingering, user services stop when you log out.
if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
  echo "Note: run 'sudo loginctl enable-linger $USER' so it keeps running after you log out."
fi
