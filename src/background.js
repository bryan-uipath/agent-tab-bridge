const DEFAULT_SETTINGS = {
  bridgeUrl: "http://127.0.0.1:3107",
  allowlist: ["https://alpha.uipath.com/*", "https://*.uipath.co/*", "https://*.uipath-dev.com/*"],
};

const enabledTabs = new Map();
let lastPollByTab = new Map();

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(["bridgeUrl", "allowlist", "clientId"]);
  const updates = {};

  if (!stored.bridgeUrl) {
    updates.bridgeUrl = DEFAULT_SETTINGS.bridgeUrl;
  }

  if (!Array.isArray(stored.allowlist)) {
    updates.allowlist = DEFAULT_SETTINGS.allowlist;
  }

  if (!stored.clientId) {
    updates.clientId = crypto.randomUUID();
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "agent-tab-bridge-keepalive") {
    return;
  }

  port.onMessage.addListener(async (message) => {
    if (message?.type !== "tick" || typeof message.tabId !== "number") {
      return;
    }

    if (!enabledTabs.has(message.tabId)) {
      port.disconnect();
      return;
    }

    await pollBridge(message.tabId);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleRuntimeMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: normalizeError(error) }));

  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enabledTabs.delete(tabId);
  lastPollByTab.delete(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "loading" || !enabledTabs.has(tabId)) {
    return;
  }

  await disableTab(tabId, tab?.windowId);
});

async function handleRuntimeMessage(message, sender) {
  if (message?.type === "getStatus") {
    const tab = sender?.tab?.id ? sender.tab : await getActiveTab();
    return getTabStatus(tab);
  }

  if (message?.type === "toggleActiveTab") {
    const tab = await getActiveTab();

    if (enabledTabs.has(tab.id)) {
      await disableTab(tab.id, tab.windowId);
      return getTabStatus(tab);
    }

    await enableTab(tab);
    return getTabStatus(tab);
  }

  if (message?.type === "getSettings") {
    const settings = await getSettings();
    return { ok: true, settings };
  }

  if (message?.type === "saveSettings") {
    await saveSettings(message.settings);
    return { ok: true, settings: await getSettings() };
  }

  return { ok: false, error: { message: "Unknown message type." } };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.id) {
    throw new Error("No active tab found.");
  }

  return tab;
}

async function getTabStatus(tab) {
  const settings = await getSettings();
  const allowed = isUrlAllowed(tab.url ?? "", settings.allowlist);
  const enabled = enabledTabs.has(tab.id);

  return {
    ok: true,
    tab: {
      id: tab.id,
      url: tab.url ?? "",
      title: tab.title ?? "",
    },
    allowed,
    enabled,
    bridgeUrl: settings.bridgeUrl,
    allowlist: settings.allowlist,
  };
}

async function enableTab(tab) {
  const settings = await getSettings();

  if (!isUrlAllowed(tab.url ?? "", settings.allowlist)) {
    throw new Error("This tab URL is not in the Agent Tab Bridge allowlist.");
  }

  for (const [enabledTabId, enabledTab] of enabledTabs.entries()) {
    if (enabledTabId !== tab.id) {
      await disableTab(enabledTabId, enabledTab.windowId);
    }
  }

  enabledTabs.set(tab.id, { windowId: tab.windowId, startedAt: Date.now() });
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["src/keepalive.js"],
  });
  await setBadge(tab.id, "ON", "#137333");
}

async function disableTab(tabId, windowId) {
  enabledTabs.delete(tabId);
  lastPollByTab.delete(tabId);
  await setBadge(tabId, "", "#5f6368");

  if (typeof windowId === "number") {
    await postBridgeResult({
      type: "tab-disabled",
      tabId,
      windowId,
      disabledAt: new Date().toISOString(),
    }).catch(() => undefined);
  }
}

async function pollBridge(tabId) {
  const now = Date.now();
  const lastPoll = lastPollByTab.get(tabId) ?? 0;

  if (now - lastPoll < 750) {
    return;
  }

  lastPollByTab.set(tabId, now);

  const tab = await chrome.tabs.get(tabId);
  const settings = await getSettings();
  const body = {
    clientId: settings.clientId,
    tabId,
    url: tab.url ?? "",
    title: tab.title ?? "",
    enabledAt: enabledTabs.get(tabId)?.startedAt,
  };

  const response = await fetch(`${trimSlash(settings.bridgeUrl)}/api/next`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`Bridge returned ${response.status}.`);
  }

  const payload = await response.json();

  if (!payload.command) {
    return;
  }

  const result = await executeCommand(tab, payload.command);
  await postBridgeResult({
    id: payload.command.id,
    tabId,
    clientId: settings.clientId,
    completedAt: new Date().toISOString(),
    ...result,
  });
}

