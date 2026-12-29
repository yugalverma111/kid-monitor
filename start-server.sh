#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "=== KidMonitor Self-Hosted Launcher ==="

# 1. Install server dependencies if missing
if [ ! -d "$ROOT_DIR/server/node_modules" ]; then
  echo "Installing server dependencies..."
  (cd "$ROOT_DIR/server" && npm install)
fi

# 2. Install parent-web dependencies if missing
if [ ! -d "$ROOT_DIR/parent-web/node_modules" ]; then
  echo "Installing parent-web dependencies..."
  (cd "$ROOT_DIR/parent-web" && npm install)
fi

# 3. Build parent-web if dist/ missing or --rebuild passed
if [ ! -d "$ROOT_DIR/parent-web/dist" ] || [ "${1:-}" = "--rebuild" ]; then
  echo "Building parent-web dashboard..."
  (cd "$ROOT_DIR/parent-web" && npm run build)
fi

# 4. Detect MacBook LAN IP for convenience
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
PORT="${PORT:-3000}"

echo ""
if [ -n "$LAN_IP" ]; then
  echo "Open Parent Dashboard on Wi-Fi : http://$LAN_IP:$PORT"
  echo "Enter this URL in KidMonitor App: http://$LAN_IP:$PORT"
fi
echo "Open on this MacBook            : http://localhost:$PORT"
echo ""

# 5. Start the self-hosted server
cd "$ROOT_DIR/server"
exec node index.js
