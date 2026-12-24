import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The SPA talks only to the governed dashboard API. In dev, vite proxies the
// API to a locally running dashboard (default port 7332). In build, assets are
// emitted with relative base so the dashboard server can host them under /app.
// Note: We use Rollup manualChunks (never React.lazy) so Node SSR observation
// unit tests remain 100% synchronous while keeping every client bundle < 350 kB.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('lucide-react')) {
              return 'vendor-icons';
            }
            if (
              id.includes('/react/') ||
              id.includes('/react-dom/') ||
              id.includes('/react-router') ||
              id.includes('/scheduler/')
            ) {
              return 'vendor-react';
            }
            return 'vendor-core';
          }
          if (
            id.includes('/BrainAndReflexStudio') ||
            id.includes('/OneClickMcpLauncher') ||
            id.includes('/WebMcpConnectPanel') ||
            id.includes('/CloudflareQuickConnect')
          ) {
            return 'mc-studios';
          }
          if (
            id.includes('/ToolPlaygroundModal') ||
            id.includes('/MediaPreviewDeck') ||
            id.includes('/CommandPalette') ||
            id.includes('/screens/Pipelines')
          ) {
            return 'mc-interactive';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: {
      '^/(status|audit|processes|approvals|mission-control|fleet|plugins|marketplace|workspaces|tunnels|tools|capabilities|policy|chatgpt|logs|mcp-hub|mcp-clients|mcp-sessions|cloudflare|brain|autonomy|doctor|events|oauth|undo-vault|pipelines)(/.*)?$':
        'http://127.0.0.1:7332',
    },
  },
});
