// Watch later → Matt's YouTube playlist (Forge #328). Optional: with "Connect YouTube" done, saving a
// YouTube video for later also adds it to his playlist (default the one named "Up Next") with
// playlistItems.insert. Never removes anything from his playlists.
//
// Sign-in: Google OAuth for an installed ("Desktop app") client, with PKCE and a loopback redirect
// (http://127.0.0.1:<port>): the browser opens Google's consent page, Google sends the code back to
// the loopback server, and it is swapped for tokens. Scope `youtube` (needed for playlistItems.insert;
// the code only ever lists playlists and inserts items). The client id / secret (from Matt's own
// Google Cloud project) and the refresh token live only in Windows Credential Manager (one entry,
// JSON); the access token only in memory. Errors are built here and never contain a token or secret.
// Node-only (node:http, node:crypto); fetch is passed in (a fake in tests).
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FetchLike } from './watch-feed.ts'
import type { WatchLaterItem, WatchLaterYoutubeStatus } from './model.ts'
import { DEFAULT_WATCH_LATER_PLAYLIST, type YoutubePlaylistStatus } from './youtube-playlist-model.ts'

export { DEFAULT_WATCH_LATER_PLAYLIST, type YoutubePlaylistStatus }

export const YOUTUBE_OAUTH_CREDENTIAL_TARGET = 'ForgeDesk/YouTubePlaylist'
export const YOUTUBE_PLAYLIST_SCOPE = 'https://www.googleapis.com/auth/youtube'
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const API = 'https://www.googleapis.com/youtube/v3'

/** Where the secrets live (WindowsCredentialStore in the app, a memory store in tests). */
export interface SecretStoreLike {
  get(): Promise<string | null>
  set(value: string): Promise<void>
  delete(): Promise<void>
}

/** Where the chosen playlist (not secret) is kept: app_settings in the app. */
export interface PlaylistSettings {
  get(): { id: string; title: string } | null
  set(p: { id: string; title: string } | null): void
}

interface Secrets {
  clientId: string
  clientSecret: string
  refreshToken: string | null
}

export class YoutubePlaylistError extends Error {}

export interface YoutubePlaylistOptions {
  store: SecretStoreLike
  settings: PlaylistSettings
  fetch?: FetchLike
  /** Opens the consent page (shell.openExternal in the app) */
  openBrowser?: (url: string) => void | Promise<void>
  now?: () => number
  /** How long the browser sign-in may take */
  signInTimeoutMs?: number
}

/** Strip anything token-like from a message (Google's own error text included). */
function scrub(text: string): string {
  return text.replace(/\b(ya29\.|1\/\/)[\w.-]+/g, '$1…').replace(/[A-Za-z0-9_-]{30,}/g, '…').slice(0, 300)
}

export class YoutubePlaylistService {
  private readonly o: Required<Omit<YoutubePlaylistOptions, 'openBrowser'>> & Pick<YoutubePlaylistOptions, 'openBrowser'>
  private access: { token: string; expiresAt: number } | null = null

  constructor(o: YoutubePlaylistOptions) {
    this.o = { fetch: globalThis.fetch as unknown as FetchLike, now: Date.now, signInTimeoutMs: 5 * 60_000, ...o }
  }

  private async secrets(): Promise<Secrets | null> {
    const raw = await this.o.store.get()
    if (!raw) return null
    try {
      const v = JSON.parse(raw) as Partial<Secrets>
      return v.clientId && v.clientSecret ? { clientId: v.clientId, clientSecret: v.clientSecret, refreshToken: v.refreshToken ?? null } : null
    } catch {
      return null
    }
  }

  async status(): Promise<YoutubePlaylistStatus> {
    const s = await this.secrets()
    return { configured: !!s, connected: !!s?.refreshToken, playlist: s?.refreshToken ? this.o.settings.get() : null }
  }

