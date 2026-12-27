export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg'

export type User = {
  id: string
  name: string
  email: string | null
  city: string
  address_text: string | null
  diet: Diet
  allergens: string[]
  budget: number | null
  created_at?: string
}

export type Restaurant = {
  id: string
  name: string
  city: string
  cuisine: string
  rating: number
  open_hours: string
  is_open: boolean
  price_band: number
  eta_minutes: number
  dish_count: number
  veg: boolean
}

export type Dish = {
  id: string
  restaurant_id: string
  name: string
  veg_type: string
  jain_friendly: boolean
  spice_level: number | null
  allergens: string[]
  price: number
  prep_minutes: number
  rating: number
  restaurant_name: string
  restaurant_city: string
  restaurant_cuisine: string
  is_open: boolean
  eta_minutes: number | null
  diet_ok: boolean | null
  allergen_conflicts: string[]
  safe: boolean
}

export type CartLine = {
  dishId: string
  name: string
  qty: number
  unitPrice: number
  lineTotal: number
  veg_type: string
  jain_friendly: boolean
  allergens: string[]
  spice_level?: number
  restaurantId: string
  restaurantName: string
  etaMinutes: number
}

export type Cart = {
  id: string
  lines: CartLine[]
  itemCount: number
  total: number
  restaurantId: string | null
  restaurantName: string | null
  etaMinutes: number | null
  overAutoLimit: boolean
  budget: number | null
  overBudget: boolean
  empty: boolean
}

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED'

export type OrderEvent = { status: string; note: string; at: string }

export type Order = {
  id: string
  status: OrderStatus
  nextStatus: string | null
  cancellable: boolean
  restaurantId: string
  restaurantName: string
  total: number
  etaMinutes: number
  lines: CartLine[]
  address?: string | null
  createdAt: string
  updatedAt: string
  events: OrderEvent[]
}

export type Usual = {
  lastOrderId: string
  restaurantId: string
  restaurantName: string
  lines: CartLine[]
  total: number
  ordersCount: number
} | null

export type Preview = {
  confirmation_id: string
  expires_at: string
  expires_in_seconds: number
  total: number
  item_count: number
  eta_minutes: number
  restaurant_id: string
  restaurant_name: string
  lines: CartLine[]
  above_limit: boolean
  requires_reconfirm: boolean
  budget: number | null
  over_budget: boolean
  message: string
}

export type AgentConfig = {
  ok: boolean
  engine: 'llm' | 'builtin'
  llm_configured: boolean
  model: string | null
  mcp_url: string
}

export type ToolCallView = {
  id: string
  name: string
  args: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  result?: unknown
}

export type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  text: string
  tools: ToolCallView[]
  engine?: string | null
  error?: string
  live?: boolean
}

export type AgentEvent =
  | { type: 'meta'; engine: string; model?: string | null }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; result: unknown }
  | { type: 'cart'; cart: Cart }
  | { type: 'order'; order: Order }
  | { type: 'error'; message: string }
  | { type: 'done' }

export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune']
export const CUISINES = ['Biryani', 'Chinese', 'Desserts', 'South Indian', 'North Indian', 'Street Food', 'Seafood', 'Healthy']
export const DIETS: { value: Diet; label: string }[] = [
  { value: 'veg', label: 'Vegetarian' },
  { value: 'jain', label: 'Jain' },
  { value: 'eggetarian', label: 'Veg + egg' },
  { value: 'nonveg', label: 'Non-veg' },
]
export const ALLERGENS = ['peanut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish', 'tree_nut']

export const DEMO_PROFILES: { label: string; hint: string; name: string; city: string; diet: Diet; allergens: string[]; budget: number }[] = [
  { label: 'Aarav', hint: 'Veg · no peanut · Bengaluru', name: 'Aarav', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 400 },
  { label: 'Meera', hint: 'Jain · no gluten · Delhi', name: 'Meera', city: 'Delhi', diet: 'jain', allergens: ['gluten'], budget: 450 },
  { label: 'Rohan', hint: 'Non-veg · no shellfish · Chennai', name: 'Rohan', city: 'Chennai', diet: 'nonveg', allergens: ['shellfish'], budget: 500 },
  { label: 'Zoya', hint: 'Veg + egg · no soy · Mumbai', name: 'Zoya', city: 'Mumbai', diet: 'eggetarian', allergens: ['soy'], budget: 350 },
]

