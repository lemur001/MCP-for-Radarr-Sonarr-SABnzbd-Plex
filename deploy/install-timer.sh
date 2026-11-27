#!/bin/bash
# Installs the weekly recommendation run as a systemd user timer (no sudo).
# Change OnCalendar in media-mcp-recommend.timer first for a different schedule,
# e.g. "*-*-01 08:00:00" for monthly.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node)
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
sed -e "s|@REPO@|$REPO|g" -e "s|@NODE@|$NODE|g" "$REPO/deploy/media-mcp-recommend.service" > "$UNIT_DIR/media-mcp-recommend.service"
cp "$REPO/deploy/media-mcp-recommend.timer" "$UNIT_DIR/"
systemctl --user daemon-reload
systemctl --user enable --now media-mcp-recommend.timer
systemctl --user list-timers media-mcp-recommend.timer --no-pager
echo "Run it once now with: systemctl --user start media-mcp-recommend && journalctl --user -u media-mcp-recommend -n 20"
