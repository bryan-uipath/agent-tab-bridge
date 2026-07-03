const DEFAULT_CONFIG = {
  bridgeUrl: "http://127.0.0.1:3107",
  allowlist: [
    "https://alpha.uipath.com/*",
    "https://*.uipath.co/*",
    "https://*.uipath-dev.com/*",
    "https://*.atlassian.net/*",
    "https://*.atlassian.com/*",
    "https://github.com/*",
    "https://*.github.com/*",
  ],
  token: "",
  overrides: [],
};

const enabledTabs = new Map();
let lastPollByTab = new Map();
let configPromise = null;

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(["clientId"]);

  if (!stored.clientId) {
    await chrome.storage.local.set({ clientId: crypto.randomUUID() });
  }
});

// config.json (gitignored) is the single source of truth, shared with the
// bridge server. It is bundled into the unpacked extension and read at runtime;
// config.example.json is the committed fallback.
function loadConfig() {
  if (!configPromise) {
    configPromise = (async () => {
      for (const name of ["config.json", "config.example.json"]) {
        try {
          const response = await fetch(chrome.runtime.getURL(name));

          if (response.ok) {
            return { ...DEFAULT_CONFIG, ...(await response.json()) };
          }
        } catch {
          // Try the next candidate.
        }
      }

      return { ...DEFAULT_CONFIG };
    })();
  }

  return configPromise;
}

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

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!enabledTabs.delete(tabId)) {
    return;
  }

  lastPollByTab.delete(tabId);
  await updateBadge();
  await refreshOverrideRules();
});

// On service-worker startup, enabledTabs is empty, so clear any dynamic rules
// left over from a previous life to avoid stale overrides.
refreshOverrideRules().catch(() => undefined);

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.status || !enabledTabs.has(tabId)) {
    return;
  }

  const settings = await getSettings();

  if (!isUrlAllowed(tab?.url ?? "", settings.allowlist)) {
    await disableTab(tabId, tab?.windowId);
    return;
  }

  // A full document load wipes the injected keepalive, so re-inject it once the
  // navigation completes. This keeps the bridge enabled across reloads and
  // navigations that stay within the allowlist.
  if (changeInfo.status === "complete") {
    await chrome.scripting
      .executeScript({ target: { tabId }, files: ["src/keepalive.js"] })
      .catch(() => undefined);
  }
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
  const enabledList = await listEnabledTabs();
  const overrideCount = (settings.overrides || []).filter((entry) => entry?.match && entry?.file).length;

  return {
    ok: true,
    tab: {
      id: tab.id,
      url: tab.url ?? "",
      title: tab.title ?? "",
    },
    allowed,
    enabled,
    enabledCount: enabledList.length,
    enabledTabs: enabledList.map((entry) => ({ ...entry, active: entry.id === tab.id })),
    // Overrides are active for a tab only while it's enabled (rules are scoped
    // to enabled tabs and strip CSP), so flag it for the popup warning.
    overrideCount,
    overridesActive: enabled && overrideCount > 0,
    bridgeUrl: settings.bridgeUrl,
    allowlist: settings.allowlist,
  };
}

async function listEnabledTabs() {
  const entries = await Promise.all(
    [...enabledTabs.keys()].map(async (id) => {
      try {
        const tab = await chrome.tabs.get(id);
        return { id, url: tab.url ?? "", title: tab.title ?? "" };
      } catch {
        return { id, url: "", title: "" };
      }
    })
  );

  return entries;
}

async function enableTab(tab) {
  const settings = await getSettings();

  if (!isUrlAllowed(tab.url ?? "", settings.allowlist)) {
    throw new Error("This tab URL is not in the Agent Tab Bridge allowlist.");
  }

  enabledTabs.set(tab.id, { windowId: tab.windowId, startedAt: Date.now() });
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["src/keepalive.js"],
  });
  await updateBadge();
  await refreshOverrideRules();
}

async function disableTab(tabId, windowId) {
  enabledTabs.delete(tabId);
  lastPollByTab.delete(tabId);
  await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined);
  await updateBadge();
  await refreshOverrideRules();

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
    headers: { "content-type": "application/json", ...authHeaders(settings.token) },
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

    if (command.type === "storage") {
      return await executeStorage(tab.id, command);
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

  if (command.backend === "cdp") {
    return evalViaDebugger(tabId, command.code);
  }

  const world = command.world === "ISOLATED" ? "ISOLATED" : "MAIN";
  const [injectionResult] = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func: runUserCode,
    args: [command.code],
  });

  const result = injectionResult?.result ?? { ok: false, error: { message: "No result returned." } };

  // A strict page CSP (no unsafe-eval) blocks eval() in both worlds and
  // surfaces as an EvalError. The debugger API is exempt from page CSP, so
  // retry there instead of failing.
  if (!result.ok && result.error?.name === "EvalError") {
    return evalViaDebugger(tabId, command.code);
  }

  return result;
}

// Evaluate through CDP (chrome.debugger), which bypasses page CSP. Running
// caller-supplied code is this command's purpose; it is gated by the
// local-only bridge and the user's explicit per-tab opt-in. Chrome shows an
// "is debugging this browser" infobar while attached; attach/detach per
// command keeps it transient. Results must survive returnByValue (JSON):
// DOM nodes and functions are rejected by the protocol rather than summarized.
async function evalViaDebugger(tabId, code) {
  const target = { tabId };
  await chrome.debugger.attach(target, "1.3");

  try {
    const response = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });

    if (response.exceptionDetails) {
      const exception = response.exceptionDetails;
      return {
        ok: false,
        error: {
          name: exception.exception?.className || "Error",
          message: exception.exception?.description || exception.text || "Evaluation failed.",
        },
        backend: "cdp",
      };
    }

    return { ok: true, value: response.result?.value, backend: "cdp" };
  } finally {
    await chrome.debugger.detach(target).catch(() => undefined);
  }
}

