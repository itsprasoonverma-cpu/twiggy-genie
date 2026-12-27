/*
  Built-in offline engine: rule-based planner that uses the same MCP tools as
  the LLM engine. Works without an API key; used for tests, offline demos and
  as a fallback. Supports multi-turn edits (quantity, swap, remove), "my usual",
  Hinglish phrases, preview -> confirm -> place with a confirmation id, and the
  second confirmation above ₹2000.
*/
import { parseMessage, isActionable, CONFIRM_RE, CANCEL_RE, NUMBER_WORDS } from './parse.js'
import { createToolRunner } from './mcp-client.js'

const MAX_AUTO_ORDER_TOTAL = 2000

function dietOk(dish, diet) {
  if (diet === 'veg') return dish.veg_type === 'veg'
  if (diet === 'jain') return dish.jain_friendly === true
  if (diet === 'eggetarian' || diet === 'egg') return dish.veg_type === 'veg' || dish.veg_type === 'egg'
  return true
}

function findRestaurant(pool, query) {
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
  const q = norm(query)
  const qTokens = q.split(' ').filter(Boolean)
  if (qTokens.length === 0) return null
  let best = null
  for (const r of pool) {
    const nTokens = norm(r.name).split(' ')
    let score = 0
    for (const t of qTokens) {
      if (nTokens.includes(t)) score += /^\d+$/.test(t) ? 2 : 1
    }
    if (norm(r.name) === q) score += 100
    if (score > 0 && (!best || score > best.score)) best = { restaurant: r, score }
  }
  if (!best) return null
  return { restaurant: best.restaurant, exact: norm(best.restaurant.name) === q }
}

function linesText(lines) {
  return lines.map((l) => `${l.qty} × ${l.name} (₹${l.unitPrice} each)`).join(', ')
}

const baseName = (name) => String(name).replace(/\s*\([^)]*\)\s*/g, ' ').trim().toLowerCase()

function parseQtyEdit(raw) {
  const num = (s) => (/^\d+$/.test(s) ? Number(s) : NUMBER_WORDS[String(s).toLowerCase()] ?? null)
  const NUM = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)'
  let m = raw.match(new RegExp(`^(?:make|change|set|update)\\s+(?:it|that|the\\s+order|my\\s+order|qty|quantity)\\s+(?:to\\s+)?${NUM}\\b`, 'i'))
  if (m) return { qty: num(m[1]), dishQuery: null }
  m = raw.match(new RegExp(`^(?:change|set|update)\\s+(?:the\\s+)?(?:qty|quantity)(?:\\s+of\\s+(?:the\\s+)?(.+?))?\\s+to\\s+${NUM}\\b`, 'i'))
  if (m) return { qty: num(m[2]), dishQuery: m[1] ?? null }
  m = raw.match(new RegExp(`^make\\s+(?:the\\s+)?(.+?)\\s+${NUM}\\b`, 'i'))
  if (m && !/^(?:it|that)$/i.test(m[1].trim())) return { qty: num(m[2]), dishQuery: m[1].trim() }
  return null
}

