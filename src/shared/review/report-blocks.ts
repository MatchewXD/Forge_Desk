// Block structure of a Review report note (Forge #335): what components/ReportMarkdown.tsx renders.
// Pure and renderer-safe. Every loop step consumes at least one line, so no input can hang the page
// (a list item indented 4+ spaces at the start of a block used to loop forever and freeze the Review
// page, which also failed `npm run test:launch` and so every Forge Desk merge).

export type ReportBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'table'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'para'; text: string }

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const TABLE_ROW = /^\s*\|.*\|\s*$/

export function reportBlocks(text: string): ReportBlock[] {
  const lines = text.split(/\r?\n/)
  const blocks: ReportBlock[] = []
  let i = 0
  while (i < lines.length) {
    const start = i
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    if (/^```/.test(line.trim())) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i].trim())) body.push(lines[i++])
      i++
      blocks.push({ kind: 'code', text: body.join('\n') })
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      blocks.push({ kind: 'heading', level: h[1].length, text: h[2] })
      i++
      continue
    }
    if (TABLE_ROW.test(line)) {
      const rows: string[] = []
      while (i < lines.length && TABLE_ROW.test(lines[i])) rows.push(lines[i++].trim())
      blocks.push({ kind: 'table', text: rows.join('\n') })
      continue
    }
    const li = LIST_ITEM.exec(line)
    if (li) {
      const ordered = /\d/.test(li[2])
      const base = li[1].length
      const items: string[] = []
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i])
        // The first item always starts the list (however deep it is indented); later items up to
        // 3 spaces deeper than it are siblings, deeper lines continue the item before them.
        if (m && (items.length === 0 || m[1].length < base + 4)) items.push(m[3])
        else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length && !TABLE_ROW.test(lines[i])) items[items.length - 1] += ` ${lines[i].trim()}`
        else break
        i++
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```)/.test(lines[i]) && !LIST_ITEM.test(lines[i]) && !TABLE_ROW.test(lines[i])) {
      para.push(lines[i++].trim())
    }
    if (para.length) blocks.push({ kind: 'para', text: para.join(' ') })
    // Never stand still: anything not consumed above becomes text.
    if (i === start) blocks.push({ kind: 'para', text: lines[i++].trim() })
  }
  return blocks
}
