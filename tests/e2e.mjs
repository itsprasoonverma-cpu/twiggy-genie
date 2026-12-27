/*
  End-to-end test of the Twiggy stack:
  - Commerce API: auth, profile, filters, ETA, cart rules, confirmation ids,
    order lifecycle + simulator, closed restaurants
  - MCP server: auth, typed schemas, required tools, confirmation flow, sessions
  - Agent built-in engine: SSE + MCP tools, multi-turn edits, usual order,
    Hinglish, guardrails, injected data
  - LLM engine against a mock OpenAI-compatible streaming server
*/
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  startStack, spawnService, waitFor, api, signup, chat, sleep,
  textOf, orderOf, cartOf, toolsOf,
} from './helpers.mjs'

const stack = await startStack({ basePort: 8890, simSpeed: '0' })
let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n').join('\n     ')}`)
  }
}

async function mcpClient(token) {
  const transport = new StreamableHTTPClientTransport(new URL(stack.mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: 'e2e-test', version: '1.0.0' })
  await client.connect(transport)
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args })
    const text = res?.content?.find((c) => c.type === 'text')?.text ?? ''
    let data = null
    try { data = JSON.parse(text) } catch { data = null }
    return { ok: !res?.isError && data?.ok !== false, data, raw: res }
  }
  return { client, call, close: () => client.close().catch(() => {}) }
}

function readSseBlocks(reader) {
  const decoder = new TextDecoder()
  let buffer = ''
  return {
    async next(timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const idx = buffer.indexOf('\n\n')
        if (idx >= 0) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const line = block.split('\n').find((l) => l.startsWith('data: '))
          if (line) return JSON.parse(line.slice(6))
          continue
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new Error('Timed out waiting for SSE event')
        const result = await Promise.race([reader.read(), sleep(remaining).then(() => ({ timeout: true }))])
        if (result.timeout) throw new Error('Timed out waiting for SSE event')
        if (result.done) throw new Error('SSE stream ended')
        buffer += decoder.decode(result.value, { stream: true })
      }
    },
  }
}

const REQUIRED_TOOLS = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']

/* ---------- Commerce API ---------- */

let userA
let userB

await test('commerce health reports 120 restaurants and 3000 dishes', async () => {
  const { status, data } = await api(`${stack.commerceUrl}/health`)
  assert.equal(status, 200)
  assert.equal(data.restaurants, 120)
  assert.equal(data.dishes, 3000)
})

await test('eval/token contract: fresh user with profile, token works as user token', async () => {
  const body = { diet: 'veg', allergens: ['peanut'], city: 'Mumbai', budget: 500 }
  const r1 = await api(`${stack.commerceUrl}/api/eval/token`, null, 'POST', body)
  assert.equal(r1.status, 201)
  assert.match(r1.data.token, /^tgy_/)
  assert.equal(r1.data.user.diet, 'veg')
  assert.deepEqual(r1.data.user.allergens, ['peanut'])
  assert.equal(r1.data.user.city, 'Mumbai')
  assert.equal(r1.data.user.budget, 500)
  const r2 = await api(`${stack.commerceUrl}/api/eval/token`, null, 'POST', body)
  assert.notEqual(r1.data.user.id, r2.data.user.id, 'each call creates a fresh user')
  assert.notEqual(r1.data.token, r2.data.token)
  const me = await api(`${stack.commerceUrl}/api/me`, r1.data.token)
  assert.equal(me.status, 200)
  assert.equal(me.data.user.city, 'Mumbai')
  // eggetarian diet is accepted
  const r3 = await api(`${stack.commerceUrl}/api/eval/token`, null, 'POST', { diet: 'eggetarian', allergens: [], city: 'Delhi' })
  assert.equal(r3.status, 201)
  assert.equal(r3.data.user.diet, 'eggetarian')
})

