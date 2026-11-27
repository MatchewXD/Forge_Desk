// The small database interface the repositories, migrations and sync code use (Forge #302,
// docs/SYNC_PLAN.md section 2 "Why the phone runs SQLite too"). Pure types, no imports.
//
// node:sqlite's DatabaseSync fits it as is (the PC: app, MCP server, queue.ts). The phone wraps
// sqlite-wasm's synchronous OO1 API (inside a Web Worker) in the same shape, so the same rules run on
// both. Only add a member here when the code really needs it, and keep it implementable on sqlite-wasm.

/** A value SQLite accepts as a parameter (and returns). */
export type SqlValue = null | number | bigint | string | Uint8Array

/** A prepared statement: positional parameters only. */
export interface DbStatement {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  /** The first row, or undefined */
  get(...params: SqlValue[]): Record<string, unknown> | undefined
  all(...params: SqlValue[]): Record<string, unknown>[]
}

export interface DbLike {
  /** Run one or more statements without parameters or results */
  exec(sql: string): void
  prepare(sql: string): DbStatement
  /** True while a transaction is open (BEGIN … COMMIT/ROLLBACK) */
  readonly isTransaction: boolean
}
