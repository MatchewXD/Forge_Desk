// The phone's DbLike (Forge #305, docs/SYNC_PLAN.md section 2): sqlite-wasm's synchronous OO1 API in
// the shape node:sqlite's DatabaseSync has on the PC, so the shared migrations, repositories and the
// sync engine run unchanged. No browser or Node imports: the worker opens the file (OPFS, opfs-sahpool)
// and the tests open an in-memory database under Node.
//
// Prepared statements are cached per SQL text (the repositories call prepare() inside their methods),
// so a busy session doesn't pile up unfinalized statements; close() finalizes them all.
import type { Database, PreparedStatement, Sqlite3Static } from '@sqlite.org/sqlite-wasm'
import type { DbLike, DbStatement, SqlValue } from '../../shared/db/db-like.ts'

const CACHE_LIMIT = 256

export interface WasmDb extends DbLike {
  /** Finalize the cached statements and close the database */
  close(): void
  /** The underlying OO1 handle (for the worker's own maintenance, never the repositories) */
  readonly raw: Database
}

/** Column values as node:sqlite returns them: integers as numbers when they fit, blobs as Uint8Array. */
function row(st: PreparedStatement): Record<string, unknown> {
  return st.get({}) as Record<string, unknown>
}

export function wrapWasmDb(sqlite3: Sqlite3Static, db: Database): WasmDb {
  const capi = sqlite3.capi as unknown as {
    sqlite3_get_autocommit(p: unknown): number
    sqlite3_changes(p: unknown): number
    sqlite3_last_insert_rowid(p: unknown): bigint | number
  }
  const cache = new Map<string, PreparedStatement>()
  // A failing step is also logged through config.warn; the thrown error carries the same text (and the
  // sync engine expects some, e.g. adopting a seeded work type on a UNIQUE clash), so don't log it twice.
  const config = sqlite3.config as unknown as { warn: (...args: unknown[]) => void; forgeQuiet?: boolean }
  if (!config.forgeQuiet) {
    const warn = config.warn
    config.warn = (...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].startsWith('sqlite3_step() rc=')) return
      warn(...args)
    }
    config.forgeQuiet = true
  }

  const statement = (sql: string): PreparedStatement => {
    let st = cache.get(sql)
    if (st) {
      // Most recently used last, so the oldest is evicted first.
      cache.delete(sql)
      cache.set(sql, st)
      return st
    }
    st = db.prepare(sql)
    cache.set(sql, st)
    if (cache.size > CACHE_LIMIT) {
      const [oldSql, old] = cache.entries().next().value as [string, PreparedStatement]
      cache.delete(oldSql)
      old.finalize()
    }
    return st
  }

  /** Bind, run `fn`, and always leave the statement reset with no bindings. */
  const use = <T>(sql: string, params: SqlValue[], fn: (st: PreparedStatement) => T): T => {
    const st = statement(sql)
    try {
      if (params.length > 0) st.bind(params as never)
      return fn(st)
    } finally {
      st.reset(true)
    }
  }

  const rowid = (v: bigint | number): number | bigint => {
    if (typeof v === 'bigint' && v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(v)
    return v
  }

  const prepare = (sql: string): DbStatement => ({
    run: (...params: SqlValue[]) =>
      use(sql, params, (st) => {
        while (st.step()) {
          /* drain (e.g. INSERT … RETURNING) */
        }
        return { changes: capi.sqlite3_changes(db.pointer), lastInsertRowid: rowid(capi.sqlite3_last_insert_rowid(db.pointer)) }
      }),
    get: (...params: SqlValue[]) => use(sql, params, (st) => (st.step() ? row(st) : undefined)),
    all: (...params: SqlValue[]) =>
      use(sql, params, (st) => {
        const out: Record<string, unknown>[] = []
        while (st.step()) out.push(row(st))
        return out
      })
  })

  return {
    raw: db,
    exec: (sql: string) => {
      db.exec(sql)
    },
    prepare,
    get isTransaction() {
      return capi.sqlite3_get_autocommit(db.pointer) === 0
    },
    close: () => {
      for (const st of cache.values()) st.finalize()
      cache.clear()
      db.close()
    }
  }
}

/** The pragmas openDatabase() sets on the PC that make sense in a single-connection browser database. */
export const WASM_PRAGMAS = 'PRAGMA foreign_keys = ON; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL;'
