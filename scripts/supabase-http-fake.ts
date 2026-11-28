// Test helper (Forge #304): a local HTTP stand-in for a Supabase project on 127.0.0.1, so a spawned
// MCP server / queue.ts runs the real SupabaseRest client + sync engine without any network. Auth
// (GoTrue): password sign-in, refresh (rotating tokens), logout. Data (PostgREST): /rest/v1/rpc/<fn>
// and /rest/v1/<table>?select= go to the PGlite "Supabase" of scripts/supabase-pglite.ts as the signed-in
// user. `delayMs` slows every answer (to test time limits); `requests` counts what was asked.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createFakeSupabase, type FakeSupabase } from './supabase-pglite.ts'

export interface HttpFakeSupabase {
  url: string
  key: string
  email: string
  password: string
  user: string
  pg: FakeSupabase
  /** Every request path, in order */
  requests: string[]
  delayMs: number
  close(): Promise<void>
}

export async function startHttpFakeSupabase(user = '55555555-5555-4555-8555-555555555555'): Promise<HttpFakeSupabase> {
  const pg = await createFakeSupabase()
  const key = 'sb_publishable_localtestkey0000'
  const email = 'matt@example.com'
  const password = 'correct horse battery'
  const access = new Set<string>()
  const refresh = new Set<string>()
  let n = 0
  const issue = (): object => {
    n++
    const a = `access-${n}-${Math.random().toString(36).slice(2)}`
    const r = `refresh-${n}-${Math.random().toString(36).slice(2)}`
    access.add(a)
    refresh.add(r)
    return { access_token: a, refresh_token: r, expires_in: 3600, user: { id: user, email } }
  }
  const client = pg.client(user)
  const state = { requests: [] as string[], delayMs: 0 }

  const body = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : {})
        } catch {
          resolve({})
        }
      })
    })
  const send = (res: ServerResponse, status: number, data: unknown): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(data === undefined ? '' : JSON.stringify(data))
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    state.requests.push(`${req.method} ${u.pathname}${u.search}`)
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs))
    if (req.headers.apikey !== key) return send(res, 401, { message: 'No API key found in request' })
    const b = (await body(req)) as Record<string, unknown>
    if (u.pathname === '/auth/v1/token') {
      const grant = u.searchParams.get('grant_type')
      if (grant === 'password') return b.email === email && b.password === password ? send(res, 200, issue()) : send(res, 400, { msg: 'Invalid login credentials' })
      if (grant === 'refresh_token') {
        const t = String(b.refresh_token ?? '')
        if (!refresh.delete(t)) return send(res, 400, { msg: 'Invalid Refresh Token' })
        return send(res, 200, issue())
      }
      return send(res, 400, { msg: 'unsupported grant' })
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
    if (u.pathname === '/auth/v1/logout') {
      access.delete(bearer)
      return send(res, 204, undefined)
    }
    if (!access.has(bearer)) return send(res, 401, { message: 'JWT expired' })
    const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(u.pathname)
    if (rpc && req.method === 'POST') {
      const r = await client.rpc(rpc[1], b)
      return r.error ? send(res, 400, { message: r.error.message }) : send(res, 200, r.data)
    }
    const table = /^\/rest\/v1\/(\w+)$/.exec(u.pathname)
    if (table && req.method === 'GET') {
      const r = await client.from(table[1]).select(u.searchParams.get('select') ?? '*')
      return r.error ? send(res, 400, { message: r.error.message }) : send(res, 200, r.data)
    }
    return send(res, 404, { message: 'not found' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    key,
    email,
    password,
    user,
    pg,
    get requests() {
      return state.requests
    },
    get delayMs() {
      return state.delayMs
    },
    set delayMs(v: number) {
      state.delayMs = v
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
      await pg.close()
    }
  } as HttpFakeSupabase
}
