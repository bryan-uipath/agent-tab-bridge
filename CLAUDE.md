# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A local-first Chromium (Manifest V3) extension plus a local Node HTTP bridge that lets local tooling inspect or run JavaScript in **one** explicitly opted-in browser tab. The user is already authenticated in their normal profile; access is opt-in per active tab and disabled by default.

## Commands

```bash
npm run setup          # create config.json from config.example.json (first-time)
npm run bridge         # start the local bridge server on the configured host/port
npm run sync-manifest  # regenerate manifest.json host_permissions from config allowlist
npm run check          # syntax-check all JS via `node --check` (this repo's only "test"/lint)
```

There is no build step, bundler, test framework, or linter. `npm run check` is the full verification suite — run it after editing any `.js` file. Load the extension via `chrome://extensions` → Developer mode → Load unpacked → select this repo folder.

## Architecture

The system is a **polling relay**, not a socket connection. Three actors communicate only through the bridge's in-memory queue:

1. **`bridge/server.js`** — stateless Node HTTP server holding two in-memory stores: a `commands` FIFO queue and a `results` Map (lost on restart). It never talks to Chrome directly.
2. **`src/background.js`** — the extension service worker. It *polls* `POST /api/next` for queued commands, executes them in the enabled tab via `chrome.scripting.executeScript`, and posts outcomes to `POST /api/result`.
3. **`bridge/client.js`** — CLI that `POST /api/command` then long-polls `GET /api/result/:id` (30s timeout, 500ms interval).

Command lifecycle: client/HTTP enqueues → background polls and dequeues (`takeCommandFor`) → executes in tab → posts result keyed by command `id` → client retrieves by `id`. The command `id` is the correlation key end to end.

### Keepalive drives polling
MV3 service workers die when idle, so polling can't run on a `setInterval` in the worker. Instead `src/keepalive.js` is injected into the enabled tab (via `executeScript`) and posts a `tick` message every 1s over a long-lived `runtime.connect` port named `agent-tab-bridge-keepalive`. Each tick wakes the worker, which calls `pollBridge` (throttled to once per 750ms per tab). This is why only an *open, enabled* tab can be bridged — close it and polling stops.

A full document load wipes the injected keepalive, so `chrome.tabs.onUpdated` re-injects it on `status === "complete"` to keep polling alive across reloads. (Same-document SPA navigations via `pushState` don't reload the document, so the keepalive survives them untouched.)

### Multiple tabs & command routing
Several tabs can be bridged at once; each injects its own keepalive and polls with its own `tabId`. `chrome.tabs.onUpdated` auto-disables a tab **only when it navigates off the allowlist** (otherwise it re-injects the keepalive, see above), and `onRemoved` cleans up. Disabling posts a `tab-disabled` result back to the bridge, which drops that tab from `clients`.

Because multiple tabs poll the same queue, a command carries an optional target `tabId`. `takeCommandFor(tabId)` hands a polling tab the first command **targeted at it or left untargeted** — it scans rather than shifting the head, so a command for one tab can't block another's. `bridge/client.js` resolves the target before enqueuing: explicit `--tab <id>`, else the sole live tab, else it errors and lists them (`node client.js tabs`). Untargeted commands (e.g. raw `curl`) go to whichever tab polls first. The server tracks live tabs in `clients` keyed by `tabId` (not `clientId` — the extension shares one `clientId` across tabs), pruned after `CLIENT_TTL_MS`. Each enabled tab shows a badge with the bridged-tab count (non-enabled tabs show none); the popup lists them.

### Command types (keep these three in sync)
`eval`, `snapshot`, `screenshot`, `ping` are validated/handled in **three** places — adding or changing one means editing all:
- `bridge/server.js` `queueCommand` (the `type` allowlist + validation)
- `bridge/client.js` `buildCommand` (CLI arg parsing)
- `src/background.js` `executeCommand` (actual execution)

`eval` runs in the `MAIN` world by default (`world: "ISOLATED"` opt-in). User code is run via `(0, eval)(source)` inside `runUserCode`, and results are serialized: `Element`s become summaries, functions become source strings, everything else goes through `JSON.parse(JSON.stringify(...))`. Non-serializable values are stringified — eval results must be serializable.

## Configuration (single source of truth)

`config.json` (gitignored; `config.example.json` is the committed template) is read by **both** the Node side and the extension. `bridge/config.js` loads it via `fs` for `server.js`/`client.js`; the service worker loads it via `fetch(chrome.runtime.getURL("config.json"))` in `loadConfig()`. Both fall back to `config.example.json`, then baked-in defaults. Fields: `host`, `port`, `bridgeUrl`, `allowlist`, `allowedOrigins`, `token`.

**The one thing config.json can't drive:** MV3 reads `manifest.json` `host_permissions` statically at load time. `npm run sync-manifest` (`scripts/sync-manifest.js`) regenerates it from `allowlist` + the localhost entries. Run it after changing the allowlist, then reload the extension. `host_permissions` must stay a superset of the runtime allowlist.

The options page (`src/options.js`/`.html`) is **read-only** — it displays the loaded config; there is no `saveSettings`. Only `clientId` lives in `chrome.storage.local` (generated per install).

## Safety Model (do not weaken without explicit instruction)

- Disabled by default; enablement is per active tab via the popup.
- URL allowlist is enforced by `isUrlAllowed`/`matchesPattern` before a tab can be enabled and on every navigation. Patterns are Chrome-style match patterns (`scheme://host/path`): the **host is matched structurally** against the parsed hostname (`*.` = that domain or any subdomain), while scheme/path use `*` wildcards. This deliberately prevents a crafted path (e.g. `/.uipath.co/`) from spoofing an allowed host — don't revert to matching `*` against the whole URL string.
- **CORS:** `setCorsHeaders` reflects `Access-Control-Allow-Origin` only when the request `Origin` matches a `config.allowedOrigins` pattern via `matchesOrigin` (structural host match, empty by default → no cross-origin browser access). Never reintroduce `*`.
- **Auth:** if `config.token` (or `AGENT_TAB_BRIDGE_TOKEN`) is set, `isAuthorized` requires `Authorization: Bearer <token>` on every endpoint except `/health`, compared with `crypto.timingSafeEqual`. The extension and CLI send it automatically (`authHeaders`). Empty token = unauthenticated mode (server warns on startup).

## HTTP API (bridge/server.js)

- `GET /health` — queue/result counts (the only unauthenticated endpoint)
- `POST /api/command` — enqueue a command (used by client + external callers)
- `POST /api/next` — background dequeues next command; also registers the caller in `clients`
- `POST /api/result` / `GET /api/results` / `GET /api/result/:id` — write/read results
- `GET /api/clients` — last-seen bridge clients

Env overrides (otherwise from config): `AGENT_TAB_BRIDGE_HOST`, `AGENT_TAB_BRIDGE_PORT`, `AGENT_TAB_BRIDGE_TOKEN` (server); `AGENT_TAB_BRIDGE_URL`, `AGENT_TAB_BRIDGE_TOKEN` (client).

## Conventions

- CommonJS Node (`require`), no dependencies — Node built-ins only (`node:http`, `node:crypto`, `node:fs`, `node:path`).
- Results follow a `{ ok: true, value }` / `{ ok: false, error: { name, message, stack } }` shape throughout; preserve it.
