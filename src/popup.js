const stateEl = document.querySelector("#state");
const tabEl = document.querySelector("#tab");
const messageEl = document.querySelector("#message");
const overrideEl = document.querySelector("#override");
const tabsEl = document.querySelector("#tabs");
const toggleButton = document.querySelector("#toggle");
const optionsButton = document.querySelector("#options");

refresh();

toggleButton.addEventListener("click", async () => {
  setBusy(true);

  try {
    const status = await chrome.runtime.sendMessage({ type: "toggleActiveTab" });
    render(status);
  } catch (error) {
    renderError(error);
  } finally {
    setBusy(false);
  }
});

optionsButton.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

async function refresh() {
  setBusy(true);

  try {
    const status = await chrome.runtime.sendMessage({ type: "getStatus" });
    render(status);
  } catch (error) {
    renderError(error);
  } finally {
    setBusy(false);
  }
}

function render(status) {
  if (!status?.ok) {
    renderError(status?.error ?? new Error("Unable to read extension status."));
    return;
  }

  stateEl.classList.toggle("enabled", status.enabled);
  stateEl.classList.toggle("blocked", !status.allowed);
  stateEl.textContent = status.enabled ? "Enabled" : status.allowed ? "Ready" : "Blocked";

  tabEl.textContent = status.tab.url || "No active tab URL";
  messageEl.textContent = status.allowed
    ? `Bridge: ${status.bridgeUrl}`
    : "This URL is not in the allowlist.";
  toggleButton.disabled = !status.allowed;
  toggleButton.textContent = status.enabled ? "Disable for this tab" : "Enable for this tab";

  if (status.overridesActive) {
    overrideEl.textContent = `⚠ ${status.overrideCount} script override${status.overrideCount === 1 ? "" : "s"} active — CSP relaxed on this tab`;
  } else if (status.overrideCount > 0) {
    overrideEl.textContent = `${status.overrideCount} override${status.overrideCount === 1 ? "" : "s"} configured (enable this tab to apply)`;
  } else {
    overrideEl.textContent = "";
  }

  renderEnabledTabs(status);
}

function renderEnabledTabs(status) {
  const tabs = status.enabledTabs ?? [];
  tabsEl.replaceChildren();

  if (tabs.length === 0) {
    return;
  }

  const heading = document.createElement("li");
  heading.className = "tabs-heading";
  heading.textContent = `${tabs.length} tab${tabs.length === 1 ? "" : "s"} bridged`;
  tabsEl.appendChild(heading);

  for (const tab of tabs) {
    const item = document.createElement("li");
    item.textContent = tab.title || tab.url || `Tab ${tab.id}`;
    item.title = tab.url;

    if (tab.active) {
      item.classList.add("active");
      item.textContent += "  (this tab)";
    }

    tabsEl.appendChild(item);
  }
}

function renderError(error) {
  stateEl.textContent = "Error";
  stateEl.classList.add("blocked");
  messageEl.textContent = error?.message || String(error);
  toggleButton.disabled = true;
}

function setBusy(isBusy) {
  toggleButton.disabled = isBusy || toggleButton.disabled;
}

