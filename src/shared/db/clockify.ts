// Reading a Clockify "Detailed report" export (CSV or Excel) into plain entries.
// Node-only (node:zlib for .xlsx). No database access: TimeRepository.importClockify() stores them.
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { inflateRawSync } from 'node:zlib'

/** One time entry read from a Clockify export. */
export interface ClockifyEntry {
  project: string
  client: string
  task: string
  description: string
  /** Comma-separated tag names ('' = none) */
  tags: string
  /** null when the export has no Billable column */
  billable: boolean | null
  start: Date
  end: Date
}

export interface ClockifyParseResult {
  entries: ClockifyEntry[]
  warnings: string[]
}

/** Text name used for entries without a Clockify project. */
export const CLOCKIFY_NO_PROJECT = '(No project)'

// ---------- CSV ----------

/** RFC 4180 CSV (quoted fields, "" escapes, CRLF/LF). Detects ; or tab as the separator when used. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '')
  const firstLine = src.slice(0, src.search(/\r?\n|$/))
  const count = (ch: string): number => firstLine.split(ch).length - 1
  const sep = [',', ';', '\t'].reduce((best, ch) => (count(ch) > count(best) ? ch : best), ',')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"' && field === '') quoted = true
    else if (c === sep) {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''))
}

// ---------- XLSX (first worksheet, values only) ----------

/** Minimal .xlsx reader: unzips the workbook and returns the first sheet's cells as text. */
export function readXlsx(buf: Buffer): string[][] {
  const files = unzip(buf)
  const text = (name: string): string | null => {
    const b = files.get(name)
    return b ? b.toString('utf8') : null
  }
  const shared: string[] = []
  const sst = text('xl/sharedStrings.xml')
  if (sst) {
    for (const si of sst.match(/<si\b[\s\S]*?<\/si>/g) ?? []) shared.push(xmlText(si))
  }
  const sheetName =
    [...files.keys()]
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]))[0] ?? null
  if (!sheetName) throw new Error('No worksheet found in the Excel file')
  const sheet = text(sheetName)!
  const rows: string[][] = []
  for (const rowXml of sheet.match(/<row\b[\s\S]*?<\/row>/g) ?? []) {
    const row: string[] = []
    for (const m of rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = m[1]
      const body = m[2] ?? ''
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1]
      const col = ref ? colIndex(ref) : row.length
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1]
      let value = ''
      if (type === 'inlineStr') value = xmlText(body)
      else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
        value = type === 's' ? (shared[Number(v)] ?? '') : unescapeXml(v)
      }
      while (row.length < col) row.push('')
      row[col] = value
    }
    if (row.some((f) => f.trim() !== '')) rows.push(row)
  }
  return rows
}

function colIndex(letters: string): number {
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
}

/** Concatenated text of every <t> in an XML fragment (rich-text runs included). */
function xmlText(xml: string): string {
  return [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join('')
}

/** Read every file of a zip archive (stored or deflated entries). */
function unzip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('Not a valid Excel (.xlsx) file')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out = new Map<string, Buffer>()
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt .xlsx (central directory)')
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) out.set(name, data)
    else if (method === 8) out.set(name, inflateRawSync(data))
  }
  return out
}

// ---------- Clockify rows → entries ----------

const COLS = {
  project: ['project'],
  client: ['client'],
  description: ['description'],
  task: ['task'],
  tags: ['tags'],
  billable: ['billable'],
  startDate: ['start date'],
  startTime: ['start time'],
  endDate: ['end date'],
  endTime: ['end time'],
  durationH: ['duration (h)'],
  durationDec: ['duration (decimal)']
} as const

type DateOrder = 'ymd' | 'mdy' | 'dmy'

/**
 * Turn the rows of a Clockify Detailed report (header row first) into entries. Dates may be
 * MM/DD/YYYY (US default), DD/MM/YYYY (detected when a first part is > 12), DD.MM.YYYY or
 * YYYY-MM-DD; times 12- or 24-hour. Excel exports may hold date/time serial numbers instead.
 * Times are read in this computer's time zone, like the export shows them.
 */
