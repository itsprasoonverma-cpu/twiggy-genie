/*
  Production entry: one public port.
  - starts commerce API (internal), MCP server (internal) and agent (internal)
  - serves the built web app from apps/web/dist
  - reverse-proxies /api/agent/* to the agent and every other /api/* to commerce
  - exposes /mcp straight through to the MCP server (Streamable HTTP)

  Usage: npm run build && npm run start:prod      (PORT defaults to 8080)
*/
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PORT ?? 8080)
const INTERNAL_HOST = '127.0.0.1'
const COMMERCE_PORT = Number(process.env.COMMERCE_PORT ?? 18087)
const MCP_PORT = Number(process.env.MCP_PORT ?? 18088)
const AGENT_PORT = Number(process.env.AGENT_PORT ?? 18089)
const COMMERCE_URL = `http://${INTERNAL_HOST}:${COMMERCE_PORT}`
const MCP_URL = `http://${INTERNAL_HOST}:${MCP_PORT}/mcp`
const AGENT_URL = `http://${INTERNAL_HOST}:${AGENT_PORT}`

/* Optional .env in the project folder. */
const envFile = join(root, '.env')
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] == null) {
      let v = m[2]
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      process.env[m[1]] = v
    }
  }
}

const env = {
  ...process.env,
  COMMERCE_PORT: String(COMMERCE_PORT),
  MCP_PORT: String(MCP_PORT),
  AGENT_PORT: String(AGENT_PORT),
  COMMERCE_URL,
  MCP_URL,
  WEB_ORIGIN: process.env.WEB_ORIGIN ?? `http://127.0.0.1:${PORT}`,
  MCP_PUBLIC_URL: process.env.MCP_PUBLIC_URL ?? `${(process.env.WEB_ORIGIN ?? `http://127.0.0.1:${PORT}`).replace(/\/$/, '')}/mcp`,
}

const children = []
function run(label, args) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (d) => process.stdout.write(`[${label}] ${d}`))
  child.stderr.on('data', (d) => process.stderr.write(`[${label}] ${d}`))
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`[${label}] exited with code ${code}`)
  })
  children.push(child)
}

async function waitFor(url, timeoutMs = 15000) {
  const start = Date.now()
  for (;;) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      /* keep waiting */
    }
    if (Date.now() - start > timeoutMs) throw new Error(`Service did not start: ${url}`)
    await new Promise((r) => setTimeout(r, 120))
  }
}

const dist = join(root, 'apps', 'web', 'dist')
if (!existsSync(join(dist, 'index.html'))) {
  console.error('Web app is not built. Run: npm run build')
  process.exit(1)
}

run('commerce', ['services/commerce/server.js'])
run('mcp', ['services/mcp/server.js'])
run('agent', ['services/agent/server.js'])
await Promise.all([
  waitFor(`${COMMERCE_URL}/health`),
  waitFor(`http://${INTERNAL_HOST}:${MCP_PORT}/health`),
  waitFor(`${AGENT_URL}/api/agent/health`),
])

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}

async function proxy(req, res, target) {
  try {
    const headers = { ...req.headers }
    delete headers.host
    delete headers['content-length']
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req,
      duplex: 'half',
    })
    const out = {}
    upstream.headers.forEach((v, k) => {
      if (!['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(k.toLowerCase())) out[k] = v
    })
    res.writeHead(upstream.status, out)
    if (upstream.body) {
      for await (const chunk of upstream.body) res.write(chunk)
    }
    res.end()
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'BAD_GATEWAY', message: `Upstream unavailable: ${err?.message ?? err}` }))
  }
}

function serveStatic(req, res) {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  } catch {
    res.writeHead(400).end('Bad request')
    return
  }
  let filePath = normalize(join(dist, pathname))
  if (!filePath.startsWith(resolve(dist))) {
    res.writeHead(403).end('Forbidden')
    return
  }
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    const index = join(dist, 'index.html')
    if (existsSync(index)) filePath = index
    else {
      res.writeHead(404).end('Not found')
      return
    }
  }
  const ext = extname(filePath).toLowerCase()
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' })
  res.end(readFileSync(filePath))
}

const server = createServer((req, res) => {
  const url = req.url ?? '/'
  if (url.startsWith('/mcp')) return proxy(req, res, `http://${INTERNAL_HOST}:${MCP_PORT}`)
  if (url.startsWith('/api/agent')) return proxy(req, res, AGENT_URL)
  if (url.startsWith('/api')) return proxy(req, res, COMMERCE_URL)
  return serveStatic(req, res)
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nTwiggy (production mode) listening on http://0.0.0.0:${PORT}`)
  console.log(`  web app + /api + /mcp are all reachable through this single port`)
  console.log(`  internal: commerce ${COMMERCE_PORT}, mcp ${MCP_PORT}, agent ${AGENT_PORT}\n`)
})

function shutdown() {
  for (const c of children) if (!c.killed) c.kill('SIGTERM')
  server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
