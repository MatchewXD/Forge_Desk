// Node-only: where the money secrets live. The SimpleFIN access URL and the key of the encrypted
// money file are kept in Windows Credential Manager (generic credentials, protected by Windows
// with DPAPI for the signed-in user) and nowhere else: never in a file, the repo, logs or reports.
//
// Credential Manager is reached through Windows PowerShell + a small P/Invoke wrapper around
// CredReadW/CredWriteW/CredDeleteW, so it works the same in Electron's main process and in the plain
// Node MCP server, with no native npm module. Secrets travel over stdin/stdout (base64), never
// on a command line.
import { execFile } from 'node:child_process'

export interface SecretStore {
  get(name: string): Promise<string | null>
  set(name: string, value: string): Promise<void>
  delete(name: string): Promise<boolean>
}

/** Credential names (the Windows target is `<prefix>/<name>`). */
export const SECRET_ACCESS_URL = 'SimpleFIN access URL'
export const SECRET_DATA_KEY = 'Money data key'

/** In-memory store for tests. */
export class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>()
  async get(name: string): Promise<string | null> {
    return this.values.get(name) ?? null
  }
  async set(name: string, value: string): Promise<void> {
    this.values.set(name, value)
  }
  async delete(name: string): Promise<boolean> {
    return this.values.delete(name)
  }
}

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FdCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static byte[] Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) { int e = Marshal.GetLastWin32Error(); if (e == 1168) return null; throw new System.ComponentModel.Win32Exception(e); }
    try { var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); byte[] b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length); return b; }
    finally { CredFree(p); }
  }
  public static void Write(string target, byte[] b) {
    var c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = "ForgeDesk"; c.Persist = 2;
    c.CredentialBlobSize = b.Length; c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try { Marshal.Copy(b, 0, c.CredentialBlob, b.Length); if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static bool Delete(string target) {
    if (CredDeleteW(target, 1, 0)) return true; int e = Marshal.GetLastWin32Error(); if (e == 1168) return false; throw new System.ComponentModel.Win32Exception(e);
  }
}
"@
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
switch ($req.op) {
  'read' { $v = [FdCred]::Read($req.target); if ($null -eq $v) { '{"found":false}' } else { '{"found":true,"value":"' + [Convert]::ToBase64String($v) + '"}' } }
  'write' { [FdCred]::Write($req.target, [Convert]::FromBase64String($req.value)); '{"ok":true}' }
  'delete' { if ([FdCred]::Delete($req.target)) { '{"deleted":true}' } else { '{"deleted":false}' } }
}
`

const ENCODED = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64')

/**
 * Windows Credential Manager. Target names are `<prefix>/<name>`; the prefix defaults to
 * `ForgeDesk` (FORGE_DESK_CRED_PREFIX overrides it, which the tests use so they never touch
 * the real credentials).
 */
export class WindowsCredentialStore implements SecretStore {
  readonly prefix: string
  constructor(prefix: string = process.env.FORGE_DESK_CRED_PREFIX || 'ForgeDesk') {
    this.prefix = prefix
  }

  private target(name: string): string {
    return `${this.prefix}/${name}`
  }

  private run(req: Record<string, string>): Promise<Record<string, unknown>> {
    if (process.platform !== 'win32') return Promise.reject(new Error('Windows Credential Manager is only available on Windows'))
    return new Promise((resolve, reject) => {
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED],
        { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20 },
        (err, stdout, stderr) => {
          if (err) {
            // stderr can't contain the secret (it is only ever on stdin), but keep it short.
            reject(new Error(`Credential Manager ${req.op} failed: ${String(stderr || err.message).trim().split('\n')[0].slice(0, 200)}`))
            return
          }
          try {
            const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? ''
            resolve(JSON.parse(line) as Record<string, unknown>)
          } catch {
            reject(new Error(`Credential Manager ${req.op}: unexpected output`))
          }
        }
      )
      child.stdin?.end(JSON.stringify(req))
    })
  }

  async get(name: string): Promise<string | null> {
    const res = await this.run({ op: 'read', target: this.target(name) })
    if (!res.found) return null
    return Buffer.from(String(res.value), 'base64').toString('utf8')
  }

  async set(name: string, value: string): Promise<void> {
    await this.run({ op: 'write', target: this.target(name), value: Buffer.from(value, 'utf8').toString('base64') })
  }

  async delete(name: string): Promise<boolean> {
    const res = await this.run({ op: 'delete', target: this.target(name) })
    return Boolean(res.deleted)
  }
}
