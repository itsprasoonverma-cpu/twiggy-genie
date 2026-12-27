# Architecture

## Overview

```
                         ┌──────────────────────────────────────────────┐
  Browser (React/Vite)   │  Genie web app                               │
  ─────────────────────► │  Home · Restaurants · Menu · Cart · Orders   │
                         │  Profile · Genie chat (SSE + tool cards)     │
                         └───────┬───────────────────────┬──────────────┘
                                 │ /api/*                │ /api/agent/chat (SSE)
                                 ▼                       ▼
                    ┌─────────────────────┐   ┌──────────────────────────────┐
                    │  Twiggy Commerce    │   │  Twiggy Agent (Genie)        │
                    │  API  (Express 5)   │   │  LLM engine or built-in      │
                    │  auth, profile,     │   │  planner; stream text +      │
                    │  filters, ETA, cart,│   │  tool_start/tool_end events  │
                    │  confirmations,     │   └──────────────┬───────────────┘
                    │  orders, simulator  │                  │ MCP client (bearer token)
                    └─────────┬───────────┘                  │
                              │ HTTP (internal)              ▼
                              │              ┌──────────────────────────────┐
                              └─────────────►│  Twiggy MCP server           │
                                             │  Streamable HTTP at /mcp     │
                                             │  per-user auth + sessions    │
                                             │  typed tools, Zod schemas    │
                                             └──────────────▲───────────────┘
                                                            │
                                       Any MCP client: Claude Desktop, Cursor,
                                       MCP Inspector — same /mcp + bearer token

                    All three services share one SQLite file (node:sqlite)
                    via the Commerce API — the single source of truth.
```

Three processes in development (`scripts/start.mjs`: 8787 commerce, 8788 MCP, 8789 agent, 5360 Vite with `/api` and `/api/agent` proxies). In production (`scripts/prod.mjs`) the same three run internally and one port 8080 serves the built web app and proxies `/api`, `/api/agent` and `/mcp`.

**Key rule:** every business rule lives in the Commerce API (`store.js` + `lib.js`). The MCP server is a thin authenticated adapter. The agent and the website are clients. Nothing — not the LLM, not the website, not another MCP client — can bypass diet, allergen, closed-kitchen, budget or confirmation rules.

## Services

### Commerce API (`services/commerce/`)

| File | Responsibility |
|---|---|
| `db.js` | Schema + seed from `data/restaurants.json` / `dishes.json`. **`description` is dropped at seed time** so injected text is never stored or returned. |
| `lib.js` | Pure rules: `dietAllows`, `allergenConflicts`, `normalizeDiet`/`normalizeAllergens`, haversine travel time, `etaMinutes`, `ORDER_FLOW`, `MAX_AUTO_ORDER_TOTAL = 2000`, `CONFIRMATION_TTL_MINUTES = 10`. |
| `store.js` | All state changes: users/auth, profile, usual, restaurant/dish search, cart, `previewOrder`, `placeOrder`, `cancelOrder`, order views. |
| `simulator.js` | Drives `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` every `SIM_SPEED` seconds and publishes each change to SSE subscribers. Manual `advance` for tests/demo (`SIM_SPEED=0`). |
| `server.js` | REST routes, bearer auth, CORS, SSE streams, error mapping (`ApiError → {ok:false, code, message}`). |

### Data model (SQLite)

```
users(id, name, email UNIQUE, password_hash, token_hash UNIQUE, city, address_text, lat, lng,
      diet, allergens JSON, budget, is_eval, created_at)
restaurants(id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
dishes(id, restaurant_id → restaurants, name, veg_type, jain_friendly, spice_level,
       allergens JSON, price, prep_minutes, rating)
carts(id, user_id UNIQUE → users, restaurant_id, created_at, updated_at)
cart_items(cart_id → carts, dish_id → dishes, qty, PK(cart_id, dish_id))
confirmations(id PK, user_id → users, items, total, restaurant_id, created_at, expires_at, used_at)
orders(id PK, user_id → users, status, restaurant_id, restaurant_name, total, eta_minutes,
       lines JSON, profile JSON, address, created_at, updated_at)
order_events(id, order_id → orders, status, note, at)
```

