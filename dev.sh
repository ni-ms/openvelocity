#!/bin/sh
# Start the OpenVelocity desktop app from this checkout.
#   ./dev.sh         fast, optimised UI
#   ./dev.sh --hot   UI reloads while you edit it (slower)
# Requires: Node.js 22.6+, Rust (cargo). macOS needs Xcode Command Line Tools.
set -e
cd "$(dirname "$0")"
if [ "${1:-}" = --hot ]; then export OV_HOT=1; fi
[ -d engine/node_modules/pngjs ] || (cd engine && npm install)
if [ "$(uname)" = Darwin ] && { [ ! -x build/bin/ax ] || [ native/ax.swift -nt build/bin/ax ] || [ ! -x build/bin/input ] || [ native/input.swift -nt build/bin/input ] || [ ! -x build/bin/capture ] || [ native/capture.swift -nt build/bin/capture ] || [ ! -x build/bin/live ] || [ native/live.swift -nt build/bin/live ] || [ ! -x build/bin/helper ] || [ ! -x build/bin/overlay ]; }; then
  bash setup-mac.sh
fi
# Native mic/speech helper for live mode (macOS).
if [ "$(uname)" = Darwin ] && { [ ! -x engine/bin/ov-listen ] || [ engine/native/listen.swift -nt engine/bin/ov-listen ]; }; then
  mkdir -p engine/bin
  swiftc -O -o engine/bin/ov-listen engine/native/listen.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker engine/native/Info.plist
fi
[ -d app/node_modules ] || (cd app && npm install)
cd app && exec npm run tauri dev
