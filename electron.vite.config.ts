import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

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
    resolve: {
      alias: { '@shared': resolve('src/shared') }
    },
    plugins: [react()]
  }
})
