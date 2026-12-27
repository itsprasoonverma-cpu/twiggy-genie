/* Test helpers: spawn the stack on test ports and talk to it. */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { rmSync } from 'node:fs'

export const root = join(dirname(fileURLToPath(import.meta.url)), '..')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitFor(url, timeoutMs = 15000) {
  const start = Date.now()
  let lastErr = null
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await sleep(120)
  }
  throw new Error(`Service did not start at ${url}: ${lastErr?.message ?? 'timeout'}`)
}

export function spawnService(label, script, env) {
  const logs = []
  const child = spawn(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))
  return { child, logs, label }
}

export async function startStack(options = {}) {
  const base = options.basePort ?? 8890
  const commercePort = base + 1
  const mcpPort = base + 2
  const agentPort = base + 3
  const dbPath = options.dbPath ?? join(root, 'data', `test-${process.pid}-${base}.db`)

  const commerce = spawnService('commerce', 'services/commerce/server.js', {
    COMMERCE_PORT: String(commercePort),
    DB_PATH: dbPath,
    SIM_SPEED: options.simSpeed ?? '0',
    WEB_ORIGIN: 'http://127.0.0.1:5360',
  })
  const commerceUrl = `http://127.0.0.1:${commercePort}`
  await waitFor(`${commerceUrl}/health`)

  const mcp = spawnService('mcp', 'services/mcp/server.js', {
    MCP_PORT: String(mcpPort),
    COMMERCE_URL: commerceUrl,
  })
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
  await waitFor(`http://127.0.0.1:${mcpPort}/health`)

  const agent = spawnService('agent', 'services/agent/server.js', {
    AGENT_PORT: String(agentPort),
    COMMERCE_URL: commerceUrl,
    MCP_URL: mcpUrl,
    AGENT_ENGINE: 'builtin',
    ...(options.agentEnv ?? {}),
  })
  const agentUrl = `http://127.0.0.1:${agentPort}`
  await waitFor(`${agentUrl}/api/agent/health`)

  const services = [commerce, mcp, agent]
  return {
    commerceUrl,
    mcpUrl,
    agentUrl,
    ports: { commercePort, mcpPort, agentPort },
    dbPath,
    logs: () => services.map((s) => `--- ${s.label}\n${s.logs.join('')}`).join('\n'),
    stop: async () => {
      for (const s of services) {
        try { s.child.kill('SIGTERM') } catch { /* gone */ }
      }
      await sleep(250)
      for (const s of services) {
        try { s.child.kill('SIGKILL') } catch { /* gone */ }
      }
      for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try { rmSync(f, { force: true }) } catch { /* ignore */ }
      }
    },
  }
}

export async function api(url, token, method = 'GET', body) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let data = null
  try { data = await res.json() } catch { /* empty */ }
  return { status: res.status, data }
}

export async function signup(commerceUrl, profile) {
  const res = await api(`${commerceUrl}/api/auth/demo`, null, 'POST', profile)
  if (res.status !== 201) throw new Error(`signup failed: ${JSON.stringify(res.data)}`)
  return res.data
}

export function parseSse(text) {
  const events = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '))
    if (!line) continue
    try { events.push(JSON.parse(line.slice(6))) } catch { /* ignore */ }
  }
  return events
}

export async function chat(agentUrl, token, message, sessionId = 's1') {
  const res = await fetch(`${agentUrl}/api/agent/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message, sessionId }),
  })
  if (!res.ok) throw new Error(`chat failed ${res.status}: ${await res.text()}`)
  return parseSse(await res.text())
}

export const textOf = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('')
export const orderOf = (events) => events.filter((e) => e.type === 'order').map((e) => e.order).pop() ?? null
export const cartOf = (events) => events.filter((e) => e.type === 'cart').map((e) => e.cart).pop() ?? null
export const toolsOf = (events) => events.filter((e) => e.type === 'tool_start').map((e) => e.name)
export const toolResultsOf = (events) => events.filter((e) => e.type === 'tool_end').map((e) => ({ name: e.name, ok: e.ok, result: e.result }))
