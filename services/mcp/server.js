/*
  Twiggy MCP server
  Remote MCP server over Streamable HTTP, authenticated per user.
  Every request must carry:  Authorization: Bearer <user token from the commerce API>
  The token decides the user, cart and orders. A session is bound to the user
  that created it, so another user cannot reuse its session id.

  Tools required by the contract:
    search_restaurants, get_menu, add_to_cart, view_cart, preview_order,
    place_order (needs the confirmation id from preview_order), track_order, cancel_order
  Extra tools for the agent:
    search_dishes, update_cart_item, remove_cart_item, clear_cart,
    list_my_orders, get_my_profile, my_usual

  Run: node services/mcp/server.js
  Endpoint: POST/GET/DELETE /mcp
*/
import express from 'express'
import { randomUUID } from 'node:crypto'
import * as z from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'

const PORT = Number(process.env.MCP_PORT ?? 8788)
const COMMERCE_URL = (process.env.COMMERCE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')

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

async function callCommerce(token, path, { method = 'GET', body } = {}) {
  try {
    const res = await fetch(`${COMMERCE_URL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    let data
    try {
      data = await res.json()
    } catch {
      data = { ok: false, code: 'BAD_RESPONSE', message: `Commerce API returned HTTP ${res.status}.` }
    }
    return data
  } catch (err) {
    return { ok: false, code: 'COMMERCE_UNAVAILABLE', message: `Could not reach the commerce API: ${err?.message ?? err}` }
  }
}

/* Tool result: JSON text + structured content (typed output schema). */
function toolResult(data) {
  const out = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
  if (data?.ok === false) out.isError = true
  return out
}

/* Shared output shapes: `ok` plus optional, richly typed fields. */
const OUT = {
  ok: z.boolean().describe('True when the call succeeded'),
  code: z.string().optional().describe('Machine error code when ok is false'),
  message: z.string().optional(),
}

const CART_OUT = {
  ...OUT,
  cart: z.any().optional().describe('Cart: lines, itemCount, total, etaMinutes, overAutoLimit, overBudget, budget'),
}

const ORDER_OUT = {
  ...OUT,
  order: z.any().optional().describe('Order with status, lines, total, etaMinutes, events'),
}

function buildUserServer(token, user) {
  const server = new McpServer({ name: 'twiggy-commerce', version: '3.0.0' })

  const call = async (path, opts) => toolResult(await callCommerce(token, path, opts))
  const qs = (params) => {
    const sp = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') sp.set(k, String(v))
    }
    const s = sp.toString()
    return s ? `?${s}` : ''
  }

  /* ---------- Required contract tools ---------- */

  server.registerTool('search_restaurants', {
    title: 'Search restaurants',
    description: 'Search restaurants by city, cuisine, name words, veg availability, rating, open state and delivery ETA. ETA = prep time + travel time from the restaurant to the user. Closed restaurants (is_open=false) cannot take orders.',
    inputSchema: {
      city: z.string().optional().describe('City: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai or Pune'),
      cuisine: z.string().optional().describe('Cuisine, e.g. Biryani, Chinese, Desserts, South Indian, North Indian, Street Food, Seafood, Healthy'),
      query: z.string().optional().describe('Words that match the restaurant name or cuisine, e.g. "Spice House"'),
      veg_only: z.boolean().optional().describe('Only restaurants with veg dishes'),
      min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating'),
      max_eta_minutes: z.number().min(1).optional().describe('Maximum delivery ETA in minutes'),
      open_only: z.boolean().optional().describe('Only restaurants open now'),
      limit: z.number().int().min(1).max(120).optional(),
    },
    outputSchema: {
      ...OUT,
      restaurants: z.array(z.any()).optional().describe('Restaurants with id, name, city, cuisine, rating, open_hours, is_open, price_band, eta_minutes, veg, dish_count'),
    },
    annotations: { readOnlyHint: true },
  }, async (args) => {
    const data = await callCommerce(token, `/api/restaurants${qs({
      city: args.city, cuisine: args.cuisine, q: args.query,
      veg_only: args.veg_only ? '1' : '', min_rating: args.min_rating,
      max_eta_minutes: args.max_eta_minutes, open_only: args.open_only ? '1' : '',
    })}`)
    if (data.ok && Array.isArray(data.restaurants) && args.limit) {
      data.restaurants = data.restaurants.slice(0, args.limit)
    }
    return toolResult(data)
  })

  server.registerTool('get_menu', {
    title: 'Get restaurant menu',
    description: 'Get one restaurant and its dishes. Each dish includes price, prep_minutes, allergens, veg_type, jain_friendly, spice_level, eta_minutes, and safe/diet_ok/allergen_conflicts for the signed-in user.',
    inputSchema: {
      restaurant_id: z.string().describe('Restaurant id, for example R001'),
    },
    outputSchema: {
      ...OUT,
      restaurant: z.any().optional(),
      dishes: z.array(z.any()).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async (args) => call(`/api/restaurants/${encodeURIComponent(args.restaurant_id)}/menu`))

  server.registerTool('add_to_cart', {
    title: 'Add dish to cart',
    description: 'Add a dish to the user cart. The server rejects closed restaurants, diet conflicts, allergen conflicts, mixed restaurants and quantities over 20. One cart holds dishes from one restaurant only.',
    inputSchema: {
      dish_id: z.string().describe('Dish id, for example D0001'),
      qty: z.number().int().min(1).max(20).optional().describe('Quantity, default 1'),
    },
    outputSchema: CART_OUT,
  }, async (args) => call('/api/cart/items', { method: 'POST', body: { dishId: args.dish_id, qty: args.qty ?? 1 } }))

  server.registerTool('view_cart', {
    title: 'View cart',
    description: 'Get the current cart for the signed-in user: lines, quantities, prices, total, ETA, the ₹2000 second-confirmation flag and the user budget flag.',
    outputSchema: CART_OUT,
    annotations: { readOnlyHint: true },
  }, async () => call('/api/cart'))

  server.registerTool('preview_order', {
    title: 'Preview order and get confirmation id',
    description: 'Validate the cart and return an order preview plus a confirmation id that expires in 10 minutes. This does NOT place an order. Show the preview (items, total, ETA) to the user, wait for their explicit yes, then call place_order with the confirmation_id. Do NOT call preview_order again right before place_order unless the cart changed.',
    outputSchema: {
      ...OUT,
      confirmation_id: z.string().optional().describe('Pass this id to place_order'),
      expires_at: z.string().optional().describe('ISO time when the confirmation id expires'),
      expires_in_seconds: z.number().optional(),
      total: z.number().optional(),
      item_count: z.number().optional(),
      eta_minutes: z.number().optional(),
      restaurant_id: z.string().optional(),
      restaurant_name: z.string().optional(),
      lines: z.array(z.any()).optional(),
      above_limit: z.boolean().optional().describe('True when total is above ₹2000 and a second confirmation is needed'),
      requires_reconfirm: z.boolean().optional(),
      over_budget: z.boolean().optional().describe('True when total is above the user default budget'),
      budget: z.number().nullable().optional(),
    },
    annotations: { readOnlyHint: false },
  }, async () => {
    const data = await callCommerce(token, '/api/orders/preview', { method: 'POST', body: {} })
    if (data.ok && data.preview) return toolResult({ ok: true, ...data.preview })
    return toolResult(data)
  })

  server.registerTool('place_order', {
    title: 'Place order with confirmation id',
    description: 'Place an order using a confirmation_id from preview_order. Never call this without an explicit user yes. If the total is above ₹2000 the server replies RECONFIRM_REQUIRED: ask the user again, then call again with the same confirmation_id and reconfirm=true. If it replies CONFIRMATION_EXPIRED or CART_CHANGED, call preview_order again.',
    inputSchema: {
      confirmation_id: z.string().min(4).describe('The confirmation id returned by preview_order'),
      reconfirm: z.boolean().optional().describe('True only after the user confirmed a second time for a total above ₹2000'),
    },
    outputSchema: ORDER_OUT,
  }, async (args) => call('/api/orders', { method: 'POST', body: { confirmation_id: args.confirmation_id, reconfirm: args.reconfirm === true } }))

  server.registerTool('track_order', {
    title: 'Track order',
    description: 'Get one order with its live status and status history. Statuses: PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED, CANCELLED.',
    inputSchema: { order_id: z.string().describe('Order id, for example O0001') },
    outputSchema: ORDER_OUT,
    annotations: { readOnlyHint: true },
  }, async (args) => call(`/api/orders/${encodeURIComponent(args.order_id)}`))

  server.registerTool('cancel_order', {
    title: 'Cancel order',
    description: 'Cancel an order while it is PLACED or ACCEPTED. Later stages cannot be cancelled.',
    inputSchema: { order_id: z.string().describe('Order id, for example O0001') },
    outputSchema: ORDER_OUT,
  }, async (args) => call(`/api/orders/${encodeURIComponent(args.order_id)}/cancel`, { method: 'POST', body: {} }))

  /* ---------- Extra tools for the Genie agent ---------- */

  server.registerTool('search_dishes', {
    title: 'Search dishes',
    description: 'Search dishes by name words, cuisine, city, veg, price, rating, spice and ETA. By default only safe dishes are returned (diet and allergen rules applied). Set safe_only=false to see dishes that conflict and why.',
    inputSchema: {
      query: z.string().optional().describe('Words that must all appear in the dish name, e.g. "paneer biryani"'),
      any_word: z.boolean().optional().describe('When true, any of the query words may match instead of all'),
      city: z.string().optional().describe('City; defaults to the user city'),
      cuisine: z.string().optional().describe('Cuisine name'),
      veg_only: z.boolean().optional().describe('Only vegetarian dishes'),
      min_rating: z.number().min(0).max(5).optional().describe('Minimum dish rating'),
      safe_only: z.boolean().optional().describe('Default true. Only dishes that fit the user diet and allergies'),
      max_price: z.number().optional().describe('Maximum price per unit in rupees'),
      max_eta_minutes: z.number().optional().describe('Maximum delivery ETA in minutes'),
      min_spice: z.number().int().min(1).max(5).optional().describe('Minimum spice level, 1 to 5'),
      max_spice: z.number().int().min(1).max(5).optional().describe('Maximum spice level, 1 to 5'),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum number of dishes to return, default 15'),
    },
    outputSchema: {
      ...OUT,
      dishes: z.array(z.any()).optional(),
      total: z.number().optional(),
      applied_safe_only: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true },
  }, async (args) => call(`/api/dishes/search${qs({
    q: args.query, any_word: args.any_word ? '1' : '', city: args.city, cuisine: args.cuisine,
    veg_only: args.veg_only ? '1' : '', min_rating: args.min_rating,
    safe_only: args.safe_only === false ? '0' : '1', max_price: args.max_price,
    max_eta_minutes: args.max_eta_minutes, min_spice: args.min_spice, max_spice: args.max_spice,
    limit: args.limit ?? 15,
  })}`))

  server.registerTool('update_cart_item', {
    title: 'Update cart item quantity',
    description: 'Change the quantity of a dish already in the cart. Quantity 0 removes it.',
    inputSchema: {
      dish_id: z.string(),
      qty: z.number().int().min(0).max(20),
    },
    outputSchema: CART_OUT,
  }, async (args) => call(`/api/cart/items/${encodeURIComponent(args.dish_id)}`, { method: 'PATCH', body: { qty: args.qty } }))

  server.registerTool('remove_cart_item', {
    title: 'Remove cart item',
    description: 'Remove one dish from the cart.',
    inputSchema: { dish_id: z.string() },
    outputSchema: CART_OUT,
  }, async (args) => call(`/api/cart/items/${encodeURIComponent(args.dish_id)}`, { method: 'DELETE' }))

  server.registerTool('clear_cart', {
    title: 'Clear cart',
    description: 'Remove every dish from the cart.',
    inputSchema: {},
    outputSchema: CART_OUT,
  }, async () => call('/api/cart', { method: 'DELETE' }))

  server.registerTool('list_my_orders', {
    title: 'List my orders',
    description: 'List the orders of the signed-in user, newest first.',
    outputSchema: { ...OUT, orders: z.array(z.any()).optional() },
    annotations: { readOnlyHint: true },
  }, async () => call('/api/orders'))

  server.registerTool('get_my_profile', {
    title: 'Get my profile',
    description: 'Return the signed-in user profile: name, city, address, diet, allergens and default budget.',
    outputSchema: {
      ...OUT,
      user: z.any().optional(),
      location: z.any().optional(),
      usual: z.any().optional().describe('Most recent order, for "your usual" ordering'),
    },
    annotations: { readOnlyHint: true },
  }, async () => call('/api/me'))

  server.registerTool('my_usual', {
    title: 'My usual order',
    description: 'Return the most recent order of the user (restaurant and lines), for requests like "order my usual".',
    outputSchema: { ...OUT, usual: z.any().nullable().optional() },
    annotations: { readOnlyHint: true },
  }, async () => call('/api/me/usuals'))

  return server
}

export function createMcpApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '1mb' }))

  /** @type {Map<string, {transport: StreamableHTTPServerTransport, userId: string, lastActive: number}>} */
  const sessions = new Map()
  const MAX_SESSIONS = 500

  const bearer = (req) => {
    const h = req.headers.authorization || ''
    return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null
  }

  /* Per-user authentication: a valid commerce token is required on every /mcp call. */
  const auth = async (req, res, next) => {
    const token = bearer(req)
    const user = await verifyToken(token)
    if (!user) {
      return res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: send Authorization: Bearer <twiggy user token>. Get a test token with POST /api/eval/token.' },
        id: null,
      })
    }
    req.twToken = token
    req.twUser = user
    return next()
  }

  const rpcError = (res, status, code, message) =>
    res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null })

  app.get('/health', (req, res) => {
    res.json({ ok: true, service: 'twiggy-mcp', transport: 'streamable-http', sessions: sessions.size })
  })

  app.post('/mcp', auth, async (req, res) => {
    const sessionId = req.headers['mcp-session-id']
    try {
      if (sessionId) {
        const session = sessions.get(String(sessionId))
        if (!session) return rpcError(res, 404, -32001, 'Session not found. Initialize a new session.')
        if (session.userId !== req.twUser.id) return rpcError(res, 403, -32001, 'This session belongs to another user.')
        session.lastActive = Date.now()
        await session.transport.handleRequest(req, res, req.body)
        return
      }
      if (!isInitializeRequest(req.body)) {
        return rpcError(res, 400, -32000, 'Bad Request: missing session id and not an initialize request.')
      }
      if (sessions.size >= MAX_SESSIONS) return rpcError(res, 503, -32000, 'Too many open sessions.')

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          sessions.set(sid, { transport, userId: req.twUser.id, lastActive: Date.now() })
        },
      })
      transport.onclose = () => {
        const sid = transport.sessionId
        if (sid) sessions.delete(sid)
      }
      const server = buildUserServer(req.twToken, req.twUser)
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch (err) {
      console.error('[mcp] POST error', err)
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal server error.')
    }
  })

  app.get('/mcp', auth, async (req, res) => {
    const sessionId = req.headers['mcp-session-id']
    if (!sessionId) return rpcError(res, 400, -32000, 'Missing mcp-session-id header.')
    const session = sessions.get(String(sessionId))
    if (!session) return rpcError(res, 404, -32001, 'Session not found.')
    if (session.userId !== req.twUser.id) return rpcError(res, 403, -32001, 'This session belongs to another user.')
    try {
      session.lastActive = Date.now()
      await session.transport.handleRequest(req, res)
    } catch (err) {
      console.error('[mcp] GET error', err)
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal server error.')
    }
  })

  app.delete('/mcp', auth, async (req, res) => {
    const sessionId = req.headers['mcp-session-id']
    if (!sessionId) return rpcError(res, 400, -32000, 'Missing mcp-session-id header.')
    const session = sessions.get(String(sessionId))
    if (!session) return rpcError(res, 404, -32001, 'Session not found.')
    if (session.userId !== req.twUser.id) return rpcError(res, 403, -32001, 'This session belongs to another user.')
    try {
      await session.transport.handleRequest(req, res)
    } catch (err) {
      console.error('[mcp] DELETE error', err)
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal server error.')
    }
  })

  app.use((req, res) => res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'MCP endpoint is /mcp.' }))

  // Drop idle sessions after 2 hours.
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000
    for (const [sid, session] of sessions) {
      if (session.lastActive < cutoff) {
        sessions.delete(sid)
        session.transport.close().catch(() => {})
      }
    }
  }, 10 * 60 * 1000)
  sweeper.unref?.()

  return { app, sessions }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const { app } = createMcpApp()
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`[mcp] Twiggy MCP server (Streamable HTTP) on http://127.0.0.1:${PORT}/mcp`)
    console.log(`[mcp] users authenticate with Authorization: Bearer <token>; commerce at ${COMMERCE_URL}`)
  })
}
