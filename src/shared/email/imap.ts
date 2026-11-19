// A minimal, READ-ONLY IMAP client for Gmail (Node-only: node:tls / node:net).
//
// Only the commands needed to read mail are allowed (see assertReadOnly): CAPABILITY, LOGIN, LIST,
// EXAMINE (read-only open; never SELECT), UID SEARCH, UID FETCH with BODY.PEEK only (so nothing gets
// marked as read), NOOP and LOGOUT. Anything that could change the mailbox — STORE, COPY, MOVE,
// EXPUNGE, APPEND, CREATE, DELETE, RENAME, SELECT, CLOSE, non-PEEK BODY[] or RFC822 fetches — is
// refused before it reaches the socket.
import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

/** A parsed IMAP value: atom/quoted string, literal bytes, NIL, or a parenthesized list. */
export type ImapValue = string | Buffer | null | ImapValue[]

export interface ImapResponse {
  /** '*' (untagged), '+' (continuation) or the command tag */
  tag: string
  values: ImapValue[]
  /** The first line as text, for status messages */
  line: string
}

export interface ImapConnectOptions {
  host: string
  port: number
  /** TLS (always for Gmail). Plain TCP is only for local test servers. */
  secure: boolean
  timeoutMs?: number
}

export class ImapError extends Error {
  /** The server's response code, e.g. AUTHENTICATIONFAILED */
  code: string | null
  constructor(message: string, code: string | null = null) {
    super(message)
    this.name = 'ImapError'
    this.code = code
  }
}

export class ImapReadOnlyError extends Error {
  constructor(command: string) {
    super(`Refusing IMAP command that could change the mailbox: ${command.split(' ').slice(0, 3).join(' ')}`)
    this.name = 'ImapReadOnlyError'
  }
}

const ALLOWED = /^(CAPABILITY|NOOP|LOGOUT|LOGIN|LIST|EXAMINE|UID SEARCH|UID FETCH)\b/i

