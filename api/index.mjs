/*
  Vercel entry point: one serverless function that runs the whole Twiggy stack in-process.

  - Twiggy Commerce API, Twiggy MCP server and the Genie agent listen on private loopback
    ports inside this function instance (same wiring as scripts/prod.mjs).
  - The function routes each request by path:
      /mcp, /mcp/*        -> MCP server (Streamable HTTP)
      /api/agent/*        -> Genie agent (SSE chat, config, health)
      /api/*, /health     -> Commerce API
  - On Vercel the SQLite file lives in /tmp (writable, ephemeral): every cold start
    reseeds a fresh demo database from data/restaurants.json and data/dishes.json.
*/
import { createServer } from 'node:http'

const onVercel = !!process.env.VERCEL

if (onVercel && !process.env.DB_PATH) process.env.DB_PATH = '/tmp/twiggy.db'
if (!process.env.WEB_ORIGIN) {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL
  process.env.WEB_ORIGIN = host ? `https://${host}` : 'http://127.0.0.1:3000'
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = createServer(app)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

let bootPromise = null

async function boot() {
  /* Imports happen in order: the MCP server and the agent read COMMERCE_URL / MCP_URL
     at module load, so the commerce port must exist before they are imported. */
  const { openDb } = await import('../services/commerce/db.js')
  const { createApp: createCommerceApp } = await import('../services/commerce/server.js')
  const db = openDb()
  const { app: commerce, simulator } = createCommerceApp(db, { simSpeed: Number(process.env.SIM_SPEED ?? 12) })
  simulator.start()
  const commerceServer = await listen(commerce)
  process.env.COMMERCE_URL = `http://127.0.0.1:${commerceServer.address().port}`

  const { createMcpApp } = await import('../services/mcp/server.js')
  const { app: mcp } = createMcpApp()
  const mcpServer = await listen(mcp)
  const mcpUrl = `http://127.0.0.1:${mcpServer.address().port}/mcp`
  process.env.MCP_URL = mcpUrl
  process.env.MCP_PUBLIC_URL = process.env.MCP_PUBLIC_URL ?? `${process.env.WEB_ORIGIN.replace(/\/$/, '')}/mcp`

  const { createAgentApp } = await import('../services/agent/server.js')
  const { app: agent } = createAgentApp()

  return { commerce, mcp, agent }
}

export default async function handler(req, res) {
  try {
    if (!bootPromise) bootPromise = boot()
    const apps = await bootPromise
    const url = req.url ?? '/'
    if (url === '/mcp' || url.startsWith('/mcp?') || url.startsWith('/mcp/')) return apps.mcp(req, res)
    if (url === '/health' || url.startsWith('/health?')) return apps.commerce(req, res)
    if (url.startsWith('/api/agent')) return apps.agent(req, res)
    if (url.startsWith('/api')) return apps.commerce(req, res)
    res.statusCode = 404
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'Not found.' }))
  } catch (err) {
    console.error('[vercel] handler error', err)
    if (!res.headersSent) {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', message: String(err?.message ?? err) }))
    } else if (!res.writableEnded) {
      res.end()
    }
  }
}
