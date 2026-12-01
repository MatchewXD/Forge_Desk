// Phone app (Forge #305, docs/SYNC_PLAN.md section 12): a separate Vite app in src/mobile, built into
// dist-mobile/ (static files; deployed by task 10). `npm run dev:mobile` serves it on localhost only.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { serviceWorkerSource, webManifest } from './src/mobile/pwa.ts'
import { SUPABASE_ANY, contentSecurityPolicy, metaContentSecurityPolicy, supabaseOrigin, vercelHeaders } from './src/mobile/deploy.ts'

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }
const outDir = resolve('dist-mobile')

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? listFiles(p) : [relative(outDir, p).replace(/\\/g, '/')]
  })
}

/** Web manifest (dev + build) and, after a build, the service worker with every built file precached. */
function pwa(): Plugin {
  const manifest = JSON.stringify(webManifest(), null, 2)
  return {
    name: 'forge-desk-pwa',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.endsWith('/manifest.webmanifest')) return next()
        res.setHeader('Content-Type', 'application/manifest+json')
        res.end(manifest)
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: manifest })
    },
    closeBundle() {
      // Runs for the worker bundle too; only the main build has index.html.
      let files: string[]
      try {
        files = listFiles(outDir)
      } catch {
        return
      }
      if (!files.includes('index.html')) return
      const version = `${pkg.version}-${Date.now().toString(36)}`
      writeFileSync(join(outDir, 'sw.js'), serviceWorkerSource(version, files))
    }
  }
}

/**
 * Forge #308: a production build with VITE_SUPABASE_URL set (the Vercel build) gets a CSP <meta> tag
 * allowing only that Supabase project, on top of vercel.json's header (src/mobile/deploy.ts).
 */
function csp(supabaseUrl: string | undefined, android: boolean): Plugin {
  return {
    name: 'forge-desk-csp',
    apply: 'build',
    transformIndexHtml() {
      const content = metaContentSecurityPolicy(supabaseUrl, { android })
      if (!content) return []
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content }, injectTo: 'head-prepend' }]
    }
  }
}

/** `vite preview` sends the same headers as Vercel, so the CSP can be tried on localhost. */
function previewHeaders(supabaseUrl: string | undefined): Record<string, string> {
  const all = Object.fromEntries(vercelHeaders()[0].headers.map((h) => [h.key, h.value]))
  all['Content-Security-Policy'] = contentSecurityPolicy(supabaseOrigin(supabaseUrl) ?? SUPABASE_ANY)
  return all
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, resolve('.'), 'VITE_')
  return {
    root: resolve('src/mobile'),
    base: './',
    publicDir: resolve('src/mobile/public'),
    envDir: resolve('.'),
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    // `--mode android` = the build inside the APK (Forge #359, scripts/android-apk.ts); same code.
    plugins: [react(), pwa(), csp(env.VITE_SUPABASE_URL, mode === 'android')],
    // sqlite-wasm finds its .wasm file next to its module; pre-bundling would move it.
    optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
    worker: { format: 'es' },
    server: { host: 'localhost', port: 5174, strictPort: false },
    preview: { host: 'localhost', port: 4174, headers: previewHeaders(env.VITE_SUPABASE_URL) },
    build: { outDir, emptyOutDir: true, target: 'es2022', sourcemap: false }
  }
})
