/*
  Local photo helpers. Every path points to a file in /public/images, so the
  site never waits on a third-party image host at runtime.
*/

const DISH_SLUGS = new Set([
  'mysore-masala-dosa', 'chettinad-chicken', 'rava-upma', 'idli-sambar', 'medu-vada', 'masala-dosa', 'lemon-rice',
  'veg-manchurian', 'kung-pao-chicken', 'chilli-paneer', 'schezwan-fried-rice', 'egg-fried-rice', 'veg-hakka-noodles',
  'paneer-biryani', 'egg-biryani', 'veg-dum-biryani', 'mutton-biryani', 'hyderabadi-chicken-biryani',
  'pav-bhaji', 'vada-pav', 'pani-puri', 'dabeli', 'bhel-puri', 'chicken-kathi-roll', 'sprouts-chaat',
  'paneer-tikka-salad', 'millet-khichdi', 'grilled-chicken-bowl', 'quinoa-salad',
  'rasmalai', 'fruit-custard', 'peanut-chikki', 'gulab-jamun', 'chocolate-brownie',
  'jeera-rice', 'chole-bhature', 'dal-makhani', 'aloo-paratha', 'rogan-josh', 'butter-chicken',
  'paneer-butter-masala', 'kadai-paneer', 'veg-thali', 'fish-fry', 'crab-masala', 'prawn-curry',
])

export function baseDishName(name: string): string {
  return name
    .replace(/\s*\((Regular|Large|Special|Combo|Coastal)\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function dishSlug(name: string): string {
  return baseDishName(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

export function dishPhoto(name: string): string {
  const slug = dishSlug(name)
  return DISH_SLUGS.has(slug) ? `/images/dishes/${slug}.jpg` : '/hero.jpg'
}

const CUISINE_SLUG: Record<string, string> = {
  'South Indian': 'south-indian',
  'Chinese': 'chinese',
  'Biryani': 'biryani',
  'Street Food': 'street-food',
  'Healthy': 'healthy',
  'Desserts': 'desserts',
  'North Indian': 'north-indian',
  'Seafood': 'seafood',
}

export function restaurantPhotoByCuisine(cuisine: string, variant: 'a' | 'b' = 'a'): string {
  const slug = CUISINE_SLUG[cuisine]
  return slug ? `/images/restaurants/${slug}-${variant}.jpg` : '/images/restaurants/north-indian-a.jpg'
}

export function restaurantPhoto(r: { id: string; cuisine: string }): string {
  const n = Number(r.id.replace(/\D/g, '')) || 0
  return restaurantPhotoByCuisine(r.cuisine, n % 2 === 0 ? 'b' : 'a')
}
