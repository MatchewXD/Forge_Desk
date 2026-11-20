// MIME helpers for the read-only Email page (Node-only: uses Buffer).
// Encoded-word headers (RFC 2047), transfer encodings, charsets, IMAP ENVELOPE and BODYSTRUCTURE,
// and HTML -> plain text for previews.
import { str, type ImapValue } from './imap.ts'

/** Decode bytes in a charset; unknown charsets fall back to UTF-8. */
export function decodeCharset(bytes: Buffer, charset: string | null | undefined): string {
  const cs = (charset || 'utf-8').trim().toLowerCase()
  try {
    return new TextDecoder(cs === 'us-ascii' || cs === 'ascii' ? 'utf-8' : cs).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** Decode quoted-printable to bytes (soft line breaks removed). */
export function decodeQuotedPrintable(input: string): Buffer {
  const s = input.replace(/=\r?\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      const code = s.charCodeAt(i)
      if (code < 256) bytes.push(code)
      else bytes.push(...Buffer.from(c, 'utf8'))
    }
  }
  return Buffer.from(bytes)
}

/** Undo a Content-Transfer-Encoding. */
export function decodeTransfer(body: Buffer, encoding: string | null | undefined): Buffer {
  const enc = (encoding || '7bit').toLowerCase()
  if (enc === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body.toString('latin1'))
  return body
}

/** Decode RFC 2047 encoded words (=?charset?B|Q?...?=) in a header value. */
export function decodeWords(value: string): string {
  if (!value.includes('=?')) return value
  // Whitespace between two adjacent encoded words is dropped.
  const joined = value.replace(/(\?=)\s+(=\?)/g, '$1$2')
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset: string, enc: string, text: string) => {
    const cs = charset.split('*')[0]
    const bytes =
      enc.toUpperCase() === 'B'
        ? Buffer.from(text, 'base64')
        : decodeQuotedPrintable(text.replace(/_/g, ' '))
    return decodeCharset(bytes, cs)
  })
}

export interface Address {
  name: string
  address: string
}

/** IMAP ENVELOPE address list -> addresses. */
function envelopeAddresses(v: ImapValue | undefined): Address[] {
  if (!Array.isArray(v)) return []
  const out: Address[] = []
  for (const a of v) {
    if (!Array.isArray(a)) continue
    const mailbox = str(a[2])
    const host = str(a[3])
    if (!mailbox) continue // group syntax markers
    out.push({ name: decodeWords(str(a[0])).trim(), address: host ? `${mailbox}@${host}` : mailbox })
  }
  return out
}

export interface Envelope {
  subject: string
  from: Address | null
  to: Address[]
  cc: Address[]
  date: string | null
}

/** IMAP ENVELOPE: (date subject from sender reply-to to cc bcc in-reply-to message-id) */
export function parseEnvelope(v: ImapValue | undefined): Envelope {
  const e = Array.isArray(v) ? v : []
  return {
    date: str(e[0]) || null,
    subject: decodeWords(str(e[1])).replace(/\s+/g, ' ').trim(),
    from: envelopeAddresses(e[2])[0] ?? null,
    to: envelopeAddresses(e[5]),
    cc: envelopeAddresses(e[6])
  }
}

export const formatAddresses = (list: Address[]): string =>
  list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ')

/** A leaf part of a message, from BODYSTRUCTURE. */
export interface MimePart {
  /** IMAP section number, e.g. "1", "1.2" */
  part: string
  /** e.g. text/plain (lower case) */
  type: string
  charset: string | null
  encoding: string
  size: number
  filename: string | null
  attachment: boolean
}

function paramList(v: ImapValue | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!Array.isArray(v)) return out
  for (let i = 0; i + 1 < v.length; i += 2) out[str(v[i]).toLowerCase()] = decodeWords(str(v[i + 1]))
  return out
}

/** Flatten a BODYSTRUCTURE into its leaf parts. */
export function parseBodyStructure(v: ImapValue | undefined, prefix = ''): MimePart[] {
  if (!Array.isArray(v) || !v.length) return []
  if (Array.isArray(v[0])) {
    // multipart: (part)(part)... "subtype" ext...
    const out: MimePart[] = []
    let n = 0
    for (const child of v) {
      if (!Array.isArray(child)) break
      n++
      out.push(...parseBodyStructure(child, prefix ? `${prefix}.${n}` : String(n)))
    }
    return out
  }
  const type = `${str(v[0])}/${str(v[1])}`.toLowerCase()
  const params = paramList(v[2])
  // Disposition: the first list after the basic fields shaped like ("attachment"|"inline" (params)).
  let disposition: string | null = null
  let dispParams: Record<string, string> = {}
  for (let i = 7; i < v.length; i++) {
    const d = v[i]
    if (Array.isArray(d) && typeof d[0] === 'string' && /^(attachment|inline)$/i.test(d[0])) {
      disposition = d[0].toLowerCase()
      dispParams = paramList(d[1])
      break
    }
  }
  const filename = dispParams.filename || params.name || null
  return [
    {
      part: prefix || '1',
      type,
      charset: params.charset ?? null,
      encoding: str(v[5]).toLowerCase() || '7bit',
      size: Number(str(v[6])) || 0,
      filename,
      // Inline images (cid:) don't count; a named part without a disposition does.
      attachment: disposition === 'attachment' || (!!filename && disposition !== 'inline')
    }
  ]
}

/** The text/plain and text/html body parts (first of each that isn't an attachment). */
export function bodyParts(parts: MimePart[]): { text: MimePart | null; html: MimePart | null } {
  const body = parts.filter((p) => !p.attachment)
  return {
    text: body.find((p) => p.type === 'text/plain') ?? null,
    html: body.find((p) => p.type === 'text/html') ?? null
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  zwnj: '',
  zwj: '',
  shy: '',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  euro: '€',
  pound: '£'
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      try {
        return String.fromCodePoint(code)
      } catch {
        return m
      }
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

/** Rough HTML -> text: drops head/style/script, keeps line breaks for block elements. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/table)\b[^>]*>/gi, '\n')
      .replace(/<[^>]*>/g, '')
  )
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim()
}

/** One-line preview: whitespace and invisible padding collapsed, trimmed to `max` characters. */
export function makePreview(text: string, max = 200): string {
  const s = text
    .replace(/[​-‍͏­﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}