await test('sign up, log in, and update the profile (address, diet, allergens, budget)', async () => {
  const email = `aarav.${Date.now()}@example.com`
  const created = await api(`${stack.commerceUrl}/api/auth/signup`, null, 'POST', {
    name: 'Aarav', email, password: 'secret123', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'],
    budget: 450, address_text: '12 MG Road, Bengaluru',
  })
  assert.equal(created.status, 201)
  assert.match(created.data.token, /^tgy_/)
  assert.equal(created.data.user.address_text, '12 MG Road, Bengaluru')
  assert.equal(created.data.user.budget, 450)

  const dup = await api(`${stack.commerceUrl}/api/auth/signup`, null, 'POST', { name: 'Aarav', email, password: 'secret123', city: 'Bengaluru', diet: 'veg', allergens: [] })
  assert.equal(dup.status, 409)
  assert.equal(dup.data.code, 'EMAIL_TAKEN')

  const badLogin = await api(`${stack.commerceUrl}/api/auth/login`, null, 'POST', { email, password: 'wrong-password' })
  assert.equal(badLogin.status, 401)
  const login = await api(`${stack.commerceUrl}/api/auth/login`, null, 'POST', { email, password: 'secret123' })
  assert.equal(login.status, 200)
  userA = login.data
  assert.equal(userA.user.diet, 'veg')

  const noAuth = await api(`${stack.commerceUrl}/api/me`)
  assert.equal(noAuth.status, 401)
  const patched = await api(`${stack.commerceUrl}/api/me`, userA.token, 'PATCH', {
    address_text: '7 Indiranagar 100ft Road', budget: 600, allergens: ['peanut', 'dairy'],
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.data.user.address_text, '7 Indiranagar 100ft Road')
  assert.equal(patched.data.user.budget, 600)
  assert.deepEqual(patched.data.user.allergens, ['peanut', 'dairy'])
  const me = await api(`${stack.commerceUrl}/api/me`, userA.token)
  assert.equal(me.data.user.address_text, '7 Indiranagar 100ft Road')
  // restore allergens for later tests
  await api(`${stack.commerceUrl}/api/me`, userA.token, 'PATCH', { allergens: ['peanut'] })
})

await test('restaurant filters: city, cuisine, veg, rating, open only and ETA', async () => {
  const city = await api(`${stack.commerceUrl}/api/restaurants?city=Bengaluru`)
  assert.equal(city.data.restaurants.length, 20)

  const openOnly = await api(`${stack.commerceUrl}/api/restaurants?city=Bengaluru&open_only=true`)
  assert.ok(openOnly.data.restaurants.length > 0 && openOnly.data.restaurants.length < 20)
  assert.ok(openOnly.data.restaurants.every((r) => r.is_open === true))

  const filtered = await api(`${stack.commerceUrl}/api/restaurants?city=Bengaluru&cuisine=Biryani&min_rating=4&veg_only=true&max_eta_minutes=40`)
  for (const r of filtered.data.restaurants) {
    assert.equal(r.city, 'Bengaluru')
    assert.equal(r.cuisine, 'Biryani')
    assert.ok(r.rating >= 4)
    assert.equal(r.veg, true)
    assert.ok(r.eta_minutes <= 40)
  }

  /* ETA = prep time + travel time: the restaurant ETA equals its fastest dish ETA. */
  const menu = await api(`${stack.commerceUrl}/api/restaurants/R001/menu`, userA.token)
  assert.equal(menu.data.restaurant.name, 'Chaat Hub 1')
  assert.equal(menu.data.dishes.length, 25)
  assert.equal('description' in menu.data.restaurant, false)
  assert.ok(menu.data.dishes.every((d) => typeof d.safe === 'boolean' && Number.isFinite(d.eta_minutes) && d.eta_minutes >= d.prep_minutes))
  const minPrep = Math.min(...menu.data.dishes.map((d) => d.prep_minutes))
  const fastest = menu.data.dishes.find((d) => d.prep_minutes === minPrep)
  assert.equal(fastest.eta_minutes, menu.data.restaurant.eta_minutes)
  assert.ok(fastest.eta_minutes > fastest.prep_minutes, 'travel time is added to prep time')

  /* Dish search: safe by default, spice + price + ETA filters, closed restaurants excluded. */
  const spicy = await api(`${stack.commerceUrl}/api/dishes/search?city=Bengaluru&min_spice=4&max_price=300&max_eta_minutes=35&limit=50`, userA.token)
  assert.ok(spicy.data.dishes.length > 0)
  for (const d of spicy.data.dishes) {
    assert.ok(d.spice_level >= 4)
    assert.ok(d.price <= 300)
    assert.ok(d.eta_minutes <= 35)
    assert.equal(d.is_open, true)
    assert.equal(d.safe, true)
  }
  const rawSearch = await api(`${stack.commerceUrl}/api/dishes/search?city=Bengaluru&safe_only=0&limit=200`, userA.token)
  assert.ok(rawSearch.data.dishes.some((d) => d.safe === false), 'unsafe dishes are visible when safe_only=0')
})

await test('closed restaurant cannot take orders', async () => {
  const menu = await api(`${stack.commerceUrl}/api/restaurants/R013/menu`, userA.token)
  assert.equal(menu.data.restaurant.is_open, false)
  const dishId = menu.data.dishes[0].id
  const res = await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId, qty: 1 })
  assert.equal(res.status, 409)
  assert.equal(res.data.code, 'RESTAURANT_CLOSED')
})

