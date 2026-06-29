(() => {
  if (window.__agentTabBridgeKeepalive) {
    return;
  }

  window.__agentTabBridgeKeepalive = true;

  const port = chrome.runtime.connect({ name: "agent-tab-bridge-keepalive" });
  const tabIdPromise = chrome.runtime.sendMessage({ type: "getStatus" });
  let tabId = null;

  tabIdPromise.then((status) => {
    tabId = status?.tab?.id ?? null;
  });

  const timer = window.setInterval(() => {
    if (tabId === null) {
      return;
    }

    try {
      port.postMessage({ type: "tick", tabId });
    } catch {
      window.clearInterval(timer);
      window.__agentTabBridgeKeepalive = false;
    }
  }, 1000);

  port.onDisconnect.addListener(() => {
    window.clearInterval(timer);
    window.__agentTabBridgeKeepalive = false;
  });
})();

