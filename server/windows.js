'use strict';

// Windows 侧的系统能力桥接。
//
// 和 macOS 的 MacBridge 保持同一套对上层接口（ensureBuilt / start / request / fire /
// stop），区别是这里不再起子进程，而是用 koffi 直接在当前进程里调 Win32：
//   - 鼠标：SendInput（相对位移 / 按键 / 滚轮）
//   - 键盘：SendInput（虚拟键 + 扫描码，一次调用发完整组合键）
//   - 窗口：GetTopWindow + GetWindow(GW_HWNDNEXT) 遍历（等价 EnumWindows）
//   - 唤窗：ShowWindow(SW_RESTORE) + BringWindowToTop + SetForegroundWindow，
//           失败再走 AttachThreadInput，仍失败用 Alt 键解锁前台限制兜底
//   - 图标：PrivateExtractIconsW + GetDIBits → 纯 JS 编码 PNG
const C = require('./win32/constants');
const keys = require('./win32/keys');
const { buildAppList } = require('./win32/apps');

const WHEEL_DELTA = 120;
// 手机端「手指移动多少像素 = 滚轮走一格」：60px 一格，手感接近 macOS 的 pixel 滚动
const SCROLL_PIXELS_PER_NOTCH = 60;

const BUTTONS = {
  left: { down: C.MOUSEEVENTF.LEFTDOWN, up: C.MOUSEEVENTF.LEFTUP },
  right: { down: C.MOUSEEVENTF.RIGHTDOWN, up: C.MOUSEEVENTF.RIGHTUP },
  middle: { down: C.MOUSEEVENTF.MIDDLEDOWN, up: C.MOUSEEVENTF.MIDDLEUP },
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toWheel = (value) => value >>> 0; // 有符号 32 位 → uint32（mouseData 字段无符号）

class WindowsBridge {
  constructor(log = console, options = {}) {
    this.log = log;
    this.platformLabel = 'Windows';
    // Windows 没有「辅助功能」这种一次性授权，权限提示卡片不用出现
    this.requiresAccessibility = false;
    this.api = options.api || null;

    this.pending = { dx: 0, dy: 0 }; // 亚像素余量
    this.scrollAcc = { x: 0, y: 0 };
    this.heldButton = 'none';
  }

  // MARK: - 生命周期（与 MacBridge 对齐）

  /** Windows 不需要编译原生代码；这里只确认 koffi + Win32 能加载成功 */
  ensureBuilt() {
    try {
      this._ensureApi();
      return true;
    } catch (err) {
      this.log.error(`无法加载 Windows 输入层（koffi / Win32）：${err.message}`);
      this.log.error('请确认安装包完整（node_modules/koffi 与 @koromix/koffi-win32-x64 存在）。');
      return false;
    }
  }

  async start() {
    this._ensureApi();
  }

  stop() {
    // 进程内调用，没有子进程需要回收
  }

  _ensureApi() {
    if (this.api) return this.api;
    this.api = require('./win32/api').load();
    return this.api;
  }

  /** 供上层 await 的请求（需要结果：status / apps / activate ...） */
  async request(cmd, args = {}, timeout = 6000) {
    this._ensureApi();
    let timer = null;
    const timeoutGuard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Windows 输入层响应超时: ${cmd}`)), timeout);
      if (timer.unref) timer.unref();
    });
    try {
      const result = await Promise.race([this._handle(cmd, args), timeoutGuard]);
      if (result && result.ok === false) {
        throw new Error(result.error || 'Windows 输入层返回失败');
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 高频输入（move / scroll / click / down / up）不需要回包 */
  fire(cmd, args = {}) {
    if (!this.api) {
      try {
        this._ensureApi();
      } catch {
        return;
      }
    }
    this._handle(cmd, args).catch(() => {});
  }

  // MARK: - 指令分发

  async _handle(cmd, args) {
    switch (cmd) {
      case 'status': return this._status();
      case 'permission': return { ok: true, trusted: true };
      case 'requestPermission': return { ok: true, trusted: true };
      case 'move': return this._move(args.dx || 0, args.dy || 0);
      case 'scroll': return this._scroll(args.dx || 0, args.dy || 0);
      case 'click': return this._click(args.button || 'left', args.count || 1);
      case 'down': return this._button(args.button || 'left', true);
      case 'up': return this._button(args.button || 'left', false);
      case 'key': return this._key(String(args.combo || ''));
      case 'text': return this._text(String(args.text || ''));
      case 'apps': return { ok: true, apps: this._apps() };
      case 'activate': return this._activate(Number(args.pid));
      case 'ping': return { ok: true, pong: true };
      default: return { ok: false, error: `未知指令: ${cmd}` };
    }
  }

  // MARK: - 鼠标

  _inject(inputs) {
    if (inputs.length === 0) return { ok: true };
    try {
      const sent = this.api.sendInput(inputs);
      if (!sent) return { ok: false, error: 'SendInput 未生效（目标窗口权限更高时可能被 UIPI 拦截）' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
    return { ok: true };
  }

  _move(dx, dy) {
    // 与 macOS 一致：累积亚像素余量，攒够 1px 才发事件
    this.pending.dx += Number(dx) || 0;
    this.pending.dy += Number(dy) || 0;

    const stepX = Math.round(this.pending.dx);
    const stepY = Math.round(this.pending.dy);
    if (stepX === 0 && stepY === 0) return { ok: true };
    this.pending.dx -= stepX;
    this.pending.dy -= stepY;

    return this._inject([{
      type: C.INPUT_MOUSE,
      u: { mi: { dx: stepX, dy: stepY, mouseData: 0, dwFlags: C.MOUSEEVENTF.MOVE, time: 0, dwExtraInfo: 0 } },
    }]);
  }

  _scroll(dx, dy) {
    this.scrollAcc.x += Number(dx) || 0;
    this.scrollAcc.y += Number(dy) || 0;

    const inputs = [];
    const notchY = Math.round((this.scrollAcc.y * WHEEL_DELTA) / SCROLL_PIXELS_PER_NOTCH);
    if (notchY !== 0) {
      this.scrollAcc.y -= (notchY * SCROLL_PIXELS_PER_NOTCH) / WHEEL_DELTA;
      // 正的滚轮量 = 内容向上翻（看更早的内容），正好是「手指往下划」的语义
      inputs.push({
        type: C.INPUT_MOUSE,
        u: { mi: { dx: 0, dy: 0, mouseData: toWheel(notchY), dwFlags: C.MOUSEEVENTF.WHEEL, time: 0, dwExtraInfo: 0 } },
      });
    }
    const notchX = Math.round((this.scrollAcc.x * WHEEL_DELTA) / SCROLL_PIXELS_PER_NOTCH);
    if (notchX !== 0) {
      this.scrollAcc.x -= (notchX * SCROLL_PIXELS_PER_NOTCH) / WHEEL_DELTA;
      // 横向滚轮为正 = 内容往左走，手指往右划要取反
      inputs.push({
        type: C.INPUT_MOUSE,
        u: { mi: { dx: 0, dy: 0, mouseData: toWheel(-notchX), dwFlags: C.MOUSEEVENTF.HWHEEL, time: 0, dwExtraInfo: 0 } },
      });
    }
    return this._inject(inputs);
  }

  _click(button, count) {
    const flags = BUTTONS[button] || BUTTONS.left;
    const inputs = [];
    const times = Math.max(1, Number(count) || 1);
    for (let i = 0; i < times; i += 1) {
      inputs.push({
        type: C.INPUT_MOUSE,
        u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: flags.down, time: 0, dwExtraInfo: 0 } },
      });
      inputs.push({
        type: C.INPUT_MOUSE,
        u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: flags.up, time: 0, dwExtraInfo: 0 } },
      });
    }
    const result = this._inject(inputs);
    this.heldButton = 'none';
    return result;
  }

  _button(button, down) {
    const flags = BUTTONS[button] || BUTTONS.left;
    const result = this._inject([{
      type: C.INPUT_MOUSE,
      u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: down ? flags.down : flags.up, time: 0, dwExtraInfo: 0 } },
    }]);
    this.heldButton = down ? button : 'none';
    return result;
  }

  // MARK: - 键盘

  _key(combo) {
    const parsed = keys.parseCombo(combo);
    if (!parsed) return { ok: false, error: `unknown key combo: ${combo}` };

    const scan = (vk) => {
      try {
        return this.api.virtualKeyToScan(vk) & 0xff;
      } catch {
        return 0;
      }
    };

    // 修饰键按下 → 主键按下/抬起 → 修饰键抬起，一次 SendInput 全部注入，
    // 避免中间被别的输入插入导致组合键失效。
    const down = (key) => ({
      type: C.INPUT_KEYBOARD,
      u: {
        ki: {
          wVk: key.vk,
          wScan: scan(key.vk),
          dwFlags: key.extended ? C.KEYEVENTF.EXTENDEDKEY : 0,
          time: 0,
          dwExtraInfo: 0,
        },
      },
    });
    const up = (key) => ({
      type: C.INPUT_KEYBOARD,
      u: {
        ki: {
          wVk: key.vk,
          wScan: scan(key.vk),
          dwFlags: (key.extended ? C.KEYEVENTF.EXTENDEDKEY : 0) | C.KEYEVENTF.KEYUP,
          time: 0,
          dwExtraInfo: 0,
        },
      },
    });

    const inputs = [
      ...parsed.keys.map(down),
      ...parsed.keys.slice().reverse().map(up),
    ];
    return this._inject(inputs);
  }

  /** 把一段文字（含中文）直接打到焦点窗口：KEYEVENTF_UNICODE，不经过输入法 */
  _text(text) {
    if (!text) return { ok: true, chars: 0 };

    const unicode = (unit) => ({
      type: C.INPUT_KEYBOARD,
      u: { ki: { wVk: 0, wScan: unit, dwFlags: C.KEYEVENTF.UNICODE, time: 0, dwExtraInfo: 0 } },
    });
    const unicodeUp = (unit) => ({
      type: C.INPUT_KEYBOARD,
      u: {
        ki: {
          wVk: 0,
          wScan: unit,
          dwFlags: C.KEYEVENTF.UNICODE | C.KEYEVENTF.KEYUP,
          time: 0,
          dwExtraInfo: 0,
        },
      },
    });

    // SendInput 的 wScan 是单个 UTF-16 单元，BMP 之外的字符要拆成代理对
    const units = [];
    for (const character of text) {
      const code = character.codePointAt(0);
      if (code > 0xffff) {
        const offset = code - 0x10000;
        units.push(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
      } else {
        units.push(code);
      }
    }

    const inputs = [];
    for (const unit of units) {
      inputs.push(unicode(unit), unicodeUp(unit));
    }
    const result = this._inject(inputs);
    return result.ok === false ? result : { ok: true, chars: [...text].length };
  }

  // MARK: - 应用与窗口

  _profile(appPid) {
    const exePath = this.api.processImagePath(appPid) || '';
    if (!exePath) return null;
    const description = this.api.fileDescription(exePath);
    return { exePath, description };
  }

  _apps() {
    const records = this.api.enumerateWindows();
    const foregroundHwnd = this.api.foregroundWindow();
    const foreground = foregroundHwnd
      ? { hwnd: foregroundHwnd, appPid: this.api.appPidForWindow(foregroundHwnd) }
      : null;

    const profiles = new Map();
    const profile = (appPid) => {
      if (!profiles.has(appPid)) profiles.set(appPid, this._profile(appPid));
      return profiles.get(appPid);
    };

    const apps = buildAppList(records, {
      selfPids: selfPids(),
      foreground,
      profile,
      icon: (exePath) => this.api.iconBase64(exePath),
    });

    // icon 可能为 null，手机端会用首字母兜底
    return apps.map((app) => ({ ...app, icon: app.icon || null }));
  }

  _frontmost() {
    const hwnd = this.api.foregroundWindow();
    if (!hwnd) return null;
    const appPid = this.api.appPidForWindow(hwnd);
    const profile = this._profile(appPid) || {};
    return {
      pid: appPid,
      name: profile.description || profile.exePath || '',
      bundleId: profile.exePath || '',
    };
  }

  _status() {
    const displays = this.api.virtualScreen();
    const cursor = this.api.cursorPosition();
    const payload = {
      ok: true,
      trusted: true,
      displays,
      cursor: cursor || { x: 0, y: 0 },
      heldButton: this.heldButton,
    };
    const front = this._frontmost();
    if (front) payload.frontmost = front;
    return payload;
  }

  /** 前台是否已经切到目标进程 */
  async _waitForeground(appPid, timeout) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const fg = this.api.foregroundWindow();
      if (fg && this.api.appPidForWindow(fg) === appPid) return true;
      if (Date.now() >= deadline) return false;
      await delay(50);
    }
  }

  async _activate(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: `无效的 pid: ${pid}` };

    const records = this.api.enumerateWindows();
    const owned = records.filter((record) => record.appPid === pid && record.visible && !record.cloaked);
    // 有标题的窗口更像「主窗口」，优先拿它切前台
    owned.sort((a, b) => Number(Boolean(b.title)) - Number(Boolean(a.title)));
    const target = owned[0] || records.find((record) => record.appPid === pid);
    if (!target) return { ok: false, error: `找不到 pid ${pid} 的窗口（可能已经关闭）` };

    const hwnd = target.hwnd;
    if (this.api.isIconic(hwnd)) this.api.showWindow(hwnd, C.SW.RESTORE);
    this.api.bringWindowToTop(hwnd);
    this.api.setForegroundWindow(hwnd);
    if (await this._waitForeground(pid, 400)) return { ok: true, frontmost: this._frontmost() };

    // 前台锁（ForegroundLockTimeout）会忽略非前台进程的 SetForegroundWindow，
    // 把目标线程和当前线程的输入队列临时挂到一起可以绕过。
    const selfThread = this.api.currentThreadId();
    const targetThread = this.api.windowThreadId(hwnd);
    const foregroundHwnd = this.api.foregroundWindow();
    const foregroundThread = foregroundHwnd ? this.api.windowThreadId(foregroundHwnd) : 0;

    try {
      if (foregroundThread && foregroundThread !== selfThread) {
        this.api.attachThreadInput(selfThread, foregroundThread, true);
      }
      if (targetThread && targetThread !== selfThread) {
        this.api.attachThreadInput(selfThread, targetThread, true);
      }
      this.api.setActiveWindow(hwnd);
      this.api.bringWindowToTop(hwnd);
      this.api.setForegroundWindow(hwnd);
    } finally {
      if (targetThread && targetThread !== selfThread) {
        this.api.attachThreadInput(selfThread, targetThread, false);
      }
      if (foregroundThread && foregroundThread !== selfThread) {
        this.api.attachThreadInput(selfThread, foregroundThread, false);
      }
    }
    if (await this._waitForeground(pid, 500)) return { ok: true, frontmost: this._frontmost() };

    // 最后兜底：先注入一次 Alt 键，让系统认为本进程刚有过输入，再抢前台
    this.api.tapAlt();
    this.api.setForegroundWindow(hwnd);
    const ok = await this._waitForeground(pid, 400);
    return ok
      ? { ok: true, frontmost: this._frontmost() }
      : { ok: false, error: `窗口已取消最小化，但没能切到前台：${target.title || target.className}` };
  }
}

/** 自身进程（服务 + Electron 外壳）不参与应用列表 */
function selfPids() {
  const pids = new Set([process.pid]);
  const parent = Number(process.env.TOUCHPAD_PARENT_PID);
  if (Number.isInteger(parent) && parent > 0) pids.add(parent);
  return pids;
}

module.exports = { WindowsBridge, selfPids, SCROLL_PIXELS_PER_NOTCH, WHEEL_DELTA };
