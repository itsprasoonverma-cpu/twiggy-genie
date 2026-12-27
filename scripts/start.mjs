/*
  Start the whole Twiggy stack in one terminal:
  commerce API (8787), MCP server (8788), agent (8789), web app (5360).
  Uses .env from the twiggy folder if present.
*/
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const envFile = join(root, '.env')
const fileEnv = {}
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!m) continue
    let v = m[2]
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    fileEnv[m[1]] = v
  }
}

const env = {
  ...fileEnv,
  ...process.env,
  COMMERCE_PORT: process.env.COMMERCE_PORT ?? fileEnv.COMMERCE_PORT ?? '8787',
  MCP_PORT: process.env.MCP_PORT ?? fileEnv.MCP_PORT ?? '8788',
  AGENT_PORT: process.env.AGENT_PORT ?? fileEnv.AGENT_PORT ?? '8789',
  WEB_PORT: process.env.WEB_PORT ?? fileEnv.WEB_PORT ?? '5360',
  COMMERCE_URL: process.env.COMMERCE_URL ?? fileEnv.COMMERCE_URL ?? 'http://127.0.0.1:8787',
  MCP_URL: process.env.MCP_URL ?? fileEnv.MCP_URL ?? 'http://127.0.0.1:8788/mcp',
  WEB_ORIGIN: process.env.WEB_ORIGIN ?? fileEnv.WEB_ORIGIN ?? 'http://127.0.0.1:5360',
}

const children = []
function run(label, cmd, args, extraEnv = {}) {
  const child = spawn(cmd, args, { cwd: root, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
  const tag = `[${label}]`
  child.stdout.on('data', (d) => process.stdout.write(`${tag} ${d}`))
  child.stderr.on('data', (d) => process.stderr.write(`${tag} ${d}`))
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`${tag} exited with code ${code}`)
  })
  children.push(child)
  return child
}

run('commerce', process.execPath, ['services/commerce/server.js'])
run('mcp', process.execPath, ['services/mcp/server.js'])
run('agent', process.execPath, ['services/agent/server.js'])
run('web', process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--config', 'apps/web/vite.config.ts'], {
  WEB_PORT: env.WEB_PORT,
})

function shutdown() {
  for (const c of children) {
    if (!c.killed) c.kill('SIGTERM')
  }
}
process.on('SIGINT', () => { shutdown(); process.exit(0) })
process.on('SIGTERM', () => { shutdown(); process.exit(0) })

console.log(`\nTwiggy Genie starting:`)
console.log(`  web app      http://127.0.0.1:${env.WEB_PORT}`)
console.log(`  commerce API http://127.0.0.1:${env.COMMERCE_PORT}`)
console.log(`  MCP server   http://127.0.0.1:${env.MCP_PORT}/mcp`)
console.log(`  agent        http://127.0.0.1:${env.AGENT_PORT}`)
console.log(`  LLM engine:  ${env.LLM_API_KEY ? `${env.LLM_MODEL || 'configured model'} at ${env.LLM_BASE_URL || 'default base url'}` : 'not configured (built-in offline engine is used)'}\n`)
