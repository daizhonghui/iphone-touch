'use strict';

// 把 Win32 的顶层窗口记录整理成手机端认的应用列表。
// 这里是纯函数：窗口记录由 server/win32/api.js 提供，测试里可以喂假数据。

// 这些窗口是系统外壳的一部分，不该出现在「正在运行的应用」里
const SHELL_CLASSES = new Set([
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow',
  'TopLevelWindowForOverflowXamlIsland',
  'Progman',
  'WorkerW',
  'MultitaskingViewFrame',
  'ForegroundStaging',
  'XamlExplorerHostIslandWindow',
  'Windows.Internal.Shell.TabProxyWindow',
  'Windows.UI.Core.CoreWindow',
  'Windows.UI.Composition.DesktopWindowContentBridge',
  'ApplicationManager_DesktopShellWindow',
  'TaskListThumbnailWnd',
  'EdgeUiInputTopWndClass',
  'DV2ControlHost',
  'MsgrIMEWindowClass',
  'SysShadow',
]);

const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_APPWINDOW = 0x00040000;

/** 单个窗口是否值得出现在列表里（对应 macOS 侧的「常规前台应用」过滤） */
function isCandidate(record, selfPids) {
  if (!record || !record.hwnd) return false;
  if (!record.visible) return false;
  if (record.cloaked) return false; // UWP 隐藏实例 / 虚拟桌面里不可见的窗口
  if (record.owner) return false; // 有 owner 的是对话框、工具面板
  if (SHELL_CLASSES.has(record.className)) return false;
  if (selfPids && selfPids.has(record.appPid)) return false;

  const exStyle = record.exStyle || 0;
  const toolWindow = (exStyle & WS_EX_TOOLWINDOW) !== 0;
  const appWindow = (exStyle & WS_EX_APPWINDOW) !== 0;
  if (toolWindow && !appWindow) return false;

  if (!record.title || !String(record.title).trim()) return false;
  return true;
}

function baseName(filePath) {
  if (!filePath) return '';
  const parts = String(filePath).split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function stem(filePath) {
  return baseName(filePath).replace(/\.[^.]+$/, '');
}

/**
 * @param {Array} records 顶层窗口记录（Z 序从前往后）
 * @param {object} ctx
 * @param {Set<number>} ctx.selfPids 自身进程（服务、应用外壳），要排除
 * @param {{hwnd:number, appPid:number}|null} ctx.foreground 当前前台窗口
 * @param {(appPid:number) => {exePath?:string, description?:string}|null} ctx.profile 进程信息
 * @param {(exePath:string) => (string|null)} [ctx.icon] 图标（base64 PNG）
 */
function buildAppList(records, ctx = {}) {
  const selfPids = ctx.selfPids || new Set();
  const profile = ctx.profile || (() => null);
  const icon = ctx.icon || (() => null);
  const foreground = ctx.foreground || null;

  /** appPid -> { 代表性窗口, 候选窗口数 } */
  const groups = new Map();

  for (const record of records || []) {
    if (!isCandidate(record, selfPids)) continue;
    const key = record.appPid;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { record, count: 1 });
      continue;
    }
    existing.count += 1;
    // 前台窗口优先当代表（它的标题最贴近用户看到的那个）
    if (foreground && record.hwnd === foreground.hwnd) existing.record = record;
  }

  const apps = [];
  for (const [appPid, group] of groups) {
    const info = profile(appPid) || {};
    const exePath = info.exePath || '';
    const name = String(info.description || '').trim()
      || stem(exePath)
      || String(group.record.title || '').trim()
      || '未知应用';

    apps.push({
      pid: appPid,
      name,
      bundleId: exePath, // 手机端只当 tooltip 用，这里放 exe 全路径
      exe: baseName(exePath) || '',
      active: Boolean(foreground && foreground.appPid === appPid),
      hidden: false,
      windows: group.count,
      icon: exePath ? icon(exePath) : null,
    });
  }

  // 前台应用排最前，其余按名称排序，保证手机端刷新时列表不跳动
  apps.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
  return apps;
}

module.exports = { buildAppList, isCandidate, SHELL_CLASSES, WS_EX_TOOLWINDOW, WS_EX_APPWINDOW };
