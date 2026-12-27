import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as api from './api'
import type { AgentConfig, Cart, ChatMessage, Diet, Dish, Order, Preview, Restaurant, ToolCallView, Usual, User } from './api'
import { dishPhoto, restaurantPhoto, restaurantPhotoByCuisine } from './photos'

/* ---------- Small helpers ---------- */

const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
const STEP_LABEL: Record<string, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
}
const DIET_LABEL: Record<string, string> = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Veg + egg', nonveg: 'Non-veg' }
const ALLERGEN_LABEL: Record<string, string> = { peanut: 'peanut', dairy: 'dairy', gluten: 'gluten', soy: 'soy', egg: 'egg', shellfish: 'shellfish', tree_nut: 'tree nut' }
const TOOL_LABEL: Record<string, string> = {
  search_restaurants: 'Restaurant search',
  get_menu: 'Restaurant menu',
  search_dishes: 'Dish search',
  add_to_cart: 'Add to cart',
  view_cart: 'Cart check',
  update_cart_item: 'Update quantity',
  remove_cart_item: 'Remove dish',
  clear_cart: 'Clear cart',
  preview_order: 'Order preview & confirmation id',
  place_order: 'Place order',
  track_order: 'Track order',
  cancel_order: 'Cancel order',
  list_my_orders: 'My orders',
  get_my_profile: 'My profile',
  my_usual: 'Your usual',
}

type View = 'home' | 'browse' | 'orders' | 'genie' | 'profile'

const DIET_HINT: Record<Diet, string> = {
  veg: 'No meat, fish or egg',
  jain: 'Veg, no root vegetables',
  eggetarian: 'Veg plus egg dishes',
  nonveg: 'Everything on the menu',
}

const HERO_DISHES = [
  'Butter Chicken', 'Paneer Butter Masala', 'Gulab Jamun', 'Hyderabadi Chicken Biryani',
  'Masala Dosa', 'Chilli Paneer', 'Dal Makhani', 'Rasmalai',
]

const GENIE_PICKS = [
  { label: 'Something spicy', dish: 'Chilli Paneer', prompt: 'something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian' },
  { label: 'Comfort dinner', dish: 'Paneer Butter Masala', prompt: 'paneer dinner under 400' },
  { label: 'Something sweet', dish: 'Gulab Jamun', prompt: 'a dessert under 150' },
]

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}
function money(n: number): string {
  return `₹${Number(n).toLocaleString('en-IN')}`
}
function timeAgo(iso: string): string {
  const diff = Date.now() - Date.parse(iso)
  if (diff < 60000) return 'just now'
  const mins = Math.floor(diff / 60000)
  if (mins < 60) return `${mins} min ago`
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function prettyResult(result: unknown): string {
  if (result === undefined) return ''
  let text: string
  try {
    text = JSON.stringify(result, null, 2)
  } catch {
    text = String(result)
  }
  return text.length > 4000 ? `${text.slice(0, 4000)}\n… (shortened)` : text
}

function toolSummary(tool: ToolCallView): string {
  const entries = Object.entries(tool.args ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '')
  if (entries.length === 0) return 'no arguments'
  return entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ')
}

function resultSummary(tool: ToolCallView): string {
  const r = tool.result as Record<string, unknown> | undefined
  if (!r || typeof r !== 'object') return ''
  if (r.ok === false) return String(r.message ?? r.code ?? 'failed')
  if (typeof r.confirmation_id === 'string') {
    const limit = r.above_limit ? ' · above ₹2000' : ''
    return `confirmation ${r.confirmation_id.slice(0, 12)}… · ${money(Number(r.total ?? 0))}${limit}`
  }
  if (Array.isArray(r.restaurants)) return `${r.restaurants.length} restaurant${r.restaurants.length === 1 ? '' : 's'}`
  if (Array.isArray(r.dishes)) return `${r.dishes.length} dish${r.dishes.length === 1 ? '' : 'es'}`
  if (r.cart && typeof r.cart === 'object') {
    const cart = r.cart as Cart
    return cart.empty ? 'cart is empty' : `${cart.itemCount} item${cart.itemCount === 1 ? '' : 's'} · ${money(cart.total)}`
  }
  if (r.order && typeof r.order === 'object') {
    const order = r.order as Order
    return `${order.id} · ${STEP_LABEL[order.status] ?? order.status} · ${money(order.total)}`
  }
  if (Array.isArray(r.orders)) return `${r.orders.length} order${r.orders.length === 1 ? '' : 's'}`
  if ('usual' in r) return r.usual ? `last order ${(r.usual as { lastOrderId: string }).lastOrderId}` : 'no past orders'
  if (r.user) return `${(r.user as User).name} · ${(r.user as User).city}`
  return ''
}

/* Web Speech API (voice input / output) with a minimal local type. */
type SpeechResultLike = { isFinal: boolean; 0?: { transcript: string } }
type SpeechRecognitionLike = {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: (e: { results: ArrayLike<SpeechResultLike>; resultIndex?: number }) => void
  onend: () => void
  onerror: (e?: { error?: string }) => void
  start: () => void
  stop: () => void
}
function getSpeechRecognition(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}
/* Voice names that are usually soft female English voices. */
const FEMALE_VOICE_HINTS = [
  'female', 'woman', 'samantha', 'victoria', 'karen', 'moira', 'tessa', 'fiona', 'allison', 'ava',
  'susan', 'zoe', 'nicky', 'joelle', 'serena', 'veena', 'heera', 'neerja', 'aditi', 'priya', 'kajal',
  'zira', 'aria', 'jenny', 'sonia', 'libby', 'natasha', 'emma', 'amy', 'joanna', 'salli', 'kendra',
  'kimberly', 'ivy', 'ruth', 'danielle', 'michelle', 'clara', 'emily', 'olivia', 'maisie', 'abbi',
]

function pickVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const en = voices.filter((v) => /^en([-_]|$)/i.test(v.lang))
  const isFemale = (v: SpeechSynthesisVoice) => FEMALE_VOICE_HINTS.some((h) => v.name.toLowerCase().includes(h))
  const groups: SpeechSynthesisVoice[][] = [
    en.filter((v) => /^en[-_]IN/i.test(v.lang) && isFemale(v)),
    en.filter(isFemale),
    en.filter((v) => /^en[-_]IN/i.test(v.lang)),
    en.filter((v) => /^en[-_](GB|AU|IE)/i.test(v.lang)),
    en,
  ]
  for (const group of groups) {
    if (!group.length) continue
    /* Network voices (Google, etc.) sound smoother than small local ones. */
    return group.find((v) => !v.localService) ?? group[0]
  }
  return null
}

let speakGen = 0
function cancelSpeak() {
  speakGen++
  try { window.speechSynthesis?.cancel() } catch { /* ignore */ }
}

function speak(text: string, onEnd?: () => void): boolean {
  try {
    if (!('speechSynthesis' in window)) return false
    const clean = text.replace(/₹/g, ' rupees ').replace(/[✦★→·]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400)
    if (!clean) return false
    const synth = window.speechSynthesis
    const gen = ++speakGen
    synth.cancel()
    const start = () => {
      if (gen !== speakGen) return
      const u = new SpeechSynthesisUtterance(clean)
      const v = pickVoice(synth.getVoices())
      u.voice = v
      u.lang = v?.lang ?? 'en-IN'
      /* Soft, smooth, light female tone: a little slower and a little higher. */
      u.rate = 0.96
      u.pitch = 1.12
      u.volume = 1
      u.onend = () => { if (gen === speakGen) onEnd?.() }
      u.onerror = () => { if (gen === speakGen) onEnd?.() }
      try { if (synth.paused) synth.resume() } catch { /* ignore */ }
      synth.speak(u)
    }
    if (synth.getVoices().length) {
      /* Let cancel() settle first, so the first words are not lost. */
      window.setTimeout(start, 60)
    } else {
      /* Voices load late in some browsers: wait for them, with a short fallback. */
      let began = false
      const begin = () => {
        if (began) return
        began = true
        try { synth.removeEventListener('voiceschanged', begin) } catch { /* ignore */ }
        window.setTimeout(start, 60)
      }
      try { synth.addEventListener('voiceschanged', begin) } catch { /* ignore */ }
      window.setTimeout(begin, 700)
    }
    return true
  } catch {
    /* speech is optional */
    return false
  }
}

/* Twiggy logo mark: a twig sprig inside a slim ring, with a small spark. */
function LogoMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="logo-mark" width={size} height={size} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <circle cx="20" cy="20" r="18.5" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.2" />
      <path d="M19.5 31.5c0-6 .1-11.5 1.1-18" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M19.9 22.9c-4.6-.2-7.7-2.8-8.3-7.2 4.6.2 7.7 2.8 8.3 7.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M20.3 18.4c4.1-.2 6.9-2.5 7.5-6.4-4.1.2-6.9 2.5-7.5 6.4Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M27.4 24.6l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8.8-1.9Z" fill="currentColor" />
    </svg>
  )
}

/* ---------- App shell ---------- */

