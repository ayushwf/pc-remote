import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/** In development the API and WebSocket are proxied, so the app and API share one origin. */
const apiTarget = process.env.PCREMOTE_API_PROXY ?? 'http://localhost:8080';
const proxy = {
  '/api': { target: apiTarget },
  '/ws': { target: apiTarget.replace(/^http/, 'ws'), ws: true },
};

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // A deferred script (not inline) keeps the strict Content-Security-Policy intact.
      injectRegister: 'script-defer',
      includeAssets: ['favicon.svg', 'robots.txt', 'icons/apple-touch-icon.png'],
      manifest: {
        name: 'PC Remote',
        short_name: 'PC Remote',
        description: 'Control your PC from your phone.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#05060b',
        theme_color: '#05060b',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Only the app shell is cached. API calls and the live socket always go to the network.
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/ws\//],
        // The Latin subsets of the bundled Inter font are cached for offline use; other scripts
        // (Cyrillic, Greek, …) load on demand.
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest}', '**/inter-latin-*wght-normal-*.woff2'],
        cleanupOutdatedCaches: true,
      },
    }),
  ],
  server: { port: 5173, strictPort: true, proxy },
  preview: { port: 4173, strictPort: true, proxy },
  build: { outDir: 'dist', sourcemap: true, target: 'es2022' },
});
