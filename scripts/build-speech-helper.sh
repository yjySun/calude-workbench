#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

BUNDLE="resources/bin/SpeechHelper.app"
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE/Contents/MacOS"
swiftc -O -swift-version 5 \
  -framework Speech -framework Foundation \
  src/native/speech-helper/main.swift \
  -o "$BUNDLE/Contents/MacOS/speech-helper"
cp src/native/speech-helper/Info.plist "$BUNDLE/Contents/Info.plist"
printf 'APPL????' > "$BUNDLE/Contents/PkgInfo"
