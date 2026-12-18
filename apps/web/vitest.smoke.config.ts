// Browser-like smoke run of the real app against a running API (not part of `pnpm test`):
//   pnpm smoke   (needs the Go API on VITE_API_URL, default http://localhost:8080)
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins: [react()],
  define: { 'import.meta.env.VITE_SPA': JSON.stringify('1') },
  resolve: { alias: { '~': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: { include: ['smoke/**/*.smoke.tsx'], environment: 'jsdom', testTimeout: 30_000, hookTimeout: 30_000, css: false, fileParallelism: false },
})
