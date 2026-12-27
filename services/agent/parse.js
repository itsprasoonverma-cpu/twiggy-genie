/*
  Light text parser for the built-in engine: turns one message into filters.
  Supports English and simple Hinglish ("mujhe teekha khana chahiye",
  "bina dairy ke", "do plate", "nahi"). It also extracts allergy phrases,
  diet words, quantity and limits.
*/
const ALLERGEN_PATTERNS = {
  peanut: /\bpeanuts?\b|\bmungfali\b|\bmoongphali\b/i,
  dairy: /\bdairy\b|\bmilk\b|\bdoodh\b/i,
  gluten: /\bgluten\b/i,
  soy: /\bsoy(?:a)?\b/i,
  shellfish: /\bshellfish\b|\bshrimps?\b|\bprawns?\b|\bcrabs?\b/i,
  tree_nut: /\btree ?nuts?\b|\bnuts?\b|\balmonds?\b|\bcashews?\b/i,
  egg: /\beggs?\b|\banda\b|\bande\b/i,
}

const CUISINE_PATTERNS = [
  ['Chinese', /\bchinese\b/i],
  ['Desserts', /\bdesserts?\b|\bmeetha\b/i],
  ['South Indian', /\bsouth indian\b/i],
  ['North Indian', /\bnorth indian\b/i],
  ['Street Food', /\bstreet food\b/i],
  ['Seafood', /\bseafood\b/i],
  ['Healthy', /\bhealthy\b|\bhealthy\b/i],
]

const STOPWORDS = new Set([
  'order', 'get', 'me', 'i', 'am', 'is', 'are', 'a', 'an', 'the', 'something', 'nice',
  'please', 'want', 'for', 'and', 'under', 'with', 'without', 'in', 'minutes', 'minute',
  'mins', 'min', 'arrives', 'arrive', 'no', 'allergic', 'to', 'free', 'vegetarian', 'veg',
  'jain', 'dinner', 'lunch', 'breakfast', 'food', 'office', 'from', 'whatever', 'they',
  'recommend', 'recommendation', 'recommendations', 'light', 'spicy', 'budget', 'it',
  'make', 'of', 'on', 'at', 'my', 'we', 'us', 'need', 'would', 'like', 'some', 'can',
  'you', 'deliver', 'delivery', 'that', 'this', 'what', 'do', 'have', 'has', 'give',
  'show', 'find', 'place', 'confirm', 'yes', 'okay', 'ok', 'one', 'two', 'three', 'four',
  'five', 'six', 'seven', 'eight', 'nine', 'ten', 'dish', 'dishes', 'eat', 'anything',
  'available', 'option', 'options', 'prefer', 'good', 'best', 'hi', 'hello', 'hey',
  /* Hinglish */
  'mujhe', 'chahiye', 'chaiye', 'karo', 'kar', 'kardo', 'karna', 'dedo', 'de', 'do',
  'bhai', 'yaar', 'zara', 'thoda', 'ek', 'mera', 'meri', 'mere', 'ko', 'se', 'ka', 'ki',
  'ke', 'mein', 'hai', 'hain', 'ho', 'raha', 'rahi', 'khana', 'khaana', 'wala', 'wali',
  'wale', 'bhejo', 'bhej', 'bina', 'aur', 'nahi', 'mat', 'kuch', 'accha', 'teekha',
  'kam', 'mirch', 'sasta', 'meetha', 'usual', 'order', 'again', 'same',
])

const NUM_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ek: 1, teen: 3, char: 4, chaar: 4, paanch: 5, chhe: 6, cheh: 6, saat: 7, aath: 8, nau: 9, das: 10,
}

function applyMasks(text, spans) {
  const sorted = [...spans].filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0])
  const merged = []
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  let out = ''
  let pos = 0
  for (const [s, e] of merged) {
    out += text.slice(pos, s) + ' '
    pos = e
  }
  out += text.slice(pos)
  return out
}