async function executeStorage(tabId, command) {
  const [injectionResult] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: collectStorage,
    args: [command.includeValues === true],
  });

  return { ok: true, value: injectionResult?.result };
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
    headers: { "content-type": "application/json", ...authHeaders(settings.token) },
    body: JSON.stringify(result),
  });
}

function authHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function getSettings() {
  const config = await loadConfig();
  const stored = await chrome.storage.local.get(["clientId"]);
  const clientId = stored.clientId || crypto.randomUUID();

  if (!stored.clientId) {
    await chrome.storage.local.set({ clientId });
  }

  return {
    bridgeUrl: config.bridgeUrl,
    allowlist: Array.isArray(config.allowlist) ? config.allowlist : DEFAULT_CONFIG.allowlist,
    token: config.token || "",
    overrides: Array.isArray(config.overrides) ? config.overrides : [],
    clientId,
  };
}

function isUrlAllowed(url, allowlist) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  return allowlist.some((pattern) => matchesPattern(pattern, parsed));
}

// Chrome-style match patterns: scheme://host/path. Scheme and path use `*` as a
// wildcard, but the host is matched structurally (against the parsed hostname
// only) so a crafted path like `/.uipath.co/` can't spoof an allowed host.
function matchesPattern(pattern, parsed) {
  const match = /^(\*|https?):\/\/([^/]+)(\/.*)?$/.exec(pattern);

  if (!match) {
    return false;
  }

  const [, scheme, hostPattern, pathPattern = "/*"] = match;

  if (scheme !== "*" && `${scheme}:` !== parsed.protocol) {
    return false;
  }

  if (!matchesHost(hostPattern, parsed.hostname)) {
    return false;
  }

  return globToRegExp(pathPattern).test(parsed.pathname + parsed.search);
}

function matchesHost(hostPattern, hostname) {
  if (hostPattern === "*") {
    return true;
  }

  if (hostPattern.startsWith("*.")) {
    const base = hostPattern.slice(2);
    return hostname === base || hostname.endsWith(`.${base}`);
  }

  return hostname === hostPattern;
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

// Rebuild the declarativeNetRequest rules that map production assets to local
// files. Rules are scoped to enabled tabs via `tabIds` and rebuilt wholesale
// (remove all, add current) so there's no rule-id bookkeeping and no orphans
// after a service-worker restart. Each override adds a redirect to the bridge's
// /override endpoint; each enabled tab also gets a rule stripping CSP, because a
// strict `script-src` would otherwise block the localhost script.
async function refreshOverrideRules() {
  if (!chrome.declarativeNetRequest) {
    return;
  }

  const settings = await getSettings();
  const overrides = (settings.overrides || []).filter((entry) => entry?.match && entry?.file);

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing.map((rule) => rule.id);
  const addRules = [];
  let nextId = 1;

  if (overrides.length > 0) {
    for (const tabId of enabledTabs.keys()) {
      for (const override of overrides) {
        addRules.push({
          id: nextId++,
          priority: 1,
          action: {
            type: "redirect",
            redirect: { url: `${trimSlash(settings.bridgeUrl)}/override/${encodeURI(override.file)}` },
          },
          condition: { urlFilter: override.match, resourceTypes: ["script"], tabIds: [tabId] },
        });
      }

      addRules.push({
        id: nextId++,
        priority: 1,
        action: {
          type: "modifyHeaders",
          responseHeaders: [
            { header: "content-security-policy", operation: "remove" },
            { header: "content-security-policy-report-only", operation: "remove" },
          ],
        },
        condition: { resourceTypes: ["main_frame", "sub_frame"], tabIds: [tabId] },
      });
    }
  }

  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
}

// Show the bridged-tab count as a badge on each enabled tab only. Tabs that
// aren't enabled are never given a badge, so they stay blank.
async function updateBadge() {
  const ids = [...enabledTabs.keys()];
  const text = ids.length ? String(ids.length) : "";

  await chrome.action.setBadgeBackgroundColor({ color: "#137333" });
  await Promise.all(
    ids.map((id) => chrome.action.setBadgeText({ tabId: id, text }).catch(() => undefined))
  );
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

// Injected as a function (not an eval'd string), so it works on pages whose
// CSP forbids unsafe-eval. Values are omitted by default to keep results
// small; JWTs are always decoded since tokens are the usual reason to look.
function collectStorage(includeValues) {
  const jwtRe = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g;

  const decodeJwt = (token) => {
    try {
      return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    } catch {
      return null;
    }
  };

  const sweep = (storage) => {
    const entries = [];

    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      const value = storage.getItem(key) ?? "";
      const entry = { key, length: value.length };
      const jwts = (value.match(jwtRe) || []).map(decodeJwt).filter(Boolean);

      if (jwts.length) {
        entry.jwts = jwts;
      }

      if (includeValues) {
        entry.value = value.slice(0, 4000);
      }

      entries.push(entry);
    }

    return entries;
  };

  return {
    url: location.href,
    localStorage: sweep(localStorage),
    sessionStorage: sweep(sessionStorage),
  };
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
