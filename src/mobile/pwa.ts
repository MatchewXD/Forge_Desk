// Installable-PWA pieces of the phone app (Forge #305): the web manifest and the service worker,
// generated at build time (vite.mobile.config.ts) from the list of built files. Pure: no browser or
// Node imports, so test:mobile checks them directly.
//
// The service worker makes the app load offline: on install it caches every built file under a cache
// named after the build, serves them cache-first (navigations get the cached index.html), and deletes
// older builds' caches when it takes over. A new build = a new sw.js, which the browser notices on the
// next open; the page then offers "Reload" (plan section 7: the PWA updates itself on next open).
// Requests to other origins (Supabase) are never touched.

/** Forge Desk's dark theme (src/renderer styles.css: --bg, --accent). */
export const THEME = { background: '#0f1115', accent: '#f08a3c' }

export interface ManifestIcon {
  src: string
  sizes: string
  type: string
  purpose?: string
}

export const ICONS: ManifestIcon[] = [
  { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
]

export function webManifest(): Record<string, unknown> {
  return {
    name: 'Forge Desk',
    short_name: 'Forge Desk',
    description: 'Your Forge Desk board on the phone, offline first.',
    id: './',
    start_url: './',
    scope: './',
    display: 'standalone',
    orientation: 'portrait',
    background_color: THEME.background,
    theme_color: THEME.background,
    icons: ICONS
  }
}

/** Built files the service worker caches up front (everything but itself and source maps). */
export function precacheList(files: string[]): string[] {
  const list = files
    .map((f) => f.replace(/\\/g, '/').replace(/^\.?\//, ''))
    .filter((f) => f && f !== 'sw.js' && !f.endsWith('.map'))
  return ['./', ...Array.from(new Set(list)).sort()]
}

/** The service worker's source for one build. */
export function serviceWorkerSource(version: string, files: string[]): string {
  const cache = `forge-desk-${version}`
  return `// Forge Desk phone app service worker (generated at build time; src/mobile/pwa.ts)
const CACHE = ${JSON.stringify(cache)};
const PRECACHE = ${JSON.stringify(precacheList(files))};
const scope = () => self.registration.scope;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE.map((p) => new URL(p, scope()).href)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('forge-desk-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Supabase and anything else: straight to the network
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE).then((c) => c.match(new URL('./', scope()).href)).then((hit) => hit || fetch(req))
    );
    return;
  }
  event.respondWith(
    caches.open(CACHE).then((c) =>
      c.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok && url.pathname.startsWith(new URL('./assets/', scope()).pathname)) c.put(req, res.clone());
        return res;
      }))
    )
  );
});
`
}
