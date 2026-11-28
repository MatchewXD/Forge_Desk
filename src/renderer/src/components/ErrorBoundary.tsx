// Error boundaries (Forge #334): a render error in one page (or the app shell) shows "Something went
// wrong on this page" with Reload / Try again instead of unmounting the whole app (React 19 leaves an
// empty window, one solid colour, that ignores clicks). The error is written to the crash log.
import { Component, type ReactNode } from 'react'

interface Props {
  /** The page (sidebar view) or "app", for the log */
  name: string
  children: ReactNode
}

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }): void {
    try {
      void window.forge.reportRendererError({
        page: this.props.name,
        message: error?.message ?? String(error),
        stack: `${error?.stack ?? ''}\n${info?.componentStack ?? ''}`.trim()
      })
    } catch {
      // logging must never make it worse
    }
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="error-boundary" role="alert">
        <h2>Something went wrong on this page</h2>
        <p className="muted">
          {this.props.name === 'app' ? 'Forge Desk' : `The ${this.props.name} page`} hit an error and stopped drawing. The rest of the app
          still works; the details are in the crash log.
        </p>
        <pre className="error-boundary-message">{error.message}</pre>
        <div className="review-actions">
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            Reload
          </button>
          <button type="button" className="btn ghost" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
        </div>
      </div>
    )
  }
}

/** Test launches only: throws while rendering, to check the boundary (window.__forgeTest.crash). */
export function TestCrash(): ReactNode {
  throw new Error('Forge test launch: deliberate page error (Forge #334)')
}
