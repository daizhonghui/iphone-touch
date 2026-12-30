#!/usr/bin/env bash
# 把「手机触控板」打包成可双击运行的 macOS 应用，并产出 .dmg
#
# 产物：
#   dist/手机触控板.app
#   dist/PhoneTouch-<version>.dmg
#
# 没有 Apple 开发者证书时走 ad-hoc 签名（codesign --sign -）：
# 能在本机运行，但别人第一次打开需要手动放行（见 README）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="手机触控板"
EXECUTABLE="PhoneTouch"
BUNDLE_ID="com.phonetouchpad.app"
VERSION="$(node -p "require('$ROOT/package.json').version")"
DIST="$ROOT/dist"
APP="$DIST/$APP_NAME.app"
CONTENTS="$APP/Contents"
RES="$CONTENTS/Resources"
DMG="$DIST/PhoneTouch-$VERSION.dmg"

echo "› 版本 $VERSION"
echo "› 清理旧产物"
rm -rf "$APP" "$DMG"
mkdir -p "$CONTENTS/MacOS" "$RES/bin" "$DIST"

# ---------- 1. 原生 helper（CGEvent 注入 + 应用/窗口管理） ----------
bash "$ROOT/bin/build-helper.sh"
cp "$ROOT/native/touchpad-helper" "$RES/bin/touchpad-helper"
chmod +x "$RES/bin/touchpad-helper"

# ---------- 2. 内置 Node 运行时（用户不需要自己装 Node） ----------
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "✗ 找不到 node，无法打包内置运行时" >&2
  exit 1
fi
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"
echo "› 内置运行时：$NODE_BIN ($(node -v))"
cp "$NODE_BIN" "$RES/bin/node"
chmod +x "$RES/bin/node"

# ---------- 3. 服务代码（保持仓库目录结构，服务端按 __dirname/.. 解析路径） ----------
mkdir -p "$RES/app"
cp -R "$ROOT/server" "$RES/app/server"
cp -R "$ROOT/public" "$RES/app/public"
cp "$ROOT/package.json" "$RES/app/package.json"
mkdir -p "$RES/app/native"
cp "$ROOT/native/touchpad-helper" "$RES/app/native/touchpad-helper"

# 只带运行期真正需要的依赖（ws 用于 WebSocket，qrcode-terminal 用于终端二维码）
mkdir -p "$RES/app/node_modules"
for dep in ws qrcode-terminal; do
  cp -R "$ROOT/node_modules/$dep" "$RES/app/node_modules/$dep"
done

# ---------- 4. 编译 SwiftUI 外壳 ----------
echo "› 编译应用外壳"
swiftc -parse-as-library -swift-version 5 -O \
  -o "$CONTENTS/MacOS/$EXECUTABLE" \
  "$ROOT/app/TouchpadApp.swift" "$ROOT/app/ServiceController.swift" \
  -framework SwiftUI -framework AppKit -framework CoreImage -framework ApplicationServices
chmod +x "$CONTENTS/MacOS/$EXECUTABLE"

# ---------- 5. 应用图标 ----------
ICONSET="$(mktemp -d)/AppIcon.iconset"
mkdir -p "$ICONSET"
SRC_ICON="$ROOT/public/icon-512.png"
emit_icon() {
  sips -z "$1" "$1" "$SRC_ICON" --out "$ICONSET/$2" >/dev/null
}
emit_icon 16   icon_16x16.png
emit_icon 32   icon_16x16@2x.png
emit_icon 32   icon_32x32.png
emit_icon 64   icon_32x32@2x.png
emit_icon 128  icon_128x128.png
emit_icon 256  icon_128x128@2x.png
emit_icon 256  icon_256x256.png
emit_icon 512  icon_256x256@2x.png
emit_icon 512  icon_512x512.png
emit_icon 1024 icon_512x512@2x.png
iconutil -c icns "$ICONSET" -o "$RES/AppIcon.icns"
rm -rf "$(dirname "$ICONSET")"

# ---------- 6. Info.plist ----------
cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key>
	<string>$APP_NAME</string>
	<key>CFBundleDisplayName</key>
	<string>$APP_NAME</string>
	<key>CFBundleIdentifier</key>
	<string>$BUNDLE_ID</string>
	<key>CFBundleExecutable</key>
	<string>$EXECUTABLE</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon</string>
	<key>CFBundleVersion</key>
	<string>$VERSION</string>
	<key>CFBundleShortVersionString</key>
	<string>$VERSION</string>
	<key>LSMinimumSystemVersion</key>
	<string>13.0</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.utilities</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSPrincipalClass</key>
	<string>NSApplication</string>
	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSAllowsLocalNetworking</key>
		<true/>
	</dict>
	<key>NSLocalNetworkUsageDescription</key>
	<string>手机需要通过局域网连接这台 Mac 来充当触控板。</string>
	<key>NSHumanReadableCopyright</key>
	<string>本地工具，未签名分发</string>
</dict>
</plist>
PLIST

# ---------- 7. ad-hoc 签名（无开发者证书，仅供本机/自用分发） ----------
# 先逐个签嵌套二进制，再签外壳（不用 --deep）：
# 这样 helper 的 identifier 保持稳定（否则会变成 touchpad-helper-<hash>），
# 也保证 bin/ 与 app/native/ 两份 helper 的 CDHash 一致，TCC 里少一条记录。
echo "› ad-hoc 签名"
codesign --force --sign - "$RES/bin/node"
# 显式指定 identifier：否则 swiftc 链接期自动签的名字带着构建路径哈希后缀，
# 每次重编都变，TCC 里会累积一堆看似相同的「touchpad-helper」记录
codesign --force --sign - -i touchpad-helper "$RES/bin/touchpad-helper"
codesign --force --sign - -i touchpad-helper "$RES/app/native/touchpad-helper"
codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"
echo "› 当前 CDHash（重装后授权失效就把它贴给用户对照）"
codesign -dv --verbose=2 "$APP" 2>&1 | grep -E "^(CDHash|Identifier)" | sed 's/^/  /'
codesign -dv --verbose=2 "$RES/app/native/touchpad-helper" 2>&1 | grep -E "^(CDHash|Identifier)" | sed 's/^/  /'

# ---------- 8. 产出 .dmg ----------
echo "› 生成 dmg"
STAGE="$(mktemp -d)"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$STAGE" -ov -format UDZO "$DMG"
rm -rf "$STAGE"

echo ""
echo "✓ 打包完成"
echo "  App: $APP  ($(du -sh "$APP" | cut -f1))"
echo "  DMG: $DMG  ($(du -sh "$DMG" | cut -f1))"
echo ""
echo "  安装：双击 dmg，把「${APP_NAME}」拖进 Applications。"
echo "  首次打开未签名应用见 README 的放行说明。"