export const SUGGESTIONS = [
  'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian',
  'chicken biryani for two',
  'a vegetarian dinner without dairy under 350',
  'a dessert under 150',
  'chinese food, I am allergic to soy',
]

export function timeSuggestions(hour: number): { title: string; items: string[] } {
  if (hour < 11) {
    return { title: 'Good morning', items: ['a light breakfast under 200', 'masala dosa under 150', 'chai time snack, no dairy'] }
  }
  if (hour < 16) {
    return { title: 'Good afternoon', items: ['a light jain lunch', 'chicken biryani for two', 'something spicy under 300 that arrives in 30 minutes'] }
  }
  if (hour < 22) {
    return { title: 'Good evening', items: ['order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian', 'a vegetarian dinner without dairy under 350', 'paneer dinner under 400'] }
  }
  return { title: 'Late night cravings', items: ['something cheesy under 250', 'chinese food, I am allergic to soy', 'a dessert under 150'] }
}

const TOKEN_KEY = 'twiggy.v3.token'
const SESSION_KEY = 'twiggy.v3.session'

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}
export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
}
export function getSessionId(): string {
  let id = localStorage.getItem(SESSION_KEY)
  if (!id) {
    id = `web_${Math.random().toString(36).slice(2, 10)}`
    localStorage.setItem(SESSION_KEY, id)
  }
  return id
}

export class ApiFailure extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

async function request<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = getToken()
  const res = await fetch(path, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  let data: unknown = null
  try {
    data = await res.json()
  } catch {
    /* not JSON */
  }
  const obj = data as { ok?: boolean; code?: string; message?: string } | null
  if (!res.ok || obj?.ok === false) {
    throw new ApiFailure(obj?.code ?? `HTTP_${res.status}`, obj?.message ?? `Request failed (${res.status})`)
  }
  return data as T
}

/* ---------- Auth ---------- */

export type ProfileInput = {
  name?: string
  city?: string
  diet?: Diet
  allergens?: string[]
  budget?: number | null
  address_text?: string | null
  email?: string
  password?: string
}

export async function signup(input: ProfileInput): Promise<{ token: string; user: User }> {
  const data = await request<{ token: string; user: User }>('/api/auth/signup', { method: 'POST', body: input })
  return { token: data.token, user: data.user }
}

export async function login(email: string, password: string): Promise<{ token: string; user: User }> {
  const data = await request<{ token: string; user: User }>('/api/auth/login', { method: 'POST', body: { email, password } })
  return { token: data.token, user: data.user }
}

export async function demoLogin(profile: ProfileInput): Promise<{ token: string; user: User }> {
  const data = await request<{ token: string; user: User }>('/api/auth/demo', { method: 'POST', body: profile })
  return { token: data.token, user: data.user }
}

export async function fetchMe(): Promise<{ user: User; usual: Usual }> {
  const data = await request<{ user: User; usual: Usual }>('/api/me')
  return { user: data.user, usual: data.usual ?? null }
}

export async function patchMe(changes: ProfileInput): Promise<{ user: User }> {
  const data = await request<{ user: User }>('/api/me', { method: 'PATCH', body: changes })
  return { user: data.user }
}

export async function fetchUsual(): Promise<Usual> {
  const data = await request<{ usual: Usual }>('/api/me/usuals')
  return data.usual ?? null
}

/* ---------- Restaurants & menus ---------- */

export type RestaurantFilters = {
  city?: string
  cuisine?: string
  q?: string
  veg_only?: boolean
  min_rating?: number
  max_eta_minutes?: number
  open_only?: boolean
}

export async function fetchRestaurants(filters: RestaurantFilters): Promise<Restaurant[]> {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(filters)) {
    if (v === undefined || v === null || v === '' || v === false) continue
    sp.set(k, v === true ? '1' : String(v))
  }
  const qs = sp.toString()
  const data = await request<{ restaurants: Restaurant[] }>(`/api/restaurants${qs ? `?${qs}` : ''}`)
  return data.restaurants
}

