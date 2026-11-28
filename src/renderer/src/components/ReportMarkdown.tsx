// A small, safe Markdown renderer for Review report notes (the Idea Vault uses Markdown.tsx): headings, lists, fenced code, paragraphs,
// tables (as text), and inline `code`, **bold** and [links](url). Builds React elements (no innerHTML).
import type { ReactNode } from 'react'
import { reportBlocks } from '@shared/review/report-blocks.ts'

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g
  let last = 0
  let i = 0
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const k = `${keyBase}-${i++}`
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>)
    else if (m[2]) out.push(<strong key={k}>{inline(m[2].slice(2, -2), k)}</strong>)
    else if (m[3]) {
      const label = m[3].slice(1, m[3].indexOf(']('))
      out.push(
        <a key={k} href={m[4]} target="_blank" rel="noreferrer">
          {label}
        </a>
      )
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export function ReportMarkdown({ text, className }: { text: string; className?: string }): React.JSX.Element {
  // The block structure comes from a pure parser that can't hang on any input (Forge #335).
  const blocks = reportBlocks(text).map((b, n) => {
    const k = `b${n}`
    if (b.kind === 'code') {
      return (
        <pre key={k} className="md-code">
          {b.text}
        </pre>
      )
    }
    if (b.kind === 'table') {
      return (
        <pre key={k} className="md-code md-table">
          {b.text}
        </pre>
      )
    }
    if (b.kind === 'heading') {
      const Tag = `h${Math.min(b.level + 2, 6)}` as 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag key={k}>{inline(b.text, k)}</Tag>
    }
    if (b.kind === 'list') {
      const children = b.items.map((t, j) => <li key={j}>{inline(t, `${k}-${j}`)}</li>)
      return b.ordered ? <ol key={k}>{children}</ol> : <ul key={k}>{children}</ul>
    }
    return <p key={k}>{inline(b.text, k)}</p>
  })
  return <div className={`markdown${className ? ` ${className}` : ''}`}>{blocks}</div>
}