  /** Save the OAuth client from Matt's Google Cloud project (Desktop app type). Signs out of the old one. */
  async saveClient(clientId: string, clientSecret: string): Promise<YoutubePlaylistStatus> {
    const id = clientId.trim()
    const secret = clientSecret.trim()
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) throw new YoutubePlaylistError('That doesn’t look like a Google OAuth client ID (…apps.googleusercontent.com).')
    if (secret.length < 10) throw new YoutubePlaylistError('Paste the client secret too (from the same OAuth client).')
    await this.o.store.set(JSON.stringify({ clientId: id, clientSecret: secret, refreshToken: null }))
    this.access = null
    this.o.settings.set(null)
    return this.status()
  }

  /** Forget the sign-in (and the client). Nothing is changed on YouTube. */
  async disconnect(): Promise<YoutubePlaylistStatus> {
    await this.o.store.delete()
    this.access = null
    this.o.settings.set(null)
    return this.status()
  }

  /** The consent-page URL for a loopback redirect (exported for tests). */
  static authUrl(clientId: string, redirectUri: string, challenge: string, state: string): string {
    const p = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: YOUTUBE_PLAYLIST_SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      state
    })
    return `${AUTH_URL}?${p.toString()}`
  }

  /**
   * "Connect YouTube": open Google's consent page, wait for the loopback redirect, swap the code for
   * tokens, store the refresh token, and pick the playlist named "Up Next" if there is one.
   */
  async connect(): Promise<YoutubePlaylistStatus> {
    const s = await this.secrets()
    if (!s) throw new YoutubePlaylistError('Save the OAuth client ID and secret first.')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const state = randomBytes(16).toString('base64url')
    let server: Server | null = null
    const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      let redirectUri = ''
      const timer = setTimeout(() => reject(new YoutubePlaylistError('The YouTube sign-in wasn’t finished within 5 minutes.')), this.o.signInTimeoutMs)
      server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        const done = (ok: boolean, text: string): void => {
          res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><meta charset="utf-8"><title>Forge Desk</title><p style="font:16px system-ui">${text}</p>`)
        }
        if (u.searchParams.get('state') !== state) return done(false, 'This sign-in link doesn’t belong to Forge Desk. Close this tab.')
        const err = u.searchParams.get('error')
        const c = u.searchParams.get('code')
        // Settle only on an answer (a code or an error); anything else keeps waiting until the timeout,
        // so Connect YouTube can never hang (Forge #337).
        if (err) {
          clearTimeout(timer)
          done(false, 'YouTube wasn’t connected. You can close this tab.')
          return reject(new YoutubePlaylistError(`Google said: ${scrub(err)}`))
        }
        if (!c) {
          clearTimeout(timer)
          done(false, 'No code from Google. Close this tab and try again.')
          return reject(new YoutubePlaylistError('Google sent no sign-in code. Try Connect YouTube again.'))
        }
        clearTimeout(timer)
        done(true, 'YouTube is connected to Forge Desk. You can close this tab.')
        resolve({ code: c, redirectUri })
      })
      server.listen(0, '127.0.0.1', () => {
        redirectUri = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
        void Promise.resolve(this.o.openBrowser?.(YoutubePlaylistService.authUrl(s.clientId, redirectUri, challenge, state))).catch(reject)
      })
    }).finally(() => (server as Server | null)?.close())
    const tokens = await this.token({
      grant_type: 'authorization_code',
      code: code.code,
      code_verifier: verifier,
      redirect_uri: code.redirectUri,
      client_id: s.clientId,
      client_secret: s.clientSecret
    })
    if (!tokens.refresh_token) throw new YoutubePlaylistError('Google gave no refresh token; remove Forge Desk under your Google Account › Security › Third-party access and connect again.')
    await this.o.store.set(JSON.stringify({ ...s, refreshToken: tokens.refresh_token }))
    this.access = { token: tokens.access_token, expiresAt: this.o.now() + (tokens.expires_in ?? 3600) * 1000 }
    try {
      const lists = await this.listPlaylists()
      const pick = lists.find((p) => p.title.trim().toLowerCase() === DEFAULT_WATCH_LATER_PLAYLIST.toLowerCase())
      if (pick) this.o.settings.set(pick)
    } catch {
      // the playlist can be picked later
    }
    return this.status()
  }

  private async token(body: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; expires_in?: number }> {
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.o.fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() })
    } catch {
      throw new YoutubePlaylistError('Couldn’t reach Google (offline?).')
    }
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text)
    } catch {
      // not JSON
    }
    if (!res.ok || typeof json.access_token !== 'string') {
      const why = typeof json.error === 'string' ? json.error : `answered ${res.status}`
      if (why === 'invalid_grant') {
        const s = await this.secrets()
        if (s) await this.o.store.set(JSON.stringify({ ...s, refreshToken: null }))
        throw new YoutubePlaylistError('The YouTube connection has expired or was removed: connect YouTube again.')
      }
      throw new YoutubePlaylistError(`Google refused the sign-in (${scrub(why)}).`)
    }
    return json as { access_token: string; refresh_token?: string; expires_in?: number }
  }

  private async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - this.o.now() > 60_000) return this.access.token
    const s = await this.secrets()
    if (!s?.refreshToken) throw new YoutubePlaylistError('YouTube isn’t connected.')
    const t = await this.token({ grant_type: 'refresh_token', refresh_token: s.refreshToken, client_id: s.clientId, client_secret: s.clientSecret })
    this.access = { token: t.access_token, expiresAt: this.o.now() + (t.expires_in ?? 3600) * 1000 }
    return t.access_token
  }

  private async api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>> {
    const token = await this.accessToken()
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.o.fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    } catch {
      throw new YoutubePlaylistError('Couldn’t reach YouTube (offline?).')
    }
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text)
    } catch {
      // not JSON
    }
    if (!res.ok) {
      const e = json.error as { message?: string; errors?: { reason?: string }[] } | undefined
      const reason = e?.errors?.[0]?.reason ?? e?.message ?? `answered ${res.status}`
      throw new YoutubePlaylistError(`YouTube: ${scrub(String(reason))}`)
    }
    return json
  }

  /** Matt's playlists (title + id), for picking one. */
  async listPlaylists(): Promise<{ id: string; title: string }[]> {
    const out: { id: string; title: string }[] = []
    let page = ''
    for (let i = 0; i < 5; i++) {
      const j = await this.api('GET', `/playlists?part=snippet&mine=true&maxResults=50${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`)
      for (const it of (j.items as { id: string; snippet?: { title?: string } }[] | undefined) ?? []) out.push({ id: it.id, title: it.snippet?.title ?? it.id })
      page = typeof j.nextPageToken === 'string' ? j.nextPageToken : ''
      if (!page) break
    }
    return out
  }

  setPlaylist(p: { id: string; title: string }): YoutubePlaylistStatus['playlist'] {
    if (!/^[\w-]+$/.test(p.id)) throw new YoutubePlaylistError('Unknown playlist')
    this.o.settings.set({ id: p.id, title: p.title })
    return this.o.settings.get()
  }

  /** Add a YouTube video to the chosen playlist (the only change this ever makes on YouTube). */
  async addVideo(videoId: string): Promise<void> {
    if (!/^[\w-]{11}$/.test(videoId)) throw new YoutubePlaylistError('Only YouTube videos can go on a YouTube playlist.')
    const p = this.o.settings.get()
    if (!p) throw new YoutubePlaylistError('No playlist picked yet (Watch List › Watch later › YouTube playlist).')
    await this.api('POST', '/playlistItems?part=snippet', { snippet: { playlistId: p.id, resourceId: { kind: 'youtube#video', videoId } } })
  }
}

/**
 * Watch later with the optional YouTube sync (Forge #328): always saves to Forge Desk's list first;
 * then a YouTube video goes onto the chosen playlist when YouTube is set up. A failure keeps the
 * local item and records why ("Not added to YouTube: <reason>", Retry). Patreon episodes and a
 * never-configured YouTube stay local without a message.
 */
export async function saveForLaterAndSync(
  watch: {
    saveForLater(videoId: string): WatchLaterItem
    setWatchLaterYoutube(videoId: string, status: WatchLaterYoutubeStatus, error?: string | null): void
    listWatchLater(): WatchLaterItem[]
  },
  youtube: YoutubePlaylistService | null,
  videoId: string
): Promise<WatchLaterItem> {
  const item = watch.saveForLater(videoId)
  return syncWatchLater(watch, youtube, item)
}

/** Add a saved item to the YouTube playlist (also Retry). Returns the item as stored afterwards. */
export async function syncWatchLater(
  watch: {
    setWatchLaterYoutube(videoId: string, status: WatchLaterYoutubeStatus, error?: string | null): void
    listWatchLater(): WatchLaterItem[]
  },
  youtube: YoutubePlaylistService | null,
  item: WatchLaterItem
): Promise<WatchLaterItem> {
  const id = item.video.videoId
  if (item.video.source !== 'youtube' || item.youtube === 'added') return item
  const st = youtube ? await youtube.status().catch(() => null) : null
  if (!st?.configured) {
    // Not set up (any more): nothing to retry, and an old failure is no longer true.
    if (item.youtubeError || item.youtube === 'failed') watch.setWatchLaterYoutube(id, 'none')
    return watch.listWatchLater().find((i) => i.video.videoId === id) ?? item
  }
  try {
    if (!st.connected) throw new YoutubePlaylistError('YouTube isn’t connected (Watch later › YouTube playlist › Connect YouTube).')
    await youtube!.addVideo(id)
    watch.setWatchLaterYoutube(id, 'added')
  } catch (err) {
    watch.setWatchLaterYoutube(id, 'failed', err instanceof Error ? err.message : String(err))
  }
  return watch.listWatchLater().find((i) => i.video.videoId === id) ?? item
}
