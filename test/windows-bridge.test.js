'use strict';

// WindowsBridge 的协议行为：用假的 Win32 实现（注入 api）验证，不需要 Windows 机器
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../server/win32/constants');
const { WindowsBridge } = require('../server/windows');

function createFakeApi(options = {}) {
  const state = {
    windows: options.windows || [],
    foreground: options.foreground || 0,
    inputs: [],
    calls: { showWindow: [], setForeground: [], attach: [], tapAlt: 0 },
    sendResult: options.sendResult === undefined ? 1 : options.sendResult,
    canForeground: options.canForeground !== false,
  };

  const api = {
    inputSize: () => 40,
    sendInput: (inputs) => {
      state.inputs.push(...inputs);
      return state.sendResult;
    },
    virtualKeyToScan: (vk) => vk & 0xff,
    cursorPosition: () => ({ x: 100, y: 200 }),
    virtualScreen: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),

    enumerateWindows: () => state.windows,
    windowText: (hwnd) => (state.windows.find((item) => item.hwnd === hwnd) || {}).title || '',
    className: (hwnd) => (state.windows.find((item) => item.hwnd === hwnd) || {}).className || '',
    windowPid: (hwnd) => (state.windows.find((item) => item.hwnd === hwnd) || {}).pid || 0,
    windowThreadId: (hwnd) => 1000 + hwnd,
    windowRect: () => ({ left: 0, top: 0, right: 100, bottom: 100 }),

    foregroundWindow: () => state.foreground,
    isWindow: () => true,
    isIconic: (hwnd) => Boolean((state.windows.find((item) => item.hwnd === hwnd) || {}).iconic),
    showWindow: (hwnd, cmd) => {
      state.calls.showWindow.push([hwnd, cmd]);
      return true;
    },
    bringWindowToTop: () => true,
    setForegroundWindow: (hwnd) => {
      state.calls.setForeground.push(hwnd);
      if (state.canForeground) state.foreground = hwnd;
      return true;
    },
    setActiveWindow: () => 0,
    attachThreadInput: (a, b, on) => {
      state.calls.attach.push([a, b, on]);
      return true;
    },
    currentThreadId: () => 777,
    tapAlt: () => {
      state.calls.tapAlt += 1;
    },
    appPidForWindow: (hwnd) => (state.windows.find((item) => item.hwnd === hwnd) || {}).appPid || 0,

    processImagePath: (pid) => (options.paths || {})[pid] || null,
    fileDescription: (exePath) => (options.descriptions || {})[exePath] || null,
    iconBase64: (exePath) => (options.icons || {})[exePath] || null,
  };

  return { api, state };
}

const silentLog = { info() {}, ok() {}, warn() {}, error() {} };

function window(overrides) {
  return {
    hwnd: 0x10001,
    pid: 1000,
    appPid: 1000,
    className: 'Chrome_WidgetWin_1',
    title: '示例窗口',
    visible: true,
    cloaked: false,
    owner: 0,
    exStyle: 0,
    ...overrides,
  };
}

test('平台标识与权限语义：Windows 不需要辅助功能授权', async () => {
  const { api } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  assert.equal(bridge.platformLabel, 'Windows');
  assert.equal(bridge.requiresAccessibility, false);
  assert.equal(bridge.ensureBuilt(), true);

  const status = await bridge.request('status');
  assert.equal(status.trusted, true);
  assert.equal(status.heldButton, 'none');
  assert.deepEqual(status.cursor, { x: 100, y: 200 });

  const permission = await bridge.request('permission');
  assert.equal(permission.trusted, true);
});

test('移动：亚像素累积，攒够 1px 才发事件', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  bridge.fire('move', { dx: 0.4, dy: 0 });
  assert.equal(state.inputs.length, 0, '不足 1px 不应发事件');

  bridge.fire('move', { dx: 0.4, dy: 0 });
  assert.equal(state.inputs.length, 1);
  assert.equal(state.inputs[0].type, C.INPUT_MOUSE);
  assert.equal(state.inputs[0].u.mi.dx, 1);
  assert.equal(state.inputs[0].u.mi.dwFlags, C.MOUSEEVENTF.MOVE);
});

