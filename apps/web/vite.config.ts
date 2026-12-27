import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

const webPort = Number(process.env.WEB_PORT ?? 5360)
const agentPort = Number(process.env.AGENT_PORT ?? 8789)
const commercePort = Number(process.env.COMMERCE_PORT ?? 8787)

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: false,
    proxy: {
      '/api/agent': { target: `http://127.0.0.1:${agentPort}`, changeOrigin: false },
      '/api': { target: `http://127.0.0.1:${commercePort}`, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
