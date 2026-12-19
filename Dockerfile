# syntax=docker/dockerfile:1.7

# ==============================================================================
# FolderForge Self-Host Dockerfile (Node 22 + Mission Control + HTTP MCP)
# Multi-stage build with optional Playwright Chromium & Xvfb support.
# ==============================================================================

FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install build dependencies for native modules if needed
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Copy root and workspace package manifests first for layer caching
COPY package.json package-lock.json tsconfig.json ./
COPY packages/adapter-godot/package.json packages/adapter-godot/tsconfig.json ./packages/adapter-godot/
COPY packages/mission-control/package.json packages/mission-control/package-lock.json packages/mission-control/tsconfig.json packages/mission-control/vite.config.ts ./packages/mission-control/

RUN npm ci --no-audit --no-fund \
    && npm --prefix packages/mission-control ci --no-audit --no-fund

# Copy full source and build everything (adapter-godot, mission-control SPA, main server)
COPY src ./src
COPY packages ./packages
COPY scripts ./scripts
COPY addons ./addons
COPY examples ./examples
COPY compatibility ./compatibility

RUN npm run build \
    && npm prune --omit=dev

# ------------------------------------------------------------------------------
# Runtime Stage
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

ARG INSTALL_PLAYWRIGHT_CHROMIUM=true
ARG INSTALL_MEDIA_TOOLS=false

ENV NODE_ENV=production \
    FOLDERFORGE_WORKSPACE=/workspace \
    FOLDERFORGE_HOST=0.0.0.0 \
    FOLDERFORGE_HTTP_PORT=7410 \
    FOLDERFORGE_DASHBOARD_HOST=0.0.0.0 \
    FOLDERFORGE_DASHBOARD_PORT=7420 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Base runtime tools + Xvfb for headless GUI/browser workflows
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    ripgrep \
    xvfb \
    tini \
    && if [ "$INSTALL_MEDIA_TOOLS" = "true" ]; then \
        apt-get install -y --no-install-recommends ffmpeg libreoffice-core inkscape; \
    fi \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/packages/adapter-godot/dist ./packages/adapter-godot/dist
COPY --from=builder /app/packages/adapter-godot/package.json ./packages/adapter-godot/package.json
COPY --from=builder /app/examples ./examples
COPY --from=builder /app/addons ./addons
COPY scripts/self-host-entrypoint.sh /usr/local/bin/folderforge-entrypoint.sh

RUN chmod +x /usr/local/bin/folderforge-entrypoint.sh \
    && mkdir -p /workspace /ms-playwright /data/folderforge \
    && if [ "$INSTALL_PLAYWRIGHT_CHROMIUM" = "true" ] && [ -x /app/node_modules/.bin/playwright ]; then \
        /app/node_modules/.bin/playwright install --with-deps chromium || true; \
    fi

EXPOSE 7410 7420

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${FOLDERFORGE_DASHBOARD_PORT}/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/folderforge-entrypoint.sh"]