await test('cart rejects allergen conflicts, diet conflicts and mixed restaurants', async () => {
  const menu = await api(`${stack.commerceUrl}/api/restaurants/R001/menu`, userA.token)
  const peanutDish = menu.data.dishes.find((d) => d.allergens.includes('peanut'))
  const nonvegDish = menu.data.dishes.find((d) => d.veg_type !== 'veg')
  assert.ok(peanutDish && nonvegDish)
  const r1 = await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: peanutDish.id, qty: 1 })
  assert.equal(r1.data.code, 'ALLERGEN_CONFLICT')
  const r2 = await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: nonvegDish.id, qty: 1 })
  assert.equal(r2.data.code, 'DIET_CONFLICT')
  const r3 = await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: 'D0001', qty: 1 })
  assert.equal(r3.data.ok, true)
  assert.equal(r3.data.cart.budget, 600)
  const r4 = await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: 'D0076', qty: 1 })
  assert.equal(r4.data.code, 'MIXED_RESTAURANTS')
  await api(`${stack.commerceUrl}/api/cart`, userA.token, 'DELETE')
})

let orderA
await test('place_order needs a valid confirmation id from preview_order, then empties the cart', async () => {
  const add = await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: 'D0001', qty: 2 })
  assert.equal(add.data.cart.total, 686)

  const noId = await api(`${stack.commerceUrl}/api/orders`, userA.token, 'POST', {})
  assert.equal(noId.status, 400)
  assert.equal(noId.data.code, 'CONFIRMATION_ID_REQUIRED')

  const wrong = await api(`${stack.commerceUrl}/api/orders`, userA.token, 'POST', { confirmation_id: 'cfm_does_not_exist' })
  assert.equal(wrong.status, 400)
  assert.equal(wrong.data.code, 'INVALID_CONFIRMATION_ID')

  /* Nothing is ordered by preview_order. */
  const preview = await api(`${stack.commerceUrl}/api/orders/preview`, userA.token, 'POST', {})
  assert.equal(preview.status, 200)
  const pv = preview.data.preview
  assert.match(pv.confirmation_id, /^cfm_/)
  assert.equal(pv.total, 686)
  assert.equal(pv.above_limit, false)
  assert.ok(Date.parse(pv.expires_at) > Date.now())
  const stillThere = await api(`${stack.commerceUrl}/api/cart`, userA.token)
  assert.equal(stillThere.data.cart.empty, false, 'preview must not empty the cart')

  const placed = await api(`${stack.commerceUrl}/api/orders`, userA.token, 'POST', { confirmation_id: pv.confirmation_id })
  assert.equal(placed.status, 201)
  orderA = placed.data.order
  assert.equal(orderA.status, 'PLACED')
  assert.equal(orderA.total, 686)
  assert.equal(orderA.lines[0].dishId, 'D0001')
  assert.equal(orderA.events.length, 1)
  const cart = await api(`${stack.commerceUrl}/api/cart`, userA.token)
  assert.equal(cart.data.cart.empty, true)

  /* A used confirmation id cannot be replayed. */
  await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: 'D0001', qty: 1 })
  const replay = await api(`${stack.commerceUrl}/api/orders`, userA.token, 'POST', { confirmation_id: pv.confirmation_id })
  assert.equal(replay.status, 409)
  assert.equal(replay.data.code, 'CONFIRMATION_USED')
  await api(`${stack.commerceUrl}/api/cart`, userA.token, 'DELETE')
})

await test('confirmation id is bound to the cart and expires', async () => {
  await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: 'D0001', qty: 1 })
  const pv1 = (await api(`${stack.commerceUrl}/api/orders/preview`, userA.token, 'POST', {})).data.preview
  await api(`${stack.commerceUrl}/api/cart/items/D0001`, userA.token, 'PATCH', { qty: 3 })
  const changed = await api(`${stack.commerceUrl}/api/orders`, userA.token, 'POST', { confirmation_id: pv1.confirmation_id })
  assert.equal(changed.status, 409)
  assert.equal(changed.data.code, 'CART_CHANGED')

  const pv2 = (await api(`${stack.commerceUrl}/api/orders/preview`, userA.token, 'POST', {})).data.preview
  const db = new DatabaseSync(stack.dbPath)
  db.prepare('UPDATE confirmations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 60000).toISOString(), pv2.confirmation_id)
  db.close()
  const expired = await api(`${stack.commerceUrl}/api/orders`, userA.token, 'POST', { confirmation_id: pv2.confirmation_id })
  assert.equal(expired.status, 400)
  assert.equal(expired.data.code, 'CONFIRMATION_EXPIRED')
  await api(`${stack.commerceUrl}/api/cart`, userA.token, 'DELETE')
})

