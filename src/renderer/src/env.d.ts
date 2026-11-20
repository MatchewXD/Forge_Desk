import type { ForgeApi } from '../../preload/api'

declare global {
  interface Window {
    forge: ForgeApi
  }
}

export {}

declare global {
  /** package.json version this renderer bundle was built from (electron.vite.config.ts › define) */
  const __APP_VERSION__: string
  /** ISO time the renderer bundle was built */
  const __BUILD_DATE__: string
}
