#!/usr/bin/env node

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, timingSafeEqual } = require("node:crypto");
const { loadConfig } = require("./config");

// Local files that override production assets are served from here (see the
// extension's declarativeNetRequest redirect rules).
const overridesDir = path.join(__dirname, "..", "overrides");

const config = loadConfig();
const host = process.env.AGENT_TAB_BRIDGE_HOST || config.host;
const port = Number(process.env.AGENT_TAB_BRIDGE_PORT || config.port);
const allowedOrigins = Array.isArray(config.allowedOrigins) ? config.allowedOrigins : [];
const authToken = process.env.AGENT_TAB_BRIDGE_TOKEN || config.token || "";

const commands = [];
const results = new Map();
const clients = new Map();

// A tab is considered live if it has polled within this window. Polling runs
// roughly once per second, so a tab that closes or is disabled ages out fast.
const CLIENT_TTL_MS = 6000;

const server = http.createServer(async (request, response) => {
  try {
    setCorsHeaders(request, response);

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host}`);

    // /health and /override/ are unauthenticated: the override files are loaded
    // by the page as subresources (a redirected <script>), which can't carry the
    // bearer token.
    const isPublic = url.pathname === "/health" || url.pathname.startsWith("/override/");

    if (!isPublic && !isAuthorized(request)) {
      sendJson(response, 401, { ok: false, error: { message: "Unauthorized." } });
      return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { ok: true, commands: commands.length, results: results.size });
      return;
    }

    if (request.method === "GET" && url.pathname.startsWith("/override/")) {
      serveOverride(url.pathname.slice("/override/".length), response);
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/clients") {
      sendJson(response, 200, { ok: true, clients: activeClients() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/command") {
      const command = await readJson(request);
      const queued = queueCommand(command);
      sendJson(response, 202, { ok: true, command: queued });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/next") {
      const client = await readJson(request);
      rememberClient(client);
      sendJson(response, 200, { ok: true, command: takeCommandFor(client.tabId) });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/result") {
      const result = await readJson(request);
      const id = result.id || randomUUID();
      results.set(id, { ...result, id, receivedAt: new Date().toISOString() });

      if (result.type === "tab-disabled" && typeof result.tabId === "number") {
        clients.delete(result.tabId);
      }

      sendJson(response, 202, { ok: true, id });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/results") {
      sendJson(response, 200, { ok: true, results: [...results.values()] });
      return;
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/result/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/result/".length));
      const result = results.get(id);

      if (!result) {
        sendJson(response, 404, { ok: false, error: { message: "Result not found." } });
        return;
      }

      sendJson(response, 200, { ok: true, result });
      return;
    }

    sendJson(response, 404, { ok: false, error: { message: "Not found." } });
  } catch (error) {
    sendJson(response, 500, {
      ok: false,
      error: {
        name: error.name || "Error",
        message: error.message || String(error),
      },
    });
  }
});

server.listen(port, host, () => {
  console.log(`Agent Tab Bridge listening at http://${host}:${port}`);

  if (!authToken) {
    console.warn("Warning: no token set in config.json. The bridge accepts commands without authentication.");
  }
});

function isAuthorized(request) {
  if (!authToken) {
    return true;
  }

  const header = request.headers.authorization || "";
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const expected = Buffer.from(authToken);
  const actual = Buffer.from(provided);

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function queueCommand(command) {
  if (!command || typeof command !== "object") {
    throw new Error("Command must be a JSON object.");
  }

  if (!["eval", "snapshot", "screenshot", "storage", "ping"].includes(command.type)) {
    throw new Error("Command type must be eval, snapshot, screenshot, storage, or ping.");
  }

  if (command.type === "eval" && typeof command.code !== "string") {
    throw new Error("Eval command requires a code string.");
  }

  if (command.tabId != null && typeof command.tabId !== "number") {
    throw new Error("Command tabId must be a number.");
  }

  const queued = {
    id: command.id || randomUUID(),
    type: command.type,
    code: command.code,
    world: command.world === "ISOLATED" ? "ISOLATED" : "MAIN",
    backend: command.backend === "cdp" ? "cdp" : undefined,
    includeValues: command.includeValues === true || undefined,
    tabId: command.tabId ?? null,
    createdAt: new Date().toISOString(),
  };

  commands.push(queued);
  return queued;
}

// Return the next command for a polling tab: the first one targeted at this tab
// or left untargeted. Scanning (not just shifting the head) prevents a command
// aimed at one tab from blocking commands for the others.
function takeCommandFor(tabId) {
  const index = commands.findIndex((command) => command.tabId == null || command.tabId === tabId);
  return index === -1 ? null : commands.splice(index, 1)[0];
}

// Keyed by tabId so every enabled tab is tracked separately (the extension
// shares one clientId across tabs). Stale entries are pruned on read.
function rememberClient(client) {
  if (typeof client?.tabId !== "number") {
    return;
  }

  clients.set(client.tabId, {
    ...client,
    lastSeenAt: new Date().toISOString(),
  });
}

function activeClients() {
  const now = Date.now();

  for (const [tabId, client] of clients) {
    if (now - Date.parse(client.lastSeenAt) > CLIENT_TTL_MS) {
      clients.delete(tabId);
    }
  }

  return [...clients.values()];
}

async function readJson(request) {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString("utf8");
  return text.trim() ? JSON.parse(text) : {};
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload, null, 2));
}

// Serve a local override file. The path is resolved inside overridesDir and
// rejected if it escapes (path traversal). ACAO is `*` here because these are
// the user's own dev files loaded cross-origin by the page; no bridge data is
// exposed. `no-store` so edits are picked up on the next reload.
function serveOverride(relativePath, response) {
  const resolved = path.resolve(overridesDir, decodeURIComponent(relativePath));

  if (resolved !== overridesDir && !resolved.startsWith(overridesDir + path.sep)) {
    sendJson(response, 403, { ok: false, error: { message: "Forbidden." } });
    return;
  }

  fs.readFile(resolved, (error, data) => {
    if (error) {
      sendJson(response, 404, { ok: false, error: { message: "Override not found." } });
      return;
    }

    response.writeHead(200, {
      "content-type": overrideContentType(resolved),
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    response.end(data);
  });
}

function overrideContentType(file) {
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json") || file.endsWith(".map")) return "application/json; charset=utf-8";
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  return "application/octet-stream";
}

function setCorsHeaders(request, response) {
  const origin = request.headers.origin;

  if (origin && allowedOrigins.some((pattern) => matchesOrigin(pattern, origin))) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "origin");
  }

  response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type");
}

// Match an Origin header (scheme://host[:port], no path) against an allowlist
// pattern. The host is matched structurally so `*` can't cross a `.` boundary
// and reach an attacker-controlled parent domain.
function matchesOrigin(pattern, origin) {
  const patternMatch = /^(\*|https?):\/\/(.+)$/.exec(pattern);
  const originMatch = /^(https?):\/\/(.+)$/.exec(origin);

  if (!patternMatch || !originMatch) {
    return false;
  }

  const [, patternScheme, patternHost] = patternMatch;
  const [, originScheme, originHost] = originMatch;

  if (patternScheme !== "*" && patternScheme !== originScheme) {
    return false;
  }

  if (patternHost === "*") {
    return true;
  }

  if (patternHost.startsWith("*.")) {
    const base = patternHost.slice(2);
    return originHost === base || originHost.endsWith(`.${base}`);
  }

  return originHost === patternHost;
}

