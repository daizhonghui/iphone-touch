# 手机触控板（phone-touch）

把手机当电脑的触控板：同一 Wi-Fi 下扫码配对，用手机浏览器控制光标、滚动、切换应用、输入文字。手机端是网页，不用装 App；电脑端支持 macOS 13+ 与 Windows 10/11（x64）。

## 截图

电脑端主窗口：配对二维码与已配对设备。

![电脑端主窗口：配对二维码与已配对设备](docs/screenshots/desktop-app.png)

手机端（左：快捷键条收起；右：快捷键展开两行、应用列表展开）：

| 快捷键条收起 | 快捷键展开 |
| --- | --- |
| ![手机端已连接，快捷键条收起](docs/screenshots/phone-collapsed.png) | ![手机端快捷键展开两行，应用列表展开](docs/screenshots/phone-expanded.png) |

## 特性

- **触控与手势**：单指移动、轻点左键、连点双击、双指轻点右键、长按拖拽、双指惯性滚动、三指切换桌面 / 调度中心。
- **快捷键条**：回车、Esc、退格（按住连删）、关窗口、撤销、方向键、音量与播放、截屏、锁屏；修饰键按被控端系统显示（`⌘` / `Ctrl`）。
- **文字输入**：用手机输入法或键盘听写输入，发送后直接注入电脑当前光标位置，中文、英文、emoji 都不依赖电脑输入法。
- **应用切换**：列出电脑正在运行的应用（带图标），点一下把对应窗口切到前台。
- **配对与设备管理**：一次性配对 token + 电脑端人工确认，可断开单台连接或移除配对记录。
- **无外部依赖**：手机端不加载任何外部资源、不上报数据。

## 安装

当前版本 **0.2.1**。仓库不提供预编译安装包，按下面方式从源码构建。

### macOS

要求：macOS 13+、Node.js ≥ 18、Xcode Command Line Tools（`xcode-select --install`）。

```bash
git clone <仓库地址> && cd phone-touch
npm install
npm run build:app        # 产出 dist/手机触控板.app 与 dist/*.dmg
```

双击 dmg，把「手机触控板」拖进 Applications（辅助功能授权绑定路径，建议先放好再授权）。产物是 ad-hoc 签名，首次打开会被 Gatekeeper 拦一次：右键图标 →「打开」→ 再点「打开」，或执行 `xattr -dr com.apple.quarantine "/Applications/手机触控板.app"`。

### Windows

要求：Windows 10/11 x64；安装包在 macOS 上交叉构建（Node.js ≥ 18，Apple Silicon 需先装 Rosetta 2）。

```bash
npm install
npm run build:win        # 产物在 dist/setup/
```

安装包会创建桌面与开始菜单快捷方式，并写入两条防火墙入站规则（卸载时自动删除）。未签名，首次运行 SmartScreen 提示时点「更多信息 → 仍要运行」；免安装用户解压 zip 后双击 `PhoneTouch.exe`。

## 快速开始

1. **启动电脑端**：打开「手机触控板」，或用命令行版 `npm start`（默认端口 **8788**，被占用时自动后退）。窗口 / 终端会显示配对二维码和 `http://<电脑IP>:8788/?t=<token>`。
2. **授予辅助功能权限（仅 macOS）**：系统设置 → 隐私与安全性 → 辅助功能，勾选「手机触控板」（命令行版勾选启动 `npm start` 的终端）。没有这个权限，手势能发出但事件会被系统丢弃。
3. **扫码配对**：手机连到与电脑同一个 Wi-Fi，用系统相机扫码或在浏览器输入上面的地址；电脑端确认这台手机（窗口点「允许」，命令行输入 `y`，60 秒未处理按拒绝处理）。手机顶栏出现绿点和电脑名即可使用。

配对 token 一次性有效，用过即换新；配对成功后手机保存会话 token，断线重连不用再扫码。想全屏使用：Safari「分享 → 添加到主屏幕」，Android Chrome「⋮ → 添加到主屏幕」。

## 常用手势

| 手势 | 效果 |
| --- | --- |
| 单指移动 | 光标移动，带速度加速（慢速精细、快滑可划过整屏） |
| 单指轻点 / 连点两下 | 单击 / 双击 |
| 双指轻点 | 右键 |
| 长按 0.5 秒后移动 | 按住左键拖拽，松手结束 |
| 双指滑动 | 垂直 / 水平滚动，带松手惯性，内容跟手 |
| 三指上 / 下滑 | 调度中心 / App Exposé（Windows 均为任务视图） |
| 三指左右滑 | 切换桌面（Windows 为虚拟桌面） |

点触控区右下角 ⌨ 打开文字输入面板；顶栏 ⚙︎ 可调光标与滚动速度。

## 开发与构建

```bash
npm install
npm start          # 启动服务（macOS 首次运行自动用 swiftc 编译 native helper）
npm test           # node --test test/
npm run build:app  # macOS：打包 .app 与 .dmg
npm run build:win  # Windows：在 macOS 上交叉构建安装包与免安装 zip
```

服务默认监听 `0.0.0.0:8788`，可用环境变量 `PORT` 覆盖。`build:win` 默认从 npmmirror 下载 Electron，想走官方源：

```bash
ELECTRON_MIRROR=https://github.com/electron/electron/releases/download/ npm run build:win
```

## 已知限制

- **Windows 未经真机验证**：Windows 侧目前只有单测与静态检查覆盖，`SendInput` 注入、窗口枚举与唤窗、图标提取、NSIS 安装 / 卸载、防火墙规则等未在真实 Windows 上执行过。遇到问题请附 `%APPDATA%\PhoneTouchpad\logs\` 反馈。
- **未签名分发**：macOS 产物为 ad-hoc 签名，Gatekeeper 会拦一次，且重打包后辅助功能授权可能失效；Windows 安装包未签名，会被 SmartScreen 拦一次。
- **手机端是 HTTP**：局域网内非安全上下文，没有 Service Worker 与离线缓存，也无法网页录音 —— 语音输入请用手机键盘自带的听写。
- **必须同一局域网**：手机与电脑需在同一 Wi-Fi 或手机热点下，路由器开启 AP 隔离 / 客户端隔离时无法互访。
- **产物只含构建机架构**：macOS 包内是构建机上的 Node 与原生 helper；Windows 只提供 x64 产物，且只能在 macOS 上构建。

## 许可证

[MIT](LICENSE)
