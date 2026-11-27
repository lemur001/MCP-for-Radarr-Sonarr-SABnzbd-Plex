#!/bin/bash
# Runs media-mcp in HTTP mode as a systemd user service (no sudo).
# Settings (MEDIA_MCP_HOST, MEDIA_MCP_PORT, CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD)
# are read from ~/.config/media-mcp/.env like every other setting.
# See docs/remote-access.md before exposing it.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node)
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
sed -e "s|@REPO@|$REPO|g" -e "s|@NODE@|$NODE|g" "$REPO/deploy/media-mcp-http.service" > "$UNIT_DIR/media-mcp-http.service"
systemctl --user daemon-reload
systemctl --user enable --now media-mcp-http
sleep 2
systemctl --user --no-pager status media-mcp-http | head -5
journalctl --user -u media-mcp-http -n 3 --no-pager -o cat
# Without lingering, user services stop when you log out.
if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
  echo "Note: run 'sudo loginctl enable-linger $USER' so the service keeps running after you log out."
fi
