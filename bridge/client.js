#!/usr/bin/env node

const baseUrl = process.env.AGENT_TAB_BRIDGE_URL || "http://127.0.0.1:3107";
const [type, ...rest] = process.argv.slice(2);

main().catch((error) => {
  console.error(error.message || String(error));
  process.exitCode = 1;
});

async function main() {
  if (!type || type === "help" || type === "--help") {
    printHelp();
    return;
  }

  const command = buildCommand(type, rest);
  const queued = await postJson("/api/command", command);
  const id = queued.command.id;
  const result = await waitForResult(id);

  console.log(JSON.stringify(result.result, null, 2));
}

function buildCommand(commandType, args) {
  if (commandType === "eval") {
    return {
      type: "eval",
      code: args.join(" "),
    };
  }

  if (["snapshot", "screenshot", "ping"].includes(commandType)) {
    return { type: commandType };
  }

  throw new Error(`Unknown command: ${commandType}`);
}

async function waitForResult(id) {
  const started = Date.now();

  while (Date.now() - started < 30000) {
    const response = await fetch(`${trimSlash(baseUrl)}/api/result/${encodeURIComponent(id)}`);

    if (response.status === 200) {
      return response.json();
    }

    await sleep(500);
  }

  throw new Error(`Timed out waiting for result ${id}.`);
}

async function postJson(path, payload) {
  const response = await fetch(`${trimSlash(baseUrl)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  const json = await response.json();

  if (!response.ok || !json.ok) {
    throw new Error(json.error?.message || `Request failed with ${response.status}.`);
  }

  return json;
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp() {
  console.log(`Usage:
  node bridge/client.js ping
  node bridge/client.js snapshot
  node bridge/client.js screenshot
  node bridge/client.js eval "document.title"

Environment:
  AGENT_TAB_BRIDGE_URL   Defaults to http://127.0.0.1:3107`);
}

