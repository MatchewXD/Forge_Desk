// Where the Gmail address + app password live (Node-only).
//
// DpapiCredentialStore encrypts them with Windows DPAPI (CurrentUser scope, the same protection
// Credential Manager uses) and keeps only the encrypted blob, in gmail-credentials.dpapi next to the
// database. Only this Windows user on this machine can decrypt it. Encryption runs through
// PowerShell's [ProtectedData] so the app (Electron) and the MCP server (plain Node) share it without
// native modules. Secrets travel over stdin as base64, never on a command line, and are never logged.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface EmailCredentials {
  address: string
  appPassword: string
}

export interface CredentialStore {
  load(): Promise<EmailCredentials | null>
  save(creds: EmailCredentials): Promise<void>
  clear(): Promise<void>
}

/** Folder next to the database (%APPDATA%\ForgeDesk by default; FORGE_DESK_DB moves it). */
export function defaultEmailDir(): string {
  const db = process.env.FORGE_DESK_DB
  if (db && db !== ':memory:') return dirname(db)
  return join(process.env.APPDATA ?? join(homedir(), '.config'), 'ForgeDesk')
}

const PS_PREFIX = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $in=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); "
const PROTECT = PS_PREFIX + "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($in,$null,'CurrentUser'))"
const UNPROTECT = PS_PREFIX + "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($in,$null,'CurrentUser'))"

function dpapi(script: string, input: Buffer): Promise<Buffer> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Saving the Gmail app password needs Windows (DPAPI).'))
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20 },
      (err, stdout) => {
        // stderr is deliberately not passed on: keep error text free of anything secret.
        if (err) reject(new Error('Windows DPAPI encryption failed'))
        else resolve(Buffer.from(String(stdout).trim(), 'base64'))
      }
    )
    child.stdin?.end(input.toString('base64'))
  })
}

export class DpapiCredentialStore implements CredentialStore {
  readonly file: string
  private cache: { mtimeMs: number; creds: EmailCredentials } | null = null

  constructor(file = join(defaultEmailDir(), 'gmail-credentials.dpapi')) {
    this.file = file
  }

  async load(): Promise<EmailCredentials | null> {
    if (!existsSync(this.file)) {
      this.cache = null
      return null
    }
    // Decrypting costs a PowerShell start, so keep the result until the file changes (the app and
    // the MCP server can each save it).
    const mtimeMs = statSync(this.file).mtimeMs
    if (this.cache?.mtimeMs === mtimeMs) return this.cache.creds
    const blob = Buffer.from(readFileSync(this.file, 'utf8').trim(), 'base64')
    const plain = await dpapi(UNPROTECT, blob)
    const parsed = JSON.parse(plain.toString('utf8')) as EmailCredentials
    if (typeof parsed?.address !== 'string' || typeof parsed?.appPassword !== 'string') {
      throw new Error('Saved Gmail credentials are unreadable; remove and re-enter them')
    }
    this.cache = { mtimeMs, creds: parsed }
    return parsed
  }

  async save(creds: EmailCredentials): Promise<void> {
    const blob = await dpapi(PROTECT, Buffer.from(JSON.stringify(creds), 'utf8'))
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, blob.toString('base64'), { mode: 0o600 })
    renameSync(tmp, this.file)
    this.cache = { mtimeMs: statSync(this.file).mtimeMs, creds: { ...creds } }
  }

  async clear(): Promise<void> {
    rmSync(this.file, { force: true })
    this.cache = null
  }
}

/** In-memory store for tests. */
export class MemoryCredentialStore implements CredentialStore {
  private creds: EmailCredentials | null
  constructor(creds: EmailCredentials | null = null) {
    this.creds = creds
  }
  async load(): Promise<EmailCredentials | null> {
    return this.creds ? { ...this.creds } : null
  }
  async save(creds: EmailCredentials): Promise<void> {
    this.creds = { ...creds }
  }
  async clear(): Promise<void> {
    this.creds = null
  }
}
