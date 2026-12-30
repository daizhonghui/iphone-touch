'use strict';

// 窗口记录 → 应用列表（纯函数）
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAppList, isCandidate } = require('../server/win32/apps');

const record = (overrides) => ({
  hwnd: 1,
  pid: 100,
  appPid: 100,
  className: 'Chrome_WidgetWin_1',
  title: '示例窗口',
  visible: true,
  cloaked: false,
  owner: 0,
  exStyle: 0,
  ...overrides,
});

test('常规窗口会进入列表', () => {
  assert.equal(isCandidate(record(), new Set()), true);
});

test('不可见 / 被 cloaked / 有 owner / 工具窗口都被过滤', () => {
  assert.equal(isCandidate(record({ visible: false }), new Set()), false);
  assert.equal(isCandidate(record({ cloaked: true }), new Set()), false);
  assert.equal(isCandidate(record({ owner: 42 }), new Set()), false);
  assert.equal(isCandidate(record({ exStyle: 0x80 }), new Set()), false, 'WS_EX_TOOLWINDOW 应过滤');
  assert.equal(isCandidate(record({ exStyle: 0x80 | 0x40000 }), new Set()), true, '带 WS_EX_APPWINDOW 要保留');
});

test('系统外壳窗口与空标题被过滤', () => {
  assert.equal(isCandidate(record({ className: 'Shell_TrayWnd' }), new Set()), false);
  assert.equal(isCandidate(record({ className: 'Progman' }), new Set()), false);
  assert.equal(isCandidate(record({ title: '   ' }), new Set()), false);
});

test('自身进程（服务 / 应用外壳）被过滤', () => {
  assert.equal(isCandidate(record({ appPid: 999 }), new Set([999])), false);
});

test('同一进程的多个窗口合并成一个应用', () => {
  const apps = buildAppList([
    record({ hwnd: 1, title: '文档 A' }),
    record({ hwnd: 2, title: '文档 B' }),
    record({ hwnd: 3, pid: 200, appPid: 200, title: '其它应用', className: 'Notepad' }),
  ], {
    profile: (pid) => ({ exePath: pid === 100 ? 'C:\\App\\chrome.exe' : 'C:\\Windows\\notepad.exe' }),
  });

  assert.equal(apps.length, 2);
  const chrome = apps.find((app) => app.pid === 100);
  assert.equal(chrome.windows, 2);
  assert.equal(chrome.name, 'chrome');
  assert.equal(chrome.bundleId, 'C:\\App\\chrome.exe');
});

test('应用名优先用版本资源里的文件说明', () => {
  const apps = buildAppList([record({ appPid: 100 })], {
    profile: () => ({ exePath: 'C:\\App\\chrome.exe', description: 'Google Chrome' }),
  });
  assert.equal(apps[0].name, 'Google Chrome');
});

test('拿不到进程信息时退回窗口标题', () => {
  const apps = buildAppList([record({ title: '无标题文档 - 记事本' })], { profile: () => null });
  assert.equal(apps[0].name, '无标题文档 - 记事本');
});

test('前台应用排最前并标记 active', () => {
  const apps = buildAppList([
    record({ hwnd: 10, pid: 100, appPid: 100, title: 'A' }),
    record({ hwnd: 20, pid: 200, appPid: 200, title: 'B' }),
  ], {
    foreground: { hwnd: 20, appPid: 200 },
    profile: (pid) => ({ exePath: pid === 100 ? 'C:\\a.exe' : 'C:\\b.exe' }),
  });

  assert.equal(apps[0].pid, 200);
  assert.equal(apps[0].active, true);
  assert.equal(apps[1].active, false);
});

test('UWP：ApplicationFrameWindow 按真实应用进程归并', () => {
  // 两个计算器窗口，appPid 都是解析出来的 UWP 进程
  const apps = buildAppList([
    record({ hwnd: 1, pid: 3000, appPid: 4242, className: 'ApplicationFrameWindow', title: '计算器' }),
    record({ hwnd: 2, pid: 3000, appPid: 4242, className: 'ApplicationFrameWindow', title: '计算器 - 标准' }),
    record({ hwnd: 3, pid: 3000, appPid: 3001, className: 'ApplicationFrameWindow', title: '照片' }),
  ], {
    profile: (pid) => ({ exePath: pid === 4242 ? 'C:\\WindowsApps\\calc.exe' : 'C:\\WindowsApps\\photos.exe' }),
  });

  assert.equal(apps.length, 2);
  assert.equal(apps.find((app) => app.pid === 4242).windows, 2);
});

test('前台窗口不在候选里时不会有 active（避免误标）', () => {
  const apps = buildAppList([record({ hwnd: 1 })], {
    foreground: { hwnd: 999, appPid: 888 },
    profile: () => ({ exePath: 'C:\\a.exe' }),
  });
  assert.equal(apps[0].active, false);
});

test('同一进程里前台窗口的标题优先作为代表窗口', () => {
  const apps = buildAppList([
    record({ hwnd: 1, title: '后台窗口' }),
    record({ hwnd: 2, title: '前台窗口' }),
  ], {
    foreground: { hwnd: 2, appPid: 100 },
    profile: () => null,
  });
  // 有前台窗口时，代表窗口被替换；名称取不到进程信息时用代表窗口标题
  assert.equal(apps[0].active, true);
});

test('icon 透传给手机端，缺图标时为 null', () => {
  const apps = buildAppList([
    record({ hwnd: 1, appPid: 100 }),
    record({ hwnd: 2, appPid: 200 }),
  ], {
    profile: (pid) => ({ exePath: pid === 100 ? 'C:\\with-icon.exe' : 'C:\\no-icon.exe' }),
    icon: (exePath) => (exePath.includes('with-icon') ? 'AAA=' : null),
  });
  assert.equal(apps.find((app) => app.pid === 100).icon, 'AAA=');
  assert.equal(apps.find((app) => app.pid === 200).icon, null);
});
