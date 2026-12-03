import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    vueDevTools(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    // Remote testing over Tailscale serve (https://jamesam5.tail7baec.ts.net -> localhost:5173).
    allowedHosts: ['.ts.net'],
    // Project lives on a Windows bind mount — inotify events don't reach the container, so poll.
    watch: { usePolling: true, interval: 300 },
    proxy: {
      // Browser -> API via Vite dev proxy; never hardcode localhost:18080 in frontend code.
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      // LiveKit signaling through the page origin (works over Tailscale serve's HTTPS/WS).
      // Media (UDP 7882 / TCP 7881) goes direct to LiveKit's tailnet IP — see README.
      '/livekit': {
        target: 'http://livekit:7880',
        ws: true,
        rewrite: (path) => path.replace(/^\/livekit/, ''),
      },
    },
  },
})
