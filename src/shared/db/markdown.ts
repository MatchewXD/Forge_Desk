// A small, safe Markdown parser for Idea Vault bodies. Renderer-safe (pure, no imports).
// It returns a tree that the renderer turns into React elements — never HTML strings, so nothing
// in an idea can inject markup. Links are http(s) only.
//
// Supported: # / ## / ### headings, paragraphs (single newlines are line breaks), - / * / + lists,
// 1. lists, > quotes, ``` code blocks, --- rules; inline `code`, **bold** / __bold__,
// *italic* / _italic_, [text](https://…) and bare https:// links, \ escapes.

export type MdInline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'br' }
  | { t: 'strong'; c: MdInline[] }
  | { t: 'em'; c: MdInline[] }
  | { t: 'link'; href: string; c: MdInline[] }

export type MdBlock =
  | { t: 'h'; level: 1 | 2 | 3; c: MdInline[] }
  | { t: 'p'; c: MdInline[] }
  | { t: 'ul'; items: MdInline[][] }
  | { t: 'ol'; start: number; items: MdInline[][] }
  | { t: 'quote'; c: MdInline[] }
  | { t: 'code'; v: string }
  | { t: 'hr' }

const SAFE_URL = /^https?:\/\/\S+$/i

export function parseInline(s: string): MdInline[] {
  const out: MdInline[] = []
  let buf = ''
  const flush = (): void => {
    if (buf) out.push({ t: 'text', v: buf })
    buf = ''
  }
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    const prev = i > 0 ? s[i - 1] : ''
    if (ch === '\\' && i + 1 < s.length && /[\\`*_[\]()#>+.!-]/.test(s[i + 1])) {
      buf += s[i + 1]
      i += 2
      continue
    }
    if (ch === '\n') {
      flush()
      out.push({ t: 'br' })
      i++
      continue
    }
    if (ch === '`') {
      const j = s.indexOf('`', i + 1)
      if (j > i + 1) {
        flush()
        out.push({ t: 'code', v: s.slice(i + 1, j) })
        i = j + 1
        continue
      }
    }
    if ((ch === '*' || ch === '_') && s[i + 1] === ch) {
      const marker = ch + ch
      const j = s.indexOf(marker, i + 2)
      if (j > i + 2 && s[i + 2] !== ' ') {
        flush()
        out.push({ t: 'strong', c: parseInline(s.slice(i + 2, j)) })
        i = j + 2
        continue
      }
    }
    if ((ch === '*' || ch === '_') && s[i + 1] !== ch && s[i + 1] !== ' ' && !(ch === '_' && /\w/.test(prev))) {
      let j = s.indexOf(ch, i + 1)
      // _snake_case_ words: the closing _ must not be followed by a word character
      while (ch === '_' && j > 0 && /\w/.test(s[j + 1] ?? '')) j = s.indexOf(ch, j + 1)
      if (j > i + 1 && s[j - 1] !== ' ') {
        flush()
        out.push({ t: 'em', c: parseInline(s.slice(i + 1, j)) })
        i = j + 1
        continue
      }
    }
    if (ch === '[') {
      const m = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(s.slice(i))
      if (m && SAFE_URL.test(m[2])) {
        flush()
        out.push({ t: 'link', href: m[2], c: parseInline(m[1]) })
        i += m[0].length
        continue
      }
    }
    if ((ch === 'h' || ch === 'H') && !/\w/.test(prev)) {
      const m = /^https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/i.exec(s.slice(i))
      if (m) {
        flush()
        out.push({ t: 'link', href: m[0], c: [{ t: 'text', v: m[0] }] })
        i += m[0].length
        continue
      }
    }
    buf += ch
    i++
  }
  flush()
  return out
}

const UL = /^\s{0,3}[-*+]\s+(.*)$/
const OL = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const FENCE = /^\s{0,3}```/
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/

export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0
  const isBlank = (l: string): boolean => l.trim() === ''
  const startsBlock = (l: string): boolean =>
    HEADING.test(l) || FENCE.test(l) || QUOTE.test(l) || UL.test(l) || OL.test(l) || HR.test(l)

  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) {
      i++
      continue
    }
    if (FENCE.test(line)) {
      const body: string[] = []
      i++
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++])
      i++ // closing fence (or end of text)
      blocks.push({ t: 'code', v: body.join('\n') })
      continue
    }
    if (HR.test(line)) {
      blocks.push({ t: 'hr' })
      i++
      continue
    }
    const h = HEADING.exec(line)
    if (h) {
      blocks.push({ t: 'h', level: Math.min(h[1].length, 3) as 1 | 2 | 3, c: parseInline(h[2]) })
      i++
      continue
    }
    if (QUOTE.test(line)) {
      const body: string[] = []
      while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])![1])
      blocks.push({ t: 'quote', c: parseInline(body.join('\n')) })
      continue
    }
    const ordered = OL.exec(line)
    if (UL.test(line) || ordered) {
      const re = ordered ? OL : UL
      const items: string[] = []
      while (i < lines.length) {
        const l = lines[i]
        const m = re.exec(l)
        if (m) {
          items.push(ordered ? m[2] : m[1])
          i++
        } else if (!isBlank(l) && !startsBlock(l) && /^\s+/.test(l) && items.length) {
          items[items.length - 1] += '\n' + l.trim() // indented continuation line
          i++
        } else break
      }
      const parsed = items.map(parseInline)
      blocks.push(ordered ? { t: 'ol', start: Number(ordered[1]), items: parsed } : { t: 'ul', items: parsed })
      continue
    }
    const para: string[] = []
    while (i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines[i]))) {
      para.push(lines[i++].trim())
    }
    blocks.push({ t: 'p', c: parseInline(para.join('\n')) })
  }
  return blocks
}

function inlineText(c: MdInline[]): string {
  return c
    .map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'br' ? ' ' : inlineText(n.c)))
    .join('')
}

/** Plain text of a Markdown body (for one-line previews). */
export function markdownToPlain(src: string): string {
  return parseMarkdown(src)
    .map((b) =>
      b.t === 'code'
        ? b.v
        : b.t === 'hr'
          ? ''
          : b.t === 'ul' || b.t === 'ol'
            ? b.items.map(inlineText).join(' · ')
            : inlineText(b.c)
    )
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}
