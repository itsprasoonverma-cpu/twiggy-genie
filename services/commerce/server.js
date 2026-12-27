/*
  Twiggy Commerce API
  REST service: auth, restaurants, menus, carts, confirmations, orders and
  the order-status simulator. Storage: SQLite (node:sqlite), seeded from
  data/restaurants.json and dishes.json.

  Run: node services/commerce/server.js
*/
import express from 'express'
import { openDb } from './db.js'
import { createStore, ApiError } from './store.js'
import { createSimulator } from './simulator.js'

const PORT = Number(process.env.COMMERCE_PORT ?? 8787)
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://127.0.0.1:5360'

export function createApp(db, { simSpeed = 12 } = {}) {
  const store = createStore(db)
  const simulator = createSimulator({ store, speed: simSpeed })
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '100kb' }))

  /* CORS for the web app on another port. */
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', WEB_ORIGIN)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    return next()
  })

  const bearer = (req) => {
    const h = req.headers.authorization || ''
    return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null
  }

  const auth = (required) => (req, res, next) => {
    req.user = store.getUserByToken(bearer(req))
    if (required && !req.user) {
      return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'Send a valid user token in the Authorization: Bearer header.' })
    }
    return next()
  }

  const route = (fn) => async (req, res, next) => {
    try {
      await fn(req, res, next)
    } catch (err) {
      next(err)
    }
  }

  const ok = (res, body, status = 200) => res.status(status).json({ ok: true, ...body })
  const flag = (v) => v === '1' || v === 'true' || v === 'yes'
  const num = (v) => {
    if (v == null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }

  app.get('/health', (req, res) => {
    res.json({
      ok: true,
      service: 'twiggy-commerce',
      version: 3,
      restaurants: db.prepare('SELECT COUNT(*) AS n FROM restaurants').get().n,
      dishes: db.prepare('SELECT COUNT(*) AS n FROM dishes').get().n,
    })
  })

  /* ---------- Auth and profile ---------- */

  app.post('/api/auth/signup', route((req, res) => {
    const created = store.signup(req.body ?? {})
    return ok(res, created, 201)
  }))

  app.post('/api/auth/login', route((req, res) => {
    const result = store.login(req.body ?? {})
    return ok(res, result)
  }))

  /* Quick demo profiles for the web app (no password). */
  app.post('/api/auth/demo', route((req, res) => {
    const created = store.createDemoUser(req.body ?? {})
    return ok(res, created, 201)
  }))

  /*
    Required test contract:
    POST /api/eval/token  { diet: "veg" | "jain" | "eggetarian" | "nonveg", allergens: [...], city: "...", budget?: number }
    -> creates a fresh user with that profile and returns { "token": "..." }
    The token is the MCP bearer token for that user.
  */
  app.post('/api/eval/token', route((req, res) => {
    const created = store.createEvalUser(req.body ?? {})
    return ok(res, created, 201)
  }))

  app.get('/api/me', auth(true), route((req, res) => {
    return ok(res, {
      user: store.publicUser(req.user),
      location: store.userLocation(req.user),
      usual: store.getUsual(req.user),
    })
  }))

  app.patch('/api/me', auth(true), route((req, res) => {
    const user = store.updateProfile(req.user, req.body ?? {})
    return ok(res, { user, location: store.userLocation(user) })
  }))

  app.get('/api/me/usuals', auth(true), route((req, res) => {
    return ok(res, { usual: store.getUsual(req.user) })
  }))

  /* ---------- Restaurants and menus ---------- */

  app.get('/api/restaurants', auth(false), route((req, res) => {
    const q = req.query
    const restaurants = store.searchRestaurants(req.user, {
      city: q.city || undefined,
      cuisine: q.cuisine || undefined,
      q: q.q ?? '',
      vegOnly: flag(q.veg_only) || flag(q.veg),
      minRating: num(q.min_rating) ?? num(q.rating),
      maxEtaMinutes: num(q.max_eta_minutes) ?? num(q.max_eta),
      maxPriceBand: num(q.price_band),
      openOnly: flag(q.open_only) || flag(q.open),
    })
    return ok(res, { restaurants })
  }))

  app.get('/api/restaurants/:id', auth(false), route((req, res) => {
    return ok(res, { restaurant: store.getRestaurant(req.params.id, req.user) })
  }))

  app.get('/api/restaurants/:id/menu', auth(false), route((req, res) => {
    return ok(res, store.getMenu(req.params.id, req.user))
  }))

  app.get('/api/dishes/search', auth(false), route((req, res) => {
    const q = req.query
    const result = store.searchDishes(req.user, {
      q: q.q ?? '',
      anyWord: flag(q.any_word),
      city: q.city || undefined,
      cuisine: q.cuisine || undefined,
      vegOnly: flag(q.veg_only) || flag(q.veg),
      minRating: num(q.min_rating) ?? num(q.rating),
      safeOnly: q.safe_only == null ? !!req.user : flag(q.safe_only),
      maxPrice: num(q.max_price),
      maxEtaMinutes: num(q.max_eta_minutes) ?? num(q.max_eta),
      minSpice: num(q.min_spice),
      maxSpice: num(q.max_spice),
      includeClosed: flag(q.include_closed),
      limit: num(q.limit) ?? 25,
    })
    return ok(res, result)
  }))

  /* ---------- Cart (per user, one active cart) ---------- */

  app.get('/api/cart', auth(true), route((req, res) => {
    return ok(res, { cart: store.getCart(req.user) })
  }))

  app.delete('/api/cart', auth(true), route((req, res) => {
    return ok(res, store.clearCart(req.user))
  }))

  app.post('/api/cart/items', auth(true), route((req, res) => {
    const { dishId, qty } = req.body ?? {}
    return ok(res, store.addToCart(req.user, dishId, qty ?? 1))
  }))

  app.patch('/api/cart/items/:dishId', auth(true), route((req, res) => {
    const { qty } = req.body ?? {}
    return ok(res, store.updateCartItem(req.user, req.params.dishId, qty))
  }))

  app.delete('/api/cart/items/:dishId', auth(true), route((req, res) => {
    return ok(res, store.removeCartItem(req.user, req.params.dishId))
  }))

  /* ---------- Orders ---------- */

  /* preview_order: validate the cart and issue an expiring confirmation id. */
  app.post('/api/orders/preview', auth(true), route((req, res) => {
    return ok(res, { preview: store.previewOrder(req.user) })
  }))

  /* place_order: requires a valid, unexpired confirmation_id from preview_order. */
  app.post('/api/orders', auth(true), route((req, res) => {
    const { confirmation_id, reconfirm } = req.body ?? {}
    const order = store.placeOrder(req.user, { confirmation_id, reconfirm: reconfirm === true })
    return ok(res, { order }, 201)
  }))

  app.get('/api/orders', auth(true), route((req, res) => {
    return ok(res, { orders: store.listOrders(req.user) })
  }))

  app.get('/api/orders/:id', auth(true), route((req, res) => {
    return ok(res, { order: store.getOrder(req.user, req.params.id) })
  }))

  app.post('/api/orders/:id/cancel', auth(true), route((req, res) => {
    const order = store.cancelOrder(req.user, req.params.id)
    simulator.publish(order)
    return ok(res, { order })
  }))

  /* Manual simulator step for demos and tests. */
  app.post('/api/orders/:id/advance', auth(true), route((req, res) => {
    store.getOrder(req.user, req.params.id) // ownership check
    return ok(res, { order: simulator.advance(req.params.id) })
  }))

  /* Server-sent events: order status changes for one order. */
  app.get('/api/orders/:id/stream', auth(true), route((req, res) => {
    const order = store.getOrder(req.user, req.params.id)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    send('order', order)
    const unsubscribe = simulator.subscribe(order.id, (updated) => send('order', updated))
    const ping = setInterval(() => res.write(': ping\n\n'), 15000)
    req.on('close', () => {
      clearInterval(ping)
      unsubscribe()
    })
  }))

  app.use((req, res) => res.status(404).json({ ok: false, code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}.` }))

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ ok: false, code: err.code, message: err.message, ...err.extra })
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, code: 'INVALID_JSON', message: 'Request body is not valid JSON.' })
    }
    console.error('[commerce] unhandled error', err)
    return res.status(500).json({ ok: false, code: 'INTERNAL_ERROR', message: 'Something went wrong.' })
  })

  return { app, store, simulator }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const db = openDb()
  const { app, simulator } = createApp(db, { simSpeed: Number(process.env.SIM_SPEED ?? 12) })
  simulator.start()
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`[commerce] Twiggy Commerce API on http://127.0.0.1:${PORT}`)
  })
}
