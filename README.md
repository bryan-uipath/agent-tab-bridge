# Agent Tab Bridge

Agent Tab Bridge is a local-first Chromium extension for explicitly bridging one allowed browser tab to local agent tooling.

It is designed for workflows where a user is already authenticated in their normal browser profile and wants to temporarily allow local tools to inspect or execute JavaScript in one tab. Access is opt-in per tab from the extension popup.

## Safety Model

- Disabled by default.
- Enablement is per active tab.
- Navigating an enabled tab keeps the bridge on only while the destination stays in the allowlist; leaving the allowlist disables it automatically.
- Allowed URL patterns are configurable in `config.json`. The default allowlist is:
  - `https://alpha.uipath.com/*`
  - `https://*.uipath.co/*`
  - `https://*.uipath-dev.com/*`
  - `https://*.atlassian.net/*`
  - `https://*.atlassian.com/*`
  - `https://github.com/*`
  - `https://*.github.com/*`
- The bridge URL must be localhost: `http://127.0.0.1:<port>` or `http://localhost:<port>`.
- The bridge serves CORS headers only to origins you list in `allowedOrigins` (empty by default), so arbitrary websites cannot queue commands.
- Set a `token` in `config.json` to require `Authorization: Bearer <token>` on every bridge request except `/health`. With no token, the bridge runs unauthenticated and warns on startup.
- Commands and results stay on the local machine unless you explicitly forward them elsewhere.

## Configuration

`config.json` is the single source of truth, shared by the local bridge and the extension. It is gitignored (it may hold a token); `config.example.json` is the committed template.

```bash
npm run setup          # create config.json from config.example.json
# edit config.json as needed, then:
npm run sync-manifest  # regenerate manifest.json host_permissions from the allowlist
```

| Field | Used by | Purpose |
| --- | --- | --- |
| `host`, `port` | bridge | Address the server binds to |
| `bridgeUrl` | extension, CLI | Localhost URL the extension and CLI dial |
| `allowlist` | extension | URL patterns a tab must match to be enabled |
| `allowedOrigins` | bridge | Origins allowed to make cross-origin (browser) requests |
| `token` | bridge, extension, CLI | Shared bearer token; empty disables auth |

`manifest.json` `host_permissions` cannot be read from `config.json` at runtime (MV3 reads it statically at load), so `npm run sync-manifest` regenerates it from the allowlist. Run it after changing the allowlist, then reload the unpacked extension.

## Install The Extension

1. Run `npm run setup` to create `config.json`.
2. Open `chrome://extensions`.
3. Enable Developer mode.
4. Click Load unpacked.
5. Select this repository folder.
6. Adjust `config.json` as needed, then run `npm run sync-manifest` and reload the extension. The options page shows the active config read-only.

## Run The Local Bridge

```bash
npm run bridge
```

The bridge listens on `http://127.0.0.1:3107` by default.

## Use It

1. Open an allowed URL in Chrome.
2. Click the Agent Tab Bridge extension button.
3. Click Enable for this tab.
4. Send commands from the local CLI:

```bash
node bridge/client.js ping
node bridge/client.js snapshot
node bridge/client.js eval "document.title"
```

Screenshots return a PNG data URL:

```bash
node bridge/client.js screenshot
```

### Multiple tabs

You can enable more than one tab; the toolbar badge shows how many are bridged and the popup lists them. Commands run in a single tab, so when several are enabled, name one with `--tab <id>`:

```bash
node bridge/client.js tabs                    # list enabled tabs and their ids
node bridge/client.js --tab 433920089 snapshot
```

With exactly one tab enabled the commands above work without `--tab`. With more than one and no `--tab`, the CLI stops and lists the tabs.

## HTTP API

Queue a command:

```bash
curl -sS http://127.0.0.1:3107/api/command \
  -H 'content-type: application/json' \
  -d '{"type":"eval","code":"document.title"}'
```

Read bridge state:

```bash
curl -sS http://127.0.0.1:3107/api/clients
curl -sS http://127.0.0.1:3107/api/results
```

## Command Types

- `ping`: confirms the enabled tab is connected.
- `snapshot`: returns URL, title, ready state, selected text, visible text, and active element summary.
- `screenshot`: returns a visible-tab PNG data URL.
- `eval`: executes JavaScript in the enabled tab. The default execution world is `MAIN`; pass `world: "ISOLATED"` to run in the extension isolated world.

Eval results must be serializable. DOM elements are summarized instead of returned directly.

