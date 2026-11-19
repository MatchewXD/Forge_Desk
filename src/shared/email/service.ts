// EmailService: read-only Gmail over IMAP, with a local cache of recent headers in SQLite
// (Node-only). Shared by the Electron main process and the MCP server, so both behave the same.
//
// Read-only by construction: ImapClient refuses every command that could change mail (see
// imap.ts), All Mail is opened with EXAMINE, and bodies are fetched with BODY.PEEK so viewing a
// message in Forge Desk never marks it as read in Gmail.
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  EMAIL_CATEGORIES,
  EMAIL_CATEGORY_INFO,
  EMAIL_PER_CATEGORY,
  EMAIL_REFRESH_MINUTES,
  filterEmails,
  gmailUrl,
  isEmailCategory,
  type EmailAccountInput,
  type EmailCategory,
  type EmailCategoryCount,
  type EmailList,
  type EmailMessage,
  type EmailSummary,
  type EmailSyncResult
} from './model.ts'
import { ImapClient, ImapError, str, type ImapConnectOptions, type ImapValue } from './imap.ts'
import {
  bodyParts,
  decodeCharset,
  decodeTransfer,
  formatAddresses,
  htmlToText,
  makePreview,
  parseBodyStructure,
  parseEnvelope,
  type MimePart
} from './mime.ts'
import { sanitizeEmailHtml } from './sanitize.ts'
import type { CredentialStore, EmailCredentials } from './credentials.ts'

/** Bytes read from the text part for a preview (HTML needs more: styles come first). */
const PREVIEW_TEXT_BYTES = 2048
const PREVIEW_HTML_BYTES = 16384
/** Largest body part fetched when opening a message. */
const MAX_BODY_BYTES = 2_000_000

const isLoopback = (host: string): boolean => /^(127\.\d+\.\d+\.\d+|localhost|::1)$/i.test(host)

/**
 * Gmail's IMAP server (TLS, imap.gmail.com:993). FORGE_DESK_IMAP_HOST / _PORT / _INSECURE=1 point it
 * at a local mock server for tests; plain TCP is refused for anything but loopback.
 */
export function imapServerFromEnv(env: NodeJS.ProcessEnv = process.env): ImapConnectOptions {
  const host = env.FORGE_DESK_IMAP_HOST || 'imap.gmail.com'
  const port = Number(env.FORGE_DESK_IMAP_PORT) || 993
  const insecure = env.FORGE_DESK_IMAP_INSECURE === '1'
  if (insecure && !isLoopback(host)) throw new Error('Plain (non-TLS) IMAP is only allowed to a local test server')
  return { host, port, secure: !insecure }
}

export class EmailError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EmailError'
  }
}

/** Check and tidy the settings form input. Google shows app passwords as "abcd efgh ijkl mnop". */
export function normalizeAccountInput(input: EmailAccountInput): EmailCredentials {
  const address = String(input?.address ?? '').trim().toLowerCase()
  const appPassword = String(input?.appPassword ?? '').replace(/\s+/g, '')
  if (!/^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/.test(address)) throw new EmailError('Enter your Gmail address')
  if (!appPassword) throw new EmailError('Enter the app password')
  if (appPassword.length < 8 || appPassword.length > 64 || /[\u0000-\u001f"\\]/.test(appPassword)) {
    throw new EmailError('That doesn’t look like a Gmail app password (16 letters, spaces don’t matter)')
  }
  return { address, appPassword }
}

const accountKey = (address: string): string => createHash('sha256').update(address.toLowerCase()).digest('hex')

/** Turn IMAP errors into something the settings form can show. Never includes credentials. */
function friendly(err: unknown): Error {
  if (err instanceof ImapError) {
    if (err.code === 'AUTHENTICATIONFAILED' || /invalid credentials|authenticat/i.test(err.message)) {
      return new EmailError(
        'Gmail rejected the address or app password. Use an app password (not your normal Google password); ' +
          'check that IMAP access isn’t turned off for the account.'
      )
    }
    return new EmailError(err.message)
  }
  if (err instanceof Error) {
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|ETIMEDOUT|ECONNRESET/.test(err.message)) {
      return new EmailError(`Can’t reach Gmail (${err.message.replace(/^IMAP connection failed: /, '')})`)
    }
    return err
  }
  return new Error(String(err))
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }

