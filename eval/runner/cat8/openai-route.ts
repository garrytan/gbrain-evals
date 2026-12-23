/**
 * Cat 8's OpenAI route: one agent conversation over the Responses API, answered in the shape the router's loop reads from
 * its OpenAI-compatible providers. Like the Cat 40 loop, it stores nothing at OpenAI and sends each turn's output items
 * back, encrypted reasoning included, so the model keeps its own thinking between tool calls.
 */
import { BudgetExceededError, priceRequest } from '../budget-ledger.ts';
import { CompatHttpError, carriesKeyInCleartext, classifyCompatError, compatError, isLoopbackUrl, type CompatToolCall } from '../providers/openai-compatible.ts';
import type { AnthropicToolDef } from '../tool-bridge.ts';

export interface OpenAITurn { text: string; finish: string | null; usage: Record<string, unknown> | null; tool_calls: CompatToolCall[] }

export interface OpenAIConversationOptions {
  model: string;
  instructions: string;
  user: string;
  tools: readonly AnthropicToolDef[];
  effort?: string;
  maxOutputTokens: number;
  timeoutMs: number;
  env: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

const asObject = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const items = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter(x => asObject(x)) : []);

export function openAIConversation(o: OpenAIConversationOptions) {
  const input: unknown[] = [{ role: 'user', content: o.user }];
  const url = `${(o.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')}/responses`;
  const key = o.env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error(`cat8 model router: openai:${o.model} needs OPENAI_API_KEY`);

  return {
    /** Send the conversation once and keep the model's output in it. A failed request throws and leaves the conversation as it was, so the caller can send it again. */
    async next(): Promise<OpenAITurn> {
      const body = {
        model: o.model,
        instructions: o.instructions,
        input,
        tools: o.tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema, strict: false })),
        max_output_tokens: o.maxOutputTokens,
        ...(o.effort !== undefined ? { reasoning: { effort: o.effort } } : {}),
        store: false,
        include: ['reasoning.encrypted_content'],
      };
      if (!isLoopbackUrl(url) && (carriesKeyInCleartext(url) || !priceRequest(url, body))) throw new BudgetExceededError(`budget: ${new URL(url).hostname} is neither a priced provider reached over https nor a loopback host, so this OpenAI request is not sent`);
      const res = await (o.fetchImpl ?? fetch)(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(o.timeoutMs),
        timeout: false,
      } as RequestInit);
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try { json = asObject(JSON.parse(text)); } catch { json = null; }
      const usage = asObject(json?.usage);
      if (!res.ok) throw compatError(classifyCompatError('openai', res.status, text, res.headers), usage);
      if (!json || !Array.isArray(json.output) || json.status === 'failed') {
        throw new CompatHttpError({ provider: 'openai', status: res.status, kind: 'server', retryable: false, retryAfterMs: null, body: `response has no usable output: ${text.slice(0, 200)}` }, usage);
      }
      const output = items(json.output);
      input.push(...output);
      const incomplete = asObject(json.incomplete_details)?.reason;
      const calls = output.filter(i => i.type === 'function_call');
      return {
        text: output.filter(i => i.type === 'message').flatMap(i => items(i.content)).map(c => (typeof c.text === 'string' ? c.text : '')).join(''),
        finish: json.status === 'incomplete' ? (incomplete === 'max_output_tokens' ? 'length' : String(incomplete ?? 'incomplete')) : calls.length ? 'tool_calls' : 'stop',
        usage,
        tool_calls: calls.map(c => ({ id: String(c.call_id), type: 'function', function: { name: String(c.name), arguments: String(c.arguments ?? '{}') } })),
      };
    },
    toolResult(callId: string, output: string): void {
      input.push({ type: 'function_call_output', call_id: callId, output });
    },
  };
}
