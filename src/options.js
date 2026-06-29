const bridgeUrlInput = document.querySelector("#bridge-url");
const allowlistInput = document.querySelector("#allowlist");
const statusEl = document.querySelector("#status");
const saveButton = document.querySelector("#save");

load();

saveButton.addEventListener("click", async () => {
  statusEl.classList.remove("error");
  statusEl.textContent = "Saving...";

  try {
    const response = await chrome.runtime.sendMessage({
      type: "saveSettings",
      settings: {
        bridgeUrl: bridgeUrlInput.value,
        allowlistText: allowlistInput.value,
      },
    });

    if (!response?.ok) {
      throw new Error(response?.error?.message || "Save failed.");
    }

    statusEl.textContent = "Saved.";
  } catch (error) {
    statusEl.classList.add("error");
    statusEl.textContent = error?.message || String(error);
  }
});

async function load() {
  const response = await chrome.runtime.sendMessage({ type: "getSettings" });

  if (!response?.ok) {
    statusEl.classList.add("error");
    statusEl.textContent = response?.error?.message || "Failed to load settings.";
    return;
  }

  bridgeUrlInput.value = response.settings.bridgeUrl;
  allowlistInput.value = response.settings.allowlist.join("\n");
}