/** IMAP INTERNALDATE ("17-Jul-1996 02:44:25 -0700") -> ISO, or null. */
export function parseInternalDate(v: string): string | null {
  const m = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})/.exec(v)
  if (!m) {
    const t = Date.parse(v)
    return Number.isNaN(t) ? null : new Date(t).toISOString()
  }
  const month = MONTHS[m[2].toLowerCase()]
  if (month === undefined) return null
  const utc = Date.UTC(+m[3], month, +m[1], +m[4], +m[5], +m[6])
  const offset = (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9])
  return new Date(utc - offset * 60_000).toISOString()
}

const listOf = (v: ImapValue | undefined): string[] => (Array.isArray(v) ? v.map((x) => str(x)) : [])

/** Decode a fetched body part. */
function decodePart(bytes: Buffer, part: MimePart): string {
  return decodeCharset(decodeTransfer(bytes, part.encoding), part.charset)
}

interface MessageRow {
  msg_id: string
  uid: number
  thread_id: string
  from_name: string
  from_address: string
  subject: string
  preview: string
  date: string
  unread: number
  starred: number
  important: number
  has_attachments: number
}

interface SyncRow {
  account_key: string | null
  mailbox: string | null
  uid_validity: string | null
  last_sync_at: string | null
  last_attempt_at: string | null
  last_error: string | null
}

export interface EmailServiceOptions {
  credentials: CredentialStore
  /** IMAP server (default: imapServerFromEnv(), i.e. imap.gmail.com:993 over TLS) */
  server?: ImapConnectOptions
  /** Newest messages cached per tab (default EMAIL_PER_CATEGORY) */
  perCategory?: number
  now?: () => Date
}

export class EmailService {
  private db: DatabaseSync
  private credentials: CredentialStore
  private server: ImapConnectOptions | null
  private perCategory: number
  private now: () => Date
  private syncing: Promise<EmailSyncResult> | null = null

  constructor(db: DatabaseSync, opts: EmailServiceOptions) {
    this.db = db
    this.credentials = opts.credentials
    this.server = opts.server ?? null
    this.perCategory = opts.perCategory ?? EMAIL_PER_CATEGORY
    this.now = opts.now ?? (() => new Date())
  }

  // ---------------------------------------------------------------- account

  async getAccount(): Promise<{ address: string | null }> {
    const creds = await this.credentials.load()
    return { address: creds?.address ?? null }
  }

  /** Log in with the given (or saved) address + app password and open All Mail read-only. */
  async testAccount(input?: EmailAccountInput): Promise<{ ok: true; address: string; mailbox: string }> {
    const creds = input ? normalizeAccountInput(input) : await this.credentials.load()
    if (!creds) throw new EmailError('No Gmail account saved yet')
    const mailbox = await this.withClient(creds, async (c) => (await this.openAllMail(c)).mailbox)
    return { ok: true, address: creds.address, mailbox }
  }

  /** Test, then save (DPAPI-encrypted). A different address clears the cache. */
  async saveAccount(input: EmailAccountInput): Promise<{ address: string }> {
    const creds = normalizeAccountInput(input)
    await this.testAccount(creds)
    await this.credentials.save(creds)
    const row = this.syncRow()
    if (row.account_key && row.account_key !== accountKey(creds.address)) this.clearCache()
    return { address: creds.address }
  }

  /** Forget the saved address + app password and the cached mail. */
  async removeAccount(): Promise<void> {
    await this.credentials.clear()
    this.clearCache()
  }

