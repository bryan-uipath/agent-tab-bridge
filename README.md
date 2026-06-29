# Agent Tab Bridge

Agent Tab Bridge is a local-first Chromium extension for explicitly bridging one allowed browser tab to local agent tooling.

It is designed for workflows where a user is already authenticated in their normal browser profile and wants to temporarily allow local tools to inspect or execute JavaScript in one tab. Access is opt-in per tab from the extension popup.

## Safety Model

- Disabled by default.
- Enablement is per active tab.
- Allowed URL patterns are configurable.
- The default allowlist is:
  - `https://alpha.uipath.com/*`
  - `https://*.uipath.co/*`
  - `https://*.uipath-dev.com/*`
- The bridge URL must be localhost: `http://127.0.0.1:<port>` or `http://localhost:<port>`.
- Commands and results stay on the local machine unless you explicitly forward them elsewhere.

## Install The Extension

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click Load unpacked.
4. Select this repository folder.
5. Open the extension options to adjust the allowlist if needed.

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

