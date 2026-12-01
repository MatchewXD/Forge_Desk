// Phone alerts (Forge #315): types and pure helpers. Renderer-safe (no Node or Electron imports).
//
// Forge Desk posts a short plain-text message to an ntfy topic (https://ntfy.sh by default) when
// work gets stuck: an auto-merge that waits for Matt, a task set to blocked, the work queue stopping
// or dying. The server + topic live in Windows Credential Manager (a topic name works like a
// password); everything else here is in app_settings.

/** Kinds of alert, each with its own on/off switch. */
export type AlertKind = 'waiting' | 'review' | 'blocked' | 'queue' | 'summary'

export const ALERT_KINDS: readonly AlertKind[] = ['waiting', 'review', 'blocked', 'queue', 'summary']

export const ALERT_KIND_LABEL: Record<AlertKind, string> = {
  waiting: 'Auto-merge stopped and a task waits for you (also a merge from the Review page or the phone that stopped)',
  review: 'A task arrives in Review (every hand-back; auto-merge usually takes these, so off by default)',
  blocked: 'A task is set to blocked',
  queue: 'The work queue stops, dies (no heartbeat for 20 min while tasks wait) or hits its blocked streak',
  summary: 'Evening summary (merged today / waiting)'
}

export interface AlertSettings {
  /** Master switch */
  enabled: boolean
  /** A server + topic is saved in Credential Manager (set by saveConfig, so a scan needn't ask Windows) */
  configured: boolean
  kinds: Record<AlertKind, boolean>
  quietHours: boolean
  /** "HH:MM", local time in `timeZone` */
  quietStart: string
  quietEnd: string
  /** IANA time zone for quiet hours and the evening summary */
  timeZone: string
  /** "HH:MM": when the evening summary goes out */
  summaryTime: string
  /**
   * The phone app's address (Forge #358, e.g. https://forge-desk.vercel.app). When set, tapping an
   * alert about a task opens it on the phone's Review tab (ntfy's Click header). '' = no link.
   */
  phoneAppUrl: string
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  enabled: true,
  configured: false,
  kinds: { waiting: true, review: false, blocked: true, queue: true, summary: false },
  quietHours: true,
  quietStart: '23:00',
  quietEnd: '07:00',
  timeZone: 'America/Los_Angeles',
  summaryTime: '18:00',
  phoneAppUrl: ''
}

export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh'
/** Alerts within this many seconds of the last one are grouped into the next message. */
export const ALERT_GROUP_SECONDS = 60
/** Hard cap on a message body (plain text). */
export const ALERT_MAX_CHARS = 200
/** The queue counts as dead after this long without a heartbeat while todo tasks wait. */
export const QUEUE_DEAD_MINUTES = 20
/** A message that can't be delivered is retried this many times, then dropped. */
export const ALERT_MAX_ATTEMPTS = 3

/** The ntfy server + topic (kept in Credential Manager only). */
export interface AlertConfig {
  server: string
  topic: string
}

/** One event waiting to be sent. `text` is already the plain one-line alert. */
export interface AlertEvent {
  kind: AlertKind
  text: string
  at: string
  attempts?: number
  /** The task it is about (its sync uid), for the link that opens it on the phone (Forge #358) */
  taskUid?: string | null
}

/** What the Settings page shows. Never contains the topic itself. */
export interface AlertsOverview {
  settings: AlertSettings
  /** Last 4 characters of the saved topic, for "saved: …abcd" */
  topicHint: string | null
  server: string | null
  pending: number
  lastSentAt: string | null
  lastError: string | null
  quietNow: boolean
}

export interface AlertSendResult {
  ok: boolean
  /** Plain-language error; never contains the topic or server URL */
  error?: string
}

/** ntfy topic rule: letters, digits, _ and -, at most 64. We ask for at least 12 (it works like a password). */
export function validateTopic(topic: string): string | null {
  const t = topic.trim()
  if (!t) return 'Enter a topic name'
  if (!/^[A-Za-z0-9_-]+$/.test(t)) return 'A topic name may only use letters, digits, - and _'
  if (t.length > 64) return 'A topic name can be at most 64 characters'
  if (t.length < 12) return 'Use a long random topic name (12+ characters): anyone who knows it can read your alerts'
  return null
}

/** The server must be an https URL (http only for this PC, e.g. a self-hosted ntfy on localhost). */
export function validateServer(server: string): string | null {
  let u: URL
  try {
    u = new URL(server.trim())
  } catch {
    return 'The server must be a URL like https://ntfy.sh'
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return 'The server must start with https://'
  if (u.search || u.hash || u.username || u.password) return 'The server must be a plain address like https://ntfy.sh'
  return null
}

const TOPIC_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'

/** A suggested random topic name: "forge-desk-" + 20 random characters (~100 bits). */
export function suggestTopicName(random?: (count: number) => ArrayLike<number>): string {
  const bytes = random ? random(20) : globalThis.crypto.getRandomValues(new Uint8Array(20))
  let s = ''
  for (let i = 0; i < 20; i++) s += TOPIC_ALPHABET[(bytes[i] ?? 0) % TOPIC_ALPHABET.length]
  return `forge-desk-${s}`
}

/** Minutes since midnight of `now` in `timeZone`. */
export function minutesInZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0)
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0)
  return (h % 24) * 60 + m
}

