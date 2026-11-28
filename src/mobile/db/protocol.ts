// Messages between the page and the database worker (Forge #305). No browser or Node imports: it
// works over any MessagePort-like object (a Worker, the worker's global scope, Node's MessageChannel
// in the tests).
//
// page → worker   { kind: 'req', id, method, args }        call a DbHost method
// worker → page   { kind: 'res', id, ok, value | error }   its result
// worker → page   { kind: 'rpc', id, fn, args, select? }   the sync engine needs the server: the page
//                                                          runs it through its signed-in supabase-js
// page → worker   { kind: 'rpc-res', id, data, error }     (the session never enters the worker)

import type { RpcClient } from '../../shared/sync/engine.ts'

export interface PortLike {
  postMessage(message: unknown): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
}

type Req = { kind: 'req'; id: number; method: string; args: unknown[] }
type Res = { kind: 'res'; id: number; ok: boolean; value?: unknown; error?: string }
type Rpc = { kind: 'rpc'; id: number; fn: string; args: Record<string, unknown>; select?: { table: string; columns: string } }
type RpcRes = { kind: 'rpc-res'; id: number; data: unknown; error: { message: string } | null }
type Msg = Req | Res | Rpc | RpcRes

const isMsg = (m: unknown): m is Msg => !!m && typeof m === 'object' && typeof (m as { kind?: unknown }).kind === 'string'

// ---------- worker side ----------

/** Serve `target`'s methods to the page; returns the RpcClient the worker's sync engine uses. */
export function serveHost(port: PortLike, target: Record<string, unknown>): RpcClient {
  let next = 1
  const waiting = new Map<number, (r: RpcRes) => void>()
  port.addEventListener('message', (ev) => {
    const m = ev.data
    if (!isMsg(m)) return
    if (m.kind === 'rpc-res') {
      waiting.get(m.id)?.(m)
      waiting.delete(m.id)
      return
    }
    if (m.kind !== 'req') return
    const fn = target[m.method]
    const reply = (r: Omit<Res, 'kind' | 'id'>) => port.postMessage({ kind: 'res', id: m.id, ...r })
    if (typeof fn !== 'function' || m.method.startsWith('_')) {
      reply({ ok: false, error: `Unknown method ${m.method}` })
      return
    }
    Promise.resolve()
      .then(() => (fn as (...a: unknown[]) => unknown).apply(target, m.args))
      .then(
        (value) => reply({ ok: true, value }),
        (err: unknown) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) })
      )
  })
  const ask = (msg: Omit<Rpc, 'kind' | 'id'>) =>
    new Promise<{ data: unknown; error: { message: string } | null }>((resolve) => {
      const id = next++
      waiting.set(id, (r) => resolve({ data: r.data, error: r.error }))
      port.postMessage({ kind: 'rpc', id, ...msg })
    })
  return {
    rpc: (fn, args = {}) => ask({ fn, args }),
    from: (table) => ({ select: (columns) => ask({ fn: '', args: {}, select: { table, columns } }) })
  }
}

// ---------- page side ----------

export interface HostClient {
  call<T>(method: string, ...args: unknown[]): Promise<T>
}

/**
 * Talk to the worker. `server()` returns the signed-in client (supabase-js) for the engine's RPCs, or
 * null when signed out (the call then fails like being offline).
 */
export function connectHost(port: PortLike, server: () => RpcClient | null): HostClient {
  let next = 1
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  port.addEventListener('message', (ev) => {
    const m = ev.data
    if (!isMsg(m)) return
    if (m.kind === 'res') {
      const w = waiting.get(m.id)
      waiting.delete(m.id)
      if (!w) return
      if (m.ok) w.resolve(m.value)
      else w.reject(new Error(m.error ?? 'The database worker failed'))
      return
    }
    if (m.kind !== 'rpc') return
    const reply = (data: unknown, error: { message: string } | null) => port.postMessage({ kind: 'rpc-res', id: m.id, data, error })
    const client = server()
    if (!client) {
      reply(null, { message: 'Signed out' })
      return
    }
    const run = m.select ? client.from(m.select.table).select(m.select.columns) : client.rpc(m.fn, m.args)
    Promise.resolve(run).then(
      (r) => reply(r.data ?? null, r.error ? { message: String(r.error.message) } : null),
      (err: unknown) => reply(null, { message: err instanceof Error ? err.message : String(err) })
    )
  })
  return {
    call<T>(method: string, ...args: unknown[]): Promise<T> {
      const id = next++
      return new Promise<T>((resolve, reject) => {
        waiting.set(id, { resolve: resolve as (v: unknown) => void, reject })
        port.postMessage({ kind: 'req', id, method, args })
      })
    }
  }
}