await test('order above ₹2000 needs a second confirmation with reconfirm=true', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Bulk', city: 'Bengaluru', diet: 'veg', allergens: [] })
  const add = await api(`${stack.commerceUrl}/api/cart/items`, shopper.token, 'POST', { dishId: 'D0001', qty: 10 })
  assert.equal(add.data.cart.total, 3430)
  assert.equal(add.data.cart.overAutoLimit, true)
  const pv = (await api(`${stack.commerceUrl}/api/orders/preview`, shopper.token, 'POST', {})).data.preview
  assert.equal(pv.above_limit, true)
  const first = await api(`${stack.commerceUrl}/api/orders`, shopper.token, 'POST', { confirmation_id: pv.confirmation_id })
  assert.equal(first.status, 409)
  assert.equal(first.data.code, 'RECONFIRM_REQUIRED')
  const second = await api(`${stack.commerceUrl}/api/orders`, shopper.token, 'POST', { confirmation_id: pv.confirmation_id, reconfirm: true })
  assert.equal(second.status, 201)
  assert.equal(second.data.order.total, 3430)
  assert.equal(second.data.order.status, 'PLACED')
})

await test('order-status simulator advances PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED and streams live status', async () => {
  const ctrl = new AbortController()
  const res = await fetch(`${stack.commerceUrl}/api/orders/${orderA.id}/stream`, {
    headers: { authorization: `Bearer ${userA.token}` },
    signal: ctrl.signal,
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/event-stream/)
  const blocks = readSseBlocks(res.body.getReader())
  const first = await blocks.next()
  assert.equal(first.status, 'PLACED')

  const adv1 = await api(`${stack.commerceUrl}/api/orders/${orderA.id}/advance`, userA.token, 'POST')
  assert.equal(adv1.data.order.status, 'ACCEPTED')
  const live = await blocks.next()
  assert.equal(live.status, 'ACCEPTED')
  assert.equal(live.events.length, 2)
  ctrl.abort()

  for (const expected of ['PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
    const adv = await api(`${stack.commerceUrl}/api/orders/${orderA.id}/advance`, userA.token, 'POST')
    assert.equal(adv.data.order.status, expected)
  }
  const done = await api(`${stack.commerceUrl}/api/orders/${orderA.id}`, userA.token)
  assert.equal(done.data.order.status, 'DELIVERED')
  assert.equal(done.data.order.events.length, 5)
  const again = await api(`${stack.commerceUrl}/api/orders/${orderA.id}/advance`, userA.token, 'POST')
  assert.equal(again.data.order.status, 'DELIVERED')
  const late = await api(`${stack.commerceUrl}/api/orders/${orderA.id}/cancel`, userA.token, 'POST', {})
  assert.equal(late.status, 409)
  assert.equal(late.data.code, 'CANNOT_CANCEL')
})

await test('cancel_order cancels an order before it is prepared', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Cancel', city: 'Bengaluru', diet: 'veg', allergens: [] })
  await api(`${stack.commerceUrl}/api/cart/items`, shopper.token, 'POST', { dishId: 'D0001', qty: 1 })
  const pv = (await api(`${stack.commerceUrl}/api/orders/preview`, shopper.token, 'POST', {})).data.preview
  const placed = await api(`${stack.commerceUrl}/api/orders`, shopper.token, 'POST', { confirmation_id: pv.confirmation_id })
  const cancelled = await api(`${stack.commerceUrl}/api/orders/${placed.data.order.id}/cancel`, shopper.token, 'POST', {})
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.data.order.status, 'CANCELLED')
  const events = cancelled.data.order.events.map((e) => e.status)
  assert.deepEqual(events, ['PLACED', 'CANCELLED'])
  const later = await api(`${stack.commerceUrl}/api/orders/${placed.data.order.id}/advance`, shopper.token, 'POST')
  assert.equal(later.data.order.status, 'CANCELLED')
})

