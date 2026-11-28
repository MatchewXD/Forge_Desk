import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* Forge #334: an error in the app shell shows a message + Reload instead of an empty window. */}
    <ErrorBoundary name="app">
      <App />
    </ErrorBoundary>
  </StrictMode>
)
