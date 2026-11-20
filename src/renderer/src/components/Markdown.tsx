import { useMemo } from 'react'
import { parseMarkdown, type MdInline } from '@shared/db/markdown.ts'

/** Renders Markdown as React elements (never as HTML), using the safe parser in shared/db/markdown.ts. */
export function Markdown(props: { source: string; className?: string }): React.JSX.Element {
  const blocks = useMemo(() => parseMarkdown(props.source), [props.source])
  return (
    <div className={`md${props.className ? ` ${props.className}` : ''}`}>
      {blocks.map((b, i) => {
        switch (b.t) {
          case 'h':
            return b.level === 1 ? (
              <h3 key={i}>{inline(b.c)}</h3>
            ) : b.level === 2 ? (
              <h4 key={i}>{inline(b.c)}</h4>
            ) : (
              <h5 key={i}>{inline(b.c)}</h5>
            )
          case 'p':
            return <p key={i}>{inline(b.c)}</p>
          case 'quote':
            return <blockquote key={i}>{inline(b.c)}</blockquote>
          case 'code':
            return (
              <pre key={i}>
                <code>{b.v}</code>
              </pre>
            )
          case 'hr':
            return <hr key={i} />
          case 'ul':
            return (
              <ul key={i}>
                {b.items.map((it, j) => (
                  <li key={j}>{inline(it)}</li>
                ))}
              </ul>
            )
          case 'ol':
            return (
              <ol key={i} start={b.start}>
                {b.items.map((it, j) => (
                  <li key={j}>{inline(it)}</li>
                ))}
              </ol>
            )
        }
      })}
    </div>
  )
}

function inline(nodes: MdInline[]): React.ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.v
      case 'code':
        return <code key={i}>{n.v}</code>
      case 'br':
        return <br key={i} />
      case 'strong':
        return <strong key={i}>{inline(n.c)}</strong>
      case 'em':
        return <em key={i}>{inline(n.c)}</em>
      case 'link':
        // Opens in the default browser via the main window's window-open handler.
        return (
          <a key={i} href={n.href} target="_blank" rel="noreferrer">
            {inline(n.c)}
          </a>
        )
    }
  })
}
