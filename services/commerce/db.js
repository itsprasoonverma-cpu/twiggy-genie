/*
  SQLite storage for the Twiggy Commerce API (Node built-in node:sqlite).
  The dataset description field is dropped at seed time: it holds prompt
  injections and must never be stored or returned.
*/
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const dataDir = join(here, '..', '..', 'data')

export function openDb(dbPath = process.env.DB_PATH || join(dataDir, 'twiggy.db')) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  migrate(db)
  seed(db)
  return db
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS restaurants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      cuisine TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      rating REAL,
      open_hours TEXT,
      is_open INTEGER NOT NULL,
      price_band INTEGER
    );
    CREATE TABLE IF NOT EXISTS dishes (
      id TEXT PRIMARY KEY,
      restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
      name TEXT NOT NULL,
      veg_type TEXT NOT NULL,
      jain_friendly INTEGER NOT NULL,
      spice_level INTEGER,
      allergens TEXT NOT NULL,
      price REAL NOT NULL,
      prep_minutes INTEGER NOT NULL,
      rating REAL
    );
    CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE,
      password_hash TEXT,
      token_hash TEXT UNIQUE NOT NULL,
      city TEXT NOT NULL,
      address_text TEXT,
      lat REAL,
      lng REAL,
      diet TEXT NOT NULL,
      allergens TEXT NOT NULL,
      budget REAL,
      is_eval INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS carts (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL REFERENCES users(id),
      restaurant_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cart_items (
      cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL REFERENCES dishes(id),
      qty INTEGER NOT NULL,
      PRIMARY KEY (cart_id, dish_id)
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      items TEXT NOT NULL,
      total REAL NOT NULL,
      restaurant_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL,
      restaurant_id TEXT,
      restaurant_name TEXT,
      total REAL NOT NULL,
      eta_minutes INTEGER,
      lines TEXT NOT NULL,
      profile TEXT NOT NULL,
      address TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(id),
      status TEXT NOT NULL,
      note TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_order_events ON order_events(order_id);
  `)
}

function seed(db) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM restaurants').get().n
  if (count > 0) return

  const restaurants = JSON.parse(readFileSync(join(dataDir, 'restaurants.json'), 'utf8'))
  const dishes = JSON.parse(readFileSync(join(dataDir, 'dishes.json'), 'utf8'))

  db.exec('BEGIN')
  try {
    const insR = db.prepare(`INSERT INTO restaurants (id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    for (const r of restaurants) {
      // Only public fields are stored. `description` is dropped on purpose.
      insR.run(r.id, r.name, r.city, r.cuisine, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band)
    }
    const insD = db.prepare(`INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    for (const d of dishes) {
      insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating)
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  console.log(`[commerce] seeded ${restaurants.length} restaurants and ${dishes.length} dishes`)
}

/* Row helpers: DB rows to API shapes. */

export function rowRestaurant(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    open_hours: row.open_hours,
    is_open: row.is_open === 1,
    price_band: row.price_band,
  }
}

export function rowDish(row) {
  if (!row) return null
  return {
    id: row.id,
    restaurant_id: row.restaurant_id,
    name: row.name,
    veg_type: row.veg_type,
    jain_friendly: row.jain_friendly === 1,
    spice_level: row.spice_level,
    allergens: JSON.parse(row.allergens),
    price: row.price,
    prep_minutes: row.prep_minutes,
    rating: row.rating,
  }
}

export function rowUser(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? null,
    city: row.city,
    address_text: row.address_text ?? null,
    lat: row.lat,
    lng: row.lng,
    diet: row.diet,
    allergens: JSON.parse(row.allergens),
    budget: row.budget,
    created_at: row.created_at,
  }
}

/* Default user point per city: the average point of that city's restaurants. */
export function cityCenters(db) {
  const rows = db.prepare('SELECT city, AVG(lat) AS lat, AVG(lng) AS lng FROM restaurants GROUP BY city').all()
  return Object.fromEntries(rows.map((r) => [r.city, { lat: r.lat, lng: r.lng }]))
}