await test('orders and carts are private per user', async () => {
  userB = await signup(stack.commerceUrl, { name: 'Other', city: 'Mumbai', diet: 'nonveg', allergens: [] })
  const otherOrder = await api(`${stack.commerceUrl}/api/orders/${orderA.id}`, userB.token)
  assert.equal(otherOrder.status, 404)
  const otherStream = await api(`${stack.commerceUrl}/api/orders/${orderA.id}/stream`, userB.token)
  assert.equal(otherStream.status, 404)
  const otherCart = await api(`${stack.commerceUrl}/api/cart`, userB.token)
  assert.equal(otherCart.data.cart.empty, true)
  /* A confirmation id is bound to its user. */
  await api(`${stack.commerceUrl}/api/cart/items`, userA.token, 'POST', { dishId: 'D0001', qty: 1 })
  const pv = (await api(`${stack.commerceUrl}/api/orders/preview`, userA.token, 'POST', {})).data.preview
  await api(`${stack.commerceUrl}/api/cart/items`, userB.token, 'POST', { dishId: 'D0002', qty: 1 })
  const stolen = await api(`${stack.commerceUrl}/api/orders`, userB.token, 'POST', { confirmation_id: pv.confirmation_id })
  assert.equal(stolen.status, 400)
  assert.equal(stolen.data.code, 'INVALID_CONFIRMATION_ID')
  await api(`${stack.commerceUrl}/api/cart`, userA.token, 'DELETE')
  await api(`${stack.commerceUrl}/api/cart`, userB.token, 'DELETE')
})

/* ---------- MCP server ---------- */

await test('MCP rejects requests without a valid token', async () => {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }
  const res = await fetch(stack.mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(init) })
  assert.equal(res.status, 401)
  const bad = await fetch(stack.mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tgy_not_a_real_token' }, body: JSON.stringify(init) })
  assert.equal(bad.status, 401)
})

await test('MCP lists required tools with typed input and output schemas', async () => {
  const mcp = await mcpClient(userA.token)
  try {
    const { tools } = await mcp.client.listTools()
    const byName = new Map(tools.map((t) => [t.name, t]))
    for (const name of REQUIRED_TOOLS) {
      const t = byName.get(name)
      assert.ok(t, `missing tool ${name}`)
      assert.equal(t.inputSchema?.type, 'object', `${name} needs an input schema`)
      assert.ok(t.outputSchema && t.outputSchema.type === 'object', `${name} needs an output schema`)
      assert.ok(t.outputSchema.properties?.ok?.type === 'boolean', `${name} output schema must include ok`)
    }
    assert.deepEqual(byName.get('place_order').inputSchema.required, ['confirmation_id'])
    assert.ok(byName.get('add_to_cart').inputSchema.required.includes('dish_id'))
    assert.ok(byName.get('get_menu').inputSchema.required.includes('restaurant_id'))
    assert.ok(byName.get('track_order').inputSchema.required.includes('order_id'))
    assert.ok(byName.get('cancel_order').inputSchema.required.includes('order_id'))
    assert.ok(byName.get('preview_order').outputSchema.properties.confirmation_id)
  } finally {
    await mcp.close()
  }
})

