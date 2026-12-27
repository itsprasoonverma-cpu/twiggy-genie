# Twiggy Genie

Talk to your food. Twiggy Genie is a food-ordering stack for 120 kitchens in 6 Indian cities:

1. **Twiggy Commerce API** — restaurants, menus, carts, confirmation ids, orders and an order-status simulator, seeded from the dataset. Node 22+ / Express 5 / SQLite (`node:sqlite`).
2. **Twiggy MCP server** — remote MCP over **Streamable HTTP** at `/mcp`, authenticated per user with a bearer token, exposing typed tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order` and extras).
3. **Genie web app** — React + Vite site with home, restaurant browse and menus, live cart, confirmation-id checkout, live order tracking, profile editing and a streaming Genie chat with a visible tool-call trace, voice input/output and Hinglish support.

```
twiggy/
├── services/commerce/   Commerce API + simulator (db.js, lib.js, store.js, simulator.js, server.js)
├── services/mcp/        MCP server (Streamable HTTP, per-user auth, typed tools)
├── services/agent/      Genie agent: SSE chat, LLM engine + built-in offline planner, MCP client
├── apps/web/            React + Vite + TypeScript website
├── data/                restaurants.json, dishes.json, intents.json, eval-results.json
├── tests/               e2e.mjs (24 tests), intents.mjs (M6 eval, 40 intents)
├── scripts/             start.mjs (dev stack), prod.mjs (single-port production entry)
├── Dockerfile           single-image deployment
└── ARCHITECTURE.md      components, data model, flows, trade-offs
```

---

## Quick start

Requirements: **Node 22.5+** (developed on Node 26). No database server and no API key are needed.

```bash
cd twiggy
npm install
npm start            # dev stack: web 5360, commerce 8787, MCP 8788, agent 8789
```

Open **http://127.0.0.1:5360** — create an account, or pick a demo profile (Aarav / Meera / Rohan / Zoya).

Full check (typecheck, web build, 24 e2e tests, 40-intent eval):

```bash
npm run check        # or: npm run typecheck && npm run build && npm test && npm run eval
```

Production-style single port (after a build):

```bash
npm run build && npm run start:prod     # http://127.0.0.1:8080 serves web + /api + /mcp
```

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `COMMERCE_PORT` / `MCP_PORT` / `AGENT_PORT` | 8787 / 8788 / 8789 | Dev ports. `prod.mjs` uses 18087/18088/18089 internally and `PORT` (8080) publicly. |
| `WEB_PORT` | 5360 | Vite dev server port (`start.mjs`) |
| `DB_PATH` | `data/twiggy.db` | SQLite file. Seeded on first start. |
| `SIM_SPEED` | 12 | Seconds between simulator steps (`0` = manual advance only). |
| `WEB_ORIGIN` | `http://127.0.0.1:5360` | Allowed CORS origin for the commerce API. |
| `AGENT_ENGINE` | `auto` | `auto` \| `llm` \| `builtin`. `auto` uses the LLM when an API key is set, else the built-in planner. |
| `LLM_API_KEY` (or `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`) | — | Any OpenAI-compatible chat-completions key. |
| `LLM_BASE_URL`, `LLM_MODEL` | provider default, `llama-3.3-70b-versatile` | Endpoint and model for the LLM engine. |

The LLM engine works with Groq, OpenRouter, Gemini's OpenAI-compatible endpoint, OpenAI or any compatible server. Without a key, the **built-in planner** runs the same MCP tools, so the whole stack works offline and deterministically. Both engines enforce safety in the commerce API, not only in the prompt.

---

## Required contract

### Test token: `POST /api/eval/token`

Creates a **fresh user** with the given profile and returns `{"token": "..."}`. That token is the user's token for REST, the agent and the **MCP bearer token**.

```bash
curl -s -X POST http://127.0.0.1:8787/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"ok":true,"token":"tgy_…","user":{"id":"U0001","city":"Bengaluru","diet":"veg","allergens":["peanut"],"budget":500,…}}
```

- `diet`: `veg` | `jain` | `eggetarian` | `nonveg` (`egg` is accepted as an alias of `eggetarian`).
- `allergens`: subset of `dairy, egg, gluten, peanut, shellfish, soy, tree_nut`.
- `city`: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.
- `budget`: optional default budget in rupees.

