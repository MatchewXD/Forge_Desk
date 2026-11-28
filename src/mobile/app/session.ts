// Sign-in on the phone (Forge #305, docs/SYNC_PLAN.md section 6): Supabase Auth with email + password,
// plus the TOTP code when the account has 2FA. supabase-js keeps the session in this app's storage
// (and refreshes it); the database worker never sees a token: it asks the page to run its RPCs.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { RpcClient } from '../../shared/sync/engine.ts'
import type { SyncConfig } from '../../shared/sync/model.ts'

export type SignInStep = { kind: 'signed-in'; userId: string; email: string } | { kind: 'needs-code'; factorId: string }

export class Session {
  readonly client: SupabaseClient

  constructor(config: SyncConfig) {
    this.client = createClient(config.url, config.publishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'forge-desk-auth' }
    })
  }

  /** The engine's view of the server (a signed-in supabase-js client has exactly this shape). */
  get rpc(): RpcClient {
    return this.client as unknown as RpcClient
  }

  /** The stored session, if it is fully signed in (2FA done when the account has it). */
  async current(): Promise<{ userId: string; email: string } | null> {
    const { data } = await this.client.auth.getSession()
    const s = data.session
    if (!s) return null
    if (await this.needsCode()) return null
    return { userId: s.user.id, email: s.user.email ?? '' }
  }

  private async needsCode(): Promise<string | null> {
    const aal = await this.client.auth.mfa.getAuthenticatorAssuranceLevel()
    if (aal.error || !aal.data) return null
    if (aal.data.nextLevel !== 'aal2' || aal.data.currentLevel === 'aal2') return null
    const factors = await this.client.auth.mfa.listFactors()
    const totp = factors.data?.totp?.find((f) => f.status === 'verified')
    return totp?.id ?? null
  }

  async signIn(email: string, password: string): Promise<SignInStep> {
    const { data, error } = await this.client.auth.signInWithPassword({ email: email.trim(), password })
    if (error || !data.user) throw new Error(friendly(error?.message))
    const factorId = await this.needsCode()
    if (factorId) return { kind: 'needs-code', factorId }
    return { kind: 'signed-in', userId: data.user.id, email: data.user.email ?? email.trim() }
  }

  async verifyCode(factorId: string, code: string): Promise<SignInStep> {
    const { error } = await this.client.auth.mfa.challengeAndVerify({ factorId, code: code.replace(/\s+/g, '') })
    if (error) throw new Error('That code didn’t work. Check the authenticator app and try again.')
    const me = await this.current()
    if (!me) throw new Error('Signed in, but the session is missing. Try again.')
    return { kind: 'signed-in', ...me }
  }

  /** Ends the session on this phone even when offline (the server-side logout is best effort). */
  async signOut(): Promise<void> {
    await this.client.auth.signOut({ scope: 'local' }).catch(() => undefined)
  }
}

/** Plain messages; never echoes the password or a token. */
export function friendly(message: string | undefined): string {
  const m = (message ?? '').toLowerCase()
  if (m.includes('invalid login')) return 'Wrong email or password.'
  if (m.includes('email not confirmed')) return 'This account’s email isn’t confirmed yet (Supabase › Users).'
  if (m.includes('fetch') || m.includes('network')) return 'Can’t reach the sync server. Check the connection and try again.'
  return 'Couldn’t sign in. Try again.'
}
