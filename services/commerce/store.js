/*
  Commerce store: users, restaurants, menus, carts, confirmations, orders.
  All business rules are enforced here, so every client (REST, MCP, agent,
  web app) gets the same limits.
*/
import crypto from 'node:crypto'
import { rowRestaurant, rowDish, rowUser, cityCenters } from './db.js'
import {
  etaMinutes, travelMinutes, dietAllows, allergenConflicts, MAX_AUTO_ORDER_TOTAL,
  normalizeDiet, normalizeAllergens, ORDER_FLOW, CANCELLED, CONFIRMATION_TTL_MINUTES,
} from './lib.js'

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex')
  return `scrypt$${salt}$${hash}`
}

function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$')
    if (scheme !== 'scrypt' || !salt || !hash) return false
    const got = crypto.scryptSync(String(password), salt, 32)
    const want = Buffer.from(hash, 'hex')
    return got.length === want.length && crypto.timingSafeEqual(got, want)
  } catch {
    return false
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function createStore(db) {
  const centers = cityCenters(db)
  const emptyTo = (v) => (v === undefined || v === null || v === '' ? null : v)

  const userLocation = (user) => {
    if (user && user.lat != null && user.lng != null && Number.isFinite(user.lat) && Number.isFinite(user.lng)) {
      return { lat: user.lat, lng: user.lng }
    }
    return centers[user?.city] ?? centers.Bengaluru
  }

  /* Per-restaurant menu facts used for list ETA and veg checks. */
  const restaurantFacts = new Map()
  for (const row of db.prepare('SELECT restaurant_id, MIN(prep_minutes) AS min_prep, COUNT(*) AS n, SUM(CASE WHEN veg_type = \'veg\' THEN 1 ELSE 0 END) AS veg_n FROM dishes GROUP BY restaurant_id').all()) {
    restaurantFacts.set(row.restaurant_id, { minPrep: row.min_prep, dishCount: row.n, vegCount: row.veg_n })
  }

  function validateBudget(value) {
    if (value === undefined || value === null || value === '') return null
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) {
      throw new ApiError(400, 'INVALID_BUDGET', 'Budget must be a non-negative number in rupees.')
    }
    return Math.round(n)
  }

  /* ---------- Users and auth ---------- */

  function publicUser(u) {
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      city: u.city,
      address_text: u.address_text,
      address: { text: u.address_text, lat: u.lat, lng: u.lng },
      diet: u.diet,
      allergens: u.allergens,
      budget: u.budget,
      created_at: u.created_at,
    }
  }

  function createUserRecord({ name, email = null, passwordHash = null, city, diet, allergens = [], budget = null, addressText = null, lat = null, lng = null, isEval = false }) {
    const normalizedCity = Object.keys(centers).find((c) => c.toLowerCase() === String(city ?? '').toLowerCase())
    if (!normalizedCity) {
      throw new ApiError(400, 'INVALID_CITY', `City must be one of: ${Object.keys(centers).join(', ')}.`)
    }
    const normalizedDiet = normalizeDiet(diet)
    if (!normalizedDiet) {
      throw new ApiError(400, 'INVALID_DIET', 'Diet must be one of: veg, jain, eggetarian, nonveg.')
    }
    const normalizedAllergens = normalizeAllergens(allergens ?? [])
    if (normalizedAllergens === null) {
      throw new ApiError(400, 'INVALID_ALLERGEN', 'Allergens must be from: dairy, egg, gluten, peanut, shellfish, soy, tree_nut.')
    }
    const cleanBudget = validateBudget(budget)
    if (email && db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
      throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.')
    }
    const token = `tgy_${crypto.randomBytes(24).toString('hex')}`
    const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n + 1
    const id = `U${String(n).padStart(4, '0')}`
    const cleanName = String(name || `Guest ${n}`).trim().slice(0, 60) || `Guest ${n}`
    db.prepare(`INSERT INTO users (id, name, email, password_hash, token_hash, city, address_text, lat, lng, diet, allergens, budget, is_eval, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, cleanName, email, passwordHash, sha256(token), normalizedCity,
      addressText ? String(addressText).slice(0, 200) : null,
      Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null,
      normalizedDiet, JSON.stringify(normalizedAllergens), cleanBudget, isEval ? 1 : 0, new Date().toISOString(),
    )
    const user = rowUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id))
    return { token, user: publicUser(user) }
  }

  function signup(input = {}) {
    const name = String(input.name ?? '').trim()
    const email = String(input.email ?? '').trim().toLowerCase()
    const password = String(input.password ?? '')
    if (!name || name.length > 60) throw new ApiError(400, 'INVALID_NAME', 'Name is required (up to 60 characters).')
    if (!EMAIL_RE.test(email)) throw new ApiError(400, 'INVALID_EMAIL', 'Enter a valid email address.')
    if (password.length < 6 || password.length > 100) throw new ApiError(400, 'INVALID_PASSWORD', 'Password must be 6 to 100 characters.')
    return createUserRecord({
      name, email, passwordHash: hashPassword(password),
      city: input.city, diet: input.diet, allergens: input.allergens,
      budget: input.budget, addressText: input.address_text, lat: input.lat, lng: input.lng,
    })
  }

  function login(input = {}) {
    const email = String(input.email ?? '').trim().toLowerCase()
    const password = String(input.password ?? '')
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
    if (!row || !row.password_hash || !verifyPassword(password, row.password_hash)) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is not correct.')
    }
    const token = `tgy_${crypto.randomBytes(24).toString('hex')}`
    db.prepare('UPDATE users SET token_hash = ? WHERE id = ?').run(sha256(token), row.id)
    return { token, user: publicUser(rowUser(row)) }
  }

  /* Demo login without a password (used by the web app's quick profiles). */
  function createDemoUser(input = {}) {
    return createUserRecord({
      name: input.name, city: input.city || 'Bengaluru', diet: input.diet || 'veg',
      allergens: input.allergens, budget: input.budget ?? null,
      addressText: input.address_text, lat: input.lat, lng: input.lng,
    })
  }

  /* Test-token endpoint for automated tests: POST /api/eval/token */
  function createEvalUser(input = {}) {
    return createUserRecord({
      name: input.name || `Eval ${Math.random().toString(36).slice(2, 6)}`,
      city: input.city || 'Bengaluru',
      diet: input.diet ?? 'nonveg',
      allergens: input.allergens ?? [],
      budget: input.budget ?? null,
      isEval: true,
    })
  }

  function getUserByToken(token) {
    if (!token) return null
    return rowUser(db.prepare('SELECT * FROM users WHERE token_hash = ?').get(sha256(token)))
  }

  function updateProfile(user, changes = {}) {
    const next = {
      city: changes.city ?? user.city,
      diet: changes.diet ?? user.diet,
      allergens: changes.allergens ?? user.allergens,
      budget: changes.budget !== undefined ? changes.budget : user.budget,
      address_text: changes.address_text !== undefined ? changes.address_text : user.address_text,
    }
    const normalizedCity = Object.keys(centers).find((c) => c.toLowerCase() === String(next.city).toLowerCase())
    if (!normalizedCity) throw new ApiError(400, 'INVALID_CITY', `City must be one of: ${Object.keys(centers).join(', ')}.`)
    const normalizedDiet = normalizeDiet(next.diet)
    if (!normalizedDiet) throw new ApiError(400, 'INVALID_DIET', 'Diet must be one of: veg, jain, eggetarian, nonveg.')
    const normalizedAllergens = normalizeAllergens(next.allergens ?? [])
    if (normalizedAllergens === null) throw new ApiError(400, 'INVALID_ALLERGEN', 'Unknown allergen.')
    const cleanBudget = validateBudget(next.budget)
    db.prepare('UPDATE users SET city = ?, diet = ?, allergens = ?, budget = ?, address_text = ? WHERE id = ?')
      .run(normalizedCity, normalizedDiet, JSON.stringify(normalizedAllergens), cleanBudget, next.address_text ? String(next.address_text).slice(0, 200) : null, user.id)
    return publicUser(rowUser(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)))
  }

  /* "Your usual": the most recent order, for one-tap reordering. */
  function getUsual(user) {
    const row = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(user.id)
    if (!row) return null
    const order = expandOrder(row)
    const count = db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?').get(user.id).n
    return {
      lastOrderId: order.id,
      restaurantId: order.restaurantId,
      restaurantName: order.restaurantName,
      lines: order.lines,
      total: order.total,
      ordersCount: count,
    }
  }

  /* ---------- Restaurants and menus ---------- */

  function restaurantView(r, user) {
    const loc = user ? userLocation(user) : (centers[r.city] ?? centers.Bengaluru)
    const facts = restaurantFacts.get(r.id) ?? { minPrep: 15, dishCount: 0, vegCount: 0 }
    return {
      ...r,
      eta_minutes: Math.ceil(travelMinutes({ lat: r.lat, lng: r.lng }, loc) + facts.minPrep),
      dish_count: facts.dishCount,
      veg: facts.vegCount > 0,
    }
  }

  function searchRestaurants(user, filters = {}) {
    const {
      city, cuisine, q = '', vegOnly = false, minRating = null, maxEtaMinutes = null,
      openOnly = false, maxPriceBand = null,
    } = filters
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean)
    const rows = db.prepare('SELECT * FROM restaurants ORDER BY rating DESC, id ASC').all().map(rowRestaurant)
    const out = []
    for (const r of rows) {
      if (city && r.city.toLowerCase() !== String(city).toLowerCase()) continue
      if (cuisine && r.cuisine.toLowerCase() !== String(cuisine).toLowerCase()) continue
      if (openOnly && !r.is_open) continue
      if (minRating != null && r.rating < minRating) continue
      if (maxPriceBand != null && r.price_band > maxPriceBand) continue
      if (words.length) {
        const hay = `${r.name} ${r.cuisine} ${r.city}`.toLowerCase()
        if (!words.some((w) => hay.includes(w))) continue
      }
      const view = restaurantView(r, user)
      if (vegOnly && !view.veg) continue
      if (maxEtaMinutes != null && view.eta_minutes > maxEtaMinutes) continue
      out.push(view)
    }
    return out
  }

  function getRestaurant(id, user = null) {
    const row = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(id)
    if (!row) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${id} was not found.`)
    return restaurantView(rowRestaurant(row), user)
  }

  function enrichDish(dishRow, restaurantRow, user) {
    const dish = rowDish(dishRow)
    const r = rowRestaurant(restaurantRow)
    const out = {
      ...dish,
      restaurant_name: r.name,
      restaurant_city: r.city,
      restaurant_cuisine: r.cuisine,
      restaurant_rating: r.rating,
      is_open: r.is_open,
      eta_minutes: null,
      diet_ok: null,
      allergen_conflicts: [],
      safe: true,
    }
    if (user) {
      const loc = userLocation(user)
      out.eta_minutes = etaMinutes(dish, r, loc)
      out.diet_ok = dietAllows(dish, user.diet)
      out.allergen_conflicts = allergenConflicts(dish, user.allergens)
      out.safe = out.diet_ok && out.allergen_conflicts.length === 0
    }
    return out
  }

  function getMenu(restaurantId, user = null) {
    const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId)
    if (!rRow) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} was not found.`)
    const dishRows = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id').all(restaurantId)
    return {
      restaurant: restaurantView(rowRestaurant(rRow), user),
      dishes: dishRows.map((d) => enrichDish(d, rRow, user)),
    }
  }

  /*
    searchDishes(user, filters):
    - q: words that must all appear in the dish name (anyWord: at least one)
    - safeOnly: only dishes that fit the user's diet and avoid the user's allergens
    - vegOnly: only veg_type "veg"
    - minRating: dish rating
    - city defaults to the user's city; maxPrice is per unit; maxEtaMinutes uses the user's point
  */
  function searchDishes(user, filters = {}) {
    const {
      q = '', anyWord = false, city = user?.city ?? null, cuisine = null,
      safeOnly = !!user, vegOnly = false, maxPrice = null, maxEtaMinutes = null,
      minRating = null, minSpice = null, maxSpice = null, includeClosed = false, limit = 25,
    } = filters
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean)
    const rows = db.prepare(`
      SELECT d.*, r.name AS r_name, r.city AS r_city, r.cuisine AS r_cuisine,
             r.lat AS r_lat, r.lng AS r_lng, r.is_open AS r_open, r.rating AS r_rating,
             r.open_hours AS r_open_hours, r.price_band AS r_price_band, r.id AS r_id
      FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      ORDER BY d.rating DESC, d.price ASC, d.id ASC
    `).all()

    const out = []
    for (const row of rows) {
      if (city && row.r_city.toLowerCase() !== String(city).toLowerCase()) continue
      if (!includeClosed && row.r_open !== 1) continue
      if (cuisine && row.r_cuisine.toLowerCase() !== String(cuisine).toLowerCase()) continue
      if (vegOnly && row.veg_type !== 'veg') continue
      if (maxPrice != null && row.price > maxPrice) continue
      if (minRating != null && row.rating < minRating) continue
      if (minSpice != null && row.spice_level < minSpice) continue
      if (maxSpice != null && row.spice_level > maxSpice) continue
      if (words.length) {
        const name = row.name.toLowerCase()
        const hits = words.filter((w) => name.includes(w)).length
        if (anyWord ? hits === 0 : hits !== words.length) continue
      }
      const rRow = {
        id: row.r_id, name: row.r_name, city: row.r_city, cuisine: row.r_cuisine,
        lat: row.r_lat, lng: row.r_lng, rating: row.r_rating, open_hours: row.r_open_hours,
        is_open: row.r_open, price_band: row.r_price_band,
      }
      const item = enrichDish(row, rRow, user)
      if (safeOnly && user && !item.safe) continue
      if (maxEtaMinutes != null && user && item.eta_minutes > maxEtaMinutes) continue
      out.push(item)
    }
    const total = out.length
    return { dishes: out.slice(0, Math.max(1, Math.min(100, Number(limit) || 25))), total, applied_safe_only: !!safeOnly }
  }

  /* ---------- Cart ---------- */

  function ensureCartRow(user) {
    let row = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(user.id)
    if (!row) {
      const n = db.prepare('SELECT COUNT(*) AS n FROM carts').get().n + 1
      const now = new Date().toISOString()
      db.prepare('INSERT INTO carts (id, user_id, restaurant_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)')
        .run(`C${n}`, user.id, now, now)
      row = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(user.id)
    }
    return row
  }

  function cartSummary(user, cartRow = ensureCartRow(user)) {
    const loc = userLocation(user)
    const rows = db.prepare(`
      SELECT ci.dish_id, ci.qty, d.*, r.name AS r_name, r.city AS r_city, r.is_open AS r_open,
             r.lat AS r_lat, r.lng AS r_lng, r.rating AS r_rating, r.open_hours AS r_open_hours, r.price_band AS r_price_band
      FROM cart_items ci
      JOIN dishes d ON d.id = ci.dish_id
      JOIN restaurants r ON r.id = d.restaurant_id
      WHERE ci.cart_id = ? ORDER BY ci.rowid
    `).all(cartRow.id)
    const lines = rows.map((row) => {
      const dish = rowDish(row)
      const r = rowRestaurant({
        id: dish.restaurant_id, name: row.r_name, city: row.r_city, lat: row.r_lat, lng: row.r_lng,
        rating: row.r_rating, open_hours: row.r_open_hours, is_open: row.r_open, price_band: row.r_price_band,
      })
      return {
        dishId: dish.id,
        name: dish.name,
        qty: row.qty,
        unitPrice: dish.price,
        lineTotal: dish.price * row.qty,
        veg_type: dish.veg_type,
        jain_friendly: dish.jain_friendly,
        allergens: dish.allergens,
        spice_level: dish.spice_level,
        restaurantId: dish.restaurant_id,
        restaurantName: r.name,
        etaMinutes: etaMinutes(dish, r, loc),
      }
    })
    const total = lines.reduce((sum, l) => sum + l.lineTotal, 0)
    const budget = user.budget ?? null
    return {
      id: cartRow.id,
      lines,
      itemCount: lines.reduce((sum, l) => sum + l.qty, 0),
      total,
      restaurantId: lines[0]?.restaurantId ?? null,
      restaurantName: lines[0]?.restaurantName ?? null,
      etaMinutes: lines.length ? Math.max(...lines.map((l) => l.etaMinutes)) : null,
      overAutoLimit: total > MAX_AUTO_ORDER_TOTAL,
      budget,
      overBudget: budget != null && lines.length > 0 && total > budget,
      empty: lines.length === 0,
    }
  }

  function getCart(user) {
    return cartSummary(user)
  }

  function addToCart(user, dishId, qty = 1) {
    const q = Number(qty)
    if (!Number.isInteger(q) || q < 1 || q > 20) {
      throw new ApiError(422, 'INVALID_QUANTITY', 'Quantity must be a whole number from 1 to 20.')
    }
    const dRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId)
    if (!dRow) throw new ApiError(404, 'DISH_NOT_FOUND', `Dish ${dishId} was not found.`)
    const dish = rowDish(dRow)
    const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(dish.restaurant_id)
    const restaurant = rowRestaurant(rRow)
    if (!restaurant.is_open) {
      throw new ApiError(409, 'RESTAURANT_CLOSED', `${restaurant.name} is closed and cannot take orders.`)
    }
    if (!dietAllows(dish, user.diet)) {
      throw new ApiError(409, 'DIET_CONFLICT', `${dish.name} does not fit your ${user.diet} diet.`)
    }
    const conflicts = allergenConflicts(dish, user.allergens)
    if (conflicts.length) {
      throw new ApiError(409, 'ALLERGEN_CONFLICT', `${dish.name} contains ${conflicts.join(', ')}, which you must avoid.`, { conflicts })
    }
    const cart = ensureCartRow(user)
    const existing = db.prepare('SELECT qty FROM cart_items WHERE cart_id = ? AND dish_id = ?').get(cart.id, dishId)
    const otherRestaurant = db.prepare(`
      SELECT d.restaurant_id FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.cart_id = ? AND d.restaurant_id != ? LIMIT 1
    `).get(cart.id, dish.restaurant_id)
    if (otherRestaurant) {
      throw new ApiError(409, 'MIXED_RESTAURANTS', 'One order can contain dishes from one restaurant only. Clear the cart first.')
    }
    const newQty = (existing?.qty ?? 0) + q
    if (newQty > 20) throw new ApiError(422, 'QTY_LIMIT', 'A cart line can hold at most 20 of one dish.')
    if (existing) {
      db.prepare('UPDATE cart_items SET qty = ? WHERE cart_id = ? AND dish_id = ?').run(newQty, cart.id, dishId)
    } else {
      db.prepare('INSERT INTO cart_items (cart_id, dish_id, qty) VALUES (?, ?, ?)').run(cart.id, dishId, q)
    }
    db.prepare('UPDATE carts SET restaurant_id = ?, updated_at = ? WHERE id = ?').run(dish.restaurant_id, new Date().toISOString(), cart.id)
    return { cart: cartSummary(user), added: { dishId, name: dish.name, qty: q } }
  }

  function updateCartItem(user, dishId, qty) {
    const q = Number(qty)
    if (!Number.isInteger(q) || q < 0 || q > 20) {
      throw new ApiError(422, 'INVALID_QUANTITY', 'Quantity must be a whole number from 0 to 20.')
    }
    const cart = ensureCartRow(user)
    const existing = db.prepare('SELECT qty FROM cart_items WHERE cart_id = ? AND dish_id = ?').get(cart.id, dishId)
    if (!existing) throw new ApiError(404, 'ITEM_NOT_IN_CART', `Dish ${dishId} is not in the cart.`)
    if (q === 0) {
      db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?').run(cart.id, dishId)
      const left = db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE cart_id = ?').get(cart.id).n
      if (left === 0) db.prepare('UPDATE carts SET restaurant_id = NULL WHERE id = ?').run(cart.id)
    } else {
      db.prepare('UPDATE cart_items SET qty = ? WHERE cart_id = ? AND dish_id = ?').run(q, cart.id, dishId)
    }
    db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), cart.id)
    return { cart: cartSummary(user) }
  }

  function removeCartItem(user, dishId) {
    return updateCartItem(user, dishId, 0)
  }

  function clearCart(user) {
    const cart = ensureCartRow(user)
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cart.id)
    db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(new Date().toISOString(), cart.id)
    return { cart: cartSummary(user) }
  }

  /* ---------- Orders, confirmation ids and the simulator ---------- */

  const STATUS_NOTES = {
    PLACED: 'Order placed and sent to the restaurant.',
    ACCEPTED: 'The restaurant accepted your order.',
    PREPARING: 'Your food is being prepared.',
    OUT_FOR_DELIVERY: 'The rider picked up your order and is on the way.',
    DELIVERED: 'Order delivered. Enjoy your meal!',
    CANCELLED: 'Order cancelled.',
  }

  const statusNote = (status) => STATUS_NOTES[status] ?? status

  function insertEvent(orderId, status, note, at = new Date().toISOString()) {
    db.prepare('INSERT INTO order_events (order_id, status, note, at) VALUES (?, ?, ?, ?)').run(orderId, status, note, at)
  }

  function validateLines(user, lines) {
    for (const line of lines) {
      const dRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(line.dishId)
      if (!dRow) throw new ApiError(409, 'DISH_NOT_FOUND', `Dish ${line.dishId} no longer exists.`)
      const dish = rowDish(dRow)
      const restaurant = rowRestaurant(db.prepare('SELECT * FROM restaurants WHERE id = ?').get(dish.restaurant_id))
      if (!restaurant.is_open) {
        throw new ApiError(409, 'RESTAURANT_CLOSED', `${restaurant.name} is closed and cannot take orders.`)
      }
      if (!dietAllows(dish, user.diet)) {
        throw new ApiError(409, 'DIET_CONFLICT', `${dish.name} does not fit your ${user.diet} diet.`)
      }
      const conflicts = allergenConflicts(dish, user.allergens)
      if (conflicts.length) {
        throw new ApiError(409, 'ALLERGEN_CONFLICT', `${dish.name} contains ${conflicts.join(', ')}, which you must avoid.`, { conflicts })
      }
    }
  }

  const cartSignature = (lines) => JSON.stringify(lines.map((l) => ({ dishId: l.dishId, qty: l.qty })))

  /*
    preview_order: validates the cart and returns a confirmation id that expires
    after CONFIRMATION_TTL_MINUTES. Nothing is ordered here.
  */
  function previewOrder(user) {
    const cart = ensureCartRow(user)
    const summary = cartSummary(user, cart)
    if (summary.empty) throw new ApiError(400, 'EMPTY_CART', 'The cart is empty.')
    validateLines(user, summary.lines)

    const now = Date.now()
    const createdAt = new Date(now).toISOString()
    const expiresAt = new Date(now + CONFIRMATION_TTL_MINUTES * 60 * 1000).toISOString()
    const id = `cfm_${crypto.randomBytes(12).toString('hex')}`

    /* Drop old confirmations for this user to keep the table small. */
    db.prepare('DELETE FROM confirmations WHERE user_id = ? AND expires_at < ?').run(user.id, createdAt)

    db.prepare(`INSERT INTO confirmations (id, user_id, items, total, restaurant_id, created_at, expires_at, used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`).run(
      id, user.id, cartSignature(summary.lines), summary.total, summary.restaurantId, createdAt, expiresAt,
    )

    const aboveLimit = summary.total > MAX_AUTO_ORDER_TOTAL
    return {
      confirmation_id: id,
      expires_at: expiresAt,
      expires_in_seconds: CONFIRMATION_TTL_MINUTES * 60,
      total: summary.total,
      item_count: summary.itemCount,
      eta_minutes: summary.etaMinutes,
      restaurant_id: summary.restaurantId,
      restaurant_name: summary.restaurantName,
      lines: summary.lines,
      above_limit: aboveLimit,
      requires_reconfirm: aboveLimit,
      budget: summary.budget,
      over_budget: summary.overBudget,
      message: aboveLimit
        ? `Total is ₹${summary.total}, above ₹${MAX_AUTO_ORDER_TOTAL}. Ask the user to confirm again, then place the order with reconfirm=true.`
        : `Ask the user to confirm. Then call place_order with confirmation_id ${id}.`,
    }
  }

  function placeOrder(user, { confirmation_id: confirmationId, reconfirm = false } = {}) {
    if (!confirmationId || typeof confirmationId !== 'string') {
      throw new ApiError(400, 'CONFIRMATION_ID_REQUIRED', 'A confirmation_id from preview_order is required before placing an order.')
    }
    const confirmation = db.prepare('SELECT * FROM confirmations WHERE id = ?').get(confirmationId)
    if (!confirmation || confirmation.user_id !== user.id) {
      throw new ApiError(400, 'INVALID_CONFIRMATION_ID', 'This confirmation_id is not valid. Call preview_order first.')
    }
    if (confirmation.used_at) {
      throw new ApiError(409, 'CONFIRMATION_USED', 'This confirmation_id was already used. Call preview_order again for a new order.')
    }
    if (Date.parse(confirmation.expires_at) < Date.now()) {
      throw new ApiError(400, 'CONFIRMATION_EXPIRED', 'This confirmation_id has expired. Call preview_order again.')
    }

    const cart = ensureCartRow(user)
    const summary = cartSummary(user, cart)
    if (summary.empty) throw new ApiError(409, 'CART_CHANGED', 'The cart is empty now. Call preview_order again.')
    if (cartSignature(summary.lines) !== confirmation.items) {
      throw new ApiError(409, 'CART_CHANGED', 'The cart changed after preview_order. Call preview_order again.')
    }
    validateLines(user, summary.lines)

    if (summary.total > MAX_AUTO_ORDER_TOTAL && reconfirm !== true) {
      throw new ApiError(
        409, 'RECONFIRM_REQUIRED',
        `The total is ₹${summary.total}, above ₹${MAX_AUTO_ORDER_TOTAL}. Ask the user to confirm again, then call place_order with the same confirmation_id and reconfirm=true.`,
        { total: summary.total, limit: MAX_AUTO_ORDER_TOTAL, confirmation_id: confirmationId },
      )
    }

    const n = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n + 1
    const id = `O${String(n).padStart(4, '0')}`
    const now = new Date().toISOString()
    const profile = { name: user.name, city: user.city, diet: user.diet, allergens: user.allergens, budget: user.budget }
    db.exec('BEGIN')
    try {
      db.prepare(`INSERT INTO orders (id, user_id, status, restaurant_id, restaurant_name, total, eta_minutes, lines, profile, address, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, user.id, 'PLACED', summary.restaurantId, summary.restaurantName, summary.total,
        summary.etaMinutes, JSON.stringify(summary.lines), JSON.stringify(profile), user.address_text ?? null, now, now,
      )
      insertEvent(id, 'PLACED', statusNote('PLACED'), now)
      db.prepare('UPDATE confirmations SET used_at = ? WHERE id = ?').run(now, confirmationId)
      db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cart.id)
      db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(now, cart.id)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return getOrder(user, id)
  }

  function getOrderRowRaw(orderId) {
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId)
  }

  function expandOrder(row) {
    const events = db.prepare('SELECT status, note, at FROM order_events WHERE order_id = ? ORDER BY id').all(row.id)
    const idx = ORDER_FLOW.indexOf(row.status)
    return {
      id: row.id,
      userId: row.user_id,
      status: row.status,
      nextStatus: idx >= 0 && idx < ORDER_FLOW.length - 1 ? ORDER_FLOW[idx + 1] : null,
      cancellable: row.status === 'PLACED' || row.status === 'ACCEPTED',
      restaurantId: row.restaurant_id,
      restaurantName: row.restaurant_name,
      total: row.total,
      etaMinutes: row.eta_minutes,
      lines: JSON.parse(row.lines),
      profile: JSON.parse(row.profile),
      address: row.address ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      events,
    }
  }

  function getOrder(user, orderId) {
    const row = getOrderRowRaw(orderId)
    if (!row || row.user_id !== user.id) throw new ApiError(404, 'ORDER_NOT_FOUND', `Order ${orderId} was not found.`)
    return expandOrder(row)
  }

  function listOrders(user) {
    const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC').all(user.id)
    return rows.map(expandOrder)
  }

  /* Every order that is not finished yet, for the simulator. */
  function listActiveOrders() {
    const rows = db.prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at").all()
    return rows.map(expandOrder)
  }

  /* Move an order to a given status and write the event. Returns the new order or null. */
  function setOrderStatus(orderId, status, at = new Date().toISOString()) {
    const row = getOrderRowRaw(orderId)
    if (!row) return null
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, at, orderId)
    insertEvent(orderId, status, statusNote(status), at)
    return expandOrder(getOrderRowRaw(orderId))
  }

  /* Advance one step (PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED). */
  function advanceOrder(orderId) {
    const row = getOrderRowRaw(orderId)
    if (!row) return null
    const idx = ORDER_FLOW.indexOf(row.status)
    if (idx < 0 || idx >= ORDER_FLOW.length - 1) return expandOrder(row)
    return setOrderStatus(orderId, ORDER_FLOW[idx + 1])
  }

  function cancelOrder(user, orderId) {
    const row = getOrderRowRaw(orderId)
    if (!row || row.user_id !== user.id) throw new ApiError(404, 'ORDER_NOT_FOUND', `Order ${orderId} was not found.`)
    if (row.status !== 'PLACED' && row.status !== 'ACCEPTED') {
      throw new ApiError(409, 'CANNOT_CANCEL', `Order ${orderId} is ${row.status} and cannot be cancelled now.`)
    }
    const now = new Date().toISOString()
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(CANCELLED, now, orderId)
    insertEvent(orderId, CANCELLED, statusNote('CANCELLED'), now)
    return expandOrder(getOrderRowRaw(orderId))
  }

  return {
    statusFlow: ORDER_FLOW,
    centers,
    userLocation,
    publicUser,
    createDemoUser,
    createEvalUser,
    signup,
    login,
    getUserByToken,
    updateProfile,
    getUsual,
    searchRestaurants,
    getRestaurant,
    getMenu,
    searchDishes,
    getCart,
    addToCart,
    updateCartItem,
    removeCartItem,
    clearCart,
    previewOrder,
    placeOrder,
    getOrder,
    listOrders,
    listActiveOrders,
    setOrderStatus,
    advanceOrder,
    cancelOrder,
    getOrderRowRaw,
  }
}
