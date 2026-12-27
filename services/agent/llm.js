/*
  Small OpenAI-compatible streaming client with tool calling.
  Works with Groq, OpenRouter, OpenAI, Gemini (OpenAI-compatible endpoint) and
  any other provider that speaks POST /chat/completions with stream: true.
  No SDK: fetch + SSE parsing.
*/

export function resolveLlmConfig(env = process.env) {
  const apiKey = env.LLM_API_KEY || env.GROQ_API_KEY || env.GEMINI_API_KEY || env.OPENROUTER_API_KEY || env.OPENAI_API_KEY || ''
  let baseUrl = env.LLM_BASE_URL || ''
  let model = env.LLM_MODEL || ''
  if (!baseUrl && (env.GEMINI_API_KEY || /gemini/i.test(model))) baseUrl = 'https://generativelanguage.googleapis.com/v1beta/openai'
  if (!baseUrl && env.OPENROUTER_API_KEY) baseUrl = 'https://openrouter.ai/api/v1'
  if (!baseUrl && env.OPENAI_API_KEY) baseUrl = 'https://api.openai.com/v1'
  if (!baseUrl) baseUrl = 'https://api.groq.com/openai/v1'
  if (!model) model = 'llama-3.3-70b-versatile'
  return { apiKey, baseUrl: baseUrl.replace(/\/+$/, ''), model }
}

/*
  streamChat({ config, messages, tools, onText, signal })
  Streams text deltas through onText(delta) and returns { text, toolCalls }.
  toolCalls: [{ id, name, arguments }] with arguments as the raw JSON string.
*/
export async function streamChat({ config, messages, tools, onText, signal }) {
  const body = {
    model: config.model,
    messages,
    stream: true,
    temperature: 0.2,
  }
  if (tools && tools.length) {
    body.tools = tools
    body.tool_choice = 'auto'
  }

  let res
  try {
    res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (err) {
    throw new Error(`LLM request failed: ${err?.message ?? err}`)
  }

  if (!res.ok) {
    let detail = ''
    try { detail = (await res.text()).slice(0, 400) } catch { /* ignore */ }
    throw new Error(`LLM API error HTTP ${res.status}: ${detail}`)
  }

  const ctype = res.headers.get('content-type') ?? ''

  /* Some test mocks and providers ignore stream=true and return plain JSON. */
  if (ctype.includes('application/json')) {
    const data = await res.json()
    const msg = data.choices?.[0]?.message ?? {}
    const text = msg.content ?? ''
    if (text && onText) onText(text)
    const toolCalls = (msg.tool_calls ?? []).map((tc, idx) => ({
      id: tc.id ?? `call_${idx}`,
      name: tc.function?.name ?? '',
      arguments: tc.function?.arguments ?? '{}',
    }))
    return { text, toolCalls }
  }

  if (!res.body) throw new Error('LLM API returned no response body.')

  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  const partial = new Map() // index -> { id, name, arguments }

  const handleLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let chunk
    try { chunk = JSON.parse(payload) } catch { return }
    if (chunk.error) throw new Error(`LLM stream error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`)
    const delta = chunk.choices?.[0]?.delta
    if (!delta) return
    if (typeof delta.content === 'string' && delta.content.length) {
      text += delta.content
      if (onText) onText(delta.content)
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0
        let cur = partial.get(idx)
        if (!cur) {
          cur = { id: '', name: '', arguments: '' }
          partial.set(idx, cur)
        }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.arguments += tc.function.arguments
      }
    }
  }

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      handleLine(line)
    }
  }
  if (buffer) handleLine(buffer)

  const toolCalls = [...partial.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v], i) => ({ id: v.id || `call_${i}`, name: v.name, arguments: v.arguments || '{}' }))
    .filter((tc) => tc.name)

  return { text, toolCalls }
}
