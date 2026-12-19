#!/usr/bin/env bash
set -euo pipefail

# Optional Xvfb virtual display for headless GUI/browser/creative workflows
if [ "${FOLDERFORGE_ENABLE_XVFB:-true}" = "true" ] && command -v Xvfb >/dev/null 2>&1; then
  export DISPLAY="${DISPLAY:-:99}"
  Xvfb "${DISPLAY}" -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
fi

WORKSPACE="${FOLDERFORGE_WORKSPACE:-/workspace}"
mkdir -p "${WORKSPACE}"

ARGS=(
  "dist/main.js"
  "--http"
  "--host" "${FOLDERFORGE_HOST:-0.0.0.0}"
  "--port" "${FOLDERFORGE_HTTP_PORT:-7410}"
  "--dashboard-port" "${FOLDERFORGE_DASHBOARD_PORT:-7420}"
  "--policy-mode" "${FOLDERFORGE_POLICY_MODE:-dev}"
  "--tools-preset" "${FOLDERFORGE_TOOLS_PRESET:-full}"
  "--require-auth"
)

AUTH_MODE="${FOLDERFORGE_AUTH_MODE:-token}"

if [ "${AUTH_MODE}" = "oauth" ]; then
  if [ -z "${FOLDERFORGE_OAUTH_ISSUER:-}" ] || [ -z "${FOLDERFORGE_OAUTH_RESOURCE:-}" ]; then
    echo "Error: FOLDERFORGE_OAUTH_ISSUER and FOLDERFORGE_OAUTH_RESOURCE are required when FOLDERFORGE_AUTH_MODE=oauth" >&2
    exit 1
  fi
  ARGS+=(
    "--auth" "oauth"
    "--oauth-issuer" "${FOLDERFORGE_OAUTH_ISSUER}"
    "--oauth-resource" "${FOLDERFORGE_OAUTH_RESOURCE}"
    "--oauth-scopes" "${FOLDERFORGE_OAUTH_SCOPES:-mcp:read,mcp:write}"
  )
elif [ "${AUTH_MODE}" = "api-key" ]; then
  if [ -z "${FOLDERFORGE_MCP_TOKEN:-}" ]; then
    echo "Error: FOLDERFORGE_MCP_TOKEN is required when FOLDERFORGE_AUTH_MODE=api-key" >&2
    exit 1
  fi
  ARGS+=("--auth" "api-key" "--api-key" "${FOLDERFORGE_MCP_TOKEN}")
else
  if [ -z "${FOLDERFORGE_MCP_TOKEN:-}" ]; then
    echo "Error: FOLDERFORGE_MCP_TOKEN is required when FOLDERFORGE_AUTH_MODE=token" >&2
    exit 1
  fi
  ARGS+=("--token" "${FOLDERFORGE_MCP_TOKEN}")
fi

if [ -n "${FOLDERFORGE_DASHBOARD_TOKEN:-}" ]; then
  export FOLDERFORGE_DASHBOARD_TOKEN
elif [ -n "${FOLDERFORGE_MCP_TOKEN:-}" ]; then
  export FOLDERFORGE_DASHBOARD_TOKEN="${FOLDERFORGE_MCP_TOKEN}"
fi

cd "${WORKSPACE}"
exec node /app/"${ARGS[0]}" "${ARGS[@]:1}"
