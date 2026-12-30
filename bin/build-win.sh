#!/usr/bin/env bash
# 在 macOS 上打出 Windows 安装包（NSIS .exe）与免安装 zip。
#
# 产物：
#   dist/setup/PhoneTouch-<version>-x64.exe        （NSIS 安装程序）
#   dist/setup/PhoneTouch-<version>-x64.zip        （免安装）
#   dist/setup/win-unpacked/                          （解包目录，排查用）
#   dist/setup/runtime-manifest.json / SHA256SUMS.txt （产物自检清单）
#
# 为什么能跨平台打包：
#   - 服务端调 Win32 走 koffi（Node-API 预编译二进制），打包机不需要 MSVC / mingw
#   - Electron 的 win32-x64 运行时由 electron-builder 直接下载解压
#   - NSIS 用 electron-builder 自带的 makensis（x64，走 Rosetta 2）
#   - win.signAndEditExecutable=false：跳过 rcedit（它需要 wine），因此
#     exe 的资源里没有自定义图标/版本信息；窗口与安装包图标仍然是我们的图标
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./package.json').version")"
OUT="$ROOT/dist/setup"

echo "› 版本 $VERSION"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "✗ 本脚本按「在 macOS 上交叉打包 Windows 产物」编写，请在 macOS 上运行" >&2
  exit 1
fi

# ---------- 1. 依赖 ----------
if [[ ! -d node_modules ]]; then
  echo "› 安装依赖"
  npm install
fi

# koffi 的平台二进制是独立的 optionalDependencies 包：打包机是 macOS 时
# 默认只装了 darwin 版，这里补上 Windows x64 的那份，才能打进安装包。
# 不能直接 npm install（npm 会按 os/cpu 字段拒绝装别的平台），改为下载 tarball 解开。
KOFFI_VERSION="$(node -p "JSON.parse(require('fs').readFileSync('node_modules/koffi/package.json','utf8')).version")"
WIN_PKG="$ROOT/node_modules/@koromix/koffi-win32-x64"
if [[ ! -f "$WIN_PKG/win32_x64/koffi.node" ]]; then
  echo "› 补装 koffi 的 Windows x64 二进制（$KOFFI_VERSION）"
  PACK_DIR="$(mktemp -d)"
  (cd "$PACK_DIR" && npm pack "@koromix/koffi-win32-x64@$KOFFI_VERSION" >/dev/null)
  mkdir -p "$WIN_PKG"
  tar -xzf "$PACK_DIR"/*.tgz -C "$WIN_PKG" --strip-components=1
  test -n "$PACK_DIR" && rm -rf -- "$PACK_DIR"
fi
if [[ ! -f "$WIN_PKG/win32_x64/koffi.node" ]]; then
  echo "✗ 缺少 $WIN_PKG/win32_x64/koffi.node，Windows 版会加载不了 koffi" >&2
  exit 1
fi

# ---------- 2. 图标 ----------
echo "› 生成 Windows 图标"
node bin/make-ico.js

# ---------- 3. 单测（能跑就跑，避免把坏代码打进包） ----------
echo "› 运行跨平台单测"
node --test test/ >/dev/null || {
  echo "✗ 单测失败，先跑 npm test 看清楚再打包" >&2
  exit 1
}

# ---------- 4. 打包 ----------
# Electron 的 win32-x64 运行时约 158 MB，从 GitHub Release 下载在国内网络经常
# 卡在 0 字节（连接建立但不动）。默认走 npmmirror 镜像，想用官方源就自己覆盖：
#   ELECTRON_MIRROR=https://github.com/electron/electron/releases/download/ npm run build:win
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"

echo "› 打包 Windows 产物（NSIS + zip）"
rm -rf "$OUT"
npx electron-builder --win --x64 --publish never

# ---------- 5. 产物自检 ----------
# 有 Windows 机器报过 "Invalid file descriptor to ICU data received."（icudtl.dat
# 读不到）。打包机跑不了 exe，至少要把运行时文件逐个验一遍并生成校验清单。
echo "› 校验产物完整性"
node bin/verify-win-dist.js "$OUT"

# ---------- 6. 结果 ----------
echo ""
echo "✓ 打包完成"
for artifact in "$OUT"/*.exe "$OUT"/*.zip; do
  [[ -f "$artifact" ]] || continue
  echo "  $(basename "$artifact")  ($(du -sh "$artifact" | cut -f1))"
done
echo "  解包目录：$OUT/win-unpacked"
echo ""
echo "  安装包会自动添加防火墙入站规则（TCP 8788 + 程序本身）。"
