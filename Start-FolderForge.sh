#!/usr/bin/env bash
# Linux 1-click launcher (No Docker required) — opens Default OS-Root Fleet (/)
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

export PATH="/usr/local/bin:$HOME/.volta/bin:$HOME/.local/share/fnm:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

if ! command -v node >/dev/null 2>&1; then
  echo "===================================================================="
  echo " [FolderForge] Chua tim thay Node.js (>= 22) tren may Linux cua ban!"
  echo " Cai nhanh Node.js 22 LTS tai: https://nodejs.org/"
  echo "===================================================================="
  exit 1
fi

exec node "$SCRIPT_DIR/scripts/quickstart.mjs" "$@"