test('移动：负数方向与大步长', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  bridge.fire('move', { dx: -12.4, dy: 7.6 });
  assert.deepEqual(
    state.inputs.map((input) => [input.u.mi.dx, input.u.mi.dy]),
    [[-12, 8]],
  );
});

test('滚动：60px 一格滚轮，手指下划＝内容下移（正滚轮量）', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  bridge.fire('scroll', { dx: 0, dy: 60 });
  assert.equal(state.inputs.length, 1);
  assert.equal(state.inputs[0].u.mi.dwFlags, C.MOUSEEVENTF.WHEEL);
  assert.equal(state.inputs[0].u.mi.mouseData, 120);

  // 手指上划 → 负滚轮量（uint32 里的补码）
  bridge.fire('scroll', { dx: 0, dy: -60 });
  assert.equal(state.inputs[1].u.mi.mouseData, (-120) >>> 0);
});

test('滚动：按像素比例换算成滚轮量，不足精度会累积', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(simpleLog(), { api });

  bridge.fire('scroll', { dx: 0, dy: 20 });
  assert.equal(state.inputs.length, 1, '20px 就该产生一次平滑滚动');
  assert.equal(state.inputs[0].u.mi.mouseData, 40);

  // 0.4px 不足半个滚轮单位，先攒着
  state.inputs.length = 0;
  bridge.fire('scroll', { dx: 0, dy: 0.2 });
  assert.equal(state.inputs.length, 0);
  bridge.fire('scroll', { dx: 0, dy: 0.4 });
  assert.equal(state.inputs.length, 1);
  assert.equal(state.inputs[0].u.mi.mouseData, 1);
});

test('横向滚动：手指右划＝内容右移（负 HWHEEL）', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  bridge.fire('scroll', { dx: 60, dy: 0 });
  assert.equal(state.inputs[0].u.mi.dwFlags, C.MOUSEEVENTF.HWHEEL);
  assert.equal(state.inputs[0].u.mi.mouseData, (-120) >>> 0);
});

test('点击：一次按下 + 一次抬起，双击发两对', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  bridge.fire('click', { button: 'left', count: 1 });
  assert.deepEqual(state.inputs.map((input) => input.u.mi.dwFlags), [
    C.MOUSEEVENTF.LEFTDOWN,
    C.MOUSEEVENTF.LEFTUP,
  ]);

  state.inputs.length = 0;
  bridge.fire('click', { button: 'left', count: 2 });
  assert.equal(state.inputs.length, 4);
});

test('长按拖拽：down/up 维护按住状态，并在 status 里体现', async () => {
  const { api } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  bridge.fire('down', { button: 'left' });
  assert.equal((await bridge.request('status')).heldButton, 'left');

  bridge.fire('up', { button: 'left' });
  assert.equal((await bridge.request('status')).heldButton, 'none');
});

test('快捷键：cmd+tab 在 Windows 上翻译成 alt+tab，一次注入完整序列', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  bridge.fire('key', { combo: 'cmd+tab' });
  const sequence = state.inputs.map((input) => ({
    vk: input.u.ki.wVk,
    up: Boolean(input.u.ki.dwFlags & C.KEYEVENTF.KEYUP),
  }));

  assert.deepEqual(sequence, [
    { vk: 0x12, up: false }, // Alt 按下
    { vk: 0x09, up: false }, // Tab 按下
    { vk: 0x09, up: true }, // Tab 抬起
    { vk: 0x12, up: true }, // Alt 抬起
  ]);
});

