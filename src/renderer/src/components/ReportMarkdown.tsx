// A small, safe Markdown renderer for Review report notes (the Idea Vault uses Markdown.tsx): headings, lists, fenced code, paragraphs,
// and inline `code`, **bold** and [links](url). Builds React elements (no innerHTML).
import type { ReactNode } from 'react'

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

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/

export function ReportMarkdown({ text, className }: { text: string; className?: string }): React.JSX.Element {
  const lines = text.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0
  while (i < lines.length) {
    const line = lines[i]
    const k = `b${key++}`
    if (!line.trim()) {
      i++
      continue
    }
    if (/^```/.test(line.trim())) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i].trim())) body.push(lines[i++])
      i++
      blocks.push(
        <pre key={k} className="md-code">
          {body.join('\n')}
        </pre>
      )
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      const level = Math.min(h[1].length + 2, 6)
      const Tag = `h${level}` as 'h3' | 'h4' | 'h5' | 'h6'
      blocks.push(<Tag key={k}>{inline(h[2], k)}</Tag>)
      i++
      continue
    }
    const li = LIST_ITEM.exec(line)
    if (li) {
      const ordered = /\d/.test(li[2])
      const items: string[] = []
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i])
        if (m && m[1].length < 4) items.push(m[3])
        else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length) items[items.length - 1] += ` ${lines[i].trim()}`
        else break
        i++
      }
      const children = items.map((t, j) => <li key={j}>{inline(t, `${k}-${j}`)}</li>)
      blocks.push(ordered ? <ol key={k}>{children}</ol> : <ul key={k}>{children}</ul>)
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```)/.test(lines[i]) && !LIST_ITEM.test(lines[i])) {
      para.push(lines[i++].trim())
    }
    blocks.push(<p key={k}>{inline(para.join(' '), k)}</p>)
  }
  return <div className={`markdown${className ? ` ${className}` : ''}`}>{blocks}</div>
}
