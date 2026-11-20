// CSV import fallback for accounts SimpleFIN can't reach. Pure (no Node imports).
// Formats:
//   wellsfargo — Wells Fargo "Download account activity" CSV: no header,
//                "MM/DD/YYYY","-12.34","*","","DESCRIPTION"
//   becu       — BECU export: header "Date","No.","Description","Debit","Credit"
//   generic    — any CSV with a header naming a date column, a description/payee column and
//                either an amount column or debit/credit columns
import { parseAmountToCents } from './model.ts'

export interface CsvRow {
  date: string
  amountCents: number
  description: string
}

export interface ParsedCsv {
  format: 'wellsfargo' | 'becu' | 'generic'
  rows: CsvRow[]
  /** Lines that couldn't be read (blank amount, bad date…) */
  skipped: number
}

export class CsvError extends Error {}

/** RFC 4180-ish: quoted fields, doubled quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const out: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const s = text.replace(/^﻿/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.some((f) => f.trim() !== '')) out.push(row)
      row = []
    } else field += c
  }
  row.push(field)
  if (row.some((f) => f.trim() !== '')) out.push(row)
  return out
}

/** MM/DD/YYYY, M/D/YY or YYYY-MM-DD -> YYYY-MM-DD, or null. */
export function parseCsvDate(raw: string): string | null {
  const s = raw.trim()
  let y: number, m: number, d: number
  let mt = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (mt) [y, m, d] = [Number(mt[1]), Number(mt[2]), Number(mt[3])]
  else {
    mt = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s)
    if (!mt) return null
    ;[m, d, y] = [Number(mt[1]), Number(mt[2]), Number(mt[3])]
    if (y < 100) y += 2000
  }
  const dt = new Date(y, m - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function amountOrNull(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === '') return null
  try {
    return parseAmountToCents(raw)
  } catch {
    return null
  }
}

const norm = (h: string): string => h.trim().toLowerCase().replace(/[^a-z]/g, '')

export function parseBankCsv(text: string): ParsedCsv {
  const lines = parseCsv(text)
  if (lines.length === 0) throw new CsvError('The CSV file is empty')
  const first = lines[0]

  // Wells Fargo: no header; the first cell is already a date.
  if (parseCsvDate(first[0] ?? '') && first.length >= 5 && amountOrNull(first[1]) != null) {
    const rows: CsvRow[] = []
    let skipped = 0
    for (const l of lines) {
      const date = parseCsvDate(l[0] ?? '')
      const amount = amountOrNull(l[1])
      const description = (l[4] ?? '').trim()
      if (!date || amount == null) {
        skipped++
        continue
      }
      rows.push({ date, amountCents: amount, description: description || '(no description)' })
    }
    return { format: 'wellsfargo', rows, skipped }
  }

  const header = first.map(norm)
  const find = (...names: string[]): number => header.findIndex((h) => names.includes(h))
  const dateCol = find('date', 'posteddate', 'postingdate', 'transactiondate', 'posted')
  const descCol = find('description', 'payee', 'name', 'merchant', 'memo', 'details')
  const amountCol = find('amount', 'transactionamount')
  const debitCol = find('debit', 'withdrawal', 'withdrawals')
  const creditCol = find('credit', 'deposit', 'deposits')
  if (dateCol < 0 || descCol < 0 || (amountCol < 0 && debitCol < 0 && creditCol < 0)) {
    throw new CsvError('Unrecognized CSV: expected Wells Fargo or BECU format, or a header with Date, Description and Amount (or Debit/Credit)')
  }
  const isBecu = header.includes('no') && debitCol >= 0 && creditCol >= 0 && amountCol < 0
  const rows: CsvRow[] = []
  let skipped = 0
  for (const l of lines.slice(1)) {
    const date = parseCsvDate(l[dateCol] ?? '')
    let amount: number | null
    if (amountCol >= 0) amount = amountOrNull(l[amountCol])
    else {
      const debit = amountOrNull(l[debitCol])
      const credit = amountOrNull(l[creditCol])
      // Debits are money out whether the bank writes them as 45.00 or -45.00.
      amount = debit != null && debit !== 0 ? -Math.abs(debit) : credit != null ? Math.abs(credit) : debit
    }
    const description = (l[descCol] ?? '').trim()
    if (!date || amount == null) {
      skipped++
      continue
    }
    rows.push({ date, amountCents: amount, description: description || '(no description)' })
  }
  return { format: isBecu ? 'becu' : 'generic', rows, skipped }
}
