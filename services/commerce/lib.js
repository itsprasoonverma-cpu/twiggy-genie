/* Pure rules shared by the commerce service. */

export const MAX_AUTO_ORDER_TOTAL = 2000
export const TRAVEL_SPEED_KMH = 20
export const ALL_ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut']
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg']
export const CONFIRMATION_TTL_MINUTES = 10

export const ORDER_FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
export const CANCELLED = 'CANCELLED'

export function normalizeDiet(value) {
  const v = String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (v === 'veg' || v === 'vegetarian') return 'veg'
  if (v === 'jain') return 'jain'
  if (v === 'eggetarian' || v === 'egg' || v === 'eggetarian') return 'eggetarian'
  if (v === 'nonveg' || v === 'nonvegetarian' || v === 'nonveg.') return 'nonveg'
  return null
}

export function normalizeAllergens(list) {
  if (!Array.isArray(list)) return null
  const out = []
  for (const raw of list) {
    const a = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
    if (!ALL_ALLERGENS.includes(a)) return null
    if (!out.includes(a)) out.push(a)
  }
  return out
}

export function haversineKm(a, b) {
  const R = 6371
  const rad = (d) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function travelMinutes(from, to) {
  return (haversineKm(from, to) / TRAVEL_SPEED_KMH) * 60
}

/* ETA = prep_minutes + travel time from the restaurant to the user, rounded up. */
export function etaMinutes(dish, restaurant, userLocation) {
  return Math.ceil(dish.prep_minutes + travelMinutes({ lat: restaurant.lat, lng: restaurant.lng }, userLocation))
}

export function dietAllows(dish, diet) {
  if (diet === 'veg') return dish.veg_type === 'veg'
  if (diet === 'jain') return dish.jain_friendly === true
  if (diet === 'eggetarian') return dish.veg_type === 'veg' || dish.veg_type === 'egg'
  return true
}

export function allergenConflicts(dish, allergens = []) {
  if (!allergens || allergens.length === 0) return []
  return dish.allergens.filter((a) => allergens.includes(a))
}

export function round2(n) {
  return Math.round(n * 100) / 100
}
