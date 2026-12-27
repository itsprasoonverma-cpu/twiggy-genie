/*
  MCP client for the agent. Connects to the Twiggy MCP server over
  Streamable HTTP with the signed-in user's bearer token.
*/
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const MCP_URL = process.env.MCP_URL || 'http://127.0.0.1:8788/mcp'

export async function connectMcp(token, url = MCP_URL) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: 'twiggy-genie-agent', version: '2.0.0' })
  await client.connect(transport)

  async function listTools() {
    const res = await client.listTools()
    return res.tools ?? []
  }

  async function callTool(name, args = {}) {
    try {
      const res = await client.callTool({ name, arguments: args ?? {} })
      const text = res?.content?.find((c) => c.type === 'text')?.text ?? ''
      let data
      try {
        data = JSON.parse(text)
      } catch {
        data = { ok: !res?.isError, message: text || 'Empty tool reply.' }
      }
      return { ok: !res?.isError && data?.ok !== false, result: data }
    } catch (err) {
      return { ok: false, result: { ok: false, code: 'TOOL_ERROR', message: String(err?.message ?? err) } }
    }
  }

  return {
    listTools,
    callTool,
    close: async () => {
      try { await client.close() } catch { /* already closed */ }
    },
  }
}

/* Runs an MCP tool and streams tool_start / tool_end events. */
export function createToolRunner(mcp, emit) {
  let seq = 0
  return async function runTool(name, args = {}, externalId = null) {
    seq += 1
    const id = externalId || `tc_${Date.now().toString(36)}_${seq}`
    emit({ type: 'tool_start', id, name, args })
    const res = await mcp.callTool(name, args)
    emit({ type: 'tool_end', id, name, ok: res.ok, result: res.result })
    if (res.result?.cart) emit({ type: 'cart', cart: res.result.cart })
    if (res.result?.order) emit({ type: 'order', order: res.result.order })
    return { ...res, id }
  }
}
