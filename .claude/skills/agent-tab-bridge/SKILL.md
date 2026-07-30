---
name: agent-tab-bridge
description: Inspect or run JavaScript in the user's already-authenticated browser tab via the local Agent Tab Bridge. Use when a task needs to read live page state, the DOM, selected text, a screenshot, or evaluate JS in a real logged-in session (e.g. an internal app the agent can't reach with its own credentials) — but ONLY after confirming the bridge is running and a tab is enabled. Triggers: "what's on my screen", "read my open tab", "check the page I have open", "run this in my browser", "screenshot my tab".
---

# Agent Tab Bridge

A local Chromium extension + Node bridge that lets you inspect or run JavaScript in browser tabs the user has explicitly opted in. The user is already logged in in their normal profile, so this reaches authenticated internal apps you otherwise can't. Access is opt-in per tab and off by default — you cannot enable a tab yourself; the user does that from the extension popup. One or several tabs can be enabled at once.

Resolve the repository before using repo-local files: follow this skill directory's install symlink to its physical location, then go up three directories. Call that absolute path `AGENT_TAB_BRIDGE_REPO` in the shell commands below. Do not assume a fixed checkout path.

Default bridge URL: `http://127.0.0.1:3107`

## Step 1 — Check availability before anything else

Never assume the bridge is up or a tab is connected. Probe first:

```bash
curl -sS http://127.0.0.1:3107/health          # bridge process alive?
curl -sS http://127.0.0.1:3107/api/clients     # any tab enabled? (look at clients[].url/title)
```

- `/health` fails to connect → the bridge isn't running. Tell the user to run `npm run bridge` in the repo. Do not start it yourself unless asked.
- `/health` ok but `clients` is empty → no live tab. Ask the user to open the page they want to bridge and click **Enable for this tab** in the extension popup.
- One or more clients → you're good. Each entry's `tabId`/`url`/`title` is one bridged tab. If more than one is enabled you must pick which tab a command runs in (see Step 3).

## Step 2 — Auth (only if a token is configured)

If `config.json` in the repo has a non-empty `token`, every request except `/health` needs it:

```bash
TOKEN=$(node -e 'process.stdout.write(require(process.argv[1]).token || "")' "$AGENT_TAB_BRIDGE_REPO/config.json")
# then add:  -H "authorization: Bearer $TOKEN"
```

An unauthenticated request against a token-protected bridge returns `401`. If you see that, load the token as above.

## Step 3 — Send commands

Easiest via the CLI (runs from anywhere; reads config.json for URL + token):

```bash
node "$AGENT_TAB_BRIDGE_REPO/bridge/client.js" ping
node "$AGENT_TAB_BRIDGE_REPO/bridge/client.js" snapshot
node "$AGENT_TAB_BRIDGE_REPO/bridge/client.js" screenshot
node "$AGENT_TAB_BRIDGE_REPO/bridge/client.js" eval "document.title"
```

If more than one tab is enabled, list them and target one by id (with a single enabled tab, `--tab` is optional):

```bash
node "$AGENT_TAB_BRIDGE_REPO/bridge/client.js" tabs           # id, title, url
node "$AGENT_TAB_BRIDGE_REPO/bridge/client.js" --tab <id> snapshot
```

Over HTTP, add `"tabId": <id>` to the command body to target a tab; omit it to let any enabled tab pick it up.

Or over HTTP (enqueue, then poll for the result by id):

```bash
ID=$(curl -sS http://127.0.0.1:3107/api/command -H 'content-type: application/json' \
  -d '{"type":"eval","code":"document.title"}' | node -e "process.stdin.on('data',d=>process.stdout.write(JSON.parse(d).command.id))")
curl -sS "http://127.0.0.1:3107/api/result/$ID"
```

### Command types

| Type | Returns |
| --- | --- |
| `ping` | `{ pong: true, url, title }` — confirms the enabled tab |
| `snapshot` | url, title, readyState, selected text, visible text (truncated), active element summary |
| `screenshot` | `{ dataUrl }` — a PNG data URL of the visible tab |
| `storage` | local/sessionStorage keys + lengths, with any JWTs in the values decoded; `"includeValues": true` (CLI `--values`) adds raw values |
| `eval` | The evaluated JS result (see serialization below) |

`eval` runs in the page's `MAIN` world by default; pass `"world":"ISOLATED"` to run in the extension's isolated world. If the page's CSP forbids `unsafe-eval`, the command automatically retries via the debugger API (CDP), which bypasses page CSP — expect a transient "is debugging this browser" infobar; `"backend":"cdp"` (CLI `--cdp`) forces that path, and CDP results must be JSON-serializable. On the default path, results must be serializable: DOM `Element`s come back as summaries (tag/id/class/text), functions as their source, everything else via `JSON.parse(JSON.stringify(...))`. Return a plain object, not a DOM node.

For token/auth debugging, prefer `storage` over hand-rolled `eval` — it is CSP-proof (function injection, no eval) and already decodes JWTs.

## Script overrides (prototype a code change in prod)

To test a local code change against a real, authenticated page, map a production script to a local file: write the file into `$AGENT_TAB_BRIDGE_REPO/overrides/`, add `{ "match": "<urlFilter>", "file": "<name>" }` to `config.json`'s `overrides`, then ask the user to reload the extension, enable the tab, and reload the page. The extension redirects the request to the bridge and strips CSP on that tab. This **injects code into a live prod session and relaxes CSP** — only do it when the user has asked you to prototype, confirm before enabling, and clear the `overrides` list when done.

## Guardrails

- **Read-first.** Prefer `snapshot`/`eval` reads. Treat anything that mutates page state or submits forms as an outward action — confirm with the user first.
- **Know which tab.** Several tabs may be enabled. With one, commands target it automatically; with more than one, always pass `--tab <id>` (or a `tabId` in the HTTP body) so you act on the tab you mean. Re-check `/api/clients` if unsure.
- **Navigation.** The bridge stays enabled across reloads and navigation until the user disables or closes the tab. Chrome-protected surfaces such as `chrome://` pages cannot be scripted and cause the tab to auto-disable. If commands suddenly 404/time out, re-check availability (Step 1).
- **Don't exfiltrate.** Page contents may be sensitive/authenticated. Use them to answer the task; don't send them anywhere external.
