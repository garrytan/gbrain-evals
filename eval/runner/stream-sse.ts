export function* streamEvents(text: string): Generator<Record<string, any>> {
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let event;
    try { event = JSON.parse(data); } catch { continue; }
    if (event && typeof event === 'object') yield event;
  }
}

export function sseUsage(text: string, provider?: string): Record<string, unknown> | null {
  const merged: Record<string, unknown> = {};
  let anthropic = provider === 'anthropic';
  let start: Record<string, unknown> | null = null;
  let final: Record<string, unknown> | null = null;
  for (const event of streamEvents(text)) {
    if (event.type === 'message_start') {
      anthropic = true;
      const usage = event.message?.usage;
      start = Number.isSafeInteger(usage?.input_tokens) && usage.input_tokens >= 0 ? usage : null;
      final = null;
    } else if (event.type === 'message_delta') {
      anthropic = true;
      const usage = event.usage;
      final = start && Number.isSafeInteger(usage?.output_tokens) && usage.output_tokens >= 0 ? { ...start, ...usage } : null;
    }
    if (anthropic && event.type === 'error') return final;
    if (anthropic) continue;
    for (const u of [event.usage, event.response?.usage, event.message?.usage, event.x_groq?.usage]) {
      if (!u || typeof u !== 'object') continue;
      for (const [k, v] of Object.entries(u)) if (typeof v === 'number' || (v && typeof v === 'object')) merged[k] = v;
    }
  }
  if (anthropic) return final;
  return Object.keys(merged).length ? merged : null;
}
