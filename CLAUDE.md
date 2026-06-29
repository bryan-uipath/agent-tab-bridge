# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A local-first Chromium (Manifest V3) extension plus a local Node HTTP bridge that lets local tooling inspect or run JavaScript in **one** explicitly opted-in browser tab. The user is already authenticated in their normal profile; access is opt-in per active tab and disabled by default.

## Commands

```bash
npm run bridge   # start the local bridge server (node bridge/server.js) on http://127.0.0.1:3107
npm run check    # syntax-check all JS via `node --check` (this repo's only "test"/lint)
```

There is no build step, bundler, test framework, or linter. `npm run check` is the full verification suite — run it after editing any `.js` file. Load the extension via `chrome://extensions` → Developer mode → Load unpacked → select this repo folder.

## Architecture

The system is a **polling relay**, not a socket connection. Three actors communicate only through the bridge's in-memory queue:

1. **`bridge/server.js`** — stateless Node HTTP server holding two in-memory stores: a `commands` FIFO queue and a `results` Map (lost on restart). It never talks to Chrome directly.
2. **`src/background.js`** — the extension service worker. It *polls* `POST /api/next` for queued commands, executes them in the enabled tab via `chrome.scripting.executeScript`, and posts outcomes to `POST /api/result`.
3. **`bridge/client.js`** — CLI that `POST /api/command` then long-polls `GET /api/result/:id` (30s timeout, 500ms interval).

Command lifecycle: client/HTTP enqueues → background polls and dequeues (`commands.shift()`) → executes in tab → posts result keyed by command `id` → client retrieves by `id`. The command `id` is the correlation key end to end.

### Keepalive drives polling
MV3 service workers die when idle, so polling can't run on a `setInterval` in the worker. Instead `src/keepalive.js` is injected into the enabled tab (via `executeScript`) and posts a `tick` message every 1s over a long-lived `runtime.connect` port named `agent-tab-bridge-keepalive`. Each tick wakes the worker, which calls `pollBridge` (throttled to once per 750ms per tab). Disabling the tab or navigating it tears this down. This is why only an *open, enabled* tab can be bridged — close it and polling stops.

### Single-tab invariant
`enableTab` disables any other enabled tab first — at most one tab is bridged at a time. `chrome.tabs.onUpdated` (status `loading`) auto-disables on navigation, and `onRemoved` cleans up. Disabling posts a `tab-disabled` result back to the bridge.

### Command types (keep these three in sync)
`eval`, `snapshot`, `screenshot`, `ping` are validated/handled in **three** places — adding or changing one means editing all:
- `bridge/server.js` `queueCommand` (the `type` allowlist + validation)
- `bridge/client.js` `buildCommand` (CLI arg parsing)
- `src/background.js` `executeCommand` (actual execution)

`eval` runs in the `MAIN` world by default (`world: "ISOLATED"` opt-in). User code is run via `(0, eval)(source)` inside `runUserCode`, and results are serialized: `Element`s become summaries, functions become source strings, everything else goes through `JSON.parse(JSON.stringify(...))`. Non-serializable values are stringified — eval results must be serializable.

## Safety Model (do not weaken without explicit instruction)

- Disabled by default; enablement is per active tab via the popup.
- `bridgeUrl` is validated in `saveSettings` to be `http://127.0.0.1:` or `http://localhost:` only.
- URL allowlist (default `https://alpha.uipath.com/*`, `https://*.uipath.co/*`, `https://*.uipath-dev.com/*`) is enforced by `isUrlAllowed`/`globMatches` before a tab can be enabled. Patterns are glob-style (`*` → `.*`), anchored start-to-end.
- These constants live in two spots that must agree: `host_permissions` in `manifest.json` and `DEFAULT_SETTINGS` in `src/background.js`. Settings persist in `chrome.storage.local` (`bridgeUrl`, `allowlist`, `clientId`).

## HTTP API (bridge/server.js)

- `GET /health` — queue/result counts
- `POST /api/command` — enqueue a command (used by client + external callers)
- `POST /api/next` — background dequeues next command; also registers the caller in `clients`
- `POST /api/result` / `GET /api/results` / `GET /api/result/:id` — write/read results
- `GET /api/clients` — last-seen bridge clients

Config via env: `AGENT_TAB_BRIDGE_HOST`, `AGENT_TAB_BRIDGE_PORT` (server); `AGENT_TAB_BRIDGE_URL` (client).

## Conventions

- CommonJS Node (`require`), no dependencies — Node built-ins only (`node:http`, `node:crypto`).
- Results follow a `{ ok: true, value }` / `{ ok: false, error: { name, message, stack } }` shape throughout; preserve it.
