import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Shown in the sidebar footer (Forge #175): the version this bundle was built from, and when.
const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }

export default defineConfig({
  main: {
    build: {
      // The Anthropic SDK is bundled into the main process (the installer ships no node_modules).
      externalizeDeps: { exclude: ['@anthropic-ai/sdk'] },
      rollupOptions: { external: ['node:sqlite'] }
    }
  },
  preload: {},
  renderer: {
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __BUILD_DATE__: JSON.stringify(new Date().toISOString())
    },
    resolve: {
      alias: { '@shared': resolve('src/shared') }
    },
    plugins: [react()]
  }
})
