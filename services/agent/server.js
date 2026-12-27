/*
  Twiggy Genie agent service.
  - POST /api/agent/chat : streaming chat (Server-Sent Events), authenticated per user
  - GET  /api/agent/config, /api/agent/health
  Two engines:
  - llm: any OpenAI-compatible LLM with tool calling (set LLM_API_KEY)
  - builtin: offline rule-based planner (no key needed)
  Both engines use the Twiggy MCP server tools with the user's token.
*/
import express from 'express'
import { connectMcp } from './mcp-client.js'
import { runBuiltin } from './engine-builtin.js'
import { runLlm } from './engine-llm.js'
import { resolveLlmConfig } from './llm.js'

const PORT = Number(process.env.AGENT_PORT ?? 8789)
const COMMERCE_URL = (process.env.COMMERCE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const MCP_URL = process.env.MCP_URL ?? 'http://127.0.0.1:8788/mcp'
/* URL shown in the web UI. Behind the production proxy the internal MCP port is not public. */
const MCP_PUBLIC_URL = process.env.MCP_PUBLIC_URL ?? MCP_URL

const llmConfig = resolveLlmConfig()
const enginePref = String(process.env.AGENT_ENGINE ?? 'auto').toLowerCase()

export function activeEngine() {
  if (enginePref === 'builtin') return 'builtin'
  if (enginePref === 'llm') return llmConfig.apiKey ? 'llm' : 'builtin'
  return llmConfig.apiKey ? 'llm' : 'builtin'
}

async function verifyToken(token) {
  if (!token) return null
  try {
    const res = await fetch(`${COMMERCE_URL}/api/me`, { headers: { authorization: `Bearer ${token}` } })
    if (!res.ok) return null
    const body = await res.json()
    return body.ok ? body.user : null
  } catch {
    return null
  }
}

export function createAgentApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '200kb' }))

  /* Per user + browser session memory (only the above-₹2000 second confirmation). */
  const sessions = new Map()
  const getState = (key) => {
    if (!sessions.has(key)) sessions.set(key, { overLimitConfirmed: false })
    return sessions.get(key)
  }
  const sweeper = setInterval(() => {
    if (sessions.size > 5000) sessions.clear()
  }, 30 * 60 * 1000)
  sweeper.unref?.()

  const bearer = (req) => {
    const h = req.headers.authorization || ''
    return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null
  }

  const auth = async (req, res, next) => {
    const token = bearer(req)
    const user = await verifyToken(token)
    if (!user) return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'Send Authorization: Bearer <twiggy user token>.' })
    req.twToken = token
    req.twUser = user
    return next()
  }

  app.get('/api/agent/health', (req, res) => {
    res.json({ ok: true, service: 'twiggy-agent', engine: activeEngine(), llm_configured: !!llmConfig.apiKey })
  })

  app.get('/api/agent/config', (req, res) => {
    res.json({
      ok: true,
      engine: activeEngine(),
      llm_configured: !!llmConfig.apiKey,
      model: activeEngine() === 'llm' ? llmConfig.model : null,
      mcp_url: MCP_PUBLIC_URL,
    })
  })

  app.post('/api/agent/chat', auth, async (req, res) => {
    const body = req.body ?? {}
    const text = String(body.message ?? body.text ?? '').trim().slice(0, 2000)
    if (!text) return res.status(400).json({ ok: false, code: 'EMPTY_MESSAGE', message: 'Send { "message": "..." }.' })

    const sessionKey = `${req.twUser.id}:${String(body.sessionId ?? 'default').slice(0, 80)}`
    const state = getState(sessionKey)
    const history = Array.isArray(body.history) ? body.history.slice(-8) : []
    const engine = activeEngine()

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const emit = (event) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`)
    }

    const controller = new AbortController()
    req.on('close', () => controller.abort())

    emit({ type: 'meta', engine, model: engine === 'llm' ? llmConfig.model : null })

    let mcp = null
    try {
      mcp = await connectMcp(req.twToken)
      if (engine === 'llm') {
        await runLlm({ config: llmConfig, mcp, profile: req.twUser, text, history, emit, signal: controller.signal })
      } else {
        await runBuiltin({ mcp, profile: req.twUser, text, state, emit })
      }
    } catch (err) {
      console.error('[agent] chat error', err)
      emit({ type: 'error', message: String(err?.message ?? err) })
    } finally {
      if (mcp) await mcp.close()
      emit({ type: 'done' })
      if (!res.writableEnded) res.end()
    }
  })

  app.use((req, res) => res.status(404).json({ ok: false, code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}.` }))

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, code: 'INVALID_JSON', message: 'Request body is not valid JSON.' })
    }
    console.error('[agent] unhandled error', err)
    return res.status(500).json({ ok: false, code: 'INTERNAL_ERROR', message: 'Something went wrong.' })
  })

  return { app }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const { app } = createAgentApp()
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`[agent] Twiggy Genie agent on http://127.0.0.1:${PORT}`)
    console.log(`[agent] engine: ${activeEngine()}${activeEngine() === 'llm' ? ` (${llmConfig.model} via ${llmConfig.baseUrl})` : ' (offline planner; set LLM_API_KEY to use an LLM)'}`)
  })
}
