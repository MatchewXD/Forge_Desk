// A small mock of Gmail's IMAP server for tests (plain TCP on 127.0.0.1).
// Supports what Forge Desk's read-only client uses — CAPABILITY, LOGIN, LIST, EXAMINE,
// UID SEARCH (X-GM-RAW / X-GM-MSGID), UID FETCH, NOOP, LOGOUT — and records every command.
// Like Gmail, a non-PEEK BODY[] or RFC822 fetch sets \Seen; any command that could change mail is
// answered with BAD and recorded in `violations`, so tests can prove nothing was written.
import { createServer, type Socket } from 'node:net'

export interface MockPart {
  type: string // e.g. text/plain
  charset?: string
  encoding?: '7bit' | '8bit' | 'base64' | 'quoted-printable'
  /** Already transfer-encoded body */
  body: string | Buffer
  filename?: string
  disposition?: 'attachment' | 'inline'
}

export interface MockMessage {
  uid: number
  msgId: string
  threadId: string
  from: { name: string; address: string }
  to?: { name: string; address: string }[]
  subject: string
  date: Date
  flags: string[]
  labels: string[]
  /** Gmail category for inbox mail */
  category?: 'primary' | 'promotions' | 'social' | 'updates' | 'forums'
  inbox?: boolean
  parts: MockPart[]
}

export interface MockImap {
  port: number
  commands: string[]
  violations: string[]
  messages: MockMessage[]
  uidValidity: string
  close(): Promise<void>
}

const q = (s: string | null | undefined): string => (s == null ? 'NIL' : `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
const lit = (b: Buffer): Buffer[] => [Buffer.from(`{${b.length}}\r\n`), b]

function partStructure(p: MockPart): string {
  const [type, sub] = p.type.toUpperCase().split('/')
  const params = [p.charset ? `"CHARSET" ${q(p.charset)}` : '', p.filename ? `"NAME" ${q(p.filename)}` : ''].filter(Boolean).join(' ')
  const size = Buffer.byteLength(p.body)
  const disp = p.disposition ? `(${q(p.disposition.toUpperCase())} ${p.filename ? `("FILENAME" ${q(p.filename)})` : 'NIL'})` : 'NIL'
  const lines = type === 'TEXT' ? ` ${String(p.body).split('\n').length}` : ''
  return `(${q(type)} ${q(sub)} ${params ? `(${params})` : 'NIL'} NIL NIL ${q((p.encoding ?? '7bit').toUpperCase())} ${size}${lines} NIL ${disp} NIL NIL)`
}

function bodyStructure(m: MockMessage): string {
  if (m.parts.length === 1) return partStructure(m.parts[0])
  return `(${m.parts.map(partStructure).join('')} "MIXED" NIL NIL NIL NIL)`
}

const addr = (a: { name: string; address: string }): string => {
  const [mailbox, host] = a.address.split('@')
  return `(${q(a.name || null)} NIL ${q(mailbox)} ${q(host)})`
}

function envelope(m: MockMessage): string {
  const to = m.to?.length ? `(${m.to.map(addr).join('')})` : 'NIL'
  return `(${q(m.date.toUTCString())} ${q(m.subject)} (${addr(m.from)}) (${addr(m.from)}) (${addr(m.from)}) ${to} NIL NIL NIL ${q(`<${m.msgId}@mock>`)})`
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function internalDate(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`
}

function matchesRaw(m: MockMessage, query: string): boolean {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => {
      if (term === 'in:inbox') return m.inbox !== false
      if (term.startsWith('category:')) return m.inbox !== false && (m.category ?? 'primary') === term.slice(9)
      if (term === 'is:starred') return m.flags.includes('\\Flagged')
      if (term === 'is:important') return m.labels.includes('\\Important')
      if (term === 'is:unread') return !m.flags.includes('\\Seen')
      return false
    })
}

function parseSet(set: string): (uid: number) => boolean {
  const ranges = set.split(',').map((r) => {
    const [a, b] = r.split(':')
    const lo = a === '*' ? Infinity : Number(a)
    const hi = b === undefined ? lo : b === '*' ? Infinity : Number(b)
    return [Math.min(lo, hi), Math.max(lo, hi)]
  })
  return (uid) => ranges.some(([lo, hi]) => uid >= lo && uid <= hi)
}

/** Split a quoted-string argument list: "a" "b" -> [a, b] */
function quotedArgs(s: string): string[] {
  const out: string[] = []
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2])
  return out
}

