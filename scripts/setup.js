#!/usr/bin/env node

// Creates config.json from config.example.json if it does not already exist.
// config.json is the gitignored, runtime single source of truth.

const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const target = path.join(root, "config.json");
const example = path.join(root, "config.example.json");

if (fs.existsSync(target)) {
  console.log("config.json already exists; leaving it untouched.");
} else {
  fs.copyFileSync(example, target);
  console.log("Created config.json from config.example.json.");
}