/** YYYY-MM-DD of `now` in `timeZone`. */
export function dayInZone(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export function parseClock(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return null
  return h * 60 + min
}

/** Inside quiet hours? (A start after the end wraps past midnight, e.g. 23:00–07:00.) */
export function isQuietTime(now: Date, s: Pick<AlertSettings, 'quietHours' | 'quietStart' | 'quietEnd' | 'timeZone'>): boolean {
  if (!s.quietHours) return false
  const start = parseClock(s.quietStart)
  const end = parseClock(s.quietEnd)
  if (start === null || end === null || start === end) return false
  const t = minutesInZone(now, s.timeZone)
  return start < end ? t >= start && t < end : t >= start || t < end
}

/**
 * Make text safe for an alert: no links, no long tokens / keys, no `key=value` secrets, no code
 * blocks, one line. Alerts only ever carry a task number, its title and a short reason.
 */
export function scrubAlertText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')
    .replace(/\b(api[_ -]?key|key|token|password|passwd|secret|topic)\b\s*[:=]\s*\S+/gi, '$1 [hidden]')
    .replace(/\b(sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{6,}/g, '[hidden]')
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, '[hidden]')
    .replace(/[*_#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function cut(text: string, max: number): string {
  const t = text.trim()
  return t.length <= max ? t : `${t.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

/** "#311 Aim bar" with the title scrubbed and cut short. */
export function taskLabel(id: number, title: string): string {
  return `#${id} ${cut(scrubAlertText(title), 48)}`
}

/** The short reason labels the auto-merge pipeline records (StopReason.short), in plain words. */
export function plainStopReason(short: string): string {
  const s = short.trim()
  const safety: Record<string, string> = {
    money: 'money',
    credentials: 'credentials',
    'delete-data': 'deleting data',
    'pc-control': 'PC control'
  }
  if (safety[s]) return `safety check said ${safety[s]}`
  if (s === 'manual-tag' || s === 'matt-reviews') return 'tagged [manual]'
  if (s === 'manual policy') return 'manual merge policy'
  if (s === 'paused') return 'auto-merge is paused'
  if (s === 'reviewer concern') return 'reviewer concern, auto-fix used up'
  if (s === 'merge conflicts' || s === 'conflicts') return 'merge conflicts, auto-fix used up'
  return scrubAlertText(s)
}

/** The first sentence of a blocked note, without its "Blocked by /work-queue:" prefix. */
export function blockedReason(note: string | null | undefined): string {
  if (!note) return 'no reason given'
  let t = scrubAlertText(note.replace(/^\s*\**\s*blocked(\s+by\s+\/?[\w-]+)?\s*\**\s*[:.-]\s*/i, ''))
  const end = t.search(/[.!?](\s|$)/)
  if (end > 0) t = t.slice(0, end)
  return cut(t || 'no reason given', 90)
}

const KIND_ORDER: Record<AlertKind, number> = { waiting: 0, review: 1, blocked: 2, queue: 3, summary: 4 }

/**
 * The phone app's address: '' (none), an https URL without query / hash (http only for localhost), or
 * (Forge #359) the Android app's own scheme, `forgedesk://app`, so tapping an alert opens the app.
 */
export function validatePhoneAppUrl(url: string): string | null {
  const t = url.trim()
  if (!t) return null
  let u: URL
  try {
    u = new URL(t)
  } catch {
    return 'The phone app address must be a URL like https://forge-desk.vercel.app'
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol === 'forgedesk:') return u.search || u.hash || u.username || u.password || !u.host ? 'Use exactly forgedesk://app for the Android app' : null
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return 'The phone app address must start with https:// (or be forgedesk://app)'
  if (u.search || u.hash || u.username || u.password) return 'The phone app address must be a plain address like https://forge-desk.vercel.app'
  return null
}

/**
 * Where tapping an alert goes (ntfy's Click header, Forge #358): the phone app's Review tab, opened on
 * the task when the message is about exactly one task. Null without a phone app address or a task.
 */
export function alertClickUrl(phoneAppUrl: string, events: readonly AlertEvent[]): string | null {
  const base = phoneAppUrl.trim()
  if (!base || validatePhoneAppUrl(base)) return null
  const uids = [...new Set(events.map((e) => e.taskUid).filter((u): u is string => !!u))]
  if (!uids.length) return null
  const root = base.endsWith('/') ? base : `${base}/`
  return uids.length === 1 ? `${root}#review/${uids[0]}` : `${root}#review`
}

/**
 * One message for every pending event (grouped), plain text, at most ALERT_MAX_CHARS, starting with
 * what Matt can act on (waiting / blocked tasks first).
 */
export function buildAlertMessage(events: readonly AlertEvent[]): string {
  if (!events.length) return ''
  const sorted = [...events].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.at.localeCompare(b.at))
  const body = sorted.length === 1 ? sorted[0].text : `${sorted.length} alerts: ${sorted.map((e) => e.text).join('; ')}`
  return cut(body.replace(/\s+/g, ' '), ALERT_MAX_CHARS)
}

export const ALERT_TEST_MESSAGE = 'Forge Desk test alert: phone alerts work. You will get one here when work gets stuck.'