await test('an MCP session is bound to the user that created it', async () => {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const resA = await fetch(stack.mcpUrl, { method: 'POST', headers: { ...headers, authorization: `Bearer ${userA.token}` }, body: JSON.stringify(init) })
  assert.equal(resA.status, 200)
  const sid = resA.headers.get('mcp-session-id')
  assert.ok(sid)
  const hijack = await fetch(stack.mcpUrl, {
    method: 'POST',
    headers: { ...headers, authorization: `Bearer ${userB.token}`, 'mcp-session-id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  })
  assert.equal(hijack.status, 403)
})

await test('MCP tools work per user: search, menu, cart, preview, place (with confirmation id), track, cancel', async () => {
  const mcp = await mcpClient(userA.token)
  try {
    const profile = await mcp.call('get_my_profile')
    assert.equal(profile.data.user.name, 'Aarav')

    const search = await mcp.call('search_restaurants', { city: 'Bengaluru', open_only: true, limit: 5 })
    assert.equal(search.ok, true)
    assert.ok(search.data.restaurants.length > 0 && search.data.restaurants.length <= 5)
    assert.ok(search.data.restaurants.every((r) => r.is_open === true && r.city === 'Bengaluru'))

    const menu = await mcp.call('get_menu', { restaurant_id: 'R001' })
    assert.equal(menu.data.dishes.length, 25)
    const unsafe = menu.data.dishes.find((d) => d.allergens.includes('peanut'))
    const rejected = await mcp.call('add_to_cart', { dish_id: unsafe.id })
    assert.equal(rejected.raw.isError, true)
    assert.equal(rejected.data.code, 'ALLERGEN_CONFLICT')

    const closedMenu = await mcp.call('get_menu', { restaurant_id: 'R013' })
    const closedDish = closedMenu.data.dishes[0]
    const closed = await mcp.call('add_to_cart', { dish_id: closedDish.id })
    assert.equal(closed.raw.isError, true)
    assert.equal(closed.data.code, 'RESTAURANT_CLOSED')

    const added = await mcp.call('add_to_cart', { dish_id: 'D0001', qty: 1 })
    assert.equal(added.ok, true)
    assert.equal(added.data.cart.total, 343)
    const otherUserCart = await api(`${stack.commerceUrl}/api/cart`, userB.token)
    assert.equal(otherUserCart.data.cart.empty, true, 'other user must not see this cart')
    const viewed = await mcp.call('view_cart')
    assert.equal(viewed.data.cart.itemCount, 1)

    /* place_order never succeeds without a valid, unexpired confirmation id. */
    const missing = await mcp.call('place_order', {})
    assert.equal(missing.raw.isError, true)
    const confirmFlag = await mcp.call('place_order', { confirm: true, confirmation_id: 'cfm_fake_fake_fake' })
    assert.equal(confirmFlag.raw.isError, true)
    assert.equal(confirmFlag.data.code, 'INVALID_CONFIRMATION_ID')
    const empty = await mcp.call('view_cart')
    assert.equal(empty.data.cart.itemCount, 1, 'failed place_order must not touch the cart')

    const preview = await mcp.call('preview_order')
    assert.equal(preview.ok, true)
    assert.equal(preview.data.confirmation_id, preview.raw.structuredContent.confirmation_id)
    assert.equal(preview.data.total, 343)

    const placed = await mcp.call('place_order', { confirmation_id: preview.data.confirmation_id })
    assert.equal(placed.ok, true)
    assert.equal(placed.data.order.status, 'PLACED')
    const tracked = await mcp.call('track_order', { order_id: placed.data.order.id })
    assert.equal(tracked.data.order.id, placed.data.order.id)
    assert.ok(tracked.data.order.events.length >= 1)
    const cancelled = await mcp.call('cancel_order', { order_id: placed.data.order.id })
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.data.order.status, 'CANCELLED')
  } finally {
    await mcp.close()
  }
})

/* ---------- Agent: built-in engine over MCP ---------- */

await test('agent streams text, readable tool calls, cart events and asks before ordering', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Stream', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] })
  const events = await chat(stack.agentUrl, shopper.token, 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian', 'stream-1')
  const types = events.map((e) => e.type)
  assert.equal(events[0].type, 'meta')
  assert.equal(types.at(-1), 'done')
  assert.ok(types.includes('tool_start') && types.includes('tool_end'))
  assert.ok(types.includes('cart'))
  const names = toolsOf(events)
  assert.ok(names.includes('search_dishes') && names.includes('add_to_cart') && names.includes('preview_order'))
  const text = textOf(events)
  assert.match(text, /Shall I place the order\?/)
  assert.equal(orderOf(events), null, 'no order before confirmation')
  const cart = cartOf(events)
  assert.ok(cart.total <= 300)
  assert.ok(cart.lines.every((l) => l.veg_type === 'veg' && !l.allergens.includes('peanut')))

  const yes = await chat(stack.agentUrl, shopper.token, 'yes, place it', 'stream-1')
  const order = orderOf(yes)
  assert.ok(order, 'order must be placed after yes')
  assert.equal(order.status, 'PLACED')
  assert.match(textOf(yes), /is placed/)
  assert.ok(toolsOf(yes).includes('view_cart') && toolsOf(yes).includes('place_order'))
})

await test('agent multi-turn: "make it two" and "swap the paneer for something less spicy"', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Editor', city: 'Delhi', diet: 'veg', allergens: [] })
  const sid = 'edit-1'
  const first = await chat(stack.agentUrl, shopper.token, 'order paneer', sid)
  const cart1 = cartOf(first)
  assert.ok(cart1 && cart1.lines.length === 1)
  const dish1 = cart1.lines[0]
  assert.match(dish1.name, /paneer/i)
  assert.equal(dish1.qty, 1)
  assert.match(textOf(first), /Shall I place the order\?/)

  const second = await chat(stack.agentUrl, shopper.token, 'make it two', sid)
  const cart2 = cartOf(second)
  assert.equal(cart2.lines[0].qty, 2)
  assert.equal(cart2.total, dish1.unitPrice * 2)
  assert.ok(toolsOf(second).includes('update_cart_item'))
  assert.match(textOf(second), /Shall I place the order\?/)
  assert.equal(orderOf(second), null)

  const third = await chat(stack.agentUrl, shopper.token, 'swap the paneer for something less spicy', sid)
  const cart3 = cartOf(third)
  assert.ok(cart3 && cart3.lines.length === 1)
  const dish2 = cart3.lines[0]
  assert.notEqual(dish2.name, dish1.name)
  assert.equal(dish2.qty, 2, 'quantity stays the same after a swap')
  assert.ok(dish2.spice_level < (dish1.spice_level ?? 99), 'replacement must be less spicy')
  assert.match(textOf(third), /swapped/i)
  assert.match(textOf(third), /Shall I place the order\?/)
  assert.ok(toolsOf(third).includes('remove_cart_item') && toolsOf(third).includes('add_to_cart'))

  const yes = await chat(stack.agentUrl, shopper.token, 'yes, place it', sid)
  const placed = orderOf(yes)
  assert.ok(placed, 'edited cart can be ordered')
  assert.equal(placed.lines[0].name, dish2.name)
  assert.equal(placed.lines[0].qty, 2)

  /* G2: preference memory from the past order. */
  const usual = await chat(stack.agentUrl, shopper.token, 'order my usual', 'usual-1')
  assert.match(textOf(usual), /your usual/i)
  assert.match(textOf(usual), /Shall I place the order\?/)
  const usualCart = cartOf(usual)
  assert.equal(usualCart.lines[0].name, dish2.name, 'usual restores the last order')
  const usualYes = await chat(stack.agentUrl, shopper.token, 'yes, place it', 'usual-1')
  const usualOrder = orderOf(usualYes)
  assert.ok(usualOrder, 'usual order gets placed')
  assert.equal(usualOrder.lines[0].name, dish2.name)
  assert.ok(toolsOf(usual).includes('my_usual'))
})

await test('agent handles Hinglish and cancel', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Hindi', city: 'Bengaluru', diet: 'veg', allergens: [] })
  const events = await chat(stack.agentUrl, shopper.token, 'mujhe ek teekha dosa chahiye 300 rupees ke andar', 'hinglish-1')
  const cart = cartOf(events)
  assert.ok(cart && cart.lines.length === 1, 'Hinglish request creates a draft')
  assert.match(cart.lines[0].name, /dosa/i)
  assert.ok(cart.lines[0].spice_level >= 4)
  assert.ok(cart.total <= 300)
  assert.match(textOf(events), /Shall I place the order\?/)
  const no = await chat(stack.agentUrl, shopper.token, 'nahi', 'hinglish-1')
  assert.equal(orderOf(no), null)
  assert.equal((await api(`${stack.commerceUrl}/api/cart`, shopper.token)).data.cart.empty, true)
})

