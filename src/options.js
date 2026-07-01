const bridgeUrlInput = document.querySelector("#bridge-url");
const allowlistInput = document.querySelector("#allowlist");
const authInput = document.querySelector("#auth");
const statusEl = document.querySelector("#status");

load();

async function load() {
  const response = await chrome.runtime.sendMessage({ type: "getSettings" });

  if (!response?.ok) {
    statusEl.classList.add("error");
    statusEl.textContent = response?.error?.message || "Failed to load settings.";
    return;
  }

  bridgeUrlInput.value = response.settings.bridgeUrl;
  allowlistInput.value = response.settings.allowlist.join("\n");
  authInput.value = response.settings.token ? "Token required" : "None (unauthenticated)";
}
