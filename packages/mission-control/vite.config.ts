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
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id: string): string | undefined {
          const norm = id.replaceAll('\\', '/');
          if (norm.includes('node_modules')) {
            if (norm.includes('lucide-react')) {
              return 'vendor-icons';
            }
            if (
              norm.includes('/react/') ||
              norm.includes('/react-dom/') ||
              norm.includes('/react-router') ||
              norm.includes('/scheduler/')
            ) {
              return 'vendor-react';
            }
            return 'vendor-core';
          }
          if (
            norm.includes('/BrainAndReflexStudio') ||
            norm.includes('/OneClickMcpLauncher') ||
            norm.includes('/WebMcpConnectPanel') ||
            norm.includes('/CloudflareQuickConnect')
          ) {
            return 'mc-studios';
          }
          if (
            norm.includes('/ToolPlaygroundModal') ||
            norm.includes('/MediaPreviewDeck') ||
            norm.includes('/CommandPalette') ||
            norm.includes('/screens/Pipelines')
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
