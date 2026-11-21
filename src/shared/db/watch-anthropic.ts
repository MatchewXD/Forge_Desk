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
    if (req.webSearch) return this.completeWithSearch(req, req.webSearch.maxUses)
    let msg: Anthropic.Message
    try {
      msg = await this.client.messages.create({
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
        // Low effort keeps summaries fast and cheap; the JSON schema keeps the output parseable.
        output_config: { effort: req.effort ?? 'low', format: { type: 'json_schema', schema: req.schema ?? SUMMARY_SCHEMA } }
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

  /**
   * A plain-text answer with Anthropic's server-side web search tool (Forge #200 hot-topic research).
   * A long search turn may pause (`pause_turn`); it is continued up to twice. Sources are the pages
   * the answer cites, else the search results.
   */
  private async completeWithSearch(req: SummaryRequest, maxUses: number): Promise<SummaryResponse> {
    // Haiku takes the basic web search tool; the newer models take the dynamic-filtering one.
    const tool: Anthropic.ToolUnion = req.model.startsWith('claude-haiku')
      ? { type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }
      : { type: 'web_search_20260209', name: 'web_search', max_uses: maxUses }
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: req.prompt }]
    const usage = { inputTokens: 0, outputTokens: 0 }
    let webSearches = 0
    let msg: Anthropic.Message | null = null
    for (let turn = 0; turn < 3; turn++) {
      try {
        msg = await this.client.messages.create({
          model: req.model,
          max_tokens: req.maxTokens,
          system: req.system,
          messages,
          tools: [tool],
          output_config: { effort: req.effort ?? 'low' }
        })
      } catch (err) {
        const e = toApiError(err)
        throw usage.inputTokens ? new SummaryApiError(e.kind, e.message, { ...usage }) : e
      }
      usage.inputTokens += msg.usage.input_tokens
      usage.outputTokens += msg.usage.output_tokens
      webSearches += msg.usage.server_tool_use?.web_search_requests ?? 0
      if (msg.stop_reason !== 'pause_turn') break
      messages.push({ role: 'assistant', content: msg.content })
    }
    const billed = { ...usage }
    if (!msg) throw new SummaryApiError('other', 'No answer from the model')
    if (msg.stop_reason === 'refusal') throw new SummaryApiError('refusal', 'Claude declined to research this topic', billed)
    if (msg.stop_reason === 'max_tokens') throw new SummaryApiError('other', 'The briefing was cut off (output limit reached)', billed)
    const cited: { title: string; url: string }[] = []
    const found: { title: string; url: string }[] = []
    const parts: string[] = []
    for (const b of msg.content) {
      if (b.type === 'text') {
        parts.push(b.text)
        for (const c of b.citations ?? []) {
          if (c.type === 'web_search_result_location') cited.push({ title: c.title ?? c.url, url: c.url })
        }
      } else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
        for (const r of b.content) found.push({ title: r.title, url: r.url })
      }
    }
    const seen = new Set<string>()
    const sources = (cited.length ? cited : found).filter((x) => !seen.has(x.url) && seen.add(x.url))
    const text = parts.join('').trim()
    if (!text) throw new SummaryApiError('other', 'The model returned an empty briefing', billed)
    return { json: null, text, sources, webSearches, ...billed }
  }
}