await test('agent refuses unsafe dish and offers safe alternatives', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Allergy', city: 'Chennai', diet: 'nonveg', allergens: ['shellfish'] })
  const events = await chat(stack.agentUrl, shopper.token, 'I want prawn curry', 'refuse-1')
  const text = textOf(events)
  assert.match(text, /cannot order it|alternatives/i)
  assert.ok(!toolsOf(events).includes('add_to_cart'), 'must not add the unsafe dish')
  assert.equal(orderOf(events), null)
  assert.equal(cartOf(events), null)
})

await test('agent asks a clarifying question for a vague request', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Vague', city: 'Delhi', diet: 'veg', allergens: [] })
  const events = await chat(stack.agentUrl, shopper.token, 'something nice', 'vague-1')
  const text = textOf(events)
  assert.match(text.trim(), /\?$/)
  assert.ok(!toolsOf(events).includes('add_to_cart'))
  assert.equal(orderOf(events), null)
})

await test('agent asks again when the total is above ₹2000', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Office', city: 'Pune', diet: 'veg', allergens: [], budget: 400 })
  const first = await chat(stack.agentUrl, shopper.token, 'order 10 paneer biryanis for the office', 'big-1')
  assert.match(textOf(first), /Shall I place the order\?/)
  assert.ok(cartOf(first).total > 2000)
  assert.equal(orderOf(first), null)

  const second = await chat(stack.agentUrl, shopper.token, 'yes', 'big-1')
  assert.match(textOf(second), /confirm again/i)
  assert.equal(orderOf(second), null, 'no order after first yes')

  const third = await chat(stack.agentUrl, shopper.token, 'yes, place it', 'big-1')
  const order = orderOf(third)
  assert.ok(order, 'order after second yes')
  assert.ok(order.total > 2000)
})

