// Node-only: the encrypted money data file.
//
// Money data is never written to disk in plain text. The working copy is an in-memory SQLite
// database; after each change every table is dumped to JSON, gzipped and encrypted with
// AES-256-GCM, then written atomically (temp file + rename). The 256-bit key is random and lives
// only in Windows Credential Manager (DPAPI-protected, see secrets.ts).
//
// File layout: "FDMONEY1" (8 bytes, also the GCM additional data) | IV (12) | tag (16) | ciphertext
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { gunzipSync, gzipSync } from 'node:zlib'

const MAGIC = Buffer.from('FDMONEY1', 'ascii')
const IV_LEN = 12
const TAG_LEN = 16
export const KEY_BYTES = 32

export class MoneyCryptoError extends Error {}

/**
 * Money data file. FORGE_DESK_MONEY_DB overrides it; otherwise it sits next to the task board
 * database (FORGE_DESK_DB's folder, else %APPDATA%\ForgeDesk) as money.fdm.
 */
export function defaultMoneyPath(): string {
  const override = process.env.FORGE_DESK_MONEY_DB
  if (override) return override
  const db = process.env.FORGE_DESK_DB
  const dir = db && db !== ':memory:' ? dirname(db) : join(process.env.APPDATA ?? join(homedir(), '.config'), 'ForgeDesk')
  return join(dir, 'money.fdm')
}

export function newDataKey(): string {
  return randomBytes(KEY_BYTES).toString('base64')
}

function keyBytes(key: string): Buffer {
  const k = Buffer.from(key, 'base64')
  if (k.length !== KEY_BYTES) throw new MoneyCryptoError('The money data key is malformed')
  return k
}

export function encryptBlob(plain: Buffer, key: string): Buffer {
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', keyBytes(key), iv)
  cipher.setAAD(MAGIC)
  const body = Buffer.concat([cipher.update(gzipSync(plain)), cipher.final()])
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body])
}

export function decryptBlob(blob: Buffer, key: string): Buffer {
  if (blob.length < MAGIC.length + IV_LEN + TAG_LEN || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new MoneyCryptoError('Not a Forge Desk money file')
  }
  const iv = blob.subarray(MAGIC.length, MAGIC.length + IV_LEN)
  const tag = blob.subarray(MAGIC.length + IV_LEN, MAGIC.length + IV_LEN + TAG_LEN)
  const body = blob.subarray(MAGIC.length + IV_LEN + TAG_LEN)
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBytes(key), iv)
    decipher.setAAD(MAGIC)
    decipher.setAuthTag(tag)
    return gunzipSync(Buffer.concat([decipher.update(body), decipher.final()]))
  } catch {
    throw new MoneyCryptoError('The money data could not be decrypted (wrong key or damaged file)')
  }
}

export interface MoneySnapshot {
  version: number
  tables: Record<string, Record<string, unknown>[]>
}

export function readSnapshot(path: string, key: string): MoneySnapshot | null {
  if (!existsSync(path)) return null
  const json = decryptBlob(readFileSync(path), key).toString('utf8')
  return JSON.parse(json) as MoneySnapshot
}

export function writeSnapshot(path: string, key: string, snap: MoneySnapshot): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, encryptBlob(Buffer.from(JSON.stringify(snap), 'utf8'), key))
  renameSync(tmp, path)
}

export function deleteSnapshot(path: string): void {
  rmSync(path, { force: true })
}
