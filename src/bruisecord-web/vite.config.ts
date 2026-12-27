import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'
import tailwindcss from '@tailwindcss/vite'

// Local HTTPS for LAN / mobile testing: browsers refuse getUserMedia on plain http from
// non-localhost origins, so the mic can never be granted over http://<LAN-IP>:5173. Certs
// are generated once with mkcert into deploy/certs/ (gitignored); without them the dev
// server stays plain http, so fresh checkouts and CI are unaffected.
const certDir = path.join(
  fileURLToPath(new URL('.', import.meta.url)),
  '..',
  '..',
  'deploy',
  'certs',
)
const keyFile = path.join(certDir, 'dev-key.pem')
const certFile = path.join(certDir, 'dev-cert.pem')
const https =
  fs.existsSync(keyFile) && fs.existsSync(certFile)
    ? { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }
    : undefined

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
    // This machine only. The dev server serves any file in the workspace (/@fs/...), secrets
    // included, so never expose it: not on 0.0.0.0, not through `tailscale serve`. For other
    // devices use `vite build` + `vite preview`, which serves dist/ and inherits these settings.
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // Remote testing over Tailscale serve (https://<machine>.ts.net -> localhost:5173).
    allowedHosts: ['.ts.net'],
    https,
    proxy: {
      // Browser -> API via Vite dev proxy; never hardcode the API port in frontend code.
      '/api': {
        target: 'http://127.0.0.1:5080',
        changeOrigin: true,
        xfwd: true, // pass on the client's address: the API rate-limits logins per address
      },
      // SignalR gateway (bible §8): /hubs/gateway negotiate + WebSocket.
      '/hubs': {
        target: 'http://127.0.0.1:5080',
        changeOrigin: true,
        ws: true,
        xfwd: true,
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
  preview: { port: 5173 }, // same address as dev; host, https and proxies come from `server`
  // Unit tests (vitest + jsdom) — bible §16: "unit tests for domain rules".
  test: {
    environment: 'jsdom',
    include: ['src/**/*.{test,spec}.ts'],
  },
})