/** Throws unless the command is one of the read-only ones (and a fetch can't set \Seen). */
export function assertReadOnly(command: string): void {
  if (!ALLOWED.test(command)) throw new ImapReadOnlyError(command)
  if (/^UID FETCH\b/i.test(command)) {
    // BODY[...] (without .PEEK) and RFC822 / RFC822.TEXT set \Seen. RFC822.SIZE / .HEADER don't.
    if (/(^|[\s(])BODY\[/i.test(command)) throw new ImapReadOnlyError(command)
    if (/(^|[\s(])RFC822(?!\.SIZE|\.HEADER)/i.test(command)) throw new ImapReadOnlyError(command)
    if (/[+-]?FLAGS(\.SILENT)?\s*\(/i.test(command)) throw new ImapReadOnlyError(command)
  }
}

/** Quote a string for an IMAP command (no CR/LF allowed). */
export function quote(s: string): string {
  if (/[\r\n\0]/.test(s)) throw new Error('Value may not contain line breaks')
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Compact UID set: 1:3,7,9:10 */
export function uidSet(uids: number[]): string {
  const sorted = [...new Set(uids)].sort((a, b) => a - b)
  const out: string[] = []
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++
    out.push(j > i ? `${sorted[i]}:${sorted[j]}` : String(sorted[i]))
    i = j + 1
  }
  return out.join(',')
}

/**
 * Split one complete response off the front of `buf`: text segments and literal byte segments.
 * Returns null if more data is needed.
 */
export function splitResponse(buf: Buffer, start = 0): { parts: (string | Buffer)[]; end: number } | null {
  const parts: (string | Buffer)[] = []
  let pos = start
  for (;;) {
    const nl = buf.indexOf('\r\n', pos)
    if (nl < 0) return null
    const line = buf.toString('utf8', pos, nl)
    const m = /\{(\d+)\+?\}$/.exec(line)
    if (!m) {
      parts.push(line)
      return { parts, end: nl + 2 }
    }
    const n = Number(m[1])
    const litStart = nl + 2
    if (buf.length < litStart + n) return null
    parts.push(line.slice(0, m.index))
    parts.push(buf.subarray(litStart, litStart + n))
    pos = litStart + n
  }
}

/** Tokenize a response into nested values. `BODY[...]<n>` section specs stay one atom. */
export function tokenize(parts: (string | Buffer)[]): ImapValue[] {
  const root: ImapValue[] = []
  const stack: ImapValue[][] = [root]
  const top = (): ImapValue[] => stack[stack.length - 1]
  for (const p of parts) {
    if (typeof p !== 'string') {
      top().push(p)
      continue
    }
    let i = 0
    while (i < p.length) {
      const c = p[i]
      if (c === ' ') {
        i++
      } else if (c === '(') {
        const list: ImapValue[] = []
        top().push(list)
        stack.push(list)
        i++
      } else if (c === ')') {
        if (stack.length > 1) stack.pop()
        i++
      } else if (c === '"') {
        let s = ''
        i++
        while (i < p.length && p[i] !== '"') {
          if (p[i] === '\\' && i + 1 < p.length) i++
          s += p[i]
          i++
        }
        i++
        top().push(s)
      } else {
        let s = ''
        while (i < p.length && p[i] !== ' ' && p[i] !== '(' && p[i] !== ')') {
          if (p[i] === '[') {
            let depth = 0
            let j = i
            for (; j < p.length; j++) {
              if (p[j] === '[') depth++
              else if (p[j] === ']' && --depth === 0) break
            }
            s += p.slice(i, j + 1)
            i = j + 1
            continue
          }
          s += p[i]
          i++
        }
        top().push(s === 'NIL' ? null : s)
      }
    }
  }
  return root
}

/** Text of a value (literals decoded as UTF-8, NIL as ''). */
export function str(v: ImapValue | undefined): string {
  if (v == null) return ''
  if (Buffer.isBuffer(v)) return v.toString('utf8')
  if (Array.isArray(v)) return ''
  return v
}

/** FETCH item list -> record keyed by upper-case item name (partial `<n>` suffix dropped). */
function fetchItems(list: ImapValue[]): Record<string, ImapValue> {
  const out: Record<string, ImapValue> = {}
  for (let i = 0; i + 1 < list.length; i += 2) {
    const key = str(list[i]).toUpperCase().replace(/<\d+>$/, '')
    out[key] = list[i + 1]
  }
  return out
}

interface Pending {
  tag: string
  untagged: ImapResponse[]
  resolve: (r: { untagged: ImapResponse[]; line: string }) => void
  reject: (e: Error) => void
}

export class ImapClient {
  private socket: Socket
  private buf: Buffer = Buffer.alloc(0)
  private pending: Pending | null = null
  private seq = 0
  private closedError: Error | null = null
  private greeting: Promise<void>
  /** Every command line sent, with LOGIN arguments redacted (for tests and debugging). */
  readonly sent: string[] = []

  private constructor(socket: Socket, timeoutMs: number) {
    this.socket = socket
    let greet: { resolve: () => void; reject: (e: Error) => void } | null = null
    this.greeting = new Promise((resolve, reject) => (greet = { resolve, reject }))
    socket.setTimeout(timeoutMs, () => socket.destroy(new ImapError('IMAP server timed out')))
    socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
      let start = 0
      for (;;) {
        const r = splitResponse(this.buf, start)
        if (!r) break
        start = r.end
        const values = tokenize(r.parts)
        const tag = str(values[0])
        const res: ImapResponse = { tag, values: values.slice(1), line: typeof r.parts[0] === 'string' ? r.parts[0] : '' }
        if (greet) {
          const g = greet
          greet = null
          if (tag === '*' && /^\* (OK|PREAUTH)/i.test(res.line)) g.resolve()
          else g.reject(new ImapError(`Unexpected IMAP greeting: ${res.line.slice(0, 100)}`))
          continue
        }
        this.onResponse(res)
      }
      this.buf = start >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(start)
    })
    const fail = (err: Error): void => {
      this.closedError ??= err
      greet?.reject(err)
      greet = null
      this.pending?.reject(err)
      this.pending = null
    }
    socket.on('error', (err) => fail(err instanceof ImapError ? err : new ImapError(`IMAP connection failed: ${err.message}`)))
    socket.on('close', () => fail(new ImapError('IMAP connection closed')))
  }

  static async connect(opts: ImapConnectOptions): Promise<ImapClient> {
    const socket = opts.secure
      ? tlsConnect({ host: opts.host, port: opts.port, servername: opts.host })
      : netConnect({ host: opts.host, port: opts.port })
    const client = new ImapClient(socket, opts.timeoutMs ?? 30_000)
    await client.greeting
    return client
  }

  private onResponse(res: ImapResponse): void {
    const p = this.pending
    if (!p) return
    if (res.tag === p.tag) {
      this.pending = null
      const status = str(res.values[0]).toUpperCase()
      if (status === 'OK') p.resolve({ untagged: p.untagged, line: res.line })
      else {
        const code = /\[([A-Z-]+)/.exec(res.line)?.[1] ?? null
        p.reject(new ImapError(res.line.slice(p.tag.length + 1).trim() || `IMAP ${status}`, code))
      }
    } else {
      p.untagged.push(res)
    }
  }

  /** Send one command (must pass assertReadOnly) and wait for its tagged completion. */
  command(cmd: string): Promise<{ untagged: ImapResponse[]; line: string }> {
    assertReadOnly(cmd)
    if (this.closedError) return Promise.reject(this.closedError)
    if (this.pending) return Promise.reject(new Error('IMAP client is busy'))
    const tag = `F${++this.seq}`
    this.sent.push(/^LOGIN /i.test(cmd) ? 'LOGIN <redacted>' : cmd)
    return new Promise((resolve, reject) => {
      this.pending = { tag, untagged: [], resolve, reject }
      this.socket.write(`${tag} ${cmd}\r\n`)
    })
  }

  async login(user: string, password: string): Promise<void> {
    await this.command(`LOGIN ${quote(user)} ${quote(password)}`)
  }

  /** All mailboxes with their attributes (e.g. \All for Gmail's All Mail). */
  async list(): Promise<{ name: string; flags: string[] }[]> {
    const { untagged } = await this.command('LIST "" "*"')
    return untagged
      .filter((r) => str(r.values[0]).toUpperCase() === 'LIST')
      .map((r) => ({
        flags: (Array.isArray(r.values[1]) ? r.values[1] : []).map((f) => str(f)),
        name: str(r.values[3])
      }))
  }

  /** Open a mailbox read-only. */
  async examine(mailbox: string): Promise<{ uidValidity: string; exists: number }> {
    const { untagged } = await this.command(`EXAMINE ${quote(mailbox)}`)
    let uidValidity = ''
    let exists = 0
    for (const r of untagged) {
      const m = /\[UIDVALIDITY (\d+)\]/i.exec(r.line)
      if (m) uidValidity = m[1]
      if (str(r.values[1]).toUpperCase() === 'EXISTS') exists = Number(str(r.values[0]))
    }
    return { uidValidity, exists }
  }

  /** UID SEARCH with raw criteria (e.g. `X-GM-RAW "category:primary"`). */
  async uidSearch(criteria: string): Promise<number[]> {
    const { untagged } = await this.command(`UID SEARCH ${criteria}`)
    const out: number[] = []
    for (const r of untagged) {
      if (str(r.values[0]).toUpperCase() !== 'SEARCH') continue
      for (const v of r.values.slice(1)) {
        const n = Number(str(v))
        if (Number.isInteger(n) && n > 0) out.push(n)
      }
    }
    return out
  }

  /** Gmail search syntax through the X-GM-RAW extension. */
  searchGmail(query: string): Promise<number[]> {
    return this.uidSearch(`X-GM-RAW ${quote(query)}`)
  }

  /** UID FETCH; returns the items per UID. Items must be read-only (BODY.PEEK only). */
  async uidFetch(uids: number[], items: string): Promise<Map<number, Record<string, ImapValue>>> {
    const out = new Map<number, Record<string, ImapValue>>()
    if (!uids.length) return out
    const { untagged } = await this.command(`UID FETCH ${uidSet(uids)} ${items}`)
    for (const r of untagged) {
      if (str(r.values[1]).toUpperCase() !== 'FETCH' || !Array.isArray(r.values[2])) continue
      const rec = fetchItems(r.values[2])
      const uid = Number(str(rec.UID))
      if (!uid) continue
      out.set(uid, { ...(out.get(uid) ?? {}), ...rec })
    }
    return out
  }

  /** Polite logout, then close the socket (never throws). */
  async logout(): Promise<void> {
    try {
      if (!this.closedError) await this.command('LOGOUT')
    } catch {
      /* closing anyway */
    }
    this.close()
  }

  close(): void {
    this.socket.destroy()
  }
}
