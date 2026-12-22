#!/bin/bash
set -eu
cd "$(dirname "$0")"
mkdir -p build/bin
src=vendor/plugins/desktop-control/macos
clang -O2 -o build/bin/helper "$src/helper.c" -framework ApplicationServices
clang -O2 -fobjc-arc -o build/bin/overlay "$src/overlay.m" -framework Cocoa -framework QuartzCore
swiftc -O -o build/bin/ax native/ax.swift
swiftc -O -o build/bin/input native/input.swift
# Needs the macOS 14 SDK. Without it, screenshots use the system tool and include our own windows.
swiftc -O -o build/bin/capture native/capture.swift || echo "Skipped the capture helper."
swiftc -O -o build/bin/live native/live.swift || echo "Skipped picture in picture."
if ! command -v cliclick >/dev/null; then HOMEBREW_NO_AUTO_UPDATE=1 brew install cliclick; fi
