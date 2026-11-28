// A minimal Supabase client over fetch (Forge #303): email + password sign-in, token refresh and sign-out
// (GoTrue /auth/v1), RPC calls and table selects (PostgREST /rest/v1). Just what the sync engine's
// RpcSyncTransport needs, so no runtime npm dependency is added to the app. No Node or Electron
// imports (fetch only), so the phone could use it too.
//
// Requests: POST /auth/v1/token?grant_type=password | refresh_token, POST /auth/v1/logout,
// POST /rest/v1/rpc/<fn>, GET /rest/v1/<table>?select=<cols>. Every request sends the publishable key
// as `apikey`; signed-in ones add `Authorization: Bearer <access token>`. Error messages are built
// here and never contain a token, the password or the key.
import type { RpcClient } from './engine.ts'

export interface AuthSession {
  accessToken: string
  refreshToken: string
  /** When the access token expires (ms since epoch) */
  expiresAt: number
  userId: string
  email: string | null
}

export type SupabaseErrorKind = 'credentials' | 'expired' | 'network' | 'server'

export class SupabaseError extends Error {
  readonly kind: SupabaseErrorKind
  constructor(kind: SupabaseErrorKind, message: string) {
    super(message)
    this.kind = kind
  }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
}>

export interface SupabaseRestOptions {
  url: string
  publishableKey: string
  fetch?: FetchLike
  now?: () => number
  session?: AuthSession | null
  /** Called whenever the session changes (sign-in, refresh: Supabase rotates the refresh token) */
  onSession?: (s: AuthSession | null) => void
}

/** Refresh the access token when it has less than this left. */
const REFRESH_MARGIN_MS = 60_000

export class SupabaseRest implements RpcClient {
  private readonly url: string
  private readonly key: string
  private readonly fetchFn: FetchLike
  private readonly now: () => number
  private readonly onSession: (s: AuthSession | null) => void
  private sessionValue: AuthSession | null
  private refreshing: Promise<AuthSession> | null = null

  constructor(o: SupabaseRestOptions) {
    this.url = o.url.replace(/\/+$/, '')
    this.key = o.publishableKey
    this.fetchFn = o.fetch ?? (globalThis.fetch as unknown as FetchLike)
    this.now = o.now ?? Date.now
    this.onSession = o.onSession ?? (() => undefined)
    this.sessionValue = o.session ?? null
  }

  get session(): AuthSession | null {
    return this.sessionValue
  }

  private setSession(s: AuthSession | null): void {
    this.sessionValue = s
    this.onSession(s)
  }

  private async request(method: string, path: string, body: unknown, bearer: string | null): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = { apikey: this.key, 'Content-Type': 'application/json', Accept: 'application/json' }
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    let res: Awaited<ReturnType<FetchLike>>
    try {
      res = await this.fetchFn(`${this.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code
      throw new SupabaseError('network', `Couldn’t reach the sync server${code ? ` (${code})` : ''}. Working locally until it’s back.`)
    }
    const text = await res.text()
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, json }
  }

  /** The server's own short error message, without anything that looks like a token. */
  private static serverMessage(json: unknown): string {
    const o = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>
    const m = String(o.msg ?? o.message ?? o.error_description ?? o.error ?? '').slice(0, 200)
    return m.replace(/[A-Za-z0-9_-]{24,}(\.[A-Za-z0-9_-]+){0,2}/g, '…')
  }

  private toSession(json: unknown): AuthSession {
    const o = (json ?? {}) as {
      access_token?: string
      refresh_token?: string
      expires_in?: number
      expires_at?: number
      user?: { id?: string; email?: string }
    }
    if (!o.access_token || !o.refresh_token || !o.user?.id) throw new SupabaseError('server', 'The sync server sent an unexpected sign-in answer.')
    const expiresAt = o.expires_at ? o.expires_at * 1000 : this.now() + (o.expires_in ?? 3600) * 1000
    return { accessToken: o.access_token, refreshToken: o.refresh_token, expiresAt, userId: o.user.id, email: o.user.email ?? null }
  }

  /** Sign in with email + password. Throws SupabaseError('credentials') for a wrong email / password. */
  async signInWithPassword(email: string, password: string): Promise<AuthSession> {
    const r = await this.request('POST', '/auth/v1/token?grant_type=password', { email, password }, null)
    if (r.status === 400 || r.status === 401 || r.status === 422) {
      throw new SupabaseError('credentials', `Sign-in refused: ${SupabaseRest.serverMessage(r.json) || 'wrong email or password'}.`)
    }
    if (r.status >= 300) throw new SupabaseError('server', `The sync server answered ${r.status} to sign-in.`)
    const s = this.toSession(r.json)
    this.setSession(s)
    return s
  }

  /** Swap a refresh token for a new session (the refresh token changes too). */
  async refresh(refreshToken: string = this.sessionValue?.refreshToken ?? ''): Promise<AuthSession> {
    if (!refreshToken) throw new SupabaseError('expired', 'Not signed in.')
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      const r = await this.request('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: refreshToken }, null)
      if (r.status === 400 || r.status === 401) {
        this.setSession(null)
        throw new SupabaseError('expired', 'The sync sign-in has expired: sign in again under Settings › Sync.')
      }
      if (r.status >= 300) throw new SupabaseError('server', `The sync server answered ${r.status} to a token refresh.`)
      const s = this.toSession(r.json)
      this.setSession(s)
      return s
    })()
    try {
      return await this.refreshing
    } finally {
      this.refreshing = null
    }
  }

  /** Sign out on the server (best effort) and forget the session. */
  async signOut(): Promise<void> {
    const s = this.sessionValue
    this.setSession(null)
    if (!s) return
    try {
      await this.request('POST', '/auth/v1/logout', {}, s.accessToken)
    } catch {
      // offline: the local sign-out still counts
    }
  }

  private async accessToken(): Promise<string> {
    const s = this.sessionValue
    if (!s) throw new SupabaseError('expired', 'Not signed in to sync.')
    if (s.expiresAt - this.now() > REFRESH_MARGIN_MS) return s.accessToken
    return (await this.refresh(s.refreshToken)).accessToken
  }

  private async authed(method: string, path: string, body?: unknown): Promise<{ data: unknown; error: { message: string } | null }> {
    try {
      let r = await this.request(method, path, body, await this.accessToken())
      if (r.status === 401 && this.sessionValue) {
        await this.refresh(this.sessionValue.refreshToken)
        r = await this.request(method, path, body, await this.accessToken())
      }
      if (r.status >= 300) return { data: null, error: { message: `${r.status} ${SupabaseRest.serverMessage(r.json)}`.trim() } }
      return { data: r.json, error: null }
    } catch (err) {
      return { data: null, error: { message: (err as Error).message } }
    }
  }

  rpc(fn: string, args: Record<string, unknown> = {}): Promise<{ data: unknown; error: { message: string } | null }> {
    if (!/^\w+$/.test(fn)) return Promise.resolve({ data: null, error: { message: 'bad function name' } })
    return this.authed('POST', `/rest/v1/rpc/${fn}`, args)
  }

  from(table: string): { select(columns: string): Promise<{ data: unknown; error: { message: string } | null }> } {
    return {
      select: (columns: string) => {
        if (!/^\w+$/.test(table) || !/^[\w,]+$/.test(columns)) return Promise.resolve({ data: null, error: { message: 'bad select' } })
        return this.authed('GET', `/rest/v1/${table}?select=${columns}`)
      }
    }
  }
}
