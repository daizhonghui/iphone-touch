#!/usr/bin/env bash
# 编译 macOS 原生 helper（CGEvent 鼠标注入 + 窗口/应用管理）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/native/TouchpadHelper.swift"
OUT="$ROOT/native/touchpad-helper"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "✗ 原生 helper 只支持 macOS" >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "✗ 找不到 swiftc。请先安装 Xcode Command Line Tools：" >&2
  echo "    xcode-select --install" >&2
  exit 1
fi

echo "› 正在编译 $(basename "$SRC") → $(basename "$OUT") ..."
# 不开 -O：首次启动只需要编译几秒，帮助文件只做薄封装，启动开销可忽略。
swiftc -swift-version 5 -o "$OUT" "$SRC" \
  -framework Cocoa \
  -framework ApplicationServices \
  -framework CoreGraphics

chmod +x "$OUT"
echo "✓ 编译完成：$OUT"