test('快捷键：方向键带扩展键标记，未知组合报错', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  bridge.fire('key', { combo: 'right' });
  assert.equal(state.inputs[0].u.ki.wVk, 0x27);
  assert.ok(state.inputs[0].u.ki.dwFlags & C.KEYEVENTF.EXTENDEDKEY);

  await assert.rejects(() => bridge.request('key', { combo: 'hyper+q' }), /unknown key combo/);
});

test('应用列表：过滤外壳窗口、带图标、前台排最前', async () => {
  const { api } = createFakeApi({
    windows: [
      window({ hwnd: 1, appPid: 1000, title: 'Chrome 标签页' }),
      window({ hwnd: 2, appPid: 2000, title: '记事本', className: 'Notepad' }),
      window({ hwnd: 3, appPid: 3000, className: 'Shell_TrayWnd', title: '任务栏' }),
      window({ hwnd: 4, appPid: 9999, title: '手机触控板', className: 'Chrome_WidgetWin_1' }),
    ],
    foreground: 2,
    paths: { 1000: 'C:\\App\\chrome.exe', 2000: 'C:\\Windows\\notepad.exe' },
    descriptions: { 'C:\\App\\chrome.exe': 'Google Chrome', 'C:\\Windows\\notepad.exe': '记事本' },
    icons: { 'C:\\App\\chrome.exe': 'AAAA' },
  });

  process.env.TOUCHPAD_PARENT_PID = '9999';
  const bridge = new WindowsBridge(silentLog, { api });
  const result = await bridge.request('apps');
  delete process.env.TOUCHPAD_PARENT_PID;

  assert.equal(result.ok, true);
  assert.deepEqual(result.apps.map((app) => app.name), ['记事本', 'Google Chrome']);
  assert.equal(result.apps[0].active, true);
  assert.equal(result.apps[1].icon, 'AAAA');
  assert.equal(result.apps[0].icon, null);
});

test('唤窗：先取消最小化再抢前台', async () => {
  const { api, state } = createFakeApi({
    windows: [
      window({ hwnd: 5, appPid: 1000, title: '被最小化的窗口', iconic: true }),
      window({ hwnd: 6, appPid: 2000, title: '当前前台' }),
    ],
    foreground: 6,
    paths: { 1000: 'C:\\App\\chrome.exe', 2000: 'C:\\Windows\\notepad.exe' },
    descriptions: { 'C:\\App\\chrome.exe': 'Google Chrome', 'C:\\Windows\\notepad.exe': '记事本' },
  });
  const bridge = new WindowsBridge(silentLog, { api });

  const result = await bridge.request('activate', { pid: 1000 });
  assert.equal(result.ok, true);
  assert.deepEqual(state.calls.showWindow, [[5, C.SW.RESTORE]]);
  assert.deepEqual(state.calls.setForeground, [5]);
  assert.equal(result.frontmost.name, 'Google Chrome');
});

test('唤窗：前台抢不到时会走 AttachThreadInput 与 Alt 兜底', async () => {
  const { api, state } = createFakeApi({
    windows: [window({ hwnd: 5, appPid: 1000 }), window({ hwnd: 6, appPid: 2000 })],
    foreground: 6,
    canForeground: false,
  });
  const bridge = new WindowsBridge(silentLog, { api });

  await assert.rejects(() => bridge.request('activate', { pid: 1000 }), /没能切到前台/);
  assert.ok(state.calls.attach.length >= 4, '应该成对挂载/摘下输入队列');
  assert.equal(state.calls.tapAlt, 1, '最后应注入一次 Alt 解锁前台限制');
});

test('唤窗：进程已经没有窗口时给出可读错误', async () => {
  const { api } = createFakeApi({ windows: [window({ hwnd: 5, appPid: 1000 })], foreground: 5 });
  const bridge = new WindowsBridge(silentLog, { api });
  await assert.rejects(() => bridge.request('activate', { pid: 424242 }), /找不到 pid/);
});