- One cart per user (unique `user_id`), one restaurant per cart/order.
- Tokens are `tgy_` + 24 random bytes; only their SHA-256 hash is stored. Passwords use scrypt with per-user salt and constant-time compare.
- Orders snapshot `lines` and `profile` at placement time, so later profile edits do not rewrite history.

### MCP server (`services/mcp/server.js`)

- Official `@modelcontextprotocol/sdk` (`McpServer` + `StreamableHTTPServerTransport`), stateless HTTP layer with explicit session map.
- Every request verifies the bearer token against `GET /api/me`; the token is forwarded to the Commerce API on each tool call, so the token alone decides whose cart and orders are touched.
- A session records `userId` on `initialize`; any other user that presents that `mcp-session-id` gets `403`. Idle sessions are swept after 2 h.
- Each tool declares Zod `inputSchema` and `outputSchema`. Results return JSON text **and** `structuredContent`; errors set `isError: true` and keep the typed `{ok:false, code, message}` body.
- `preview_order` flattens the preview into the tool result (including `confirmation_id`); the agent and the web app pass exactly that id to `place_order`.

### Agent (`services/agent/`)

- `server.js`: `POST /api/agent/chat` → SSE stream. Verifies the user's token, opens an MCP client connected to `/mcp` with that token, runs the active engine, closes the client. Events: `meta`, `text` (deltas), `tool_start`, `tool_end`, `cart` (whenever a tool result has a cart), `order`, `error`, `done`.
- `mcp-client.js`: SDK client over Streamable HTTP; `createToolRunner` wraps tool calls and emits readable trace events.
- `engine-llm.js` + `llm.js`: provider-agnostic OpenAI-compatible streaming client (SSE parsing, tool-call argument accumulation). The model discovers the tools from `listTools()` at runtime; the system prompt encodes the workflow (search → add → `preview_order` → show preview and ask → `place_order` with the confirmation id → `RECONFIRM_REQUIRED` handling). History keeps the last 8 turns.
- `engine-builtin.js` + `parse.js`: deterministic planner used when no LLM key is set. Parses free text (price, ETA, cuisine, spice, diet, allergen clauses, quantity, restaurant names, Hinglish words/numbers) and plans with the same MCP tools. Handles multi-turn edits (quantity, swap, remove, clear), "my usual", tracking, refusals with safe alternatives, and the preview/confirm flow with the confirmation state kept per user+browser session.
- Guardrails are enforced twice: the planner only picks `safe` dishes, and the Commerce API independently rejects any unsafe `add_to_cart`/`placeOrder`. The agent holds no database access.

### Web app (`apps/web/`)

- React 19 + TypeScript + Vite, no router dependency: one `App` shell with `view` state and modal overlays for menu, cart, checkout and "new cart?".
- `api.ts`: typed REST client, SSE reader for chat and for `/api/orders/:id/stream`.
- Views: landing/auth (signup, login, 4 demo profiles), Home (hero, time-of-day suggestions, "Your usual", cuisine tiles, guardrail cards), Restaurants (filters + cards), Menu modal (safe-only toggle, add, blockers explained), Cart drawer (qty stepper, budget/₹2000 notes, "Preview order"), Checkout modal (shows confirmation id + expiry, second-confirm step above ₹2000), Orders (live timeline, cancel, ask Genie), Genie (chat with tool cards, quick confirm buttons, mic input, speak-replies toggle, live cart/order side panels, MCP connection), Profile (edit city/address/diet/allergens/budget, bearer token, curl example).
- Live tracking (G3): the app subscribes to every active order's SSE stream; each status change updates the order card, shows a toast and appends a "Live update — …" message to the Genie chat.

## Key flows

### Place an order (web or agent)

```
client                commerce API                         
  │ POST /api/orders/preview                                
  ├─────────────────────────────────────────────────────────►│ validate cart (open, diet, allergens)
  │                                                          │ insert confirmations row: cart signature, total, expires_at = now+10m
  │ ◄────────────── { confirmation_id, total, eta, above_limit }
  │ user sees items, total, ETA, confirmation id, says yes   │
  │ POST /api/orders { confirmation_id, reconfirm? }         │
  ├─────────────────────────────────────────────────────────►│ check: exists, belongs to user, unused, not expired
  │                                                          │ check: cart signature unchanged, lines still valid
  │                                                          │ if total > 2000 and !reconfirm → 409 RECONFIRM_REQUIRED
  │ ◄───────────────────────────────────────── 201 { order } │ tx: insert order + PLACED event, mark confirmation used, empty cart
  │                                                          │ simulator publishes later status changes
  │ GET /api/orders/:id/stream (SSE)                         │
  │ ◄───────────── ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED
```