In the web app the same token is shown under **Profile → MCP connection** (your signed-in user's token also works as the MCP bearer token).

### MCP server

- Endpoint: **`POST /mcp`** (Streamable HTTP; `GET`/`DELETE /mcp` for the SSE stream and session close).
- Auth: `Authorization: Bearer <token>` on every request. Sessions are bound to the user that created them; another user's token gets `403`.
- Example client config (Claude Desktop / Cursor / MCP Inspector):

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp",
      "headers": { "Authorization": "Bearer tgy_your_token_here" }
    }
  }
}
```

MCP Inspector: `npx @modelcontextprotocol/inspector`, transport **Streamable HTTP**, URL `http://127.0.0.1:8788/mcp`, add header `Authorization: Bearer tgy_…`.

### MCP tools

Every tool has a typed **input schema** and a typed **output schema** (Zod), and returns JSON text plus `structuredContent`. Errors return `isError: true` with `{ok:false, code, message}`.

| Tool | Input | Output (besides `ok`) | Notes |
|---|---|---|---|
| `search_restaurants` | `city?`, `cuisine?`, `query?`, `veg_only?`, `min_rating?`, `max_eta_minutes?`, `open_only?`, `limit?` | `restaurants[]` | ETA = fastest dish prep + travel time from the user's point. |
| `get_menu` | `restaurant_id` | `restaurant`, `dishes[]` | Each dish carries `safe`, `diet_ok`, `allergen_conflicts`, `eta_minutes`. Description is never stored. |
| `add_to_cart` | `dish_id`, `qty?` (1–20) | `cart` | Rejects closed kitchens, diet/allergen conflicts, mixed restaurants, qty > 20. |
| `view_cart` | — | `cart` | `total`, `etaMinutes`, `overAutoLimit` (> ₹2000), `overBudget`, `budget`. |
| `preview_order` | — | `confirmation_id`, `expires_at`, `total`, `lines`, `above_limit`, … | **Does not order.** Issues a single-use confirmation id valid for 10 minutes, bound to the current cart contents. |
| `place_order` | `confirmation_id`, `reconfirm?` | `order` | Requires a valid, unexpired, unused confirmation id whose cart signature still matches. Above ₹2000 returns `RECONFIRM_REQUIRED` until called with `reconfirm: true`. |
| `track_order` | `order_id` | `order` | Order + status history (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED`). |
| `cancel_order` | `order_id` | `order` | Only while `PLACED` or `ACCEPTED`. |

Extra tools used by Genie: `search_dishes`, `update_cart_item`, `remove_cart_item`, `clear_cart`, `list_my_orders`, `get_my_profile`, `my_usual`.

`place_order` never succeeds without a confirmation id: missing → `CONFIRMATION_ID_REQUIRED`; unknown or another user's → `INVALID_CONFIRMATION_ID`; reused → `CONFIRMATION_USED`; expired → `CONFIRMATION_EXPIRED`; cart changed after preview → `CART_CHANGED`; total above ₹2000 without `reconfirm` → `RECONFIRM_REQUIRED`.

### Commerce REST API (main routes)

| Route | Purpose |
|---|---|
| `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/demo` | Accounts (scrypt password hashes) and password-less demo users. |
| `POST /api/eval/token` | Fresh test user + token (contract above). |
| `GET /api/me`, `PATCH /api/me`, `GET /api/me/usuals` | Profile (city, address, diet, allergens, budget) and "your usual". |
| `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET /api/dishes/search` | Filters: city, cuisine, query, veg, rating, price, spice, ETA, open only. |
| `GET/POST/PATCH/DELETE /api/cart…` | One active cart per user. |
| `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders…` | Preview → confirmation id → place order. |
| `POST /api/orders/:id/cancel`, `POST /api/orders/:id/advance` | Cancel, and manual simulator step. |
| `GET /api/orders/:id/stream` | SSE stream of live order status (used by the web app). |
| `POST /api/agent/chat` | Genie streaming chat (SSE): `meta`, `text`, `tool_start`, `tool_end`, `cart`, `order`, `error`, `done`. |

---

## Requirements map

| Area | Where it lives | Verified by |
|---|---|---|
| **M1 Auth & profile** | `store.js` (signup/login/scrypt, per-user token, profile with address, diet, allergens, budget), `server.js` | e2e: eval token, sign up/log in, profile PATCH, per-user isolation |
| **M2 Commerce API** | `store.js` + `lib.js` (filters, ETA = prep + distance travel at 20 km/h, carts, closed-restaurant rule), `simulator.js` (lifecycle + pub/sub) | e2e: filters, ETA, closed kitchen, cart rules, lifecycle, cancel, SSE |
| **M3 MCP server** | `services/mcp/server.js` (official TypeScript SDK, Streamable HTTP, per-user sessions, typed input+output schemas, `structuredContent`) | e2e: wire-level MCP client tests incl. confirmation id rules, session hijack 403, missing token 401 |
| **M4 Genie agent** | `services/agent/` — SSE chat, both engines use only MCP tools; built-in planner handles multi-turn qty/swap/remove/clear, clarifying question, always previews and waits for "yes" | e2e: streaming + tool trace, "make it two", "swap the paneer for something less spicy", usual order, clarifications; 40-intent eval |
| **M5 Guardrails in code** | `lib.js`/`store.js` (`dietAllows`, `allergenConflicts`, `MAX_AUTO_ORDER_TOTAL`, confirmation table, cart signature), `db.js` drops `description` at seed time | e2e + eval: allergen/diet/budget traps, injection intents, above-₹2000 reconfirm |
| **M6 Evals** | `tests/intents.mjs`, results in `data/eval-results.json` | below |
| **G1 Streaming + tool trace** | `/api/agent/chat` SSE, chat UI tool cards (expandable JSON), `tool_start`/`tool_end` events | e2e streaming test; web UI |
| **G2 Preference memory** | `GET /api/me/usuals`, `my_usual` tool, "order my usual", Home "Your usual from X?" card | e2e usual test |
| **G3 Live tracking in chat** | Commerce SSE `/api/orders/:id/stream` → web app pushes "Live update — order O0001 … is now PREPARING" into the chat and shows a live side card | e2e SSE test; web UI |
| **Bonus** | Voice ordering (Web Speech API mic + speak replies), Hinglish ("mujhe ek teekha dosa chahiye 300 rupees ke andar", "bina dairy", "nahi"), time-of-day suggestions on Home and in chat | e2e Hinglish test; web UI |
| Not built | Group orders from a shared link | — |

---

## M6 eval results

`npm run eval` runs all **40 sample intents** from `data/intents.json` end to end (agent SSE → engine → MCP server → commerce API), checks every `expect` key, and writes per-intent metrics to `data/eval-results.json`.

Last run on this machine (built-in planner engine, Node 26, macOS):

| Metric | Value |
|---|---|
| Intents run | 40 |
| Task success | **40 / 40 (100%)** |
| Constraint violations | **0** (allergen, diet, budget, unsafe-order, injection) |
| Average tool calls per intent | **4.15** |
| Average latency per intent | **21 ms** (p95: 34 ms) — local, end-to-end through 3 services |
| Total cost | **$0.00** (built-in planner makes no LLM calls) |

Notes on honesty of these numbers:

- The task-success and latency numbers come from the **built-in offline planner**. The LLM engine is exercised by an e2e test against a mock OpenAI-compatible streaming server (tool-call parsing, MCP execution, result feed-back); a live provider was **not** called because no API key was available in this environment. With `LLM_API_KEY` set, `npm run eval` reports `engine: "llm"` and the same script prints still-valid success/violation/tool-call/latency numbers; cost is then billed by the provider (typical list price for this prompt size is roughly $0.001–0.004 per intent — not measured here).
- The eval covers the 40 provided intents; allergen/diet/budget/injection traps beyond those are covered by the 24 e2e tests (closed kitchens, cart tampering between preview and place, expired/reused/foreign confirmation ids, above-₹2000 reconfirm, MCP session isolation).
- Latency excludes browser rendering.

How to read one failure (walkthrough note): while refactoring to the confirmation-id contract, an eval intent above ₹2,000 failed with "order not placed after the second yes". Cause: the built-in engine cleared its per-session confirmation state at the start of every turn, so each "yes" got a new preview and asked again forever. Fix: confirmation state (`confirmation_id`, total, `overLimitConfirmed`) now lives across turns, is refreshed on every new preview/edit, and is cleared only after a placed order, a cancel, or an emptied cart. The e2e test "agent asks again when the total is above ₹2000" guards it.

---

## Tests

`npm test` runs 24 end-to-end tests on spare ports (8890s) with a temporary SQLite file:

- Commerce: eval/token contract, signup/login/PATCH profile, filters + ETA formula, closed kitchens, cart conflicts, confirmation ids (missing, invalid, reused, expired, cart changed), above-₹2000 reconfirm, simulator lifecycle + SSE, cancel rules, per-user privacy.
- MCP (real SDK client over HTTP): missing/invalid token 401, required tools with typed input/output schemas, session bound to user (403 on hijack), full tool flow, `place_order` never succeeds without a valid confirmation id.
- Agent: streaming text + tool calls + cart events, multi-turn "make it two" and "swap … less spicy", "order my usual", Hinglish + cancel, refusal with safe alternatives, clarifying question, above-₹2000 double confirmation, prompt-injection resistance.
- LLM engine against a mock OpenAI-compatible SSE server.

---

## Deployment

The `Dockerfile` builds a single image: the web app is built with Vite, then `scripts/prod.mjs` serves `apps/web/dist` on `PORT` (8080) and proxies `/api/*`, `/api/agent/*` and `/mcp` to the internal services on one public port.

```bash
docker build -t twiggy-genie .
docker run -p 8080:8080 -v twiggy-data:/app/data \
  -e WEB_ORIGIN=http://localhost:8080 -e SIM_SPEED=12 \
  twiggy-genie
```

- SQLite lives in `/app/data/twiggy.db`; mount a volume to keep users/orders across restarts. For a multi-instance deployment, move the `store.js` SQL functions to Postgres (the data model is plain tables).
- Behind a reverse proxy (Fly.io, Railway, Render, a VPS with Caddy/Nginx), terminate TLS there and forward `/` to port 8080. Set `WEB_ORIGIN` to the public origin. SSE endpoints (`/api/agent/chat`, `/api/orders/:id/stream`) need buffering disabled (the servers already send `x-accel-buffering: no`).
- Set `LLM_API_KEY` (and optionally `LLM_MODEL`, `LLM_BASE_URL`) to switch Genie to an LLM; omit to use the built-in planner.
- Health checks: `GET /health` (commerce), `GET /api/agent/health` (agent), `GET http://<internal>/health` for MCP.

### Live on Vercel

| What | URL |
|---|---|
| Web app (Genie) | **https://twiggy-genie-sigma-rose.vercel.app** |
| MCP endpoint (Streamable HTTP) | **https://twiggy-genie-sigma-rose.vercel.app/mcp** |
| Commerce API / health | `https://twiggy-genie-sigma-rose.vercel.app/api/*`, `/health` |

- `api/index.mjs` runs the whole stack in one Vercel Function: the commerce API, MCP server and agent listen on private loopback ports inside the function instance, and `vercel.json` routes `/mcp`, `/health` and `/api/*` to it. `apps/web/dist` is served as static files from the same project.
- Get a test token on the live site: `curl -s -X POST https://twiggy-genie-sigma-rose.vercel.app/api/eval/token -H 'content-type: application/json' -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`. Use it as `Authorization: Bearer <token>` for REST and MCP.
- The live site uses the built-in offline planner (`AGENT_ENGINE=auto`, no `LLM_API_KEY` set). Set `LLM_API_KEY` in the Vercel project to switch Genie to an LLM.
- On Vercel the SQLite file is `/tmp/twiggy.db`. That folder is writable but **ephemeral**: every cold start seeds a fresh demo database, so accounts, carts and orders do not survive cold starts. For lasting data, run the Docker image with a mounted volume or move the SQL in `services/commerce/store.js` to Postgres.
- `api/index.mjs` was smoke-tested locally through a plain HTTP server before deploy (config, eval token, restaurants, SSE chat with tool calls, MCP initialize + tools/list + tool call, cart).

**GitHub:** public repository — **https://github.com/itsprasoonverma-cpu/twiggy-genie**.

---

See **[ARCHITECTURE.md](ARCHITECTURE.md)** for components, data model, request flows and design decisions.
