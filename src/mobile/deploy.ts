// Hosting rules for the phone app (Forge #308, docs/SYNC_PLAN.md section 13 task 10): the
// Content-Security-Policy and the headers / rewrites that vercel.json carries. Pure: no browser or
// Node imports, so test:mobile checks that vercel.json matches it.
//
// Two policies, which the browser applies together (a request must pass both):
// - The **header** in vercel.json. vercel.json is static and can't read env vars, so it allows Supabase
//   project hosts in general (`https://*.supabase.co`) and nothing else outside the app itself.
// - A **<meta> tag** that the build adds to index.html when VITE_SUPABASE_URL is set (the Vercel build):
//   it allows only that one project URL. So the deployed app can talk to exactly one server.
// `'wasm-unsafe-eval'` is what sqlite-wasm needs to compile its .wasm file; nothing else is relaxed:
// no inline scripts, no eval, no other origins.

/** What vercel.json's CSP header allows for Supabase (any project; the meta tag narrows it). */
export const SUPABASE_ANY = 'https://*.supabase.co'

/** The origin (scheme + host) of a Supabase project URL, or null when it isn't a usable https URL. */
export function supabaseOrigin(url: string | undefined | null): string | null {
  if (!url) return null
  try {
    const u = new URL(url.trim())
    if (u.protocol !== 'https:' || !u.hostname) return null
    return u.origin
  } catch {
    return null
  }
}

/**
 * The phone app's CSP. `supabase` = the one server it may talk to (an origin, or SUPABASE_ANY).
 * `meta: true` leaves out what a <meta> CSP can't carry (frame-ancestors).
 */
export function contentSecurityPolicy(supabase: string, opts: { meta?: boolean; connect?: readonly string[] } = {}): string {
  const directives: [string, string][] = [
    ['default-src', "'self'"],
    ['script-src', "'self' 'wasm-unsafe-eval'"],
    ['style-src', "'self'"],
    // Forge #361: Watch later thumbnails (YouTube's image host only; nothing else outside the app).
    ['img-src', "'self' data: blob: https://i.ytimg.com"],
    ['font-src', "'self'"],
    ['connect-src', ["'self'", supabase, ...(opts.connect ?? [])].join(' ')],
    ['worker-src', "'self'"],
    ['manifest-src', "'self'"],
    ['object-src', "'none'"],
    ['base-uri', "'self'"],
    ['form-action', "'self'"]
  ]
  if (!opts.meta) directives.push(['frame-ancestors', "'none'"])
  return directives.map(([k, v]) => `${k} ${v}`).join('; ')
}

/**
 * The Android app (Forge #359, `--mode android`) also asks GitHub's API for a newer APK
 * (src/mobile/app/native.ts); the web app never does, so only that build allows it.
 */
export const ANDROID_EXTRA_CONNECT: readonly string[] = ['https://api.github.com']

/** The <meta> CSP the build puts first in <head> (exactly one Supabase project), or null without a URL. */
export function metaContentSecurityPolicy(supabaseUrl: string | undefined | null, opts: { android?: boolean } = {}): string | null {
  const origin = supabaseOrigin(supabaseUrl)
  return origin ? contentSecurityPolicy(origin, { meta: true, connect: opts.android ? ANDROID_EXTRA_CONNECT : [] }) : null
}

export interface VercelHeader {
  source: string
  headers: { key: string; value: string }[]
}

/** Revalidate on every load: the service worker, the page and the manifest must never be stale. */
export const NO_CACHE = 'no-cache, no-store, must-revalidate'
/** Vite's hashed build files never change under the same name. */
export const IMMUTABLE = 'public, max-age=31536000, immutable'

/** The `headers` section of vercel.json. */
export function vercelHeaders(): VercelHeader[] {
  return [
    {
      source: '/(.*)',
      headers: [
        { key: 'Content-Security-Policy', value: contentSecurityPolicy(SUPABASE_ANY) },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' }
      ]
    },
    { source: '/assets/(.*)', headers: [{ key: 'Cache-Control', value: IMMUTABLE }] },
    {
      source: '/sw.js',
      headers: [
        { key: 'Cache-Control', value: NO_CACHE },
        { key: 'Service-Worker-Allowed', value: '/' }
      ]
    },
    { source: '/manifest.webmanifest', headers: [{ key: 'Cache-Control', value: NO_CACHE }, { key: 'Content-Type', value: 'application/manifest+json' }] },
    { source: '/index.html', headers: [{ key: 'Cache-Control', value: NO_CACHE }] },
    { source: '/', headers: [{ key: 'Cache-Control', value: NO_CACHE }] }
  ]
}

/**
 * SPA fallback: any path that isn't a built file gets index.html. Vercel serves real files first, and
 * the build's own folders / files are left out, so a missing script answers 404 instead of HTML (the
 * service worker would otherwise cache a page as a script).
 */
export const SPA_REWRITE = {
  source: '/((?!assets/|icons/|sw\\.js|manifest\\.webmanifest).*)',
  destination: '/index.html'
}

/** The whole vercel.json (the repo's file must equal this; test:mobile checks it). */
export function vercelConfig(): Record<string, unknown> {
  return {
    $schema: 'https://openapi.vercel.sh/vercel.json',
    framework: null,
    installCommand: 'ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci',
    buildCommand: 'npm run build:mobile',
    outputDirectory: 'dist-mobile',
    rewrites: [SPA_REWRITE],
    headers: vercelHeaders()
  }
}
