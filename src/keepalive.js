(() => {
  if (window.__agentTabBridgeKeepalive) return;

  // A fresh message wakes a restarted worker without relying on a surviving
  // port. The worker polls independently when Chrome throttles page timers.
  const timer = window.setInterval(async () => {
    try {
      const status = await chrome.runtime.sendMessage({ type: "heartbeat" });
      if (status?.enabled !== false) return;
    } catch {
      // Retry transient disconnects, but stop after an extension reload.
      if (chrome.runtime?.id) return;
    }
    window.clearInterval(timer);
    delete window.__agentTabBridgeKeepalive;
  }, 5000);
  window.__agentTabBridgeKeepalive = timer;
})();
