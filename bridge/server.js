#!/usr/bin/env node

const http = require("node:http");
const { randomUUID } = require("node:crypto");

const host = process.env.AGENT_TAB_BRIDGE_HOST || "127.0.0.1";
const port = Number(process.env.AGENT_TAB_BRIDGE_PORT || 3107);

const commands = [];
const results = new Map();
const clients = new Map();

const server = http.createServer(async (request, response) => {
  try {
    setCorsHeaders(response);

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host}`);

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
});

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

function setCorsHeaders(response) {
  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type");
}