export function parseMessage(message) {
  const raw = String(message ?? '').trim()
  const allergens = new Set()
  const maskSpans = []

  const clauseRes = [
    /\ballergic to ([a-z0-9 ,]+)/gi,
    /\bno ([a-z0-9 ,]+)/gi,
    /\bwithout ([a-z0-9 ,]+)/gi,
    /\bbina ([a-z0-9 ,]+)/gi,
    /\bfree (?:of|from) ([a-z0-9 ,]+)/gi,
    /\b([a-z0-9]+)[ -]free\b/gi,
  ]
  for (const re of clauseRes) {
    for (const m of raw.matchAll(re)) {
      maskSpans.push([m.index, m.index + m[0].length])
      for (const [key, kre] of Object.entries(ALLERGEN_PATTERNS)) {
        if (kre.test(m[0])) allergens.add(key)
      }
    }
  }

  const priceMatch =
    raw.match(/\b(?:under|below|less than|max(?:imum)?|up ?to|within|budget(?: of| is)?|rs\.?|₹|inr)\s*(\d{2,5})\b/i) ??
    raw.match(/\b(\d{2,5})\s*(?:rupees?|rs|rupaye|ke andar|se kam|tak)\b/i)
  const maxPrice = priceMatch ? Number(priceMatch[1] ?? priceMatch[2]) : null
  if (priceMatch) maskSpans.push([priceMatch.index, priceMatch.index + priceMatch[0].length])

  const timeMatch = raw.match(/\b(?:arrives?|arrive|delivered?|delivery|eta|in)\s+(?:in\s+|within\s+)?(\d{1,3})\s*(?:minutes?|mins?)\b/i)
  const maxEta = timeMatch ? Number(timeMatch[1]) : null
  if (timeMatch) maskSpans.push([timeMatch.index, timeMatch.index + timeMatch[0].length])

  let cuisine = null
  for (const [name, re] of CUISINE_PATTERNS) {
    const m = raw.match(re)
    if (m && !cuisine) {
      cuisine = name
      maskSpans.push([m.index, m.index + m[0].length])
    }
  }

  let restaurantQuery = null
  const restMatch = raw.match(/\bfrom\s+([a-z0-9][a-z0-9 &'.-]*?)(?=\s+(?:whatever|please|and)\b|[,.]|$)/i)
  if (restMatch) {
    restaurantQuery = restMatch[1].trim()
    maskSpans.push([restMatch.index, restMatch.index + restMatch[0].length])
  }

  let diet = null
  if (/\bjain\b/i.test(raw)) diet = 'jain'
  else if (/\b(vegetarian|veg|shakahari)\b/i.test(raw)) diet = 'veg'

  let minSpice = null
  let maxSpice = null
  if (/\b(less spicy|milder|mild|kam teekha|kam mirch|not spicy|low spice)\b/i.test(raw)) maxSpice = 2
  else if (/\bspicy\b|\bteekha\b|\bteekhi\b|\btikha\b/i.test(raw)) minSpice = 4
  if (/\blight\b|\bkam mirch\b|\bkam teekha\b/i.test(raw)) maxSpice = 3

  const masked = applyMasks(raw, maskSpans)

  let qty = null
  const digitMatch = masked.match(/\b(\d{1,3})\b/)
  if (digitMatch) qty = Number(digitMatch[1])
  else {
    const wordMatch = masked.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|ek|teen|char|chaar|paanch|chhe|cheh|saat|aath|nau|das)\b/i)
    if (wordMatch) qty = NUM_WORDS[wordMatch[1].toLowerCase()]
  }

  const words = masked.toLowerCase().replace(/[^a-z ]+/g, ' ').split(/\s+/).filter(Boolean)
  const keywords = []
  const seen = new Set()
  for (let w of words) {
    if (STOPWORDS.has(w) || w.length < 2) continue
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
    if (STOPWORDS.has(w) || seen.has(w)) continue
    seen.add(w)
    keywords.push(w)
  }

  return {
    raw,
    allergens: [...allergens],
    diet,
    cuisine,
    restaurantQuery,
    keywords,
    qty,
    maxPrice,
    maxEta,
    minSpice,
    maxSpice,
  }
}

export const CONFIRM_RE = /^(yes|yeah|yep|y|ok|okay|sure|confirm|confirmed|place it|place the order|go ahead|do it|proceed|order it|haan|ha|theek hai|thik hai|chal)\b/i
export const CANCEL_RE = /^(no|nope|cancel|stop|don'?t|nahi|nai|mat|ruko)\b/i

export function isActionable(parsed) {
  return (
    parsed.keywords.length > 0 ||
    !!parsed.cuisine ||
    !!parsed.restaurantQuery ||
    parsed.diet !== null ||
    parsed.minSpice !== null ||
    parsed.maxSpice !== null ||
    parsed.maxEta !== null ||
    parsed.maxPrice !== null
  )
}

export const NUMBER_WORDS = NUM_WORDS
