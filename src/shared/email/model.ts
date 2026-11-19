// Types, constants and pure helpers for the read-only Email page (Gmail over IMAP).
// Renderer-safe: no Node imports.

/** Tabs on the Email page, in order. The first five are Gmail's inbox categories. */
export const EMAIL_CATEGORIES = ['primary', 'promotions', 'social', 'updates', 'forums', 'starred', 'important'] as const
export type EmailCategory = (typeof EMAIL_CATEGORIES)[number]

/**
 * Label and Gmail search (sent with Gmail's X-GM-RAW IMAP extension, so Gmail does the sorting
 * exactly like its own tabs). Category tabs only hold inbox mail, like Gmail's; Starred and
 * Important match Gmail's views of the same name (archived mail included).
 */
export const EMAIL_CATEGORY_INFO: Record<EmailCategory, { label: string; query: string }> = {
  primary: { label: 'Primary', query: 'in:inbox category:primary' },
  promotions: { label: 'Promotions', query: 'in:inbox category:promotions' },
  social: { label: 'Social', query: 'in:inbox category:social' },
  updates: { label: 'Updates', query: 'in:inbox category:updates' },
  forums: { label: 'Forums', query: 'in:inbox category:forums' },
  starred: { label: 'Starred', query: 'is:starred' },
  important: { label: 'Important', query: 'is:important' }
}

export const isEmailCategory = (v: unknown): v is EmailCategory =>
  typeof v === 'string' && (EMAIL_CATEGORIES as readonly string[]).includes(v)

/** The app syncs on start and then every this many minutes (the MCP server re-syncs when older). */
export const EMAIL_REFRESH_MINUTES = 5
/** Newest messages cached per tab. */
export const EMAIL_PER_CATEGORY = 50

/** One cached message header (no body). */
export interface EmailSummary {
  /** Gmail's message id (X-GM-MSGID, decimal string): stable across folders and syncs */
  id: string
  /** Gmail's thread id (X-GM-THRID, decimal string), used for the "Open in Gmail" link */
  threadId: string
  fromName: string
  fromAddress: string
  subject: string
  /** Start of the text, whitespace collapsed (~200 chars) */
  preview: string
  /** When Gmail received it (ISO) */
  date: string
  unread: boolean
  starred: boolean
  important: boolean
  hasAttachments: boolean
  /** Tabs this message is listed under */
  categories: EmailCategory[]
}

export interface EmailCategoryCount {
  category: EmailCategory
  label: string
  /** Unread messages Gmail has under this tab (all of them, not only the cached ones) */
  unread: number
  /** Messages Gmail has under this tab */
  total: number
}

/** Everything the Email page needs, from the local cache. */
export interface EmailList {
  /** Gmail address + app password are saved */
  configured: boolean
  /** Saved address (null if not configured) */
  address: string | null
  lastSyncAt: string | null
  lastAttemptAt: string | null
  /** Error of the last sync attempt (null if it worked) */
  error: string | null
  /** The last sync failed, so this is the cached copy from lastSyncAt */
  offline: boolean
  categories: EmailCategoryCount[]
  /** Cached messages, newest first */
  messages: EmailSummary[]
}

export interface EmailAttachment {
  name: string
  type: string
  size: number
}

/** One message with its body, fetched live (read-only: BODY.PEEK, so it stays unread in Gmail). */
export interface EmailMessage extends EmailSummary {
  to: string
  cc: string
  /** Plain-text body (from text/plain, else converted from the HTML) */
  text: string
  /**
   * Sanitized HTML body or null. Show it only through emailSrcDoc() in a sandboxed iframe: that adds
   * a CSP that blocks scripts and (by default) remote images.
   */
  html: string | null
  attachments: EmailAttachment[]
  gmailUrl: string
  /** Set when the body couldn't be fetched (offline): text is then the cached preview */
  bodyError?: string
}

export interface EmailSyncResult {
  ok: boolean
  /** Messages newly added to the cache */
  newMessages: number
  error?: string
}

export interface EmailAccountInput {
  address: string
  appPassword: string
}

/** Gmail web link to the message's thread (thread ids are shown in hex in Gmail URLs). */
export function gmailUrl(address: string | null, threadId: string): string {
  let hex = ''
  try {
    hex = BigInt(threadId).toString(16)
  } catch {
    /* not a number: link to the inbox */
  }
  const account = address ? `?authuser=${encodeURIComponent(address)}` : '0/'
  return `https://mail.google.com/mail/u/${account}#${hex ? `all/${hex}` : 'inbox'}`
}

/**
 * Filter cached messages: by tab, unread only, and a search over sender, subject and preview
 * (every word must match, case-insensitive). Keeps the input order (newest first).
 */
export function filterEmails(
  messages: EmailSummary[],
  opts: { category?: EmailCategory | null; unreadOnly?: boolean; query?: string } = {}
): EmailSummary[] {
  const words = (opts.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  return messages.filter((m) => {
    if (opts.category && !m.categories.includes(opts.category)) return false
    if (opts.unreadOnly && !m.unread) return false
    if (!words.length) return true
    const hay = `${m.fromName} ${m.fromAddress} ${m.subject} ${m.preview}`.toLowerCase()
    return words.every((w) => hay.includes(w))
  })
}
