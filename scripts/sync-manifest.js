#!/usr/bin/env node

// Regenerates manifest.json host_permissions from config.json. MV3 reads
// host_permissions statically at load time, so it cannot be driven by the
// runtime config directly; this keeps it derived from the single source.
// Run after editing the config allowlist, then reload the unpacked extension.

const fs = require("node:fs");
const path = require("node:path");
const { loadConfig } = require("../bridge/config");

const LOCALHOST_PERMISSIONS = ["http://127.0.0.1/*", "http://localhost/*"];

const config = loadConfig();
const manifestPath = path.join(__dirname, "..", "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

manifest.host_permissions = [...LOCALHOST_PERMISSIONS, ...config.allowlist];

fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Synced manifest host_permissions from config allowlist (${config.allowlist.length} pattern(s)).`);
