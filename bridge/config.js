const fs = require("node:fs");
const path = require("node:path");

const DEFAULTS = {
  host: "127.0.0.1",
  port: 3107,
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
  allowedOrigins: [],
  token: "",
  overrides: [],
};

// Single source of truth shared by the bridge server and CLI. config.json is
// gitignored and may hold a token; config.example.json is the committed
// template. Falls back to baked-in defaults if neither file is present.
function loadConfig() {
  const root = path.join(__dirname, "..");

  for (const name of ["config.json", "config.example.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
      return { ...DEFAULTS, ...parsed };
    } catch {
      // Try the next candidate.
    }
  }

  return { ...DEFAULTS };
}

module.exports = { loadConfig, DEFAULTS };