export function parseClockifyRows(rows: string[][]): ClockifyParseResult {
  const warnings: string[] = []
  if (rows.length === 0) return { entries: [], warnings: ['The file is empty'] }
  const header = rows[0].map((h) => h.trim().toLowerCase())
  const col = (names: readonly string[]): number => header.findIndex((h) => names.includes(h))
  const idx = Object.fromEntries(Object.entries(COLS).map(([k, names]) => [k, col(names)])) as Record<keyof typeof COLS, number>
  if (idx.startDate < 0 || idx.startTime < 0) {
    throw new Error(
      'This doesn\'t look like a Clockify Detailed report: it needs "Start Date" and "Start Time" columns. ' +
        'In Clockify open Reports › Detailed, pick the date range and use Export › Save as CSV (or Excel).'
    )
  }
  const cell = (r: string[], i: number): string => (i >= 0 ? (r[i] ?? '').trim() : '')
  const body = rows.slice(1)
  const order = detectDateOrder(body.flatMap((r) => [cell(r, idx.startDate), cell(r, idx.endDate)]))
  const entries: ClockifyEntry[] = []
  body.forEach((r, n) => {
    const line = n + 2
    const start = toDate(cell(r, idx.startDate), cell(r, idx.startTime), order)
    if (!start) {
      warnings.push(`Row ${line}: couldn't read the start "${cell(r, idx.startDate)} ${cell(r, idx.startTime)}"`)
      return
    }
    let end = idx.endDate >= 0 || idx.endTime >= 0
      ? toDate(cell(r, idx.endDate) || cell(r, idx.startDate), cell(r, idx.endTime), order)
      : null
    if (!end) {
      const secs = parseDuration(cell(r, idx.durationH), cell(r, idx.durationDec))
      if (secs !== null) end = new Date(start.getTime() + secs * 1000)
    }
    if (!end) {
      warnings.push(`Row ${line}: no end time or duration`)
      return
    }
    // An entry over midnight exported with only the start date.
    if (end < start && idx.endDate < 0) end = new Date(end.getTime() + 86_400_000)
    if (end < start) {
      warnings.push(`Row ${line}: ends before it starts`)
      return
    }
    entries.push({
      project: cell(r, idx.project) || CLOCKIFY_NO_PROJECT,
      client: cell(r, idx.client),
      task: cell(r, idx.task),
      description: cell(r, idx.description),
      tags: cell(r, idx.tags),
      billable: idx.billable >= 0 ? parseBillable(cell(r, idx.billable)) : null,
      start,
      end
    })
  })
  return { entries, warnings }
}

/** Read a Clockify export file: .csv (or .txt) or .xlsx. */
export function parseClockifyFile(path: string): ClockifyParseResult {
  const ext = extname(path).toLowerCase()
  const buf = readFileSync(path)
  if (ext === '.xls') throw new Error('Old .xls files are not supported. Export as CSV or .xlsx instead.')
  const rows = ext === '.xlsx' ? readXlsx(buf) : parseCsv(buf.toString('utf8'))
  return parseClockifyRows(rows)
}

function parseBillable(v: string): boolean | null {
  const s = v.trim().toLowerCase()
  if (['yes', 'true', '1', 'y', 'ja', 'oui', 'sí', 'si'].includes(s)) return true
  if (['no', 'false', '0', 'n', 'nein', 'non'].includes(s)) return false
  return null
}

function detectDateOrder(samples: string[]): DateOrder {
  let dmy = false
  for (const s of samples) {
    if (/^\d{4}-\d{1,2}-\d{1,2}/.test(s)) return 'ymd'
    if (/^\d{1,2}\.\d{1,2}\.\d{4}/.test(s)) return 'dmy'
    const m = /^(\d{1,2})\/(\d{1,2})\/\d{4}/.exec(s)
    if (m && Number(m[1]) > 12) dmy = true
  }
  return dmy ? 'dmy' : 'mdy'
}

const EXCEL_EPOCH = Date.UTC(1899, 11, 30)

function toDate(dateStr: string, timeStr: string, order: DateOrder): Date | null {
  let y: number, mo: number, d: number
  let fromSerial = 0
  if (/^\d+(\.\d+)?$/.test(dateStr)) {
    // Excel serial date (days since 1899-12-30), maybe with a time fraction.
    const serial = Number(dateStr)
    const utc = new Date(EXCEL_EPOCH + Math.floor(serial) * 86_400_000)
    ;[y, mo, d] = [utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate()]
    fromSerial = Math.round((serial % 1) * 86_400)
  } else {
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(dateStr)
    const other = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(dateStr)
    if (iso) [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    else if (other) {
      const [a, b] = [Number(other[1]), Number(other[2])]
      ;[y, mo, d] = order === 'dmy' ? [Number(other[3]), b, a] : [Number(other[3]), a, b]
    } else return null
    // "2026-11-03 14:05" style: time inside the date cell.
    if (!timeStr) timeStr = dateStr.replace(/^\S+\s*/, '')
  }
  let secs = fromSerial
  if (timeStr) {
    const t = parseTime(timeStr)
    if (t === null) return null
    secs = t
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const out = new Date(y, mo - 1, d, 0, 0, 0)
  out.setSeconds(secs)
  return Number.isNaN(out.getTime()) ? null : out
}

/** Seconds after midnight from "14:05", "2:05:09 PM", or an Excel time fraction "0.5". */
function parseTime(s: string): number | null {
  if (/^0?\.\d+$|^0$/.test(s)) return Math.round(Number(s) * 86_400)
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])?\.?[Mm]?\.?$/.exec(s.trim())
  if (!m) return null
  let h = Number(m[1])
  const ap = m[4]?.toLowerCase()
  if (ap === 'p' && h < 12) h += 12
  if (ap === 'a' && h === 12) h = 0
  if (h > 23) return null
  return h * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0)
}

function parseDuration(hms: string, decimal: string): number | null {
  const m = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(hms)
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0)
  const n = Number(decimal.replace(',', '.'))
  return decimal && Number.isFinite(n) ? Math.round(n * 3600) : null
}

/** Identity of an imported entry, so importing the same export twice adds nothing. */
export function clockifyKey(e: ClockifyEntry): string {
  return `clockify|${e.start.toISOString()}|${e.end.toISOString()}|${e.project}|${e.task}|${e.description}`
}
