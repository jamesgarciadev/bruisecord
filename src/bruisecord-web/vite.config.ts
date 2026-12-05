import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    tailwindcss(),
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
    // Remote testing over Tailscale serve (https://<machine>.ts.net -> localhost:5173).
    allowedHosts: ['.ts.net'],
    proxy: {
      // Browser -> API via Vite dev proxy; never hardcode the API port in frontend code.
      '/api': {
        target: 'http://127.0.0.1:5080',
        changeOrigin: true,
      },
      // SignalR gateway (bible §8): /hubs/gateway negotiate + WebSocket.
      '/hubs': {
        target: 'http://127.0.0.1:5080',
        changeOrigin: true,
        ws: true,
      },
      // LiveKit signaling through the page origin (works over Tailscale serve's HTTPS/WS).
      // Media (TCP 7881 / UDP 7882) goes direct to LiveKit's advertised address — see README.
      '/livekit': {
        target: 'http://127.0.0.1:7880',
        ws: true,
        rewrite: (path) => path.replace(/^\/livekit/, ''),
      },
    },
  },
})