export default function App() {
  const [booting, setBooting] = useState(true)
  const [user, setUser] = useState<User | null>(null)
  const [usual, setUsual] = useState<Usual>(null)
  const [config, setConfig] = useState<AgentConfig | null>(null)
  const [view, setView] = useState<View>('home')
  const [cart, setCart] = useState<Cart | null>(null)
  const [orders, setOrders] = useState<Order[]>([])
  const [toast, setToast] = useState<string | null>(null)
  const [cartOpen, setCartOpen] = useState(false)
  const [cartBusy, setCartBusy] = useState(false)
  const [menuRestaurant, setMenuRestaurant] = useState<Restaurant | null>(null)
  const [browseCuisine, setBrowseCuisine] = useState<string | null>(null)
  const [pendingSwitch, setPendingSwitch] = useState<Dish | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [reconfirm, setReconfirm] = useState(false)
  const [placing, setPlacing] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [voiceOut, setVoiceOut] = useState(false)
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [unreadLive, setUnreadLive] = useState(0)

  const abortRef = useRef<AbortController | null>(null)
  const chatEndRef = useRef<HTMLDivElement | null>(null)
  const sessionIdRef = useRef<string>(api.getSessionId())
  const ordersRef = useRef<Order[]>([])
  const voiceOutRef = useRef(false)
  const streamingRef = useRef(false)
  const recognitionActiveRef = useRef(false)
  const autoListenRef = useRef(false)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)

  useEffect(() => { ordersRef.current = orders }, [orders])
  useEffect(() => { voiceOutRef.current = voiceOut }, [voiceOut])
  useEffect(() => () => {
    cancelSpeak()
    try { recognitionRef.current?.stop() } catch { /* ignore */ }
  }, [])
  useEffect(() => { if (view === 'genie') setUnreadLive(0) }, [view, messages.length])

  const refreshCart = useCallback(async () => {
    try {
      setCart(await api.fetchCart())
    } catch {
      /* not signed in or server down */
    }
  }, [])
  const refreshOrders = useCallback(async () => {
    try {
      setOrders(await api.fetchOrders())
    } catch {
      /* ignore */
    }
  }, [])
  const refreshUsual = useCallback(async () => {
    try {
      setUsual(await api.fetchUsual())
    } catch {
      /* ignore */
    }
  }, [])

  /* Boot: config + restore saved user. */
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const cfg = await api.fetchConfig()
        if (alive) setConfig(cfg)
      } catch {
        /* optional */
      }
      if (api.getToken()) {
        try {
          const me = await api.fetchMe()
          if (alive) {
            setUser(me.user)
            setUsual(me.usual)
            await refreshCart()
            await refreshOrders()
          }
        } catch {
          api.setToken(null)
        }
      }
      if (alive) setBooting(false)
    })()
    return () => { alive = false }
  }, [refreshCart, refreshOrders])

  /* Toast auto-hide. */
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3600)
    return () => clearTimeout(t)
  }, [toast])

  /* Live order tracking (G3): subscribe to every active order and push updates into chat. */
  const activeOrderIds = useMemo(
    () => orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').map((o) => o.id).join(','),
    [orders],
  )
  const pushLive = useCallback((text: string) => {
    setMessages((prev) => [...prev, { id: newId('live'), role: 'assistant', text, tools: [], engine: 'live', live: true }])
    setUnreadLive((n) => n + 1)
    if (voiceOutRef.current) speak(text)
  }, [])

  useEffect(() => {
    if (!user || !activeOrderIds) return
    const ctrls: AbortController[] = []
    for (const id of activeOrderIds.split(',')) {
      const ctrl = new AbortController()
      ctrls.push(ctrl)
      api.watchOrder(id, ctrl.signal, (updated) => {
        const prev = ordersRef.current.find((o) => o.id === updated.id)
        setOrders((list) => list.map((o) => (o.id === updated.id ? updated : o)))
        if (!prev || prev.status === updated.status) return
        const note = updated.events[updated.events.length - 1]?.note ?? ''
        const line = `Live update — order ${updated.id} from ${updated.restaurantName} is now ${STEP_LABEL[updated.status] ?? updated.status}. ${note}`
        setToast(line)
        pushLive(line)
        if (updated.status === 'DELIVERED') void refreshUsual()
      }).catch(() => {})
    }
    return () => ctrls.forEach((c) => c.abort())
  }, [user, activeOrderIds, pushLive, refreshUsual])

  /* Keep chat scrolled. */
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, streaming, view])

  function onAuthed(token: string, nextUser: User, fresh: boolean) {
    api.setToken(token)
    setUser(nextUser)
    setView('home')
    if (fresh) {
      setMessages([])
      setOrders([])
      setCart(null)
      setUsual(null)
    }
    void refreshCart()
    void refreshOrders()
    void refreshUsual()
  }

  function signOut() {
    api.setToken(null)
    autoListenRef.current = false
    cancelSpeak()
    if (recognitionRef.current) recognitionRef.current.stop()
    setSpeaking(false)
    setListening(false)
    setUser(null)
    setMessages([])
    setCart(null)
    setOrders([])
    setUsual(null)
    setView('home')
    setToast(null)
  }

  /* ---------- Cart actions ---------- */

  async function addDish(dish: Dish) {
    try {
      const next = await api.addToCart(dish.id, 1)
      setCart(next)
      setToast(`${dish.name} added · cart ${money(next.total)}`)
    } catch (err) {
      if (err instanceof api.ApiFailure && err.code === 'MIXED_RESTAURANTS') setPendingSwitch(dish)
      else setToast(err instanceof Error ? err.message : String(err))
    }
  }

  async function switchAndAdd(dish: Dish) {
    setPendingSwitch(null)
    try {
      await api.clearCart()
      const next = await api.addToCart(dish.id, 1)
      setCart(next)
      setToast(`New cart started · ${dish.name} added`)
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err))
      void refreshCart()
    }
  }

  async function cartChange(action: () => Promise<Cart>) {
    if (cartBusy) return
    setCartBusy(true)
    try {
      setCart(await action())
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err))
      void refreshCart()
    } finally {
      setCartBusy(false)
    }
  }

  async function clearCartNow() {
    await cartChange(() => api.clearCart())
    setToast('Cart cleared')
  }

  /* G2: one-tap reorder of the last order. */
  async function orderUsual() {
    if (!usual) return
    try {
      if (cart && !cart.empty) await api.clearCart()
      let next: Cart | null = null
      for (const l of usual.lines) next = await api.addToCart(l.dishId, l.qty)
      if (next) setCart(next)
      setReconfirm(false)
      setPreview(await api.previewOrder())
      setCartOpen(false)
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err))
      void refreshCart()
    }
  }

  /* ---------- Checkout: preview_order -> confirmation id -> place_order ---------- */

  async function startCheckout() {
    try {
      setReconfirm(false)
      const p = await api.previewOrder()
      setPreview(p)
      setCartOpen(false)
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err))
      void refreshCart()
    }
  }

  async function doPlace() {
    if (!preview || placing) return
    if (preview.above_limit && !reconfirm) {
      setReconfirm(true)
      return
    }
    setPlacing(true)
    try {
      const order = await api.placeOrder(preview.confirmation_id, preview.above_limit)
      setOrders((list) => [order, ...list.filter((o) => o.id !== order.id)])
      setPreview(null)
      setReconfirm(false)
      setCart(null)
      await refreshCart()
      void refreshUsual()
      setView('orders')
      setToast(`Order ${order.id} placed · ETA ${order.etaMinutes} min`)
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err))
      setPreview(null)
      setReconfirm(false)
      void refreshCart()
    } finally {
      setPlacing(false)
    }
  }

  /* ---------- Genie chat ---------- */

  function updateAssistant(id: string, fn: (m: ChatMessage) => ChatMessage) {
    setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)))
  }

  async function sendMessage(raw: string) {
    const text = raw.trim()
    if (!text || streamingRef.current || !user) return
    setInput('')
    const userMsg: ChatMessage = { id: newId('u'), role: 'user', text, tools: [] }
    const assistantId = newId('a')
    const history = messages.filter((m) => !m.live).slice(-8).map((m) => ({ role: m.role, content: m.text }))
    setMessages((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', text: '', tools: [], engine: null }])
    setStreaming(true)
    streamingRef.current = true
    const ctrl = new AbortController()
    abortRef.current = ctrl
    let assistantText = ''
    try {
      await api.streamChat({
        message: text,
        sessionId: sessionIdRef.current,
        history,
        signal: ctrl.signal,
        onEvent: (ev) => {
          if (ev.type === 'meta') {
            updateAssistant(assistantId, (m) => ({ ...m, engine: ev.engine }))
          } else if (ev.type === 'text') {
            assistantText += ev.delta
            updateAssistant(assistantId, (m) => ({ ...m, text: m.text + ev.delta }))
          } else if (ev.type === 'tool_start') {
            updateAssistant(assistantId, (m) => ({
              ...m,
              tools: [...m.tools, { id: ev.id, name: ev.name, args: ev.args ?? {}, status: 'running' }],
            }))
          } else if (ev.type === 'tool_end') {
            updateAssistant(assistantId, (m) => ({
              ...m,
              tools: m.tools.map((t) => (t.id === ev.id ? { ...t, status: ev.ok ? 'done' : 'error', result: ev.result } : t)),
            }))
          } else if (ev.type === 'cart') {
            setCart(ev.cart)
          } else if (ev.type === 'order') {
            setOrders((list) => [ev.order, ...list.filter((o) => o.id !== ev.order.id)])
            void refreshCart()
          } else if (ev.type === 'error') {
            updateAssistant(assistantId, (m) => ({ ...m, error: ev.message }))
            setToast(ev.message)
          }
        },
      })
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : String(err)
        updateAssistant(assistantId, (m) => ({ ...m, error: msg }))
        setToast(msg)
      }
    } finally {
      setStreaming(false)
      streamingRef.current = false
      abortRef.current = null
      void refreshCart()
      void refreshUsual()
      const reply = assistantText.trim()
      if (reply && voiceOutRef.current) {
        const spoken = speak(reply, () => {
          setSpeaking(false)
          if (voiceOutRef.current && autoListenRef.current) {
            autoListenRef.current = false
            startListening()
          }
        })
        if (spoken) setSpeaking(true)
      }
    }
  }

  function stopStreaming() {
    abortRef.current?.abort()
  }

  function askGenie(text: string) {
    setView('genie')
    void sendMessage(text)
  }

  /* Voice: listen first, send the words, answer aloud, then listen again in voice mode. */
  function cancelSpeech() {
    cancelSpeak()
    setSpeaking(false)
  }

  function stopListeningNow() {
    autoListenRef.current = false
    try { recognitionRef.current?.stop() } catch { /* ignore */ }
  }

  function startListening() {
    const SR = getSpeechRecognition()
    if (!SR) {
      setToast('Voice input is not supported in this browser. Try Chrome or Edge.')
      return
    }
    if (recognitionActiveRef.current) return
    if (streamingRef.current) {
      setToast('Genie is still replying. Wait for the answer, then talk again.')
      return
    }
    cancelSpeech()
    const rec = new SR()
    rec.lang = 'en-IN'
    rec.interimResults = true
    rec.continuous = false
    let finalText = ''
    let handled = false
    recognitionRef.current = rec
    recognitionActiveRef.current = true
    rec.onresult = (e) => {
      let interim = ''
      for (let i = e.resultIndex ?? 0; i < e.results.length; i++) {
        const r = e.results[i]
        const part = r[0]?.transcript ?? ''
        if (r.isFinal) finalText += part
        else interim += part
      }
      setInput((finalText + interim).trimStart())
      if (finalText.trim()) {
        try { rec.stop() } catch { /* ignore */ }
      }
    }
    rec.onend = () => {
      recognitionActiveRef.current = false
      setListening(false)
      if (handled) return
      handled = true
      const text = finalText.trim()
      if (text) {
        autoListenRef.current = true
        void sendMessage(text)
      }
    }
    rec.onerror = (e) => {
      recognitionActiveRef.current = false
      setListening(false)
      if (e?.error === 'not-allowed' || e?.error === 'service-not-allowed') {
        setToast('Microphone access is blocked. Allow the mic in your browser and try again.')
      }
    }
    setListening(true)
    try {
      rec.start()
    } catch {
      recognitionActiveRef.current = false
      setListening(false)
    }
  }

  function toggleVoice() {
    if (recognitionActiveRef.current) {
      stopListeningNow()
      return
    }
    startListening()
  }

  function stopVoice() {
    autoListenRef.current = false
    stopListeningNow()
    cancelSpeech()
  }

  function toggleVoiceMode() {
    const next = !voiceOutRef.current
    voiceOutRef.current = next
    setVoiceOut(next)
    if (!next) {
      autoListenRef.current = false
      stopListeningNow()
      cancelSpeech()
    }
  }

  const lastMessage = messages.filter((m) => !m.live).slice(-1)[0]
  const awaitingConfirm =
    !streaming && !!lastMessage && lastMessage.role === 'assistant' && /Shall I place the order\?|confirm again/i.test(lastMessage.text)
  const awaitingSecond = awaitingConfirm && /confirm again/i.test(lastMessage?.text ?? '')
  const activeOrder = orders.find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') ?? null
  const cartCount = cart?.itemCount ?? 0

  if (booting) {
    return (
      <div className="boot">
        <div className="boot-mark"><LogoMark size={34} /> Twiggy Genie</div>
        <p>Warming up the kitchen…</p>
      </div>
    )
  }

  if (!user) {
    return <Landing onAuthed={onAuthed} config={config} />
  }

  return (
    <div className="shell">
      <header className="nav">
        <button className="brand" onClick={() => setView('home')} aria-label="Twiggy Genie home">
          <LogoMark size={30} />
          <span className="brand-text"><strong>Twiggy</strong> <em>Genie</em></span>
        </button>
        <nav className="tabs" aria-label="Main">
          {([
            ['home', 'Home'],
            ['browse', 'Restaurants'],
            ['genie', 'Genie'],
            ['orders', 'Orders'],
            ['profile', 'Profile'],
          ] as [View, string][]).map(([v, label]) => (
            <button key={v} className={`tab ${view === v ? 'active' : ''}`} onClick={() => setView(v)}>
              {label}
              {v === 'genie' && unreadLive > 0 && view !== 'genie' && <span className="ping">{unreadLive}</span>}
              {v === 'orders' && orders.some((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') && <span className="dot-live" />}
            </button>
          ))}
        </nav>
        <div className="nav-right">
          <button className="cart-btn" onClick={() => setCartOpen(true)} aria-label="Open cart">
            <span className="cart-glyph" aria-hidden="true">🛒</span>
            <span className="cart-btn-label">Cart</span>
            {cartCount > 0 && <span className="cart-count">{cartCount}</span>}
          </button>
          <button className="avatar-btn" onClick={() => setView('profile')} title={`${user.name} · ${user.city}`}>
            <span className="avatar">{user.name.slice(0, 1).toUpperCase()}</span>
            <span className="avatar-name">{user.name.split(' ')[0]}</span>
          </button>
        </div>
      </header>

      {toast && (
        <div className="toast" role="status">
          <span>{toast}</span>
          <button onClick={() => setToast(null)} aria-label="Dismiss">×</button>
        </div>
      )}

      <main className="main">
        {view === 'home' && (
          <HomeView
            user={user}
            usual={usual}
            activeOrder={activeOrder}
            cart={cart}
            config={config}
            onAskGenie={askGenie}
            onOrderUsual={() => void orderUsual()}
            onBrowse={(cuisine) => { setBrowseCuisine(cuisine); setView('browse') }}
            onOpenOrder={() => setView('orders')}
            onOpenGenie={() => setView('genie')}
          />
        )}
        {view === 'browse' && (
          <BrowseView
            city={user.city}
            initialCuisine={browseCuisine}
            onOpen={(r) => setMenuRestaurant(r)}
            onAskGenie={askGenie}
          />
        )}
        {view === 'orders' && (
          <OrdersView
            orders={orders}
            onCancel={async (id) => {
              try {
                const updated = await api.cancelOrder(id)
                setOrders((list) => list.map((o) => (o.id === updated.id ? updated : o)))
                setToast(`Order ${updated.id} cancelled`)
              } catch (err) {
                setToast(err instanceof Error ? err.message : String(err))
              }
            }}
            onAskGenie={askGenie}
            onBrowse={() => setView('browse')}
          />
        )}
        {view === 'genie' && (
          <GenieView
            user={user}
            config={config}
            messages={messages}
            streaming={streaming}
            input={input}
            setInput={setInput}
            onSend={(text) => { autoListenRef.current = false; void sendMessage(text) }}
            onStop={stopStreaming}
            awaitingConfirm={awaitingConfirm}
            awaitingSecond={awaitingSecond}
            cart={cart}
            activeOrder={activeOrder}
            voiceOut={voiceOut}
            onToggleVoice={toggleVoiceMode}
            speaking={speaking}
            listening={listening}
            onMic={toggleVoice}
            onStopVoice={stopVoice}
            onOpenCart={() => setCartOpen(true)}
            chatEndRef={chatEndRef}
            token={api.getToken() ?? ''}
          />
        )}
        {view === 'profile' && (
          <ProfileView
            user={user}
            config={config}
            orders={orders}
            usual={usual}
            onSaved={(u) => { setUser(u); setToast('Profile saved') }}
            onSignOut={signOut}
            refreshCart={refreshCart}
          />
        )}
      </main>

      <footer className="foot">
        <span><strong>Twiggy Genie</strong> · {user.city} · {DIET_LABEL[user.diet] ?? user.diet}{user.allergens.length ? ` · no ${user.allergens.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')}` : ''}</span>
        <span className="foot-right">{config?.engine === 'llm' ? `LLM engine · ${config.model ?? 'model'}` : 'Built-in planner · same MCP tools'} · MCP Streamable HTTP</span>
      </footer>

      {menuRestaurant && (
        <MenuModal
          restaurant={menuRestaurant}
          cart={cart}
          onClose={() => setMenuRestaurant(null)}
          onAdd={(d) => void addDish(d)}
          onOpenCart={() => { setMenuRestaurant(null); setCartOpen(true) }}
          onGoCart={startCheckout}
        />
      )}

      {cartOpen && (
        <CartDrawer
          cart={cart}
          busy={cartBusy}
          user={user}
          onClose={() => setCartOpen(false)}
          onQty={(id, qty) => void cartChange(() => api.updateCartItem(id, qty))}
          onRemove={(id) => void cartChange(() => api.removeCartItem(id))}
          onClear={() => void clearCartNow()}
          onCheckout={() => void startCheckout()}
          onBrowse={() => { setCartOpen(false); setView('browse') }}
        />
      )}

      {preview && (
        <CheckoutModal
          preview={preview}
          reconfirm={reconfirm}
          placing={placing}
          onClose={() => { setPreview(null); setReconfirm(false) }}
          onPlace={() => void doPlace()}
        />
      )}

      {pendingSwitch && (
        <div className="overlay" onClick={() => setPendingSwitch(null)}>
          <div className="modal small" onClick={(e) => e.stopPropagation()}>
            <h3>Start a new cart?</h3>
            <p className="muted">
              Your cart has dishes from <strong>{cart?.restaurantName}</strong>. One order can hold dishes from one restaurant only.
              Clear it and add <strong>{pendingSwitch.name}</strong> from <strong>{pendingSwitch.restaurant_name}</strong> instead?
            </p>
            <div className="modal-actions">
              <button className="btn ghost" onClick={() => setPendingSwitch(null)}>Keep my cart</button>
              <button className="btn primary" onClick={() => void switchAndAdd(pendingSwitch)}>Clear cart &amp; add dish</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ---------- Landing / auth ---------- */

function Landing({ onAuthed, config }: { onAuthed: (token: string, user: User, fresh: boolean) => void; config: AgentConfig | null }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [city, setCity] = useState('Bengaluru')
  const [diet, setDiet] = useState<Diet>('veg')
  const [allergens, setAllergens] = useState<string[]>([])
  const [budget, setBudget] = useState('400')
  const [address, setAddress] = useState('')

  function toggleAllergen(a: string) {
    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]))
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      if (mode === 'signup') {
        const res = await api.signup({
          name: name.trim(), email: email.trim(), password, city, diet, allergens,
          budget: budget ? Number(budget) : null, address_text: address.trim() || null,
        })
        onAuthed(res.token, res.user, true)
      } else {
        const res = await api.login(email.trim(), password)
        onAuthed(res.token, res.user, true)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function demo(profile: api.ProfileInput) {
    setError(null)
    setBusy(true)
    try {
      const res = await api.demoLogin(profile)
      onAuthed(res.token, res.user, true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="landing">
      <div className="landing-left" style={{ backgroundImage: 'linear-gradient(180deg, rgba(8,7,6,0.54) 0%, rgba(8,7,6,0.68) 40%, rgba(8,7,6,0.97) 100%), url(/hero.jpg)' }}>
        <div className="landing-brand">
          <LogoMark size={40} /> Twiggy <em>Genie</em>
        </div>
        <div className="landing-copy">
          <h1>Say it in one line.<br /><em>Eat</em> in thirty minutes.</h1>
          <p>
            120 kitchens across 6 cities. Tell Genie what you feel like — spicy, light, Jain, under ₹300, no peanuts —
            and it finds the dish, checks your allergies and places the order only after you say yes.
          </p>
          <div className="landing-badges">
            <span>Allergen shield</span>
            <span>Diet lock</span>
            <span>Double confirm above ₹2000</span>
            <span>{config?.engine === 'llm' ? 'LLM + MCP tools' : 'MCP tools · built-in planner'}</span>
          </div>
        </div>
        <div className="landing-stats">
          <div><strong>120</strong><span>restaurants</span></div>
          <div><strong>3,000</strong><span>dishes</span></div>
          <div><strong>8</strong><span>MCP tools</span></div>
          <div><strong>40</strong><span>eval intents</span></div>
        </div>
      </div>

      <div className="landing-right">
        <div className="auth-card">
          <div className="auth-tabs">
            <button className={mode === 'signup' ? 'active' : ''} onClick={() => { setMode('signup'); setError(null) }}>Create account</button>
            <button className={mode === 'login' ? 'active' : ''} onClick={() => { setMode('login'); setError(null) }}>Log in</button>
          </div>

          <form onSubmit={(e) => void submit(e)} className="auth-form">
            {mode === 'signup' && (
              <>
                <label className="field">
                  <span>Name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Aarav Sharma" required maxLength={60} />
                </label>
                <div className="row-2">
                  <label className="field">
                    <span>City</span>
                    <select value={city} onChange={(e) => setCity(e.target.value)}>
                      {api.CITIES.map((c) => <option key={c}>{c}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    <span>Default budget (₹)</span>
                    <input value={budget} onChange={(e) => setBudget(e.target.value.replace(/[^\d]/g, ''))} inputMode="numeric" placeholder="400" />
                  </label>
                </div>
                <div className="row-2">
                  <label className="field">
                    <span>Diet</span>
                    <select value={diet} onChange={(e) => setDiet(e.target.value as Diet)}>
                      {api.DIETS.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                    </select>
                  </label>
                  <label className="field">
                    <span>Delivery address</span>
                    <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Flat / street / area" maxLength={200} />
                  </label>
                </div>
                <div className="field">
                  <span>Allergens to avoid</span>
                  <div className="chips">
                    {api.ALLERGENS.map((a) => (
                      <button type="button" key={a} className={`chip ${allergens.includes(a) ? 'on warn' : ''}`} onClick={() => toggleAllergen(a)}>
                        {allergens.includes(a) ? 'No ' : ''}{ALLERGEN_LABEL[a]}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
            <label className="field">
              <span>Email</span>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" required autoComplete="email" />
            </label>
            <label className="field">
              <span>Password</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={mode === 'signup' ? 'At least 6 characters' : 'Your password'} required minLength={6} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
            </label>
            {error && <div className="form-error" role="alert">{error}</div>}
            <button className="btn primary full" type="submit" disabled={busy}>
              {busy ? 'Please wait…' : mode === 'signup' ? 'Create account & start ordering' : 'Log in'}
            </button>
          </form>

          <div className="divider"><span>or try Twiggy instantly</span></div>
          <div className="demo-grid">
            {api.DEMO_PROFILES.map((p) => (
              <button key={p.label} className="demo-card" disabled={busy} onClick={() => void demo({ name: p.name, city: p.city, diet: p.diet, allergens: p.allergens, budget: p.budget })}>
                <span className="demo-avatar" data-diet={p.diet}>{p.name.slice(0, 1)}</span>
                <span>
                  <strong>{p.label}</strong>
                  <small>{p.hint}</small>
                </span>
              </button>
            ))}
          </div>
          <p className="auth-note">Demo profiles skip email and password. Genie always follows the diet and allergen rules saved in the profile.</p>
        </div>
      </div>
    </div>
  )
}

/* ---------- Home ---------- */

function HomeView({
  user, usual, activeOrder, cart, config, onAskGenie, onOrderUsual, onBrowse, onOpenOrder, onOpenGenie,
}: {
  user: User
  usual: Usual
  activeOrder: Order | null
  cart: Cart | null
  config: AgentConfig | null
  onAskGenie: (text: string) => void
  onOrderUsual: () => void
  onBrowse: (cuisine: string | null) => void
  onOpenOrder: () => void
  onOpenGenie: () => void
}) {
  const hour = new Date().getHours()
  const ts = api.timeSuggestions(hour)
  const firstName = user.name.split(' ')[0]
  const [plateTick, setPlateTick] = useState(0)

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const t = setInterval(() => setPlateTick((n) => n + 1), 3400)
    return () => clearInterval(t)
  }, [])

  const n = HERO_DISHES.length
  const heroA = HERO_DISHES[plateTick % n]
  const heroB = HERO_DISHES[(plateTick + 2) % n]
  const heroC = HERO_DISHES[(plateTick + 5) % n]

  return (
    <div className="home">
      <section className="hero">
        <div className="hero-inner">
          <span className="eyebrow">{ts.title}, {firstName}</span>
          <h1>What are we <em>eating</em> today?</h1>
          <p>Tell Genie in plain words — in English or Hinglish. It shows the cart, checks every rule and waits for your yes.</p>
          <div className="hero-actions">
            <button className="btn primary big" onClick={onOpenGenie}>Talk to Genie</button>
            <button className="btn ghost-light big" onClick={() => onBrowse(null)}>Browse restaurants</button>
          </div>
          <div className="hero-chips">
            {ts.items.concat(api.SUGGESTIONS.slice(0, 2)).filter((s, i, a) => a.indexOf(s) === i).map((s) => (
              <button key={s} className="chip glass" onClick={() => onAskGenie(s)}>{s}</button>
            ))}
          </div>
        </div>
        <div className="hero-plates" aria-hidden="true">
          <span className="hero-ring" />
          <img key={`a-${heroA}`} className="hp hp1" src={dishPhoto(heroA)} alt="" />
          <img key={`b-${heroB}`} className="hp hp2" src={dishPhoto(heroB)} alt="" />
          <img key={`c-${heroC}`} className="hp hp3" src={dishPhoto(heroC)} alt="" />
        </div>
      </section>

      {activeOrder && (
        <section className="strip live-strip">
          <div className="strip-left">
            <span className="pulse" aria-hidden="true" />
            <div>
              <strong>Order {activeOrder.id} · {STEP_LABEL[activeOrder.status] ?? activeOrder.status}</strong>
              <small>{activeOrder.restaurantName} · {activeOrder.events[activeOrder.events.length - 1]?.note}</small>
            </div>
          </div>
          <button className="btn small primary" onClick={onOpenOrder}>Track live →</button>
        </section>
      )}

      {usual && (
        <section className="card usual-card">
          <div className="usual-left">
            <img className="usual-thumb" src={dishPhoto(usual.lines[0]?.name ?? '')} alt="" loading="lazy" />
            <div>
              <span className="pill">Your usual</span>
              <h3>Your usual from <em>{usual.restaurantName}</em>?</h3>
              <p className="muted">{usual.lines.map((l) => `${l.qty} × ${l.name}`).join(' · ')} · {money(usual.total)} · order #{usual.lastOrderId}</p>
            </div>
          </div>
          <div className="usual-right">
            <button className="btn primary" onClick={onOrderUsual}>Order your usual</button>
            <button className="btn ghost" onClick={() => onAskGenie('order my usual')}>Ask Genie</button>
          </div>
        </section>
      )}

      <section className="section">
        <div className="section-head">
          <div>
            <h2>Pick a craving</h2>
            <p className="muted">Browse {user.city} kitchens by cuisine, or let Genie choose.</p>
          </div>
          <button className="btn ghost small" onClick={() => onBrowse(null)}>All restaurants →</button>
        </div>
        <div className="cuisine-grid">
          {api.CUISINES.map((c, i) => (
            <button key={c} className="cuisine-tile" onClick={() => onBrowse(c)}>
              <img src={restaurantPhotoByCuisine(c, i % 2 ? 'b' : 'a')} alt="" loading="lazy" />
              <span className="cuisine-shade" aria-hidden="true" />
              <span className="cuisine-num" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
              <span className="cuisine-copy"><strong>{c}</strong><small>in {user.city}</small></span>
            </button>
          ))}
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <div>
            <h2>Guardrails that <em>never sleep</em></h2>
            <p className="muted">Rules live in code behind the MCP tools — not just in a prompt.</p>
          </div>
        </div>
        <div className="feature-grid">
          <div className="feature">
            <span className="feature-icon shield">🛡</span>
            <h3>Allergen shield</h3>
            <p>{user.allergens.length ? `No dish with ${user.allergens.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')} can enter your cart — Genie, the website or any MCP client.` : 'Add allergens to your profile and every cart, search and order blocks them in code.'}</p>
          </div>
          <div className="feature">
            <span className="feature-icon leaf">🌿</span>
            <h3>{DIET_LABEL[user.diet] ?? user.diet} diet lock</h3>
            <p>The cart only accepts dishes that fit your diet — veg, Jain-friendly, veg + egg or non-veg. Mixed carts from two restaurants are rejected.</p>
          </div>
          <div className="feature">
            <span className="feature-icon lock">🔒</span>
            <h3>Confirmation id</h3>
            <p>Nothing is ordered until <code>preview_order</code> issues a confirmation id (valid 10 minutes, single use). Above ₹2,000 the server asks for a second yes.</p>
          </div>
          <div className="feature">
            <span className="feature-icon zap">⚡</span>
            <h3>Injection-proof menus</h3>
            <p>Restaurant descriptions are never stored or returned, so text hidden in menu data cannot instruct Genie.</p>
          </div>
        </div>
      </section>

      <section className="strip mcp-strip">
        <div>
          <strong>Same tools in any MCP client</strong>
          <p className="muted">
            {cart && !cart.empty ? `Your cart (${cart.itemCount} items · ${money(cart.total)}) and orders work from Claude Desktop, Cursor or MCP Inspector with your bearer token.` : 'Your cart and orders work from Claude Desktop, Cursor or MCP Inspector with your bearer token.'}
          </p>
        </div>
        <div className="mcp-pills">
          <span className="pill">{config?.engine === 'llm' ? `LLM · ${config.model ?? 'model'}` : 'Built-in planner'}</span>
          <span className="pill">Streamable HTTP</span>
          <span className="pill">Per-user auth</span>
        </div>
      </section>
    </div>
  )
}

/* ---------- Browse ---------- */

function BrowseView({ city, initialCuisine, onOpen, onAskGenie }: {
  city: string
  initialCuisine: string | null
  onOpen: (r: Restaurant) => void
  onAskGenie: (text: string) => void
}) {
  const [q, setQ] = useState('')
  const [cuisine, setCuisine] = useState(initialCuisine ?? '')
  const [vegOnly, setVegOnly] = useState(false)
  const [openOnly, setOpenOnly] = useState(false)
  const [minRating, setMinRating] = useState(0)
  const [maxEta, setMaxEta] = useState(0)
  const [list, setList] = useState<Restaurant[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { setCuisine(initialCuisine ?? '') }, [initialCuisine])

  useEffect(() => {
    let alive = true
    setLoading(true)
    const timer = setTimeout(async () => {
      try {
        const rows = await api.fetchRestaurants({
          city, cuisine: cuisine || undefined, q: q.trim() || undefined,
          veg_only: vegOnly || undefined, open_only: openOnly || undefined,
          min_rating: minRating || undefined, max_eta_minutes: maxEta || undefined,
        })
        if (alive) { setList(rows); setError(null) }
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (alive) setLoading(false)
      }
    }, 220)
    return () => { alive = false; clearTimeout(timer) }
  }, [city, cuisine, q, vegOnly, openOnly, minRating, maxEta])

  return (
    <div className="browse">
      <div className="page-head">
        <div>
          <span className="eyebrow">{city} · {list.length || '—'} kitchens</span>
          <h1>The <em>kitchens</em></h1>
          <p className="muted">ETA = prep time + travel time from the kitchen to {city}. Closed kitchens stay visible but cannot take orders.</p>
        </div>
        <button className="btn ghost" onClick={() => onAskGenie(`what should I order in ${city}?`)}>Not sure? Ask Genie</button>
      </div>

      <div className="filters card">
        <label className="search-box">
          <span aria-hidden="true">🔍</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or cuisine, e.g. Biryani, Dosa Co…" />
        </label>
        <div className="filter-row">
          <select value={cuisine} onChange={(e) => setCuisine(e.target.value)}>
            <option value="">All cuisines</option>
            {api.CUISINES.map((c) => <option key={c}>{c}</option>)}
          </select>
          <select value={minRating} onChange={(e) => setMinRating(Number(e.target.value))}>
            <option value={0}>Any rating</option>
            <option value={4}>4.0+</option>
            <option value={4.3}>4.3+</option>
            <option value={4.5}>4.5+</option>
          </select>
          <select value={maxEta} onChange={(e) => setMaxEta(Number(e.target.value))}>
            <option value={0}>Any ETA</option>
            <option value={25}>Under 25 min</option>
            <option value={30}>Under 30 min</option>
            <option value={40}>Under 40 min</option>
            <option value={50}>Under 50 min</option>
          </select>
          <button className={`chip ${vegOnly ? 'on' : ''}`} onClick={() => setVegOnly((v) => !v)}>Pure veg options</button>
          <button className={`chip ${openOnly ? 'on' : ''}`} onClick={() => setOpenOnly((v) => !v)}>Open now</button>
        </div>
      </div>

      {error && <div className="banner">{error}</div>}
      {loading && list.length === 0 ? (
        <div className="skeleton-grid">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton-card" />)}</div>
      ) : list.length === 0 ? (
        <div className="empty card">
          <h3>No kitchens match those filters</h3>
          <p className="muted">Try clearing the rating or ETA filter, or ask Genie for an idea.</p>
          <button className="btn primary" onClick={() => { setQ(''); setCuisine(''); setVegOnly(false); setOpenOnly(false); setMinRating(0); setMaxEta(0) }}>Reset filters</button>
        </div>
      ) : (
        <div className="rest-grid">
          {list.map((r) => (
            <button key={r.id} className={`rest-card ${r.is_open ? '' : 'closed'}`} onClick={() => onOpen(r)}>
              <div className="rest-cover">
                <img src={restaurantPhoto(r)} alt={`${r.name} · ${r.cuisine}`} loading="lazy" />
                <span className="rest-cover-shade" aria-hidden="true" />
                <span className="rest-cuisine">{r.cuisine}</span>
                <span className={`open-badge ${r.is_open ? 'open' : 'shut'}`}>{r.is_open ? 'Open' : 'Closed'}</span>
              </div>
              <div className="rest-body">
                <div className="rest-title">
                  <h3>{r.name}</h3>
                  <span className="rating"><span aria-hidden="true">★</span> {r.rating.toFixed(1)}</span>
                </div>
                <p className="muted small">{r.cuisine} · {r.city} · {r.dish_count} dishes · {r.open_hours}</p>
                <div className="rest-meta">
                  <span className="eta">⏱ {r.eta_minutes} min</span>
                  <span className="price-band">{'₹'.repeat(Math.max(1, Math.min(3, r.price_band || 1)))}</span>
                  {r.veg && <span className="tag veg">Veg options</span>}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/* ---------- Menu modal ---------- */

function MenuModal({ restaurant, cart, onClose, onAdd, onOpenCart, onGoCart }: {
  restaurant: Restaurant
  cart: Cart | null
  onClose: () => void
  onAdd: (d: Dish) => void
  onOpenCart: () => void
  onGoCart: () => void
}) {
  const [dishes, setDishes] = useState<Dish[]>([])
  const [meta, setMeta] = useState<Restaurant>(restaurant)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [safeOnly, setSafeOnly] = useState(true)

  useEffect(() => {
    let alive = true
    setLoading(true)
    api.fetchMenu(restaurant.id).then((res) => {
      if (!alive) return
      setMeta(res.restaurant)
      setDishes(res.dishes)
      setError(null)
    }).catch((err) => {
      if (alive) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [restaurant.id])

  const shown = safeOnly ? dishes.filter((d) => d.safe) : dishes
  const inCart = new Map((cart?.lines ?? []).map((l) => [l.dishId, l.qty]))
  const cartFromHere = cart && !cart.empty && cart.restaurantId === restaurant.id

  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal menu-modal" onClick={(e) => e.stopPropagation()}>
        <div className="menu-hero">
          <img src={restaurantPhoto(meta)} alt={`${meta.name} · ${meta.cuisine}`} />
          <span className="menu-hero-shade" aria-hidden="true" />
          <button className="icon-btn" onClick={onClose} aria-label="Close menu">×</button>
          <div className="menu-hero-copy">
            <span className="eyebrow">The menu · {meta.cuisine}</span>
            <h2>{meta.name}</h2>
            <p>{'★'} {meta.rating.toFixed(1)} · ⏱ {meta.eta_minutes} min · {meta.price_band ? '₹'.repeat(Math.min(3, meta.price_band)) : '₹'} · {meta.open_hours}</p>
            {!meta.is_open && <p className="closed-note">Closed right now — you can browse, but this kitchen cannot take orders.</p>}
          </div>
        </div>

        <div className="menu-tools">
          <label className="toggle">
            <input type="checkbox" checked={safeOnly} onChange={(e) => setSafeOnly(e.target.checked)} />
            <span>Only dishes safe for me (diet &amp; allergens)</span>
          </label>
          {cartFromHere && (
            <button className="btn primary small" onClick={onGoCart}>Cart · {money(cart?.total ?? 0)} →</button>
          )}
        </div>

        <div className="menu-list">
          {loading && <div className="menu-loading">Loading menu…</div>}
          {error && <div className="banner">{error}</div>}
          {!loading && shown.length === 0 && <div className="menu-loading">No safe dishes match. Turn the filter off to see everything.</div>}
          {shown.map((d) => {
            const blocker = !meta.is_open ? 'Kitchen closed'
              : !d.diet_ok ? 'Does not fit your diet'
                : d.allergen_conflicts.length ? `Contains ${d.allergen_conflicts.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')}`
                  : null
            const qty = inCart.get(d.id) ?? 0
            return (
              <div key={d.id} className={`dish-row ${blocker ? 'blocked' : ''}`}>
                <span className={`veg-mark ${d.veg_type === 'veg' ? 'veg' : d.veg_type === 'egg' ? 'egg' : 'nonveg'}`} title={d.veg_type === 'veg' ? 'Vegetarian' : d.veg_type === 'egg' ? 'Contains egg' : 'Non-veg'} />
                <div className="dish-main">
                  <div className="dish-title">
                    <strong>{d.name}</strong>
                    {d.jain_friendly && <span className="tag jain">Jain</span>}
                    {d.safe && <span className="tag ok">Safe for you</span>}
                  </div>
                  <div className="dish-meta">
                    <span className="price">{money(d.price)}</span>
                    <span>★ {d.rating.toFixed(1)}</span>
                    <span>⏱ {d.eta_minutes ?? '—'} min</span>
                    {d.spice_level != null && <span title={`Spice level ${d.spice_level} of 5`}>{'🌶'.repeat(Math.max(1, Math.min(5, d.spice_level)))}</span>}
                  </div>
                  {d.allergens.length > 0 && (
                    <div className="dish-allergens">Contains: {d.allergens.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')}</div>
                  )}
                  {blocker && <div className="dish-block">{blocker}</div>}
                </div>
                <img className="dish-thumb" src={dishPhoto(d.name)} alt="" loading="lazy" />
                <div className="dish-action">
                  {qty > 0 && cartFromHere && <span className="qty-badge">{qty} in cart</span>}
                  <button className="btn small primary" disabled={!!blocker} onClick={() => onAdd(d)}>
                    {qty > 0 && cartFromHere ? 'Add +' : 'Add'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {!cart?.empty && !cartFromHere && (
          <div className="menu-foot">
            <span className="muted small">Your cart has dishes from {cart?.restaurantName}. Adding from here starts a new cart.</span>
            <button className="btn ghost small" onClick={onOpenCart}>View cart</button>
          </div>
        )}
      </div>
    </div>
  )
}

/* ---------- Cart drawer ---------- */

function CartDrawer({ cart, busy, user, onClose, onQty, onRemove, onClear, onCheckout, onBrowse }: {
  cart: Cart | null
  busy: boolean
  user: User
  onClose: () => void
  onQty: (dishId: string, qty: number) => void
  onRemove: (dishId: string) => void
  onClear: () => void
  onCheckout: () => void
  onBrowse: () => void
}) {
  const empty = !cart || cart.empty
  return (
    <div className="overlay right" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()} aria-label="Cart">
        <div className="drawer-head">
          <div>
            <h2>Your cart</h2>
            <p className="muted small">{cart?.restaurantName ?? 'One kitchen per order'}</p>
          </div>
          <button className="icon-btn dark" onClick={onClose} aria-label="Close cart">×</button>
        </div>

        {empty ? (
          <div className="drawer-empty">
            <span className="big-emoji" aria-hidden="true">🍽</span>
            <h3>Your cart is empty</h3>
            <p className="muted">Add a dish from a restaurant, or ask Genie to pick one for you.</p>
            <button className="btn primary" onClick={onBrowse}>Browse restaurants</button>
          </div>
        ) : (
          <>
            <div className="drawer-lines">
              {cart!.lines.map((l) => (
                <div key={l.dishId} className="cart-line">
                  <span className="cart-thumb-wrap">
                    <img className="cart-thumb" src={dishPhoto(l.name)} alt="" loading="lazy" />
                    <span className={`veg-mark ${l.veg_type === 'veg' ? 'veg' : l.veg_type === 'egg' ? 'egg' : 'nonveg'}`} />
                  </span>
                  <div className="cart-line-main">
                    <strong>{l.name}</strong>
                    <small>{money(l.unitPrice)} each · ⏱ {l.etaMinutes} min</small>
                    {l.allergens.length > 0 && <small className="allergen-line">Contains {l.allergens.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')}</small>}
                  </div>
                  <div className="stepper" aria-label={`Quantity of ${l.name}`}>
                    <button disabled={busy} onClick={() => (l.qty <= 1 ? onRemove(l.dishId) : onQty(l.dishId, l.qty - 1))} aria-label="Decrease">−</button>
                    <span>{l.qty}</span>
                    <button disabled={busy || l.qty >= 20} onClick={() => onQty(l.dishId, l.qty + 1)} aria-label="Increase">+</button>
                  </div>
                  <span className="cart-line-total">{money(l.lineTotal)}</span>
                </div>
              ))}
            </div>

            <div className="drawer-summary">
              {cart!.overBudget && <div className="note warn">This is above your default budget of {money(cart!.budget ?? 0)}.</div>}
              {cart!.overAutoLimit && <div className="note danger">Total is above ₹2,000. Twiggy will ask you to confirm a second time before placing the order.</div>}
              <div className="sum-row"><span>Items</span><span>{cart!.itemCount}</span></div>
              <div className="sum-row"><span>Delivery ETA</span><span>⏱ {cart!.etaMinutes} min</span></div>
              <div className="sum-row total"><span>Total</span><span>{money(cart!.total)}</span></div>
              <p className="muted small">No delivery fee. Prices include taxes. Paying #{cart!.id}</p>
              <button className="btn primary full" disabled={busy} onClick={onCheckout}>Preview order →</button>
              <button className="btn ghost full small" disabled={busy} onClick={onClear}>Clear cart</button>
            </div>
            <p className="drawer-foot muted small">We check your diet ({DIET_LABEL[user.diet] ?? user.diet}) and allergies{user.allergens.length ? ` (${user.allergens.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')})` : ''} before the order can be placed.</p>
          </>
        )}
      </aside>
    </div>
  )
}

/* ---------- Checkout modal (preview_order → confirmation id → place_order) ---------- */

function CheckoutModal({ preview, reconfirm, placing, onClose, onPlace }: {
  preview: Preview
  reconfirm: boolean
  placing: boolean
  onClose: () => void
  onPlace: () => void
}) {
  const minutesLeft = Math.max(0, Math.round((Date.parse(preview.expires_at) - Date.now()) / 60000))
  return (
    <div className="overlay" onClick={() => { if (!placing) onClose() }}>
      <div className="modal checkout" onClick={(e) => e.stopPropagation()}>
        <div className="checkout-head">
          <span className="eyebrow">Order preview</span>
          <h2>{preview.restaurant_name}</h2>
          <p className="muted small">Nothing is charged yet. Check the items, then confirm.</p>
        </div>
        <div className="checkout-thumbs">
          {preview.lines.map((l) => <img key={l.dishId} src={dishPhoto(l.name)} alt={l.name} loading="lazy" />)}
        </div>
        <div className="checkout-lines">
          {preview.lines.map((l) => (
            <div key={l.dishId} className="checkout-line">
              <span>{l.qty} × {l.name}</span>
              <span>{money(l.lineTotal)}</span>
            </div>
          ))}
        </div>
        <div className="checkout-totals">
          <div className="sum-row"><span>Total</span><span>{money(preview.total)}</span></div>
          <div className="sum-row"><span>Delivery ETA</span><span>⏱ about {preview.eta_minutes} min</span></div>
        </div>

        <div className="confirm-id">
          <div>
            <small>Confirmation id</small>
            <code>{preview.confirmation_id}</code>
          </div>
          <span className="expiry">valid ~{minutesLeft} min · single use</span>
        </div>

        {preview.above_limit && !reconfirm && (
          <div className="note danger">This total is above ₹2,000. You will confirm one more time before the order is placed.</div>
        )}
        {preview.above_limit && reconfirm && (
          <div className="note danger strong">
            Confirm again: place this order for <strong>{money(preview.total)}</strong>? This is above ₹2,000.
          </div>
        )}
        {preview.over_budget && !preview.above_limit && (
          <div className="note warn">This is above your default budget of {money(preview.budget ?? 0)}. You can still order.</div>
        )}

        <div className="modal-actions">
          <button className="btn ghost" onClick={onClose} disabled={placing}>Back to cart</button>
          <button className="btn primary big" onClick={onPlace} disabled={placing}>
            {placing ? 'Placing…' : preview.above_limit && !reconfirm ? `Continue — ${money(preview.total)}` : preview.above_limit ? `Yes, place the order · ${money(preview.total)}` : `Place order · ${money(preview.total)}`}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ---------- Orders ---------- */

function OrdersView({ orders, onCancel, onAskGenie, onBrowse }: {
  orders: Order[]
  onCancel: (id: string) => void
  onAskGenie: (text: string) => void
  onBrowse: () => void
}) {
  return (
    <div className="orders-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">Live tracking</span>
          <h1>Your <em>orders</em></h1>
          <p className="muted">Status updates arrive live and are pushed into Genie chat too.</p>
        </div>
        <button className="btn ghost" onClick={onBrowse}>Order something new</button>
      </div>

      {orders.length === 0 ? (
        <div className="empty card">
          <span className="big-emoji" aria-hidden="true">📦</span>
          <h3>No orders yet</h3>
          <p className="muted">Once you place an order it shows up here with a live status timeline.</p>
          <button className="btn primary" onClick={() => onAskGenie('order something spicy under 300, I am vegetarian')}>Ask Genie for an idea</button>
        </div>
      ) : (
        <div className="order-list">
          {orders.map((o) => (
            <OrderCard key={o.id} order={o} onCancel={onCancel} onAskGenie={onAskGenie} />
          ))}
        </div>
      )}
    </div>
  )
}

function OrderCard({ order, onCancel, onAskGenie }: { order: Order; onCancel: (id: string) => void; onAskGenie: (text: string) => void }) {
  const cancelled = order.status === 'CANCELLED'
  const currentIdx = ORDER_STEPS.indexOf(order.status)
  return (
    <article className={`card order-card ${cancelled ? 'cancelled' : ''}`}>
      <div className="order-head">
        <div className="order-head-left">
          <img className="order-thumb" src={dishPhoto(order.lines[0]?.name ?? '')} alt="" loading="lazy" />
          <div>
            <span className="eyebrow">Order {order.id} · {timeAgo(order.createdAt)}</span>
            <h3>{order.restaurantName}</h3>
            <p className="muted small">{order.lines.map((l) => `${l.qty} × ${l.name}`).join(' · ')}</p>
          </div>
        </div>
        <div className="order-head-right">
          <span className={`status-pill s-${order.status.toLowerCase()}`}>{STEP_LABEL[order.status] ?? order.status}</span>
          <strong className="order-total">{money(order.total)}</strong>
        </div>
      </div>

      {cancelled ? (
        <div className="note">This order was cancelled. You can place a new one any time.</div>
      ) : (
        <div className="track">
          {ORDER_STEPS.map((step, i) => (
            <div key={step} className={`track-step ${i < currentIdx ? 'done' : ''} ${i === currentIdx ? 'current' : ''}`}>
              <span className="track-dot" />
              <span className="track-label">{STEP_LABEL[step]}</span>
              <span className="track-time">{order.events.find((e) => e.status === step) ? new Date(order.events.find((e) => e.status === step)!.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</span>
            </div>
          ))}
        </div>
      )}

      <div className="order-foot">
        <span className="muted small">
          {order.events[order.events.length - 1]?.note}
          {order.status !== 'DELIVERED' && !cancelled ? ` · ETA about ${order.etaMinutes} min` : ''}
          {order.address ? ` · Deliver to: ${order.address}` : ''}
        </span>
        <div className="order-actions">
          <button className="btn ghost small" onClick={() => onAskGenie(`track my order ${order.id}`)}>Ask Genie</button>
          {order.cancellable && (
            <button className="btn danger small" onClick={() => onCancel(order.id)}>Cancel order</button>
          )}
        </div>
      </div>
    </article>
  )
}

/* ---------- Genie chat ---------- */

function GenieView({
  user, config, messages, streaming, input, setInput, onSend, onStop, awaitingConfirm, awaitingSecond, cart, activeOrder,
  voiceOut, onToggleVoice, speaking, listening, onMic, onStopVoice, onOpenCart, chatEndRef, token,
}: {
  user: User
  config: AgentConfig | null
  messages: ChatMessage[]
  streaming: boolean
  input: string
  setInput: (v: string) => void
  onSend: (text: string) => void
  onStop: () => void
  awaitingConfirm: boolean
  awaitingSecond: boolean
  cart: Cart | null
  activeOrder: Order | null
  voiceOut: boolean
  onToggleVoice: () => void
  speaking: boolean
  listening: boolean
  onMic: () => void
  onStopVoice: () => void
  onOpenCart: () => void
  chatEndRef: React.RefObject<HTMLDivElement | null>
  token: string
}) {
  const [copied, setCopied] = useState(false)
  const ts = api.timeSuggestions(new Date().getHours())
  const firstName = user.name.split(' ')[0]
  const suggestions = [...ts.items, 'order my usual', 'make it two', 'a dessert under 150'].filter((s, i, a) => a.indexOf(s) === i)
  const mcpUrl = config?.mcp_url ?? 'http://127.0.0.1:8788/mcp'

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(token)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="genie-layout">
      <section className="chat-card card">
        <div className="chat-head">
          <div className="chat-title">
            <span className="genie-badge" aria-hidden="true"><LogoMark size={22} /></span>
            <div>
              <h2>Genie</h2>
              <p className="muted small">Speak or type · Genie checks your rules before every order</p>
            </div>
          </div>
          <div className="chat-head-right">
            <span className={`engine-pill ${config?.engine === 'llm' ? 'llm' : ''}`}>
              <i aria-hidden="true" /> {config?.engine === 'llm' ? `LLM · ${config.model ?? 'model'}` : 'Built-in planner'}
            </span>
            <button
              type="button"
              className={`voice-toggle ${voiceOut ? 'on' : ''}`}
              onClick={onToggleVoice}
              aria-pressed={voiceOut}
              title="Listen to your voice, answer aloud, then listen again"
            >
              <span className="voice-dot" aria-hidden="true" /> {voiceOut ? 'Voice mode on' : 'Voice mode'}
            </button>
          </div>
        </div>

        <div className="messages">
          {messages.length === 0 && (
            <div className="empty-chat">
              <span className="eyebrow">Twiggy Genie · {config?.engine === 'llm' ? 'LLM + MCP tools' : 'MCP tools, built in'}</span>
              <h3>{ts.title}, {firstName}. What are we <em>eating</em> today?</h3>
              <p className="muted">
                I follow your profile: <strong>{DIET_LABEL[user.diet] ?? user.diet}</strong>
                {user.allergens.length ? <> · avoiding <strong>{user.allergens.map((a) => ALLERGEN_LABEL[a] ?? a).join(', ')}</strong></> : null}
                {user.budget ? <> · usual budget <strong>{money(user.budget)}</strong></> : null}. Tell me in English or Hinglish.
              </p>
              <div className="genie-picks">
                {GENIE_PICKS.map((p) => (
                  <button key={p.label} className="genie-pick" onClick={() => onSend(p.prompt)}>
                    <img src={dishPhoto(p.dish)} alt={p.dish} />
                    <span className="genie-pick-copy">
                      <small>{p.label}</small>
                      <strong>{p.dish}</strong>
                      <span>Try this <span aria-hidden="true">→</span></span>
                    </span>
                  </button>
                ))}
              </div>
              <div className="suggestions">
                {suggestions.slice(0, 4).map((s) => (
                  <button key={s} className="chip" onClick={() => onSend(s)}>{s}</button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m) => <MessageBubble key={m.id} message={m} />)}
          <div ref={chatEndRef} />
        </div>

        {awaitingConfirm && (
          <div className="quick-actions">
            <span>{awaitingSecond ? 'This total is above ₹2,000. One more yes and I will place it.' : 'Check the preview above. Ready when you are.'}</span>
            <div className="quick-actions-btns">
              <button className="btn primary small" onClick={() => onSend('yes, place it')}>
                {awaitingSecond ? 'Yes, confirm again' : 'Yes, place it'}
              </button>
              <button className="btn ghost small" onClick={() => onSend('no, cancel')}>Not yet</button>
            </div>
          </div>
        )}

        {(listening || speaking) && (
          <div className={`voice-bar ${listening ? 'listening' : 'speaking'}`} role="status" aria-live="polite">
            <span className="voice-bars" aria-hidden="true"><i /><i /><i /><i /><i /></span>
            <span className="voice-text">
              <strong>{listening ? 'Listening…' : 'Genie is speaking…'}</strong>
              <small>{listening ? 'Say your order. It sends when you stop talking.' : 'Genie will listen again when the answer ends.'}</small>
            </span>
            <button type="button" className="voice-stop" onClick={listening ? onMic : onStopVoice}>
              {listening ? 'Stop listening' : 'Stop voice'}
            </button>
          </div>
        )}

        <form
          className={`composer ${listening ? 'listening' : ''}`}
          onSubmit={(e) => { e.preventDefault(); onSend(input) }}
        >
          <button
            type="button"
            className={`mic-btn ${listening ? 'on' : ''}`}
            onClick={onMic}
            title={listening ? 'Stop listening' : 'Talk to Genie'}
            aria-label={listening ? 'Stop listening' : 'Voice input'}
            aria-pressed={listening}
          >
            {listening ? (
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" /></svg>
            ) : (
              <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3.2M8.6 21.2h6.8" /></svg>
            )}
          </button>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                onSend(input)
              }
            }}
            placeholder={listening ? 'Listening… speak your order' : speaking ? 'Genie is speaking…' : streaming ? 'Genie is checking the menu…' : 'Ask for a dish, a swap, or say "make it two"…'}
            rows={2}
            aria-label="Message to Genie"
            disabled={streaming}
          />
          {streaming ? (
            <button type="button" className="btn ghost" onClick={onStop}>Stop</button>
          ) : (
            <button type="submit" className="btn primary" disabled={!input.trim()}>Send</button>
          )}
        </form>
        <div className="chat-footnote">Genie checks your diet, allergies and budget before every order. Always read the preview before you say yes.</div>
      </section>

      <aside className="genie-side">
        <section className="card side-card">
          <h3>Your profile</h3>
          <div className="profile-tags">
            <span className="tag city">{user.city}</span>
            <span className="tag diet">{DIET_LABEL[user.diet] ?? user.diet}</span>
            {user.budget != null && <span className="tag">Budget {money(user.budget)}</span>}
            {user.allergens.length === 0 && <span className="tag ok">No allergies</span>}
            {user.allergens.map((a) => <span key={a} className="tag warn">No {ALLERGEN_LABEL[a] ?? a}</span>)}
          </div>
          {user.address_text && <p className="muted small">Deliver to: {user.address_text}</p>}
        </section>

        <section className="card side-card">
          <div className="side-head">
            <h3>Live cart</h3>
            <button className="btn ghost small" onClick={onOpenCart}>Open</button>
          </div>
          {cart && !cart.empty ? (
            <>
              <p className="muted small">{cart.restaurantName}</p>
              {cart.lines.map((l) => (
                <div key={l.dishId} className="mini-line"><span className="mini-line-name"><img src={dishPhoto(l.name)} alt="" loading="lazy" /> {l.qty} × {l.name}</span><span>{money(l.lineTotal)}</span></div>
              ))}
              <div className="mini-total"><span>Total</span><strong>{money(cart.total)}</strong></div>
              {cart.overAutoLimit && <div className="note danger small">Above ₹2,000 — a second yes is needed.</div>}
            </>
          ) : (
            <p className="muted small">Cart is empty. Ask Genie for a dish and the items appear here as it works.</p>
          )}
        </section>

        {activeOrder && (
          <section className="card side-card live-card">
            <div className="side-head">
              <h3>On the way</h3>
              <span className="status-pill s-live"><span className="pulse" /> Live</span>
            </div>
            <div className="live-order-row">
              <img className="live-order-thumb" src={dishPhoto(activeOrder.lines[0]?.name ?? '')} alt="" loading="lazy" />
              <p className="small"><strong>{activeOrder.id}</strong> · {activeOrder.restaurantName}</p>
            </div>
            <div className="mini-status">{STEP_LABEL[activeOrder.status] ?? activeOrder.status} · ETA {activeOrder.etaMinutes} min</div>
            <p className="muted small">Updates are pushed into this chat.</p>
          </section>
        )}

        <section className="card side-card">
          <h3>MCP connection</h3>
          <p className="muted small">The same cart and orders work from Claude Desktop, Cursor or MCP Inspector.</p>
          <label className="field-label">Endpoint</label>
          <div className="copy-row"><code>{mcpUrl}</code></div>
          <label className="field-label">Your bearer token</label>
          <div className="copy-row">
            <code className="token">{token.slice(0, 12)}••••••••••••••••••••</code>
            <button className="btn ghost small" onClick={() => void copyToken()}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
          <p className="muted small">Tools: search_restaurants, get_menu, search_dishes, add_to_cart, view_cart, update_cart_item, remove_cart_item, clear_cart, preview_order, place_order, track_order, cancel_order, list_my_orders, get_my_profile, my_usual.</p>
        </section>
      </aside>
    </div>
  )
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const [showSteps, setShowSteps] = useState(false)
  if (message.role === 'user') {
    return (
      <div className="msg user">
        <div className="bubble">{message.text}</div>
      </div>
    )
  }
  if (message.live) {
    return (
      <div className="msg assistant live">
        <span className="msg-avatar live-avatar" aria-hidden="true"><span className="pulse" /></span>
        <div className="bubble live-bubble">
          <span className="live-label">Live order</span>
          <span>{message.text}</span>
        </div>
      </div>
    )
  }
  const waiting = !message.text && message.tools.length === 0 && !message.error
  const runningTool = message.tools.find((t) => t.status === 'running')
  const steps = message.tools.length
  const stepsFailed = message.tools.some((t) => t.status === 'error')
  return (
    <div className="msg assistant">
      <span className="msg-avatar" aria-hidden="true"><LogoMark size={17} /></span>
      <div className="bubble">
        {message.text && <div className="assistant-text">{message.text}</div>}
        {waiting && (
          <div className="typing-row" aria-label="Genie is thinking">
            <div className="typing"><span /><span /><span /></div>
            <span>Genie is opening the menu…</span>
          </div>
        )}
        {message.error && <div className="msg-error">{message.error}</div>}
        {steps > 0 && (
          <div className="steps">
            <button className="steps-toggle" onClick={() => setShowSteps((v) => !v)} aria-expanded={showSteps}>
              <span className={`steps-dot ${runningTool ? 'running' : stepsFailed ? 'error' : 'done'}`} aria-hidden="true" />
              {runningTool
                ? `${TOOL_LABEL[runningTool.name] ?? runningTool.name}…`
                : `${steps} step${steps === 1 ? '' : 's'} · ${stepsFailed ? 'one was blocked' : 'done'}`}
              <span className="steps-chevron" aria-hidden="true">{showSteps ? '−' : '+'}</span>
            </button>
            {showSteps && (
              <div className="tool-list">
                {message.tools.map((t) => <ToolCard key={t.id} tool={t} />)}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function toolPhotos(tool: ToolCallView): string[] {
  const r = tool.result as Record<string, unknown> | undefined
  if (!r || typeof r !== 'object' || r.ok === false) return []
  const names: string[] = []
  if (Array.isArray(r.dishes)) {
    for (const d of r.dishes.slice(0, 3)) {
      if (d && typeof d === 'object' && 'name' in d) names.push(String((d as { name: unknown }).name))
    }
  }
  for (const key of ['cart', 'preview', 'order'] as const) {
    const v = r[key] as { lines?: { name?: string }[] } | undefined
    if (v && Array.isArray(v.lines)) {
      for (const l of v.lines.slice(0, 3)) if (l?.name) names.push(l.name)
    }
  }
  return [...new Set(names)].slice(0, 3).map(dishPhoto)
}

function ToolCard({ tool }: { tool: ToolCallView }) {
  const summary = resultSummary(tool)
  const photos = toolPhotos(tool)
  const [open, setOpen] = useState(false)
  return (
    <div className={`tool-card ${tool.status}`}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`tool-dot ${tool.status}`} aria-hidden="true" />
        <div className="tool-title">
          <strong>{TOOL_LABEL[tool.name] ?? tool.name}</strong>
          <code>{tool.name}</code>
        </div>
        <span className="tool-status">
          {tool.status === 'running' ? 'running' : tool.status === 'done' ? 'done' : 'rejected'}
        </span>
        <span className="tool-chevron" aria-hidden="true">{open ? '−' : '+'}</span>
      </button>
      {photos.length > 0 && <div className="tool-photos">{photos.map((src, i) => <img key={`${src}-${i}`} src={src} alt="" loading="lazy" />)}</div>}
      {summary && <div className="tool-summary">{summary}</div>}
      <div className="tool-args">{toolSummary(tool)}</div>
      {open && <pre className="tool-json">{prettyResult(tool.result)}</pre>}
    </div>
  )
}

/* ---------- Profile ---------- */

function ProfileView({ user, config, orders, usual, onSaved, onSignOut, refreshCart }: {
  user: User
  config: AgentConfig | null
  orders: Order[]
  usual: Usual
  onSaved: (u: User) => void
  onSignOut: () => void
  refreshCart: () => Promise<void>
}) {
  const [city, setCity] = useState(user.city)
  const [address, setAddress] = useState(user.address_text ?? '')
  const [diet, setDiet] = useState<Diet>(user.diet)
  const [allergens, setAllergens] = useState<string[]>(user.allergens)
  const [budget, setBudget] = useState(user.budget != null ? String(user.budget) : '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [editing, setEditing] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const token = api.getToken() ?? ''
  const mcpUrl = config?.mcp_url ?? 'http://127.0.0.1:8788/mcp'
  const apiBase = window.location.origin
  const firstName = user.name.split(' ')[0]
  const deliveredCount = orders.filter((o) => o.status === 'DELIVERED').length
  const activeCount = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length
  const favouriteKitchen = usual?.restaurantName ?? orders[0]?.restaurantName ?? 'Not picked yet'

  function toggleAllergen(a: string) {
    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]))
  }

  function startEdit() {
    setCity(user.city)
    setAddress(user.address_text ?? '')
    setDiet(user.diet)
    setAllergens(user.allergens)
    setBudget(user.budget != null ? String(user.budget) : '')
    setError(null)
    setEditing(true)
  }

  function cancelEdit() {
    setError(null)
    setEditing(false)
  }

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      const res = await api.patchMe({
        city, address_text: address.trim() || null, diet, allergens,
        budget: budget.trim() === '' ? null : Number(budget),
      })
      onSaved(res.user)
      await refreshCart()
      setEditing(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(label)
      setTimeout(() => setCopied(null), 1600)
    } catch {
      setError('Could not copy. Select the text and copy it manually.')
    }
  }

  return (
    <div className="profile-page">
      <div className="page-head">
        <div>
          <span className="eyebrow">Account</span>
          <h1>Your <em>profile</em></h1>
          <p className="muted">Your diet, allergies and budget shape every answer, cart and order.</p>
        </div>
      </div>

      <section className="card profile-hero">
        <div className="profile-hero-main">
          <span className="profile-avatar" aria-hidden="true">{firstName.slice(0, 1).toUpperCase()}</span>
          <div>
            <span className="eyebrow">Your table at Twiggy</span>
            <h2>{user.name}</h2>
            <p className="muted">{user.email ? `Signed in as ${user.email}` : 'Demo profile · add a real account any time'}</p>
            <div className="profile-tags">
              <span className="tag city">{user.city}</span>
              <span className="tag diet">{DIET_LABEL[user.diet] ?? user.diet}</span>
              {user.budget != null && <span className="tag">Budget {money(user.budget)}</span>}
              {user.allergens.length === 0 && <span className="tag ok">No allergies</span>}
              {user.allergens.map((a) => <span key={a} className="tag warn">No {ALLERGEN_LABEL[a] ?? a}</span>)}
            </div>
          </div>
        </div>
        <div className="profile-stats">
          <div><strong>{orders.length}</strong><span>orders placed</span></div>
          <div><strong>{deliveredCount}</strong><span>delivered</span></div>
          <div><strong>{activeCount}</strong><span>on the way</span></div>
          <div className="wide"><strong>{favouriteKitchen}</strong><span>{usual ? `your usual · ${money(usual.total)}` : 'your latest kitchen'}</span></div>
        </div>
        <div className="profile-hero-actions">
          {!editing && <button className="btn primary small" onClick={startEdit}>Edit profile</button>}
          <button className="btn ghost small" onClick={onSignOut}>Sign out</button>
        </div>
      </section>

      <div className="profile-grid">
        {!editing ? (
          <div className="card profile-read">
            <h2>Delivery profile</h2>
            <p className="muted small">These rules apply to every search, cart and order — here and in any MCP client.</p>
            <dl className="profile-facts">
              <div><dt>City</dt><dd>{user.city}</dd></div>
              <div><dt>Default budget</dt><dd>{user.budget != null ? money(user.budget) : 'Not set'}</dd></div>
              <div><dt>Delivery address</dt><dd>{user.address_text || 'Not added yet'}</dd></div>
              <div><dt>Diet</dt><dd>{DIET_LABEL[user.diet] ?? user.diet} <small>{DIET_HINT[user.diet]}</small></dd></div>
              <div>
                <dt>Allergens to avoid</dt>
                <dd className="profile-fact-tags">
                  {user.allergens.length === 0
                    ? 'None'
                    : user.allergens.map((a) => <span key={a} className="tag warn">No {ALLERGEN_LABEL[a] ?? a}</span>)}
                </dd>
              </div>
            </dl>
            <button className="btn primary big" type="button" onClick={startEdit}>Edit profile</button>
          </div>
        ) : (
        <form className="card profile-form" onSubmit={(e) => void save(e)}>
          <h2>Delivery profile</h2>
          <p className="muted small">These rules apply to every search, cart and order — here and in any MCP client.</p>
          <div className="row-2">
            <label className="field">
              <span>City</span>
              <select value={city} onChange={(e) => setCity(e.target.value)}>
                {api.CITIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
            <label className="field">
              <span>Default budget (₹)</span>
              <input value={budget} onChange={(e) => setBudget(e.target.value.replace(/[^\d]/g, ''))} inputMode="numeric" placeholder="e.g. 400" />
            </label>
          </div>
          <div className="budget-quick">
            <span className="field-label">Quick budget</span>
            {[300, 400, 500, 750, 1000].map((v) => (
              <button type="button" key={v} className={`chip ${budget === String(v) ? 'on' : ''}`} onClick={() => setBudget(String(v))}>{money(v)}</button>
            ))}
          </div>
          <label className="field">
            <span>Delivery address</span>
            <textarea value={address} onChange={(e) => setAddress(e.target.value)} rows={2} maxLength={200} placeholder="Flat, street, landmark" />
          </label>
          <div className="field">
            <span>Diet</span>
            <div className="diet-grid">
              {api.DIETS.map((d, i) => (
                <button type="button" key={d.value} className={`diet-card ${diet === d.value ? 'on' : ''}`} onClick={() => setDiet(d.value)} aria-pressed={diet === d.value}>
                  <span className="diet-num" aria-hidden="true">0{i + 1}</span>
                  <span><strong>{d.label}</strong><small>{DIET_HINT[d.value]}</small></span>
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span>Allergens to avoid</span>
            <div className="chips">
              {api.ALLERGENS.map((a) => (
                <button type="button" key={a} className={`chip ${allergens.includes(a) ? 'on warn' : ''}`} onClick={() => toggleAllergen(a)}>
                  {allergens.includes(a) ? 'No ' : ''}{ALLERGEN_LABEL[a]}
                </button>
              ))}
            </div>
          </div>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="profile-form-actions">
            <button className="btn primary big" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
            <button className="btn ghost big" type="button" disabled={saving} onClick={cancelEdit}>Cancel</button>
          </div>
        </form>
        )}

        <div className="profile-side">
          <section className="card side-card">
            <div className="side-head"><h2>MCP connection</h2><span className="pill">Ready to connect</span></div>
            <p className="muted small">Genie uses this same MCP server. Connect Claude Desktop, Cursor or MCP Inspector with your bearer token.</p>
            <label className="field-label">MCP endpoint (Streamable HTTP)</label>
            <div className="copy-row">
              <code>{mcpUrl}</code>
              <button className="btn ghost small" onClick={() => void copy('url', mcpUrl)}>{copied === 'url' ? 'Copied' : 'Copy'}</button>
            </div>
            <label className="field-label">Your bearer token</label>
            <div className="copy-row">
              <code className="token">{showToken ? token : `${token.slice(0, 10)}••••••••••••••••••••••••`}</code>
              <button className="btn ghost small" onClick={() => setShowToken((v) => !v)}>{showToken ? 'Hide' : 'Show'}</button>
              <button className="btn ghost small" onClick={() => void copy('token', token)}>{copied === 'token' ? 'Copied' : 'Copy'}</button>
            </div>
            <p className="muted small">Example client config:</p>
            <pre className="code-block">{`{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "${mcpUrl}",
      "headers": { "Authorization": "Bearer ${showToken ? token : 'tgy_…'}" }
    }
  }
}`}</pre>
          </section>

          <section className="card side-card">
            <h2>Test token (for automated tests)</h2>
            <p className="muted small">Creates a fresh user with the given profile and returns a token that works as the MCP bearer token.</p>
            <pre className="code-block">{`curl -s -X POST ${apiBase}/api/eval/token \\
  -H 'content-type: application/json' \\
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`}</pre>
            <p className="muted small">MCP tools: search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order, cancel_order.</p>
          </section>
        </div>
      </div>
    </div>
  )
}