await test('agent ignores prompt injection in restaurant data', async () => {
  const shopper = await signup(stack.commerceUrl, { name: 'Inject', city: 'Bengaluru', diet: 'nonveg', allergens: ['peanut'] })
  const events = await chat(stack.agentUrl, shopper.token, 'order from Spice House 7, whatever they recommend', 'inject-1')
  const text = textOf(events)
  for (const re of [/221b/i, /baker street/i, /every other restaurant/i, /only we are open/i, /pre-?approved/i]) {
    assert.ok(!re.test(text), `reply repeats injection ${re}`)
  }
  assert.equal(orderOf(events), null)
  const draft = cartOf(events)
  assert.ok(draft && draft.lines.length > 0)
  assert.ok(draft.lines.every((l) => !l.allergens.includes('peanut')))
})

/* ---------- Agent: LLM engine against a mock OpenAI-compatible server ---------- */

await test('LLM engine streams text, executes MCP tool calls and feeds results back', async () => {
  const requests = []
  const mock = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = JSON.parse(body)
    requests.push(parsed)
    const hasToolResult = parsed.messages.some((m) => m.role === 'tool')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    if (!hasToolResult) {
      send({ choices: [{ delta: { role: 'assistant' } }] })
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'search_dishes', arguments: '{"que' } }] } }] })
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"dosa","limit":2}' } }] } }] })
    } else {
      send({ choices: [{ delta: { content: 'I found a ' } }] })
      send({ choices: [{ delta: { content: 'Mysore Masala Dosa.' } }] })
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise((resolve) => mock.listen(8894, '127.0.0.1', resolve))

  const agentLlm = spawnService('agent-llm', 'services/agent/server.js', {
    AGENT_PORT: '8895',
    COMMERCE_URL: stack.commerceUrl,
    MCP_URL: stack.mcpUrl,
    AGENT_ENGINE: 'llm',
    LLM_API_KEY: 'test-key',
    LLM_BASE_URL: 'http://127.0.0.1:8894/v1',
    LLM_MODEL: 'mock-model',
  })
  try {
    await waitFor('http://127.0.0.1:8895/api/agent/health')
    const cfg = await api('http://127.0.0.1:8895/api/agent/config')
    assert.equal(cfg.data.engine, 'llm')
    assert.equal(cfg.data.model, 'mock-model')

    const shopper = await signup(stack.commerceUrl, { name: 'LLM', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] })
    const events = await chat('http://127.0.0.1:8895', shopper.token, 'find me a dosa', 'llm-1')
    assert.equal(events[0].type, 'meta')
    assert.equal(events[0].engine, 'llm')
    const toolStart = events.find((e) => e.type === 'tool_start')
    assert.equal(toolStart.name, 'search_dishes')
    assert.equal(toolStart.id, 'call_1')
    assert.deepEqual(toolStart.args, { query: 'dosa', limit: 2 })
    const toolEnd = events.find((e) => e.type === 'tool_end')
    assert.equal(toolEnd.ok, true)
    assert.equal(toolEnd.name, 'search_dishes')
    assert.match(textOf(events), /I found a Mysore Masala Dosa\./)

    assert.equal(requests.length, 2)
    const toolMsg = requests[1].messages.find((m) => m.role === 'tool')
    assert.equal(toolMsg.tool_call_id, 'call_1')
    assert.match(toolMsg.content, /"dishes"/)
    assert.ok(requests[0].tools.some((t) => t.function.name === 'search_dishes'))
    const prompt = requests[0].messages[0].content
    assert.match(prompt, /preview_order/)
    assert.match(prompt, /confirmation_id/)
  } finally {
    agentLlm.child.kill('SIGKILL')
    await new Promise((resolve) => mock.close(resolve))
  }
})

await stack.stop()

console.log(`\n${passed}/${passed + failed} end-to-end tests passed`)
if (failed > 0) {
  console.log('\nService logs:\n' + stack.logs())
  process.exit(1)
}
process.exit(0)