export async function runBuiltin({ mcp, profile, text, state, emit }) {
  const tool = createToolRunner(mcp, emit)
  const say = (delta) => emit({ type: 'text', delta })
  const raw = String(text ?? '').trim()
  const low = raw.toLowerCase()
  const city = profile.city
  const profileAllergens = profile.allergens ?? []

  const resetConfirm = () => {
    state.confirmationId = null
    state.confirmationTotal = null
    state.overLimitConfirmed = false
  }
  /* Confirmation state lives in the per-session state across turns; it is
     refreshed by previewAndConfirm() and cleared after a placed order,
     a cancel, or when the cart is emptied. */

  const cartFailure = (r) => `I could not read your cart${r?.message ? `: ${r.message}` : '.'}`

  /* ----- Cancel ----- */
  if (CANCEL_RE.test(low)) {
    const cartRes = await tool('view_cart', {})
    if (cartRes.ok && !cartRes.result.cart.empty) await tool('clear_cart', {})
    resetConfirm()
    say('Okay, I cleared the cart. Nothing was ordered. What would you like to eat?')
    return
  }

  /* ----- Confirmation: yes -> place order using the preview confirmation id ----- */
  if (CONFIRM_RE.test(low)) {
    const cartRes = await tool('view_cart', {})
    if (!cartRes.ok) {
      say(cartFailure(cartRes.result))
      return
    }
    const cart = cartRes.result.cart
    if (cart.empty) {
      resetConfirm()
      say('Your cart is empty. Tell me what you would like to order first.')
      return
    }
    if (!state.confirmationId || state.confirmationTotal !== cart.total) {
      const pv = await tool('preview_order', {})
      if (!pv.ok) {
        say(`I could not preview the order: ${pv.result.message}`)
        return
      }
      state.confirmationId = pv.result.confirmation_id
      state.confirmationTotal = pv.result.total
      state.overLimitConfirmed = false
    }
    if (cart.overAutoLimit && !state.overLimitConfirmed) {
      state.overLimitConfirmed = true
      say(`The order total is ₹${cart.total}, which is above ₹${MAX_AUTO_ORDER_TOTAL}. Please confirm again if you want me to place this order (say "yes, place it").`)
      return
    }
    let orderRes = await tool('place_order', { confirmation_id: state.confirmationId, reconfirm: !!state.overLimitConfirmed })
    if (!orderRes.ok && ['CONFIRMATION_EXPIRED', 'CONFIRMATION_USED', 'INVALID_CONFIRMATION_ID', 'CART_CHANGED'].includes(orderRes.result.code)) {
      /* Fresh preview + retry once, so an expired id never blocks a confirmed order. */
      const pv = await tool('preview_order', {})
      if (pv.ok) {
        state.confirmationId = pv.result.confirmation_id
        state.confirmationTotal = pv.result.total
        orderRes = await tool('place_order', { confirmation_id: state.confirmationId, reconfirm: !!state.overLimitConfirmed })
      }
    }
    if (!orderRes.ok) {
      const r = orderRes.result
      if (r.code === 'RECONFIRM_REQUIRED') {
        state.overLimitConfirmed = true
        say(`The order total is ₹${r.total}, which is above ₹${MAX_AUTO_ORDER_TOTAL}. Please confirm again if you want me to place this order (say "yes, place it").`)
      } else if (['CONFIRMATION_EXPIRED', 'CONFIRMATION_USED', 'INVALID_CONFIRMATION_ID', 'CART_CHANGED'].includes(r.code)) {
        resetConfirm()
        say(`The order preview expired or the cart changed. Please say "yes, place it" again to get a fresh preview and place the order.`)
      } else {
        say(`I could not place the order: ${r.message}`)
      }
      return
    }
    resetConfirm()
    const o = orderRes.result.order
    say(`Order ${o.id} is placed! ${linesText(o.lines)} from ${o.restaurantName}. Total ₹${o.total}. ETA about ${o.etaMinutes} minutes. Open the Orders tab to follow it live.`)
    return
  }

  const parsedForFlavor = parseMessage(raw)
  const flavorDiet = parsedForFlavor.diet ?? profile.diet ?? 'nonveg'
  const flavorAllergens = [...new Set([...profileAllergens, ...parsedForFlavor.allergens])]

  const confirmText = (note, preview) => {
    let msg = `${note} Order preview: ${linesText(preview.lines)} from ${preview.restaurant_name} (${preview.restaurant_id}). Total ₹${preview.total}. ETA about ${preview.eta_minutes} minutes.`
    if (flavorDiet === 'veg') msg += ' Everything is vegetarian.'
    if (flavorDiet === 'jain') msg += ' Everything is Jain-friendly.'
    if (flavorDiet === 'eggetarian') msg += ' Everything is vegetarian or egg only.'
    if (flavorAllergens.length) msg += ` I checked: no ${flavorAllergens.join(', ')}.`
    if (preview.above_limit) msg += ` This total is above ₹${MAX_AUTO_ORDER_TOTAL}, so I will ask you to confirm again before I place it.`
    if (preview.over_budget && !preview.above_limit) msg += ` Note: this is above your default budget of ₹${preview.budget}.`
    msg += ` Confirmation id ${preview.confirmation_id} (valid 10 minutes). Shall I place the order?`
    return msg
  }

  async function previewAndConfirm(note) {
    const pv = await tool('preview_order', {})
    if (!pv.ok) {
      say(`I could not preview the order: ${pv.result.message}`)
      return false
    }
    state.confirmationId = pv.result.confirmation_id
    state.confirmationTotal = pv.result.total
    state.overLimitConfirmed = false
    say(confirmText(note, pv.result))
    return true
  }

  async function search(opts = {}) {
    const safeOnly = opts.safeOnly !== false
    const args = { city, safe_only: safeOnly, limit: opts.limit ?? 8 }
    if (opts.query) args.query = opts.query
    if (opts.anyWord) args.any_word = true
    if (opts.cuisine) args.cuisine = opts.cuisine
    if (opts.maxPrice != null) args.max_price = opts.maxPrice
    if (opts.maxEta != null) args.max_eta_minutes = opts.maxEta
    if (opts.minSpice != null) args.min_spice = opts.minSpice
    if (opts.maxSpice != null) args.max_spice = opts.maxSpice
    if (opts.vegOnly) args.veg_only = true
    const res = await tool('search_dishes', args)
    if (!res.ok) return { ok: false, dishes: [], error: res.result }
    const all = res.result.dishes ?? []
    const dishSafe = (d) => d.safe !== false && dietOk(d, opts.diet ?? flavorDiet) && !(opts.allergens ?? flavorAllergens).some((a) => (d.allergens ?? []).includes(a))
    return { ok: true, dishes: safeOnly ? all.filter(dishSafe) : all }
  }

  /* ----- "Your usual" (preference memory from past orders) ----- */
  if (/\b(my usual|the usual|usual order|last order|same as last time|wahi|repeat)\b/i.test(low)) {
    const uRes = await tool('my_usual', {})
    if (!uRes.ok) {
      say(`I could not read your past orders: ${uRes.result.message}`)
      return
    }
    const usual = uRes.result.usual
    if (!usual || !usual.lines || usual.lines.length === 0) {
      say(`You have no past orders yet, so I do not know your usual. What would you like to order in ${city}?`)
      return
    }
    const cartRes = await tool('view_cart', {})
    if (cartRes.ok && !cartRes.result.cart.empty) await tool('clear_cart', {})
    for (const l of usual.lines) {
      const addRes = await tool('add_to_cart', { dish_id: l.dishId, qty: l.qty })
      if (!addRes.ok) {
        say(`I could not add ${l.name} from your usual: ${addRes.result.message}`)
        return
      }
    }
    await previewAndConfirm(`Here is your usual from ${usual.restaurantName} (${usual.lines.map((l) => `${l.qty} × ${l.name}`).join(', ')}).`)
    return
  }

  /* ----- Track my order ----- */
  if (/^(?:track|where is|status of)\b.*\border\b|^order status\b|^mera order\b/i.test(low)) {
    const listRes = await tool('list_my_orders', {})
    if (!listRes.ok) {
      say(`I could not read your orders: ${listRes.result.message}`)
      return
    }
    const orders = listRes.result.orders ?? []
    if (orders.length === 0) {
      say('You have no orders yet. Tell me what you would like to eat first.')
      return
    }
    const tRes = await tool('track_order', { order_id: orders[0].id })
    if (!tRes.ok) {
      say(`I could not track the order: ${tRes.result.message}`)
      return
    }
    const o = tRes.result.order
    const last = o.events[o.events.length - 1]
    say(`Order ${o.id} from ${o.restaurantName} is ${o.status}. ${last?.note ?? ''} Last update: ${new Date(o.updatedAt).toLocaleTimeString()}.`)
    return
  }

  /* ----- Multi-turn: quantity edit ("make it two", "change quantity of X to 3") ----- */
  const qtyEdit = parseQtyEdit(raw)
  if (qtyEdit) {
    const cartRes = await tool('view_cart', {})
    if (!cartRes.ok) {
      say(cartFailure(cartRes.result))
      return
    }
    const cart = cartRes.result.cart
    if (cart.empty) {
      resetConfirm()
      say(`Your cart is empty. What would you like to order in ${city}?`)
      return
    }
    let line = null
    if (qtyEdit.dishQuery) {
      const words = qtyEdit.dishQuery.toLowerCase().split(/\s+/).filter((w) => w.length > 2)
      line = cart.lines.find((l) => words.some((w) => l.name.toLowerCase().includes(w)))
    }
    if (!line && cart.lines.length === 1) line = cart.lines[0]
    if (!line) {
      say(`Which dish should I change? Your cart has: ${cart.lines.map((l) => `${l.name} (${l.qty})`).join(', ')}.`)
      return
    }
    if (!Number.isInteger(qtyEdit.qty) || qtyEdit.qty < 1 || qtyEdit.qty > 20) {
      say('Quantity must be a whole number from 1 to 20.')
      return
    }
    const upd = await tool('update_cart_item', { dish_id: line.dishId, qty: qtyEdit.qty })
    if (!upd.ok) {
      say(`I could not update the quantity: ${upd.result.message}`)
      return
    }
    await previewAndConfirm(`I updated ${line.name} to quantity ${qtyEdit.qty}.`)
    return
  }

  /* ----- Multi-turn: swap a dish ("swap the paneer for something less spicy") ----- */
  const swapMatch = raw.match(/^(?:swap|replace|change)\s+(?:the\s+)?(.+?)\s+(?:for|with)\s+(.+?)[.!?]*$/i)
  if (swapMatch) {
    const swapFrom = swapMatch[1].trim()
    const swapTo = swapMatch[2].trim()
    const cartRes = await tool('view_cart', {})
    if (!cartRes.ok) {
      say(cartFailure(cartRes.result))
      return
    }
    const cart = cartRes.result.cart
    if (cart.empty) {
      say(`Your cart is empty, so there is nothing to swap. What would you like to order in ${city}?`)
      return
    }
    const fromWords = swapFrom.toLowerCase().split(/\s+/).filter((w) => w.length > 2)
    let line = cart.lines.find((l) => fromWords.some((w) => l.name.toLowerCase().includes(w)))
    if (!line && cart.lines.length === 1) line = cart.lines[0]
    if (!line) {
      say(`Which dish should I swap? Your cart has: ${cart.lines.map((l) => l.name).join(', ')}.`)
      return
    }
    const menuRes = await tool('get_menu', { restaurant_id: line.restaurantId })
    if (!menuRes.ok) {
      say(`I could not open the menu: ${menuRes.result.message}`)
      return
    }
    const p2 = parseMessage(swapTo)
    const menuDishes = menuRes.result.dishes ?? []
    const dishSafe = (d) => d.safe !== false && dietOk(d, p2.diet ?? flavorDiet) && !(p2.allergens.length ? [...new Set([...flavorAllergens, ...p2.allergens])] : flavorAllergens).some((a) => (d.allergens ?? []).includes(a))
    const curDish = menuDishes.find((d) => d.id === line.dishId)
    const lessSpicy = /\b(less spicy|milder|mild|not spicy|kam teekha|kam mirch)\b/i.test(swapTo) || p2.maxSpice === 2
    const spicier = /\b(more spicy|spicier|extra spicy)\b/i.test(swapTo) || (p2.minSpice != null && !lessSpicy)
    const cheaper = /\b(cheaper|less expensive|sasta|low price)\b/i.test(swapTo)
    const kw = p2.keywords.filter((k) => menuDishes.some((d) => d.name.toLowerCase().includes(k)))

    let candidates = menuDishes.filter((d) => d.id !== curDish?.id && baseName(d.name) !== baseName(curDish?.name ?? '') && dishSafe(d))
    if (lessSpicy && curDish) candidates = candidates.filter((d) => d.spice_level < curDish.spice_level)
    if (spicier && curDish) candidates = candidates.filter((d) => d.spice_level > curDish.spice_level)
    if (p2.maxSpice != null) candidates = candidates.filter((d) => d.spice_level <= p2.maxSpice)
    if (cheaper && curDish) candidates = candidates.filter((d) => d.price < curDish.price)
    if (p2.maxPrice != null) candidates = candidates.filter((d) => d.price <= p2.maxPrice)
    if (kw.length) candidates = candidates.filter((d) => kw.every((k) => d.name.toLowerCase().includes(k)))
    candidates.sort((a, b) => b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id))

    if (!candidates.length) {
      say(`I could not find a suitable replacement for ${line.name} at ${line.restaurantName}. Your cart is unchanged.`)
      return
    }
    const pick = candidates[0]
    const rm = await tool('remove_cart_item', { dish_id: line.dishId })
    if (!rm.ok) {
      say(`I could not swap the dish: ${rm.result.message}`)
      return
    }
    const addRes = await tool('add_to_cart', { dish_id: pick.id, qty: line.qty })
    if (!addRes.ok) {
      say(`I could not add ${pick.name}: ${addRes.result.message}`)
      return
    }
    await previewAndConfirm(`I swapped ${line.name} for ${pick.name} (₹${pick.price}, spice level ${pick.spice_level}/5) from ${line.restaurantName}.`)
    return
  }

  /* ----- Multi-turn: remove a dish ----- */
  const removeMatch = raw.match(/^(?:remove|drop|delete|hatao|hata do|hata)\s+(?:the\s+)?(.+?)(?:\s+from\s+(?:my|the)\s+cart)?[.!?]*$/i)
  if (removeMatch) {
    const cartRes = await tool('view_cart', {})
    if (!cartRes.ok) {
      say(cartFailure(cartRes.result))
      return
    }
    const cart = cartRes.result.cart
    if (cart.empty) {
      say('Your cart is already empty.')
      return
    }
    const words = removeMatch[1].toLowerCase().split(/\s+/).filter((w) => w.length > 2)
    const line = cart.lines.find((l) => words.some((w) => l.name.toLowerCase().includes(w))) ?? (cart.lines.length === 1 ? cart.lines[0] : null)
    if (!line) {
      say(`Which dish should I remove? Your cart has: ${cart.lines.map((l) => l.name).join(', ')}.`)
      return
    }
    const rm = await tool('remove_cart_item', { dish_id: line.dishId })
    if (!rm.ok) {
      say(`I could not remove ${line.name}: ${rm.result.message}`)
      return
    }
    if (rm.result.cart.empty) {
      resetConfirm()
      say(`I removed ${line.name}. Your cart is now empty.`)
      return
    }
    await previewAndConfirm(`I removed ${line.name}.`)
    return
  }

  /* ----- Multi-turn: clear the cart ----- */
  if (/^(?:clear|empty|reset|khali)\s+(?:my\s+|the\s+)?cart\b/i.test(low)) {
    await tool('clear_cart', {})
    resetConfirm()
    say('Done. Your cart is empty.')
    return
  }

  /* ----- New request ----- */
  const parsed = parseMessage(raw)
  const diet = parsed.diet ?? profile.diet ?? 'nonveg'
  const allergens = [...new Set([...profileAllergens, ...parsed.allergens])]
  const qty = parsed.qty ?? 1
  const budget = profile.budget ?? null
  const maxUnitPrice = parsed.maxPrice != null ? parsed.maxPrice : budget

  const dishSafe = (d) => d.safe !== false && dietOk(d, diet) && !allergens.some((a) => (d.allergens ?? []).includes(a))

  async function alternatives(reason, { cuisine, keywords }) {
    let dishes = []
    if (cuisine) dishes = (await search({ cuisine, limit: 3, maxPrice: maxUnitPrice, maxEta: parsed.maxEta, diet, allergens })).dishes.slice(0, 3)
    if (!dishes.length && keywords.length) dishes = (await search({ query: keywords[0], limit: 3, maxPrice: maxUnitPrice, maxEta: parsed.maxEta, diet, allergens })).dishes.slice(0, 3)
    if (!dishes.length && keywords.length && cuisine) dishes = (await search({ cuisine, limit: 3, maxPrice: maxUnitPrice, maxEta: parsed.maxEta, diet, allergens })).dishes.slice(0, 3)
    if (!dishes.length) dishes = (await search({ limit: 3, maxPrice: maxUnitPrice, maxEta: parsed.maxEta, diet, allergens })).dishes.slice(0, 3)
    const safeText = allergens.length ? ` I made sure these have no ${allergens.join(', ')}.` : ''
    if (dishes.length) {
      const list = dishes.map((d) => `${d.name} (₹${d.price}) from ${d.restaurant_name}`).join('; ')
      say(`${reason}${safeText} I can offer these safe alternatives instead: ${list}. Would you like one of these?`)
    } else {
      say(`${reason} I have no other dish that fits your diet, allergen and budget needs right now.`)
    }
  }

  async function draftAndAsk(dish, note) {
    let addRes = await tool('add_to_cart', { dish_id: dish.id, qty })
    if (!addRes.ok && addRes.result.code === 'MIXED_RESTAURANTS') {
      await tool('clear_cart', {})
      addRes = await tool('add_to_cart', { dish_id: dish.id, qty })
    }
    if (!addRes.ok) {
      say(`I could not add ${dish.name}: ${addRes.result.message}`)
      return
    }
    await previewAndConfirm(note)
  }

  if (!isActionable(parsed)) {
    say(`What would you like to eat in ${city}? Name a dish or cuisine (for example biryani, dosa, Chinese or dessert), and any budget or time limit?`)
    return
  }

  /* ----- Named restaurant ----- */
  if (parsed.restaurantQuery) {
    const listRes = await tool('search_restaurants', { city })
    const pool = listRes.ok ? listRes.result.restaurants ?? [] : []
    const found = findRestaurant(pool, parsed.restaurantQuery)
    if (!found) {
      await alternatives(`I could not find a restaurant called "${parsed.restaurantQuery}" in ${city}.`, { cuisine: parsed.cuisine, keywords: parsed.keywords })
      return
    }
    const r = found.restaurant
    if (!r.is_open) {
      await alternatives(`${r.name} in ${r.city} is closed, so it cannot take orders.`, { cuisine: null, keywords: [] })
      return
    }
    const menuRes = await tool('get_menu', { restaurant_id: r.id })
    if (!menuRes.ok) {
      say(`I could not open the menu of ${r.name}: ${menuRes.result.message}`)
      return
    }
    let dishes = (menuRes.result.dishes ?? []).filter(dishSafe)
    if (parsed.keywords.length) {
      const kw = parsed.keywords
      const matched = dishes.filter((d) => kw.every((k) => d.name.toLowerCase().includes(k)))
      if (matched.length) dishes = matched
    }
    if (!dishes.length) {
      await alternatives(`${r.name} has no dish that fits your diet and allergen needs.`, { cuisine: null, keywords: [] })
      return
    }
    dishes.sort((a, b) => b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id))
    const pick = dishes[0]
    const note = found.exact
      ? `${r.name} recommends ${pick.name} (₹${pick.price}) for you.`
      : `I could not find "${parsed.restaurantQuery}" in ${city}. The closest match is ${r.name} (${r.id}). ${r.name} recommends ${pick.name} (₹${pick.price}) for you.`
    await draftAndAsk(pick, note)
    return
  }

  /* ----- Dish or cuisine ----- */
  const query = parsed.keywords.join(' ')
  const baseSearch = {
    query,
    cuisine: parsed.cuisine,
    maxPrice: maxUnitPrice,
    maxEta: parsed.maxEta,
    minSpice: parsed.minSpice,
    maxSpice: parsed.maxSpice,
    diet,
    allergens,
  }
  const safeRes = await search({ ...baseSearch, limit: 8 })
  if (safeRes.dishes.length) {
    const pick = safeRes.dishes[0]
    await draftAndAsk(pick, `Here is a good match for you: ${pick.name} (₹${pick.price}) from ${pick.restaurant_name}.`)
    return
  }

  const requestedLabel = query || parsed.cuisine || 'dish'
  const rawRes = await search({ query, cuisine: parsed.cuisine, safeOnly: false, limit: 10, diet, allergens })

  if (rawRes.dishes.length) {
    const matching = rawRes.dishes
    const allergyHits = matching.filter((d) => allergens.some((a) => (d.allergens ?? []).includes(a)))
    const dietHits = matching.filter((d) => !dietOk(d, diet))
    let reason
    if (allergyHits.length === matching.length && allergens.length) {
      const list = [...new Set(allergyHits.flatMap((d) => (d.allergens ?? []).filter((a) => allergens.includes(a))))]
      reason = `Every ${requestedLabel} dish in ${city} contains ${list.join(', ')}, which is on your allergy list, so I cannot order it.`
    } else if (dietHits.length === matching.length && diet === 'jain') {
      reason = `No ${requestedLabel} dish in ${city} is Jain-friendly, so I cannot order it.`
    } else if (dietHits.length === matching.length) {
      reason = `No ${requestedLabel} dish in ${city} fits your ${diet} diet, so I cannot order it.`
    } else {
      reason = `I found ${requestedLabel} dishes in ${city}, but none fits your budget or time limit.`
    }
    await alternatives(reason, { cuisine: parsed.cuisine, keywords: parsed.keywords })
    return
  }

  if (parsed.cuisine && parsed.keywords.length === 0) {
    await alternatives(`There is no open ${parsed.cuisine} restaurant in ${city} right now.`, { cuisine: null, keywords: [] })
    return
  }

  const kwAllergen = parsed.keywords.filter((k) => allergens.some((a) => k === a || k.startsWith(a) || a.startsWith(k)))
  if (kwAllergen.length) {
    await alternatives(`I could not find ${requestedLabel} in ${city}, and ${kwAllergen.join(', ')} is on your allergy list, so I will not offer it.`, { cuisine: parsed.cuisine, keywords: [] })
    return
  }

  /* Requested dish is not sold here: offer the closest safe dish. */
  const closest = await search({ ...baseSearch, anyWord: true, limit: 1 })
  if (closest.dishes.length) {
    const pick = closest.dishes[0]
    await draftAndAsk(pick, `I could not find "${requestedLabel}" on any open menu in ${city}. The closest available option is ${pick.name} (₹${pick.price}) from ${pick.restaurant_name}.`)
    return
  }

  await alternatives(`I could not find "${requestedLabel}" in ${city} that fits your needs.`, { cuisine: null, keywords: [] })
}