test('唤窗：窗口已在前台时立刻成功，不做多余动作', async () => {
  const { api, state } = createFakeApi({
    windows: [window({ hwnd: 5, appPid: 1000, title: '记事本' })],
    foreground: 5,
  });
  const bridge = new WindowsBridge(silentLog, { api });
  const result = await bridge.request('activate', { pid: 1000 });
  assert.equal(result.ok, true);
  assert.equal(state.calls.tapAlt, 0);
  assert.equal(state.calls.attach.length, 0);
});

test('SendInput 被拦截时返回可读错误', async () => {
  const { api } = createFakeApi({ sendResult: 0 });
  const bridge = new WindowsBridge(silentLog, { api });
  await assert.rejects(() => bridge.request('click', {}), /UIPI/);
});

test('未知指令与 ping', async () => {
  const { api } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  assert.deepEqual(await bridge.request('ping'), { ok: true, pong: true });
  await assert.rejects(() => bridge.request('nope'), /未知指令/);
});

test('fire 不抛异常（helper 未就绪时也不影响输入循环）', () => {
  const { api } = createFakeApi({ sendResult: 0 });
  const bridge = new WindowsBridge(silentLog, { api });
  assert.doesNotThrow(() => bridge.fire('click', {}));
  assert.doesNotThrow(() => bridge.fire('nope', {}));
});

test('文字输入：中文按 UTF-16 单元逐个 UNICODE 注入，不经过输入法', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  const result = await bridge.request('text', { text: '你好' });
  assert.deepEqual(result, { ok: true, chars: 2 });

  const units = state.inputs.map((input) => ({
    scan: input.u.ki.wScan,
    unicode: Boolean(input.u.ki.dwFlags & C.KEYEVENTF.UNICODE),
    up: Boolean(input.u.ki.dwFlags & C.KEYEVENTF.KEYUP),
    vk: input.u.ki.wVk,
  }));

  // 每个字：按下 + 抬起，wVk 必须为 0（否则会被当成普通按键）
  assert.deepEqual(units, [
    { scan: '你'.charCodeAt(0), unicode: true, up: false, vk: 0 },
    { scan: '你'.charCodeAt(0), unicode: true, up: true, vk: 0 },
    { scan: '好'.charCodeAt(0), unicode: true, up: false, vk: 0 },
    { scan: '好'.charCodeAt(0), unicode: true, up: true, vk: 0 },
  ]);
});

test('文字输入：BMP 之外的字符拆成代理对', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });

  await bridge.request('text', { text: '𝄞' });
  const scans = state.inputs.filter((input) => !(input.u.ki.dwFlags & C.KEYEVENTF.KEYUP))
    .map((input) => input.u.ki.wScan);
  assert.deepEqual(scans, [0xd834, 0xdd1e]);
});

test('文字输入：空字符串不发事件', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  assert.deepEqual(await bridge.request('text', { text: '' }), { ok: true, chars: 0 });
  assert.equal(state.inputs.length, 0);
});

test('双击：state=2 时仍是一对按下/抬起（Windows 由系统判定双击）', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  bridge.fire('click', { button: 'left', count: 1, state: 2 });
  assert.deepEqual(state.inputs.map((input) => input.u.mi.dwFlags), [
    C.MOUSEEVENTF.LEFTDOWN,
    C.MOUSEEVENTF.LEFTUP,
  ]);
});

test('右键：右击用的是 RIGHTDOWN / RIGHTUP', async () => {
  const { api, state } = createFakeApi();
  const bridge = new WindowsBridge(silentLog, { api });
  bridge.fire('click', { button: 'right', count: 1 });
  assert.deepEqual(state.inputs.map((input) => input.u.mi.dwFlags), [
    C.MOUSEEVENTF.RIGHTDOWN,
    C.MOUSEEVENTF.RIGHTUP,
  ]);
});

function simpleLog() {
  return silentLog;
}
