// Phone app entry (Forge #305): the database worker, the service worker (production builds only) and
// the React shell.
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import './styles.css'

function registerServiceWorker(onUpdate: () => void): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
  const hadController = !!navigator.serviceWorker.controller
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The first install takes control silently; a later one is a new version.
    if (hadController) onUpdate()
  })
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err: unknown) => console.warn('Service worker not registered', err))
  })
}

const worker = new Worker(new URL('../db/worker.ts', import.meta.url), { type: 'module', name: 'forge-desk-db' })
let markUpdate: () => void = () => undefined
registerServiceWorker(() => markUpdate())

createRoot(document.getElementById('root')!).render(<App worker={worker} onUpdateReady={(fn) => (markUpdate = fn)} />)