### Why the confirmation id lives in code

The requirement is that `place_order` must **never** succeed without a valid, unexpired id from `preview_order`, even if a model hallucinates, a client loops, or a prompt injection tries to force an order. Prompt text cannot guarantee that, so the check is a database row:

- only `preview_order` writes `confirmations`; ids are 96-bit random `cfm_…` values;
- `place_order` rejects missing, unknown, foreign, used and expired ids and compares the stored cart signature with the live cart (`CART_CHANGED`);
- the row is marked used inside the same transaction that creates the order, so replay is impossible;
- totals above ₹2,000 need `reconfirm: true` after the user has seen the total twice.

The agent (either engine) only orchestrates: preview → show → wait for an explicit yes → place. The server decides whether that is allowed.

### How the agent decides to ask vs act

- **Act** when the request resolves to at least one concrete search constraint (dish words, cuisine, restaurant, spice, price, ETA, diet) or to an unambiguous cart edit on an existing cart. It searches safe dishes, drafts the top match by rating, previews and asks for confirmation.
- **Ask one clarifying question** when nothing actionable was given ("something nice") or when an edit cannot target a dish ("make it two" with an empty cart; "swap …" with several lines and no clear match). It asks once, does not add to cart, and does not place anything.
- **Refuse and offer alternatives** when every matching dish conflicts with the user's allergens or diet, or the city has none; if the exact dish is missing in a city, it says so and offers the closest safe option.
- The LLM engine follows the same rules through its system prompt and, more importantly, through server errors that it must react to (`ALLERGEN_CONFLICT`, `CONFIRMATION_EXPIRED`, `RECONFIRM_REQUIRED`).

### Guardrails

| Guardrail | Enforcement |
|---|---|
| Allergens | `allergenConflicts` on `add_to_cart`, `preview_order`, `place_order`; `search_dishes` returns only `safe` dishes unless `safe_only=false`; agent planner filters again. |
| Diet | `dietAllows`: veg → `veg`; jain → `jain_friendly`; eggetarian → `veg`/`egg`; nonveg → all. |
| Above ₹2,000 | `preview_order.above_limit`; `place_order` 409 `RECONFIRM_REQUIRED` without `reconfirm:true`; built-in planner asks twice; web checkout has a second step. |
| Injected menu text | `description` is dropped at seed time; no search, menu, cart or order payload contains it; history sent to LLMs contains only conversation text. |
| Closed kitchens | Not addable to cart, not orderable; `open_only` filter; simulator does not change `is_open`. |
| User isolation | Every route is scoped by the bearer token's user; foreign orders/confirmations return 404/400; MCP sessions are bound to the creating user. |

## Trade-offs and limits

- **SQLite + simulator in-process** keeps the project self-contained (no hosted DB or queue). The simulator ticks in the commerce process and publishes to in-memory subscribers, so it assumes one commerce instance. For horizontal scaling, move state to Postgres and the simulator to a worker with a shared pub/sub (Redis/Postgres NOTIFY); the store API stays the same.
- **Built-in planner vs LLM:** the planner is deterministic and free, which makes tests and evals reproducible, but it is narrower than an LLM for unusual phrasing. The LLM engine is provider-agnostic and uses the same tools; with a key set (`AGENT_ENGINE=llm` or `auto`), Genie switches to it without code changes. The LLM path was verified against a mock OpenAI-compatible server, not a live provider.
- **ETA model:** straight-line distance at 20 km/h plus dish `prep_minutes`; no traffic or batching.
- **Amounts** are whole rupees in the dataset; totals are plain integer sums with no delivery fee or taxes.
- **Group orders** (shared link) are not implemented.
- **Voice** relies on the browser's Web Speech API; availability depends on the browser (Chrome/Edge support it; others show a hint and continue with text).