  // ---------------------------------------------------------------- reading the cache

  /** Everything the Email page shows, from the local cache (no network). */
  async getList(): Promise<EmailList> {
    let address: string | null = null
    let credError: string | null = null
    try {
      address = (await this.credentials.load())?.address ?? null
    } catch (err) {
      credError = (err as Error).message
    }
    const sync = this.syncRow()
    const configured = address !== null
    const error = credError ?? (configured ? sync.last_error : null)
    return {
      configured,
      address,
      lastSyncAt: configured ? sync.last_sync_at : null,
      lastAttemptAt: configured ? sync.last_attempt_at : null,
      error,
      offline: configured && !!sync.last_error && !!sync.last_sync_at,
      categories: this.categoryCounts(),
      messages: configured ? this.cachedMessages() : []
    }
  }

  /**
   * For the MCP server: refresh first if asked or if the cache is older than the app's refresh
   * interval (sync errors end up in `error`/`offline`), then filter.
   */
  async listEmails(opts: { category?: EmailCategory; unreadOnly?: boolean; limit?: number; refresh?: boolean } = {}) {
    const before = await this.getList()
    const last = before.lastAttemptAt ? Date.parse(before.lastAttemptAt) : 0
    if (before.configured && (opts.refresh || this.now().getTime() - last >= EMAIL_REFRESH_MINUTES * 60_000)) {
      await this.sync()
    }
    const list = await this.getList()
    const category = opts.category ?? 'primary'
    if (!isEmailCategory(category)) throw new EmailError(`Unknown category: ${category}`)
    const matches = filterEmails(list.messages, { category, unreadOnly: opts.unreadOnly })
    const { messages: _all, ...meta } = list
    return {
      ...meta,
      category,
      matching: matches.length,
      messages: matches.slice(0, opts.limit ?? 20)
    }
  }

  // ---------------------------------------------------------------- syncing

  /** Refresh the cache from Gmail. One sync at a time; concurrent callers share it. */
  sync(): Promise<EmailSyncResult> {
    this.syncing ??= this.runSync().finally(() => {
      this.syncing = null
    })
    return this.syncing
  }

  private async runSync(): Promise<EmailSyncResult> {
    let creds: EmailCredentials | null
    try {
      creds = await this.credentials.load()
    } catch (err) {
      return { ok: false, newMessages: 0, error: (err as Error).message }
    }
    if (!creds) return { ok: false, newMessages: 0, error: 'No Gmail account saved yet' }
    const startedAt = this.now().toISOString()
    this.db.prepare('UPDATE email_sync SET last_attempt_at = ? WHERE id = 1').run(startedAt)
    try {
      const newMessages = await this.withClient(creds, (c) => this.fetchInto(c, creds))
      return { ok: true, newMessages }
    } catch (err) {
      const message = friendly(err).message
      this.db.prepare('UPDATE email_sync SET last_error = ? WHERE id = 1').run(message)
      return { ok: false, newMessages: 0, error: message }
    }
  }

