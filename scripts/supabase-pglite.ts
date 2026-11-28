// Test helper (Forge #301): a local stand-in for a Supabase project, on PGlite (Postgres in WASM, in
// this process; no network). Sets up what Supabase provides (roles anon / authenticated, auth.uid()
// reading request.jwt.claim.sub), applies supabase/migrations/*.sql, and hands out clients shaped like
// a signed-in supabase-js client (`rpc`, `from(...).select(...)`), each acting as one user, so the
// real RpcSyncTransport runs against it.
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import type { RpcClient } from '../src/shared/sync/engine.ts'

const MIGRATIONS = resolve(import.meta.dirname, '../supabase/migrations')

export interface FakeSupabase {
  pg: PGlite
  /** A client signed in as `user` (a uuid). */
  client(user: string): RpcClient & { calls: string[]; offline: boolean }
  close(): Promise<void>
}

export async function createFakeSupabase(): Promise<FakeSupabase> {
  const pg = new PGlite()
  await pg.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
  `)
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) await pg.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))

  // One connection: run each call to completion, as its user.
  let queue: Promise<unknown> = Promise.resolve()
  const asUser = <T>(user: string, fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      await pg.exec(`set request.jwt.claim.sub = '${user}'; set role authenticated;`)
      try {
        return await fn()
      } finally {
        await pg.exec(`reset role; set request.jwt.claim.sub = '';`)
      }
    })
    queue = run.catch(() => undefined)
    return run
  }

  return {
    pg,
    client(user: string) {
      const c = {
        calls: [] as string[],
        offline: false,
        async rpc(fn: string, args: Record<string, unknown> = {}) {
          c.calls.push(fn)
          if (c.offline) return { data: null, error: { message: 'Failed to fetch (offline)' } }
          const names = Object.keys(args)
          const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`
          try {
            const params = names.map((n) => (typeof args[n] === 'object' && args[n] !== null ? JSON.stringify(args[n]) : args[n]))
            const rows = await asUser(user, async () => (await pg.query<{ r: unknown }>(sql, params)).rows)
            return { data: rows[0]?.r ?? null, error: null }
          } catch (err) {
            return { data: null, error: { message: (err as Error).message } }
          }
        },
        from(table: string) {
          return {
            async select(columns: string) {
              c.calls.push(`select ${table}`)
              if (c.offline) return { data: null, error: { message: 'Failed to fetch (offline)' } }
              try {
                const rows = await asUser(user, async () => (await pg.query(`select ${columns} from public.${table}`)).rows)
                return { data: rows, error: null }
              } catch (err) {
                return { data: null, error: { message: (err as Error).message } }
              }
            }
          }
        }
      }
      return c
    },
    close: () => pg.close()
  }
}
