// The database worker (Forge #305, docs/SYNC_PLAN.md section 2): sqlite-wasm with the `opfs-sahpool`
// VFS (the browser's private file system; no SharedArrayBuffer, so no COOP/COEP headers, works on
// Android Chrome). The OO1 API is synchronous here, which is what the shared repositories and the
// sync engine need. Everything else lives in DbHost (host.ts), which the tests run under Node.
import sqlite3InitModule, { type SAHPoolUtil, type Sqlite3Static } from '@sqlite.org/sqlite-wasm'
import { DbHost } from './host.ts'
import { serveHost, type PortLike } from './protocol.ts'
import { wrapWasmDb, WASM_PRAGMAS } from './wasm-db.ts'

const DB_FILE = '/forge-desk.db'
const POOL_NAME = 'forge-desk'

const scope = self as unknown as PortLike

let ready: Promise<{ sqlite3: Sqlite3Static; pool: SAHPoolUtil }> | null = null
const init = () =>
  (ready ??= (async () => {
    const sqlite3 = await sqlite3InitModule()
    try {
      const pool = await sqlite3.installOpfsSAHPoolVfs({ name: POOL_NAME, initialCapacity: 6 })
      return { sqlite3, pool }
    } catch (err) {
      ready = null
      // The pool holds exclusive handles: a second tab or window can't open it at the same time.
      throw new Error(
        `Couldn't open the phone's database (${err instanceof Error ? err.message : String(err)}). ` +
          'If Forge Desk is open in another tab or window, close it and reload.'
      )
    }
  })())

const host = new DbHost({
  open: async () => {
    const { sqlite3, pool } = await init()
    const db = wrapWasmDb(sqlite3, new pool.OpfsSAHPoolDb(DB_FILE))
    db.exec(WASM_PRAGMAS)
    return db
  },
  erase: async () => {
    const { pool } = await init()
    await pool.wipeFiles()
  },
  server: serveHost(scope, {
    open: () => host.open(),
    status: () => host.status(),
    signedIn: (userId: string) => host.signedIn(userId),
    sync: () => host.sync(),
    wipe: () => host.wipe()
  })
})
