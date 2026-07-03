#!/usr/bin/env node

const { loadConfig } = require("./config");

const config = loadConfig();
const baseUrl = process.env.AGENT_TAB_BRIDGE_URL || config.bridgeUrl;
const token = process.env.AGENT_TAB_BRIDGE_TOKEN || config.token || "";
const { tab: targetTab, args } = parseArgs(process.argv.slice(2));
const [type, ...rest] = args;

main().catch((error) => {
  console.error(error.message || String(error));
  process.exitCode = 1;
});

async function main() {
  if (!type || type === "help" || type === "--help") {
    printHelp();
    return;
  }

  if (type === "tabs") {
    await listTabs();
    return;
  }

  const command = buildCommand(type, rest);
  command.tabId = await resolveTarget(targetTab);

  const queued = await postJson("/api/command", command);
  const id = queued.command.id;
  const result = await waitForResult(id);

  console.log(JSON.stringify(result.result, null, 2));
}

function parseArgs(argv) {
  const args = [];
  let tab;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tab") {
      tab = parseTabId(argv[++i]);
    } else if (argv[i].startsWith("--tab=")) {
      tab = parseTabId(argv[i].slice("--tab=".length));
    } else {
      args.push(argv[i]);
    }
  }

  return { tab, args };
}

function parseTabId(value) {
  const id = Number(value);

  if (!Number.isInteger(id)) {
    throw new Error(`--tab requires an integer tab id (got ${value ?? "nothing"}).`);
  }

  return id;
}

// Pick the tab a command runs in: an explicit --tab, else the sole enabled tab.
// With several tabs enabled and no --tab, refuse and list them.
async function resolveTarget(explicit) {
  if (explicit != null) {
    return explicit;
  }

  const tabs = await fetchEnabledTabs();

  if (tabs.length === 0) {
    throw new Error("No enabled tab. Open an allowlisted page and click Enable in the extension popup.");
  }

  if (tabs.length === 1) {
    return tabs[0].tabId;
  }

  const list = tabs.map((tab) => `  --tab ${tab.tabId}  ${tab.title || tab.url}`).join("\n");
  throw new Error(`Multiple tabs are enabled; pass --tab <id>:\n${list}`);
}

async function fetchEnabledTabs() {
  const response = await fetch(`${trimSlash(baseUrl)}/api/clients`, { headers: authHeaders() });
  const json = await response.json();

  if (!response.ok || !json.ok) {
    throw new Error(json.error?.message || `Request failed with ${response.status}.`);
  }

  return (json.clients || [])
    .filter((client) => typeof client.tabId === "number")
    .map((client) => ({ tabId: client.tabId, url: client.url || "", title: client.title || "" }));
}

async function listTabs() {
  const tabs = await fetchEnabledTabs();

  if (tabs.length === 0) {
    console.log("No enabled tabs.");
    return;
  }

  for (const tab of tabs) {
    console.log(`${tab.tabId}\t${tab.title || "(no title)"}\t${tab.url}`);
  }
}

function buildCommand(commandType, args) {
  if (commandType === "eval") {
    const cdp = args.includes("--cdp");
    return {
      type: "eval",
      code: args.filter((arg) => arg !== "--cdp").join(" "),
      ...(cdp ? { backend: "cdp" } : {}),
    };
  }

  if (commandType === "storage") {
    return {
      type: "storage",
      includeValues: args.includes("--values"),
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
    const response = await fetch(`${trimSlash(baseUrl)}/api/result/${encodeURIComponent(id)}`, {
      headers: authHeaders(),
    });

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
    headers: { "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify(payload),
  });

  const json = await response.json();

  if (!response.ok || !json.ok) {
    throw new Error(json.error?.message || `Request failed with ${response.status}.`);
  }

  return json;
}

function authHeaders() {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp() {
  console.log(`Usage:
  node bridge/client.js tabs
  node bridge/client.js ping
  node bridge/client.js snapshot
  node bridge/client.js screenshot
  node bridge/client.js storage             # keys + decoded JWTs; add --values for raw values
  node bridge/client.js eval "document.title"   # add --cdp to force the debugger backend

Targeting (when more than one tab is enabled):
  node bridge/client.js --tab <id> snapshot   # id comes from \`tabs\`

Environment:
  AGENT_TAB_BRIDGE_URL   Defaults to http://127.0.0.1:3107`);
}