  private async fetchInto(client: ImapClient, creds: EmailCredentials): Promise<number> {
    const { mailbox, uidValidity } = await this.openAllMail(client)
    const prev = this.syncRow()
    const key = accountKey(creds.address)
    const reset = prev.account_key !== key || prev.uid_validity !== uidValidity || prev.mailbox !== mailbox

    // 1. Gmail sorts: one search per tab (plus its unread count).
    const perCat = new Map<EmailCategory, { uids: number[]; total: number; unread: number }>()
    for (const cat of EMAIL_CATEGORIES) {
      const q = EMAIL_CATEGORY_INFO[cat].query
      const all = (await client.searchGmail(q)).sort((a, b) => b - a)
      const unread = await client.searchGmail(`${q} is:unread`)
      perCat.set(cat, { uids: all.slice(0, this.perCategory), total: all.length, unread: unread.length })
    }
    const union = [...new Set([...perCat.values()].flatMap((c) => c.uids))]

    // 2. Flags + Gmail ids for all of them (cheap), full headers only for new ones.
    const meta = await client.uidFetch(union, '(UID FLAGS X-GM-MSGID X-GM-THRID X-GM-LABELS)')
    const known = new Set(
      reset ? [] : (this.db.prepare('SELECT msg_id FROM email_messages').all() as { msg_id: string }[]).map((r) => r.msg_id)
    )
    const newUids = union.filter((u) => {
      const m = meta.get(u)
      return m && !known.has(str(m['X-GM-MSGID']))
    })
    const details = await client.uidFetch(newUids, '(UID INTERNALDATE ENVELOPE BODYSTRUCTURE)')

    // 3. Previews: the start of each new message's text (or HTML) part, grouped by part number.
    const partsByUid = new Map<number, { pick: MimePart | null; isHtml: boolean; attachments: boolean }>()
    const groups = new Map<string, number[]>()
    for (const uid of newUids) {
      const parts = parseBodyStructure(details.get(uid)?.BODYSTRUCTURE)
      const { text, html } = bodyParts(parts)
      const pick = text ?? html
      partsByUid.set(uid, { pick, isHtml: !text && !!html, attachments: parts.some((p) => p.attachment) })
      if (pick) {
        const k = `${pick.part}|${!text ? PREVIEW_HTML_BYTES : PREVIEW_TEXT_BYTES}`
        groups.set(k, [...(groups.get(k) ?? []), uid])
      }
    }
    const previews = new Map<number, string>()
    for (const [k, uids] of groups) {
      const [part, bytes] = k.split('|')
      const res = await client.uidFetch(uids, `(UID BODY.PEEK[${part}]<0.${bytes}>)`)
      for (const uid of uids) {
        const raw = res.get(uid)?.[`BODY[${part}]`]
        const info = partsByUid.get(uid)
        if (!Buffer.isBuffer(raw) && typeof raw !== 'string') continue
        if (!info?.pick) continue
        const decoded = decodePart(Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8'), info.pick)
        previews.set(uid, makePreview(info.isHtml ? htmlToText(decoded) : decoded))
      }
    }

    // 4. Write the cache in one transaction.
    const nowIso = this.now().toISOString()
    const db = this.db
    db.exec('BEGIN IMMEDIATE')
    try {
      if (reset) db.exec('DELETE FROM email_messages; DELETE FROM email_category_messages;')
      const insert = db.prepare(
        `INSERT INTO email_messages (msg_id, uid, thread_id, from_name, from_address, subject, preview, date,
           unread, starred, important, has_attachments, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(msg_id) DO UPDATE SET uid = excluded.uid, unread = excluded.unread,
           starred = excluded.starred, important = excluded.important`
      )
      const update = db.prepare('UPDATE email_messages SET uid = ?, unread = ?, starred = ?, important = ? WHERE msg_id = ?')
      const msgIdByUid = new Map<number, string>()
      let added = 0
      for (const uid of union) {
        const m = meta.get(uid)
        if (!m) continue
        const msgId = str(m['X-GM-MSGID'])
        if (!msgId) continue
        msgIdByUid.set(uid, msgId)
        const flags = listOf(m.FLAGS)
        const labels = listOf(m['X-GM-LABELS'])
        const unread = flags.includes('\\Seen') ? 0 : 1
        const starred = flags.includes('\\Flagged') ? 1 : 0
        const important = labels.includes('\\Important') ? 1 : 0
        const d = details.get(uid)
        if (d) {
          const env = parseEnvelope(d.ENVELOPE)
          const date =
            parseInternalDate(str(d.INTERNALDATE)) ??
            (env.date && !Number.isNaN(Date.parse(env.date)) ? new Date(env.date).toISOString() : nowIso)
          insert.run(
            msgId,
            uid,
            str(m['X-GM-THRID']) || msgId,
            env.from?.name ?? '',
            env.from?.address ?? '',
            env.subject,
            previews.get(uid) ?? '',
            date,
            unread,
            starred,
            important,
            partsByUid.get(uid)?.attachments ? 1 : 0,
            nowIso
          )
          added++
        } else {
          update.run(uid, unread, starred, important, msgId)
        }
      }
      db.exec('DELETE FROM email_category_messages')
      const member = db.prepare('INSERT OR IGNORE INTO email_category_messages (category, msg_id) VALUES (?, ?)')
      const counts = db.prepare(
        `INSERT INTO email_categories (category, unread, total) VALUES (?, ?, ?)
         ON CONFLICT(category) DO UPDATE SET unread = excluded.unread, total = excluded.total`
      )
      for (const [cat, c] of perCat) {
        for (const uid of c.uids) {
          const id = msgIdByUid.get(uid)
          if (id) member.run(cat, id)
        }
        counts.run(cat, c.unread, c.total)
      }
      // Keep the cache bounded: drop messages no longer under any tab.
      db.exec('DELETE FROM email_messages WHERE msg_id NOT IN (SELECT msg_id FROM email_category_messages)')
      db.prepare(
        `UPDATE email_sync SET account_key = ?, mailbox = ?, uid_validity = ?, last_sync_at = ?, last_error = NULL
         WHERE id = 1`
      ).run(key, mailbox, uidValidity, nowIso)
      db.exec('COMMIT')
      return added
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  // ---------------------------------------------------------------- one message

  /**
   * One message with its body, fetched live with BODY.PEEK (stays unread in Gmail). If Gmail can't
   * be reached, returns the cached header with the preview as text and `bodyError` set.
   */
  async getMessage(id: string): Promise<EmailMessage> {
    if (!/^\d+$/.test(String(id))) throw new EmailError(`Not an email id: ${id}`)
    const summary = this.cachedMessages(id)[0]
    if (!summary) throw new EmailError(`No email with id ${id} in the cache (ids come from list_emails)`)
    let address: string | null = null
    try {
      const creds = await this.credentials.load()
      if (!creds) throw new EmailError('No Gmail account saved yet')
      address = creds.address
      const body = await this.withClient(creds, async (c) => {
        await this.openAllMail(c)
        const uid = (await c.uidSearch(`X-GM-MSGID ${id}`))[0]
        if (!uid) throw new EmailError('This message is no longer in Gmail')
        const head = (await c.uidFetch([uid], '(UID FLAGS ENVELOPE BODYSTRUCTURE)')).get(uid)
        const parts = parseBodyStructure(head?.BODYSTRUCTURE)
        const { text, html } = bodyParts(parts)
        const wanted = [text, html].filter((p): p is MimePart => p !== null)
        const items = wanted.map((p) => `BODY.PEEK[${p.part}]<0.${MAX_BODY_BYTES}>`).join(' ')
        const res = wanted.length ? (await c.uidFetch([uid], `(UID ${items})`)).get(uid) : undefined
        const read = (p: MimePart | null): string | null => {
          if (!p) return null
          const raw = res?.[`BODY[${p.part}]`]
          if (raw == null || Array.isArray(raw)) return null
          return decodePart(Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8'), p)
        }
        const htmlRaw = read(html)
        const env = parseEnvelope(head?.ENVELOPE)
        return {
          to: formatAddresses(env.to),
          cc: formatAddresses(env.cc),
          text: read(text) ?? (htmlRaw ? htmlToText(htmlRaw) : ''),
          html: htmlRaw ? sanitizeEmailHtml(htmlRaw) : null,
          attachments: parts.filter((p) => p.attachment).map((p) => ({ name: p.filename ?? 'attachment', type: p.type, size: p.size }))
        }
      })
      return { ...summary, ...body, gmailUrl: gmailUrl(address, summary.threadId) }
    } catch (err) {
      return {
        ...summary,
        to: '',
        cc: '',
        text: summary.preview,
        html: null,
        attachments: [],
        gmailUrl: gmailUrl(address, summary.threadId),
        bodyError: friendly(err).message
      }
    }
  }

  // ---------------------------------------------------------------- helpers

  private async withClient<T>(creds: EmailCredentials, fn: (c: ImapClient) => Promise<T>): Promise<T> {
    const server = this.server ?? imapServerFromEnv()
    let client: ImapClient
    try {
      client = await ImapClient.connect(server)
    } catch (err) {
      throw friendly(err)
    }
    try {
      await client.login(creds.address, creds.appPassword)
      return await fn(client)
    } catch (err) {
      throw friendly(err)
    } finally {
      await client.logout()
    }
  }

  /** Find Gmail's All Mail (special-use \All; its name depends on the account's language) and EXAMINE it. */
  private async openAllMail(client: ImapClient): Promise<{ mailbox: string; uidValidity: string }> {
    const boxes = await client.list()
    const all = boxes.find((b) => b.flags.some((f) => f.toLowerCase() === '\\all'))
    const mailbox = all?.name ?? '[Gmail]/All Mail'
    const { uidValidity } = await client.examine(mailbox)
    return { mailbox, uidValidity }
  }

  private syncRow(): SyncRow {
    return (this.db.prepare('SELECT * FROM email_sync WHERE id = 1').get() as SyncRow | undefined) ?? {
      account_key: null,
      mailbox: null,
      uid_validity: null,
      last_sync_at: null,
      last_attempt_at: null,
      last_error: null
    }
  }

  private clearCache(): void {
    this.db.exec(`
      DELETE FROM email_category_messages;
      DELETE FROM email_messages;
      DELETE FROM email_categories;
      UPDATE email_sync SET account_key = NULL, mailbox = NULL, uid_validity = NULL, last_sync_at = NULL,
        last_attempt_at = NULL, last_error = NULL WHERE id = 1;
    `)
  }

  private categoryCounts(): EmailCategoryCount[] {
    const rows = this.db.prepare('SELECT category, unread, total FROM email_categories').all() as {
      category: string
      unread: number
      total: number
    }[]
    const by = new Map(rows.map((r) => [r.category, r]))
    return EMAIL_CATEGORIES.map((c) => ({
      category: c,
      label: EMAIL_CATEGORY_INFO[c].label,
      unread: by.get(c)?.unread ?? 0,
      total: by.get(c)?.total ?? 0
    }))
  }

  private cachedMessages(id?: string): EmailSummary[] {
    const rows = (
      id
        ? this.db.prepare('SELECT * FROM email_messages WHERE msg_id = ?').all(id)
        : this.db.prepare('SELECT * FROM email_messages ORDER BY date DESC, uid DESC').all()
    ) as unknown as MessageRow[]
    const cats = new Map<string, EmailCategory[]>()
    for (const r of this.db.prepare('SELECT category, msg_id FROM email_category_messages').all() as {
      category: string
      msg_id: string
    }[]) {
      if (!isEmailCategory(r.category)) continue
      cats.set(r.msg_id, [...(cats.get(r.msg_id) ?? []), r.category])
    }
    const order = (c: EmailCategory): number => EMAIL_CATEGORIES.indexOf(c)
    return rows.map((r) => ({
      id: r.msg_id,
      threadId: r.thread_id,
      fromName: r.from_name,
      fromAddress: r.from_address,
      subject: r.subject,
      preview: r.preview,
      date: r.date,
      unread: r.unread === 1,
      starred: r.starred === 1,
      important: r.important === 1,
      hasAttachments: r.has_attachments === 1,
      categories: (cats.get(r.msg_id) ?? []).sort((a, b) => order(a) - order(b))
    }))
  }
}
