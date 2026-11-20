// The real SummaryClient: Claude through the official Anthropic SDK (Forge #166).
// Not exported from index.ts, so the MCP server never loads the SDK; the app's main process and
// the tests import it directly. Tests pass a fake `fetch`, so no request leaves the machine.
import Anthropic from '@anthropic-ai/sdk'
import { SUMMARY_SCHEMA, SummaryApiError, type SummaryClient, type SummaryRequest, type SummaryResponse } from './watch-summary.ts'

export interface AnthropicClientOptions {
  /** Replaces the global fetch (tests) */
  fetch?: typeof globalThis.fetch
  /** SDK retries on 429/5xx/network before giving up (default 2) */
  maxRetries?: number
}

/** Anthropic API keys look like sk-ant-…; catch obvious paste mistakes before saving. */
export function validateApiKey(raw: string): string {
  const key = raw.trim()
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key)) {
    throw new SummaryApiError('auth', 'That doesn\'t look like an Anthropic API key (it starts with "sk-ant-")')
  }
  return key
}

/** Turn an SDK error into a SummaryApiError (never includes the key). */
function toApiError(err: unknown): SummaryApiError {
  if (err instanceof SummaryApiError) return err
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new SummaryApiError('auth', `Anthropic rejected the API key (${err.status}). Check it under Watch List › Summaries.`)
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new SummaryApiError('rate', 'Anthropic rate limit reached; trying again later')
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new SummaryApiError('rate', "Couldn't reach the Anthropic API (offline?); trying again later")
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0
    // 5xx / 529 overloaded: temporary. 4xx: something about this request.
    return new SummaryApiError(status >= 500 ? 'rate' : 'other', `Anthropic API error ${status || ''}: ${err.message}`.trim())
  }
  return new SummaryApiError('other', err instanceof Error ? err.message : String(err))
}

export class AnthropicSummaryClient implements SummaryClient {
  private client: Anthropic

  constructor(apiKey: string, opts: AnthropicClientOptions = {}) {
    this.client = new Anthropic({ apiKey, maxRetries: opts.maxRetries ?? 2, ...(opts.fetch ? { fetch: opts.fetch } : {}) })
  }

  /** Check the key works without spending anything (reads the model's info). */
  async verify(model: string): Promise<void> {
    try {
      await this.client.models.retrieve(model)
    } catch (err) {
      throw toApiError(err)
    }
  }

  async complete(req: SummaryRequest): Promise<SummaryResponse> {
    let msg: Anthropic.Message
    try {
      msg = await this.client.messages.create({
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
        // Low effort keeps summaries fast and cheap; the JSON schema keeps the output parseable.
        output_config: { effort: 'low', format: { type: 'json_schema', schema: SUMMARY_SCHEMA } }
      })
    } catch (err) {
      throw toApiError(err)
    }
    const usage = { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens }
    if (msg.stop_reason === 'refusal') {
      throw new SummaryApiError('refusal', 'Claude declined to summarize this video', usage)
    }
    if (msg.stop_reason === 'max_tokens') {
      throw new SummaryApiError('other', 'The summary was cut off (output limit reached)', usage)
    }
    const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new SummaryApiError('other', "The model returned something that isn't JSON", usage)
    }
    return { json, ...usage }
  }
}