export async function startMockImap(opts: {
  user: string
  pass: string
  messages: MockMessage[]
  uidValidity?: string
  allMailName?: string
}): Promise<MockImap> {
  const state: MockImap = {
    port: 0,
    commands: [],
    violations: [],
    messages: opts.messages,
    uidValidity: opts.uidValidity ?? '1001',
    close: async () => undefined
  }
  const allMail = opts.allMailName ?? '[Gmail]/All Mail'
  const sockets = new Set<Socket>()

  const server = createServer((sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    sock.on('error', () => undefined)
    let authed = false
    let selected = false
    let buf = ''
    const send = (...chunks: (string | Buffer)[]): void => {
      sock.write(Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c))))
    }
    send('* OK [CAPABILITY IMAP4rev1 X-GM-EXT-1 AUTH=PLAIN] Gimap ready\r\n')

    const handle = (line: string): void => {
      const sp = line.indexOf(' ')
      const tag = line.slice(0, sp)
      const rest = line.slice(sp + 1)
      const upper = rest.toUpperCase()
      state.commands.push(upper.startsWith('LOGIN') ? 'LOGIN <redacted>' : rest)
      if (upper === 'CAPABILITY') return send('* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\n', `${tag} OK done\r\n`)
      if (upper === 'NOOP') return send(`${tag} OK done\r\n`)
      if (upper === 'LOGOUT') {
        send('* BYE bye\r\n', `${tag} OK done\r\n`)
        sock.end()
        return
      }
      if (upper.startsWith('LOGIN ')) {
        const [user, pass] = quotedArgs(rest.slice(6))
        if (user === opts.user && pass === opts.pass) {
          authed = true
          return send(`${tag} OK ${user} authenticated (Success)\r\n`)
        }
        return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`)
      }
      if (!authed) return send(`${tag} BAD not authenticated\r\n`)
      if (upper.startsWith('LIST ')) {
        return send(
          '* LIST (\\HasNoChildren) "/" "INBOX"\r\n',
          '* LIST (\\HasChildren \\Noselect) "/" "[Gmail]"\r\n',
          `* LIST (\\All \\HasNoChildren) "/" ${q(allMail)}\r\n`,
          '* LIST (\\Flagged \\HasNoChildren) "/" "[Gmail]/Starred"\r\n',
          `${tag} OK done\r\n`
        )
      }
      if (upper.startsWith('EXAMINE ')) {
        const [box] = quotedArgs(rest.slice(8))
        if (box !== allMail) return send(`${tag} NO unknown mailbox\r\n`)
        selected = true
        return send(
          `* ${state.messages.length} EXISTS\r\n`,
          '* 0 RECENT\r\n',
          `* OK [UIDVALIDITY ${state.uidValidity}] UIDs valid\r\n`,
          `${tag} OK [READ-ONLY] ${box} selected. (Success)\r\n`
        )
      }
      if (!selected) return send(`${tag} BAD no mailbox selected\r\n`)
      if (upper.startsWith('UID SEARCH ')) {
        const crit = rest.slice(11)
        let hits: MockMessage[] = []
        if (/^X-GM-RAW /i.test(crit)) hits = state.messages.filter((m) => matchesRaw(m, quotedArgs(crit.slice(9))[0] ?? ''))
        else if (/^X-GM-MSGID /i.test(crit)) hits = state.messages.filter((m) => m.msgId === crit.slice(11).trim())
        else return send(`${tag} BAD unsupported search\r\n`)
        return send(`* SEARCH${hits.map((m) => ` ${m.uid}`).join('')}\r\n`, `${tag} OK SEARCH completed\r\n`)
      }
      if (upper.startsWith('UID FETCH ')) {
        const m = /^UID FETCH (\S+) \((.*)\)$/i.exec(rest)
        if (!m) return send(`${tag} BAD bad fetch\r\n`)
        const inSet = parseSet(m[1])
        const items = m[2].match(/BODY(?:\.PEEK)?\[[^\]]*\](?:<\d+\.\d+>)?|\S+/gi) ?? []
        const out: (string | Buffer)[] = []
        state.messages.forEach((msg, i) => {
          if (!inSet(msg.uid)) return
          const fields: (string | Buffer)[][] = []
          for (const item of items) {
            const u = item.toUpperCase()
            if (u === 'UID') fields.push([`UID ${msg.uid}`])
            else if (u === 'FLAGS') fields.push([`FLAGS (${msg.flags.join(' ')})`])
            else if (u === 'X-GM-MSGID') fields.push([`X-GM-MSGID ${msg.msgId}`])
            else if (u === 'X-GM-THRID') fields.push([`X-GM-THRID ${msg.threadId}`])
            else if (u === 'X-GM-LABELS') fields.push([`X-GM-LABELS (${msg.labels.map((l) => q(l)).join(' ')})`])
            else if (u === 'INTERNALDATE') fields.push([`INTERNALDATE "${internalDate(msg.date)}"`])
            else if (u === 'ENVELOPE') fields.push([`ENVELOPE ${envelope(msg)}`])
            else if (u === 'BODYSTRUCTURE') fields.push([`BODYSTRUCTURE ${bodyStructure(msg)}`])
            else if (u.startsWith('BODY')) {
              const b = /^BODY(\.PEEK)?\[([\d.]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(item)
              if (!b) continue
              if (!b[1] && !msg.flags.includes('\\Seen')) msg.flags.push('\\Seen') // like Gmail
              const part = msg.parts[Number(b[2] || '1') - 1]
              let body = Buffer.from(part?.body ?? '')
              let partial = ''
              if (b[3] !== undefined) {
                body = body.subarray(Number(b[3]), Number(b[3]) + Number(b[4]))
                partial = `<${b[3]}>`
              }
              fields.push([`BODY[${b[2]}]${partial} `, ...lit(body)])
            } else if (u.startsWith('RFC822')) {
              if (!msg.flags.includes('\\Seen')) msg.flags.push('\\Seen')
            }
          }
          const joined = fields.flatMap((f, j) => (j > 0 ? [' ', ...f] : f))
          out.push(`* ${i + 1} FETCH (`, ...joined, ')\r\n')
        })
        return send(...out, `${tag} OK Success\r\n`)
      }
      state.violations.push(rest)
      return send(`${tag} BAD command not allowed in the mock\r\n`)
    }

    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 2)
        if (line) handle(line)
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.port = (server.address() as { port: number }).port
  state.close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy()
      server.close(() => resolve())
    })
  return state
}

/** Quoted-printable / base64 helpers for building test messages. */
export const b64 = (s: string, charset: BufferEncoding = 'utf8'): string =>
  Buffer.from(s, charset).toString('base64').replace(/(.{76})/g, '$1\r\n')
