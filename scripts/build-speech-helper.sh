#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

BUNDLE="resources/bin/SpeechHelper.app"
MACOS_DIR="$BUNDLE/Contents/MacOS"
BIN="$MACOS_DIR/speech-helper"
# 与 Electron 45 的最低系统版本保持一致（macOS 13.0）
DEPLOYMENT_TARGET="13.0"

rm -rf "$BUNDLE"
mkdir -p "$MACOS_DIR"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# 分别编译 arm64 与 x86_64，再用 lipo 合并成通用二进制，
# 这样一个 SpeechHelper.app 就能同时运行在 Apple Silicon 和 Intel Mac 上。
for ARCH in arm64 x86_64; do
  swiftc -O -swift-version 5 \
    -target "${ARCH}-apple-macos${DEPLOYMENT_TARGET}" \
    -framework Speech -framework Foundation \
    src/native/speech-helper/main.swift \
    -o "$TMP_DIR/speech-helper-${ARCH}"
done
lipo -create "$TMP_DIR/speech-helper-arm64" "$TMP_DIR/speech-helper-x86_64" -output "$BIN"
lipo -info "$BIN"

cp src/native/speech-helper/Info.plist "$BUNDLE/Contents/Info.plist"
printf 'APPL????' > "$BUNDLE/Contents/PkgInfo"
