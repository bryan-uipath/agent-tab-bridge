#!/usr/bin/env node

const http = require("node:http");
const { randomUUID, timingSafeEqual } = require("node:crypto");
const { loadConfig } = require("./config");

const config = loadConfig();
const host = process.env.AGENT_TAB_BRIDGE_HOST || config.host;
const port = Number(process.env.AGENT_TAB_BRIDGE_PORT || config.port);
const allowedOrigins = Array.isArray(config.allowedOrigins) ? config.allowedOrigins : [];
const authToken = process.env.AGENT_TAB_BRIDGE_TOKEN || config.token || "";

const commands = [];
const results = new Map();
const clients = new Map();

const server = http.createServer(async (request, response) => {
  try {
    setCorsHeaders(request, response);

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host}`);

    if (url.pathname !== "/health" && !isAuthorized(request)) {
      sendJson(response, 401, { ok: false, error: { message: "Unauthorized." } });
      return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { ok: true, commands: commands.length, results: results.size });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/clients") {
      sendJson(response, 200, { ok: true, clients: [...clients.values()] });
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
      sendJson(response, 200, { ok: true, command: commands.shift() || null });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/result") {
      const result = await readJson(request);
      const id = result.id || randomUUID();
      results.set(id, { ...result, id, receivedAt: new Date().toISOString() });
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

  if (!["eval", "snapshot", "screenshot", "ping"].includes(command.type)) {
    throw new Error("Command type must be eval, snapshot, screenshot, or ping.");
  }

  if (command.type === "eval" && typeof command.code !== "string") {
    throw new Error("Eval command requires a code string.");
  }

  const queued = {
    id: command.id || randomUUID(),
    type: command.type,
    code: command.code,
    world: command.world === "ISOLATED" ? "ISOLATED" : "MAIN",
    createdAt: new Date().toISOString(),
  };

  commands.push(queued);
  return queued;
}

function rememberClient(client) {
  if (!client?.clientId) {
    return;
  }

  clients.set(client.clientId, {
    ...client,
    lastSeenAt: new Date().toISOString(),
  });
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

