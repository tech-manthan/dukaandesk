import { defineConfig } from 'vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import { fileURLToPath } from 'node:url'

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url))

// Static SPA for the desktop app (Tauri): plain client bundle, hash routing, relative asset paths,
// so it works from tauri://localhost (or file://) with no server-side routing.
export default defineConfig({
  root: r('./spa'),
  base: './',
  publicDir: r('./public'),
  define: { 'import.meta.env.VITE_SPA': JSON.stringify('1') },
  resolve: { alias: { '~': r('./src') } },
  build: { outDir: r('./dist-spa'), emptyOutDir: true },
  plugins: [
    tailwindcss(),
    tanstackRouter({ target: 'react', routesDirectory: r('./src/routes'), generatedRouteTree: r('./src/routeTree.spa.gen.ts'), autoCodeSplitting: true }),
    viteReact(),
  ],
})