export async function fetchMenu(restaurantId: string): Promise<{ restaurant: Restaurant; dishes: Dish[] }> {
  const data = await request<{ restaurant: Restaurant; dishes: Dish[] }>(`/api/restaurants/${encodeURIComponent(restaurantId)}/menu`)
  return { restaurant: data.restaurant, dishes: data.dishes }
}

/* ---------- Cart ---------- */

export async function fetchCart(): Promise<Cart> {
  const data = await request<{ cart: Cart }>('/api/cart')
  return data.cart
}

export async function addToCart(dishId: string, qty = 1): Promise<Cart> {
  const data = await request<{ cart: Cart }>('/api/cart/items', { method: 'POST', body: { dishId, qty } })
  return data.cart
}

export async function updateCartItem(dishId: string, qty: number): Promise<Cart> {
  const data = await request<{ cart: Cart }>(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'PATCH', body: { qty } })
  return data.cart
}

export async function removeCartItem(dishId: string): Promise<Cart> {
  const data = await request<{ cart: Cart }>(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: 'DELETE' })
  return data.cart
}

export async function clearCart(): Promise<Cart> {
  const data = await request<{ cart: Cart }>('/api/cart', { method: 'DELETE' })
  return data.cart
}

/* ---------- Orders ---------- */

export async function previewOrder(): Promise<Preview> {
  const data = await request<{ preview: Preview }>('/api/orders/preview', { method: 'POST', body: {} })
  return data.preview
}

export async function placeOrder(confirmationId: string, reconfirm: boolean): Promise<Order> {
  const data = await request<{ order: Order }>('/api/orders', { method: 'POST', body: { confirmation_id: confirmationId, reconfirm } })
  return data.order
}

export async function fetchOrders(): Promise<Order[]> {
  const data = await request<{ orders: Order[] }>('/api/orders')
  return data.orders
}

export async function cancelOrder(orderId: string): Promise<Order> {
  const data = await request<{ order: Order }>(`/api/orders/${encodeURIComponent(orderId)}/cancel`, { method: 'POST', body: {} })
  return data.order
}

/* ---------- Config ---------- */

export async function fetchConfig(): Promise<AgentConfig> {
  return await request<AgentConfig>('/api/agent/config')
}

function readSse(block: string): string | null {
  const line = block.split('\n').find((l) => l.startsWith('data: '))
  return line ? line.slice(6) : null
}

/* POST /api/agent/chat and read the SSE stream of agent events. */
export async function streamChat(options: {
  message: string
  sessionId: string
  history: { role: string; content: string }[]
  signal: AbortSignal
  onEvent: (event: AgentEvent) => void
}): Promise<void> {
  const token = getToken()
  const res = await fetch('/api/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token ?? ''}` },
    body: JSON.stringify({ message: options.message, sessionId: options.sessionId, history: options.history }),
    signal: options.signal,
  })
  if (!res.ok || !res.body) {
    let msg = `Chat request failed (${res.status})`
    try {
      const j = await res.json()
      if (j?.message) msg = j.message
    } catch {
      /* ignore */
    }
    throw new Error(msg)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const payload = readSse(block)
      if (!payload) continue
      try {
        options.onEvent(JSON.parse(payload) as AgentEvent)
      } catch {
        /* ignore malformed event */
      }
    }
  }
}

/* GET /api/orders/:id/stream and call onOrder on every status change. */
export async function watchOrder(orderId: string, signal: AbortSignal, onOrder: (order: Order) => void): Promise<void> {
  const token = getToken()
  const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`, {
    headers: { authorization: `Bearer ${token ?? ''}` },
    signal,
  })
  if (!res.ok || !res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      const payload = block.split('\n').find((l) => l.startsWith('data: '))?.slice(6)
      if (!payload) continue
      try {
        onOrder(JSON.parse(payload) as Order)
      } catch {
        /* ignore */
      }
    }
  }
}