async function executeCommand(tab, command) {
  try {
    if (command.type === "eval") {
      return await executeEval(tab.id, command);
    }

    if (command.type === "snapshot") {
      return await executeSnapshot(tab.id);
    }

    if (command.type === "screenshot") {
      return await executeScreenshot(tab.windowId);
    }

    if (command.type === "ping") {
      return { ok: true, value: { pong: true, url: tab.url ?? "", title: tab.title ?? "" } };
    }

    return { ok: false, error: { message: `Unsupported command type: ${command.type}` } };
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

async function executeEval(tabId, command) {
  if (typeof command.code !== "string" || command.code.trim().length === 0) {
    return { ok: false, error: { message: "Eval command requires non-empty code." } };
  }

  const world = command.world === "ISOLATED" ? "ISOLATED" : "MAIN";
  const [injectionResult] = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func: runUserCode,
    args: [command.code],
  });

  return injectionResult?.result ?? { ok: false, error: { message: "No result returned." } };
}

async function executeSnapshot(tabId) {
  const [injectionResult] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: collectPageSnapshot,
  });

  return { ok: true, value: injectionResult?.result };
}

async function executeScreenshot(windowId) {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  return { ok: true, value: { dataUrl } };
}

async function postBridgeResult(result) {
  const settings = await getSettings();

  await fetch(`${trimSlash(settings.bridgeUrl)}/api/result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(result),
  });
}

async function getSettings() {
  const stored = await chrome.storage.local.get(["bridgeUrl", "allowlist", "clientId"]);
  const clientId = stored.clientId || crypto.randomUUID();

  if (!stored.clientId) {
    await chrome.storage.local.set({ clientId });
  }

  return {
    bridgeUrl: stored.bridgeUrl || DEFAULT_SETTINGS.bridgeUrl,
    allowlist: Array.isArray(stored.allowlist) ? stored.allowlist : DEFAULT_SETTINGS.allowlist,
    clientId,
  };
}

async function saveSettings(settings) {
  const bridgeUrl = String(settings?.bridgeUrl ?? "").trim();
  const allowlist = String(settings?.allowlistText ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!bridgeUrl.startsWith("http://127.0.0.1:") && !bridgeUrl.startsWith("http://localhost:")) {
    throw new Error("Bridge URL must be a localhost HTTP URL.");
  }

  if (allowlist.length === 0) {
    throw new Error("Allowlist must contain at least one URL pattern.");
  }

  await chrome.storage.local.set({ bridgeUrl, allowlist });
}

function isUrlAllowed(url, allowlist) {
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return false;
  }

  return allowlist.some((pattern) => globMatches(pattern, url));
}

function globMatches(pattern, value) {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

async function setBadge(tabId, text, color) {
  await chrome.action.setBadgeText({ tabId, text });
  await chrome.action.setBadgeBackgroundColor({ tabId, color });
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}

function normalizeError(error) {
  return {
    name: error?.name || "Error",
    message: error?.message || String(error),
    stack: error?.stack,
  };
}

function runUserCode(source) {
  const serialize = (value) => {
    if (value instanceof Element) {
      return {
        type: "Element",
        tagName: value.tagName,
        id: value.id || "",
        className: String(value.className || ""),
        text: (value.innerText || value.textContent || "").slice(0, 1000),
      };
    }

    if (typeof value === "function") {
      return value.toString();
    }

    if (typeof value === "undefined") {
      return { type: "undefined" };
    }

    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return String(value);
    }
  };

  return Promise.resolve()
    .then(() => (0, eval)(source))
    .then((value) => ({ ok: true, value: serialize(value) }))
    .catch((error) => ({
      ok: false,
      error: {
        name: error?.name || "Error",
        message: error?.message || String(error),
        stack: error?.stack,
      },
    }));
}

function collectPageSnapshot() {
  const selection = String(window.getSelection?.() ?? "");
  const visibleText = document.body?.innerText ?? "";

  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    selection,
    visibleText: visibleText.slice(0, 20000),
    activeElement: document.activeElement
      ? {
          tagName: document.activeElement.tagName,
          id: document.activeElement.id || "",
          className: String(document.activeElement.className || ""),
          text: (document.activeElement.innerText || document.activeElement.textContent || "").slice(0, 1000),
        }
      : null,
  };
}
