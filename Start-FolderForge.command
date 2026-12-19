#!/usr/bin/env bash
# macOS Finder double-clickable launcher (No Docker required)
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

# Finder launches .command scripts with a minimal PATH; include Homebrew, MacPorts, Volta, fnm, and nvm
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.local/share/fnm:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1090
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

if ! command -v node >/dev/null 2>&1; then
  echo "===================================================================="
  echo " [FolderForge] Chua tim thay Node.js (>= 22) tren may Mac cua ban!"
  echo " FolderForge KHONG can Docker, chi can cai Node.js 22 LTS (1 lan)."
  echo " Tai bo cai .pkg tai: https://nodejs.org/  (hoac: brew install node)"
  echo "===================================================================="
  open "https://nodejs.org/" >/dev/null 2>&1 || true
  read -r -p "Nhan Enter de dong cua so..." _
  exit 1
fi

node "$SCRIPT_DIR/scripts/quickstart.mjs" "$@"
STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  echo ""
  read -r -p "[FolderForge] Dung voi ma loi $STATUS. Nhan Enter de dong..." _
  exit "$STATUS"
fi
