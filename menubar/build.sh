#!/usr/bin/env bash
# Build AgentTabBridge.app (a menu bar app) from Sources/main.swift.
# MV3 note aside: a GUI app doesn't inherit the shell PATH, so the repo root and
# the node binary path are baked into Info.plist here and read at runtime.
set -euo pipefail

cd "$(dirname "$0")"
REPO="$(cd .. && pwd)"
NODE="$(command -v node)"
APP="AgentTabBridge.app"

if [ -z "$NODE" ]; then
  echo "node not found on PATH" >&2
  exit 1
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"

swiftc -O -swift-version 5 \
  -framework Cocoa -framework ServiceManagement \
  -o "$APP/Contents/MacOS/AgentTabBridge" Sources/main.swift

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Agent Tab Bridge</string>
  <key>CFBundleDisplayName</key><string>Agent Tab Bridge</string>
  <key>CFBundleIdentifier</key><string>com.uipath.agent-tab-bridge</string>
  <key>CFBundleVersion</key><string>0.1.0</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>AgentTabBridge</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>ATBRepoPath</key><string>${REPO}</string>
  <key>ATBNodePath</key><string>${NODE}</string>
</dict>
</plist>
PLIST

echo "Built $APP"
echo "  repo: $REPO"
echo "  node: $NODE"
echo "Run it:  open $APP"
