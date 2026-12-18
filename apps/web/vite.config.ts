import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

// SSR build (TanStack Start). `pnpm dev` serves it on port 3000.
export default defineConfig({
  server: { port: 3000, strictPort: true },
  resolve: { alias: { '~': fileURLToPath(new URL('./src', import.meta.url)) } },
  plugins: [tailwindcss(), tanstackStart({ srcDirectory: 'src' }), viteReact()],
})
