// Where the Anthropic API key lives (Forge #166): Windows Credential Manager only, as a generic
// credential ("ForgeDesk/AnthropicApiKey"), never in the DB, files, logs, IPC replies or MCP output.
// No native npm module: Windows PowerShell 5.1 calls CredWriteW / CredReadW / CredDeleteW
// (advapi32) through Add-Type. The key travels over stdin/stdout only, never on a command line.
// Node-only. The Electron main process uses it; the MCP server only asks has() (yes/no, never the key).
import { spawn } from 'node:child_process'

export interface ApiKeyStore {
  get(): Promise<string | null>
  set(key: string): Promise<void>
  delete(): Promise<void>
}

export const DEFAULT_CREDENTIAL_TARGET = 'ForgeDesk/AnthropicApiKey'

const CRED_TYPE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ForgeDeskCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags; public UInt32 Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize; public IntPtr CredentialBlob; public UInt32 Persist;
    public UInt32 AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL c, UInt32 flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, UInt32 type, UInt32 flags, out IntPtr c);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, UInt32 type, UInt32 flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static void Write(string target, string secret, string comment) {
    byte[] b = Encoding.Unicode.GetBytes(secret);
    IntPtr p = Marshal.AllocHGlobal(b.Length);
    Marshal.Copy(b, 0, p, b.Length);
    try {
      CREDENTIAL c = new CREDENTIAL();
      c.Type = 1; c.TargetName = target; c.UserName = "Forge Desk"; c.Persist = 2;
      c.Comment = comment;
      c.CredentialBlobSize = (UInt32)b.Length; c.CredentialBlob = p;
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(p); }
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 1168) return null;
      throw new System.ComponentModel.Win32Exception(e);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      if (b.Length > 0) Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
      return Encoding.Unicode.GetString(b);
    } finally { CredFree(p); }
  }
  public static void Delete(string target) {
    if (!CredDeleteW(target, 1, 0)) {
      int e = Marshal.GetLastWin32Error();
      if (e != 1168) throw new System.ComponentModel.Win32Exception(e);
    }
  }
}
"@
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
`

function runPowerShell(script: string, stdin = ''): Promise<string> {
  // -EncodedCommand: the script (no secrets in it) as UTF-16LE base64; the secret goes via stdin.
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true
    })
    let out = ''
    let err = ''
    ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
    ps.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')))
    ps.on('error', (e) => reject(new Error(`Couldn't run PowerShell for Credential Manager: ${e.message}`)))
    ps.on('close', (code) => {
      if (code === 0) resolve(out)
      // PowerShell's error text never contains the key (it's only ever on stdin).
      else reject(new Error(`Windows Credential Manager failed: ${err.trim().split('\n')[0] || `exit ${code}`}`))
    })
    ps.stdin.end(stdin, 'utf8')
  })
}

/** The API key in Windows Credential Manager (Control Panel › Credential Manager › Windows Credentials). */
export class WindowsCredentialStore implements ApiKeyStore {
  readonly target: string
  readonly comment: string

  constructor(target: string = DEFAULT_CREDENTIAL_TARGET, comment = 'Anthropic API key for Forge Desk Watch List summaries') {
    if (!/^[\w ./-]+$/.test(target)) throw new Error('Invalid credential name')
    if (!/^[\w ./()-]*$/.test(comment)) throw new Error('Invalid credential comment')
    this.target = target
    this.comment = comment
  }

  async get(): Promise<string | null> {
    const out = await runPowerShell(
      `${CRED_TYPE}\n$v = [ForgeDeskCred]::Read('${this.target}')\nif ($v -ne $null) { [Console]::Out.Write("K:" + $v) }`
    )
    return out.startsWith('K:') ? out.slice(2) : null
  }

  /** Whether a key is stored. The key itself never leaves PowerShell (only "Y" / "N" comes back). */
  async has(): Promise<boolean> {
    const out = await runPowerShell(
      `${CRED_TYPE}
if ([ForgeDeskCred]::Read('${this.target}') -ne $null) { [Console]::Out.Write('Y') } else { [Console]::Out.Write('N') }`
    )
    return out.trim() === 'Y'
  }

  async set(key: string): Promise<void> {
    await runPowerShell(`${CRED_TYPE}\n[ForgeDeskCred]::Write('${this.target}', [Console]::In.ReadToEnd(), '${this.comment}')`, key)
  }

  async delete(): Promise<void> {
    await runPowerShell(`${CRED_TYPE}\n[ForgeDeskCred]::Delete('${this.target}')`)
  }
}

/** In-memory store (tests). */
export class MemoryKeyStore implements ApiKeyStore {
  private key: string | null = null
  async get(): Promise<string | null> {
    return this.key
  }
  async has(): Promise<boolean> {
    return this.key !== null
  }
  async set(key: string): Promise<void> {
    this.key = key
  }
  async delete(): Promise<void> {
    this.key = null
  }
}
