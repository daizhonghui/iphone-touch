'use strict';

// Windows 桌面外壳（Electron 主进程）
//
// 和 macOS 的 SwiftUI 外壳职责一致：
//   1. 用「内置 Node 运行时」把 server/index.js 拉起来（不需要用户装 Node）
//   2. 解析服务输出的 [touchpad] 状态行，把二维码/地址/设备数显示在窗口里
//   3. 每 2 秒轮询 /api/health 与 /api/devices，刷新连接状态、待确认请求与已配对设备
//   4. 退出时把服务和输入层一起收掉
const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const QRCode = require('qrcode');
const { createClient, relativeTime } = require('./host-api');
const appPaths = require('./app-paths');
const { checkRuntime, checkApp, describeProblems } = require('./preflight');

const ROOT = path.join(__dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'server', 'index.js');
const PORT = String(process.env.TOUCHPAD_PORT || 8788);

// MARK: - 运行期目录（必须在任何写文件之前定好）
//
// 从桌面快捷方式启动时 process.cwd() 可能就是桌面，Chromium 会把相对路径的
// debug.log 写到那儿。所以：先切到一个我们完全掌控的目录，再把 Electron 的
// userData / crashDumps / logs 全部指到 %APPDATA%\PhoneTouchpad。
const APP_ROOT = appPaths.appRoot(app.getPath('appData'));
const LOGS_DIR = appPaths.ensureDir(appPaths.logsDir(app.getPath('appData')));
const logger = appPaths.createLogger(path.join(LOGS_DIR, 'main.log'));

app.setName('PhoneTouchpad');
try {
  app.setPath('userData', APP_ROOT);
  app.setPath('crashDumps', path.join(APP_ROOT, 'crashes'));
  app.setAppLogsPath(LOGS_DIR);
} catch (err) {
  logger.warn(`设置运行期目录失败：${err.message}`);
}
try {
  process.chdir(APP_ROOT); // 兜底：任何组件用相对路径写文件都不会落到桌面
} catch (err) {
  logger.warn(`切换工作目录失败：${err.message}`);
}

// Chromium 自己的日志（含 ICU 之类的早期错误）也收进 logs，并且支持安全模式
appPaths.rotateIfLarge(path.join(LOGS_DIR, 'chromium.log'));
appPaths.rotateIfLarge(path.join(LOGS_DIR, 'server.log'));
app.commandLine.appendSwitch('enable-logging');
app.commandLine.appendSwitch('log-file', path.join(LOGS_DIR, 'chromium.log'));
if (process.argv.includes('--safe-mode') || process.env.TOUCHPAD_SAFE_MODE === '1') {
  app.disableHardwareAcceleration();
  logger.warn('安全模式：已禁用硬件加速');
}

logger.info(`启动 v${app.getVersion()}，安装目录 ${app.isPackaged ? path.dirname(process.execPath) : ROOT}`);
logger.info(`日志目录 ${LOGS_DIR}`);

/** 致命错误统一走「写日志 + 原生弹窗」，避免双击后毫无反应 */
function reportFatal(title, detail) {
  logger.error(`${title}：${detail}`);
  try {
    dialog.showErrorBox(title, `${detail}\r\n\r\n日志目录：\r\n${LOGS_DIR}`);
  } catch {
    // 弹窗都失败时至少日志已经落盘
  }
}

process.on('uncaughtException', (err) => {
  reportFatal('手机触控板遇到内部错误', `${err && err.stack ? err.stack : err}`);
  app.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error(`未处理的 Promise 拒绝：${reason && reason.stack ? reason.stack : reason}`);
});

const state = {
  phase: 'starting', // starting | running | failed
  message: '',
  pairURL: null,
  listeningURL: null,
  qr: null,
  host: '',
  devices: 0,
  pending: [], // 等电脑端确认的新设备 [{id,name,ip,at}]
  paired: [], // 已配对设备 [{id,name,ip,pairedAt,lastSeen,connected}]
  trusted: true,
  version: '',
  notice: '', // 设备操作失败之类的一次性提示
  log: [],
  needsFirewallHint: true,
};

let win = null;
let child = null;
let logStream = null;
let healthTimer = null;
let deviceTimer = null;
let startupWatchdog = null;
let quitting = false;
let hostApi = null;
/** 已经提醒过（抢焦点 + 响铃）的请求 id，避免同一条反复打扰 */
let announcedRequestId = null;
/** 上一轮推送出去的设备列表快照，内容没变就不重绘 */
let lastDeviceSnapshot = { pending: '', paired: '' };
/** 服务输出的最后一行错误（✗/!），服务退出时用来解释原因 */
let lastServerError = '';

// MARK: - 窗口

function createWindow() {
  win = new BrowserWindow({
    width: 540,
    height: 840,
    minWidth: 440,
    minHeight: 600,
    show: false,
    backgroundColor: '#0b0f14',
    title: '手机触控板',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.loadFile(path.join(__dirname, 'ui', 'index.html'));

  // 渲染进程挂了/页面没加载出来时，用户看到的就是一个空白窗口或什么都没有，
  // 必须写日志 + 弹窗，不能静默。
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    logger.error(`界面加载失败 ${errorCode} ${errorDescription} ${validatedURL}`);
    reportFatal('手机触控板界面打不开', `无法加载界面（${errorCode} ${errorDescription}）。\r\n请重装应用；如果反复出现，请把日志目录发给我们。`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`渲染进程退出：${details.reason} exitCode=${details.exitCode}`);
    reportFatal('手机触控板界面崩溃', `界面进程异常退出（${details.reason}）。\r\n重新打开应用即可；频繁出现请把日志目录发给我们。`);
  });
  win.webContents.on('unresponsive', () => {
    logger.warn('界面无响应');
  });

  // ready-to-show 在 GPU/驱动异常时可能永远不触发 —— 兜底强制显示，别让用户以为没打开
  const showFallback = setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible()) {
      logger.warn('ready-to-show 超时，强制显示窗口');
      win.show();
    }
  }, 8000);
  win.once('ready-to-show', () => {
    clearTimeout(showFallback);
    logger.info('窗口已显示');
    win.show();
  });
  win.on('closed', () => {
    clearTimeout(showFallback);
    win = null;
  });
}

function pushState() {
  if (win && !win.isDestroyed()) win.webContents.send('state', state);
}

function update(patch) {
  if (patch.phase && patch.phase !== state.phase) logger.info(`状态：${state.phase} → ${patch.phase}`);
  if (patch.message) logger.error(patch.message);
  Object.assign(state, patch);
  pushState();
}

function appendLog(text) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    state.log.push(line);
  }
  if (state.log.length > 400) state.log.splice(0, state.log.length - 400);
  if (logStream) logStream.write(text);
}

// MARK: - 服务进程

function supportDir() {
  appPaths.ensureDir(APP_ROOT);
  return APP_ROOT;
}

function startService() {
  if (child) return;
  state.phase = 'starting';
  state.message = '';
  state.pending = [];
  state.paired = [];
  lastDeviceSnapshot = { pending: '', paired: '' };
  lastServerError = '';
  pushState();

  const dir = supportDir();
  logStream = fs.createWriteStream(path.join(LOGS_DIR, 'server.log'), { flags: 'a' });
  hostApi = createClient({ port: PORT });
  logger.info(`启动内置服务：${SERVER_ENTRY}（端口 ${PORT}，数据目录 ${dir}）`);

  const env = {
    ...process.env,
    // 让 Electron 二进制以纯 Node 方式跑服务端：不用额外装 Node，也不弹控制台
    ELECTRON_RUN_AS_NODE: '1',
    PORT,
    HOST: '0.0.0.0',
    TOUCHPAD_DATA_DIR: dir,
    TOUCHPAD_PARENT_PID: String(process.pid),
  };

  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: APP_ROOT, // 不用 ROOT（Program Files 只读），也不用继承来的 cwd（可能就是桌面）
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;

  const onData = (chunk) => {
    const text = chunk.toString('utf8');
    appendLog(text);
    for (const line of text.split(/\r?\n/)) {
      // 记住最后一行的错误，服务挂掉时直接显示真实原因（端口占用、koffi 加载失败等）
      if (/^\s*[✗!]/.test(line)) lastServerError = line.trim();
      handleStatusLine(line);
    }
  };
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);

  proc.on('error', (err) => {
    logger.error(`内置服务启动失败：${err.message}`);
    update({ phase: 'failed', message: `无法启动内置服务：${err.message}` });
  });

  proc.on('exit', (code, signal) => {
    child = null;
    if (quitting) return;
    logger.error(`服务进程退出：code ${code}${signal ? ` signal ${signal}` : ''}`);
    const reason = lastServerError
      ? `服务进程已退出：${lastServerError}`
      : `服务进程已退出（code ${code}${signal ? ` / ${signal}` : ''}）。`
        + `常见原因：端口 ${PORT} 被占用，或另一个实例已经在运行。`;
    update({
      phase: 'failed',
      message: `${reason}（日志：${LOGS_DIR}）`,
    });
  });

  startPolling();
  startDevicePolling();
  scheduleWatchdog();
}

function stopService() {
  stopPolling();
  stopDevicePolling();
  clearTimeout(startupWatchdog);
  startupWatchdog = null;
  hostApi = null;
  if (child) {
    child.kill();
    child = null;
  }
  if (logStream) {
    logStream.end();
    logStream = null;
  }
}

function restartService() {
  stopService();
  setTimeout(startService, 400);
}

/** 服务会打印 `[touchpad] <kind> <value>` 这样的稳定状态行，窗口按它更新 */
function handleStatusLine(rawLine) {
  const line = rawLine.trim();
  if (!line.startsWith('[touchpad] ')) return;
  const rest = line.slice('[touchpad] '.length);
  const space = rest.indexOf(' ');
  const kind = space < 0 ? rest : rest.slice(0, space);
  const value = space < 0 ? '' : rest.slice(space + 1);

  switch (kind) {
    case 'listening':
      update({ listeningURL: value, phase: 'running' });
      break;
    case 'pair':
      update({ pairURL: value });
      makeQr(value);
      break;
    case 'host':
      update({ host: value });
      break;
    case 'trusted':
      update({ trusted: value === 'true' });
      break;
    case 'devices':
      update({ devices: Number(value) || 0 });
      break;
    case 'paired':
      update({ devices: Number(value) || 0 });
      break;
    case 'pair-request': {
      // 服务已经建好待确认请求：立刻把窗口拉到前面，别让手机白等
      try {
        const request = JSON.parse(value);
        if (request && request.id) announcePending(request.id);
      } catch {
        // 状态行只用于提醒，解析失败交给 /api/devices 轮询兜底
      }
      break;
    }
    default:
      break;
  }
}

async function makeQr(url) {
  try {
    const dataUrl = await QRCode.toDataURL(url, {
      margin: 1,
      width: 360,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b0f14', light: '#ffffff' },
    });
    if (state.pairURL === url) update({ qr: dataUrl });
  } catch {
    update({ qr: null });
  }
}

// MARK: - 健康检查

function startPolling() {
  stopPolling();
  healthTimer = setInterval(pollHealth, 2000);
  pollHealth();
}

function stopPolling() {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
}

function pollHealth() {
  const request = http.get({ host: '127.0.0.1', port: PORT, path: '/api/health', timeout: 2000 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const data = JSON.parse(body);
        const patch = {
          devices: typeof data.pairedDevices === 'number' ? data.pairedDevices : state.devices,
          trusted: Boolean(data.trusted),
          version: data.version || state.version,
        };
        if (data.host) patch.host = data.host;
        if (state.phase === 'starting') patch.phase = 'running';
        update(patch);
      } catch {
        // 服务还没就绪，等下一次轮询
      }
    });
  });
  request.on('timeout', () => request.destroy());
  request.on('error', () => {});
}

function scheduleWatchdog() {
  clearTimeout(startupWatchdog);
  startupWatchdog = setTimeout(() => {
    if (state.phase === 'starting') {
      update({ phase: 'failed', message: `服务 15 秒内没有就绪，请点「重试」。日志：${LOGS_DIR}` });
    }
  }, 15_000);
}

// MARK: - 设备列表与配对确认

function startDevicePolling() {
  stopDevicePolling();
  deviceTimer = setInterval(pollDevices, 2000);
  pollDevices();
}

function stopDevicePolling() {
  if (deviceTimer) clearInterval(deviceTimer);
  deviceTimer = null;
}

async function pollDevices() {
  if (!hostApi) return;
  try {
    const { pending, devices } = await hostApi.devices();
    const now = Date.now();
    state.pending = pending.map((item) => ({ ...item, atLabel: relativeTime(item.at, now) }));
    state.paired = devices.map((item) => ({ ...item, seenLabel: relativeTime(item.lastSeen, now) }));
    const changed = JSON.stringify(state.pending) !== lastDeviceSnapshot.pending
      || JSON.stringify(state.paired) !== lastDeviceSnapshot.paired;
    lastDeviceSnapshot = {
      pending: JSON.stringify(state.pending),
      paired: JSON.stringify(state.paired),
    };
    state.devices = devices.length;
    if (changed) pushState();
    if (pending.length) announcePending(pending[pending.length - 1].id);
  } catch {
    // 服务还没就绪或正在重启，等下一轮
  }
}

/** 新请求就抢焦点 + 响一声（同一条请求只提醒一次） */
function announcePending(requestId) {
  if (!requestId || requestId === announcedRequestId) return;
  announcedRequestId = requestId;

  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.flashFrame(true);
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.flashFrame(false);
    }, 4000);
  }
  try {
    shell.beep();
  } catch {
    // 没有可用音频设备时静默，不影响确认流程
  }
}

/** 允许/拒绝/断开/移除：成功后立刻刷新列表，失败把原因写进界面 */
async function deviceAction(action, id) {
  if (!hostApi || typeof id !== 'string' || !id) return false;
  try {
    await hostApi.act(action, id);
    update({ notice: '' });
    await pollDevices();
    pollHealth();
    return true;
  } catch (err) {
    update({ notice: `操作失败：${err.message}` });
    return false;
  }
}

// MARK: - 防火墙

/**
 * 用管理员权限给自己加一条入站放行规则。
 * 安装包已经会加一次；这里是「手机连不上」时的自助修复入口。
 */
function openFirewallRule() {
  const dir = supportDir();
  const scriptPath = path.join(dir, 'allow-firewall.ps1');
  const exePath = process.execPath.replace(/'/g, "''");

  const script = [
    '$ErrorActionPreference = "Continue"',
    '$names = @("PhoneTouch (TCP 8788)", "PhoneTouch (程序)")',
    'foreach ($n in $names) { Remove-NetFirewallRule -DisplayName $n -ErrorAction SilentlyContinue }',
    `New-NetFirewallRule -DisplayName "${'PhoneTouch (TCP 8788)'}" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${PORT} -Profile Any | Out-Null`,
    `New-NetFirewallRule -DisplayName "${'PhoneTouch (程序)'}" -Direction Inbound -Action Allow -Program '${exePath}' -Profile Any | Out-Null`,
    'Write-Host "done"',
  ].join('\r\n');

  try {
    fs.writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8');
    spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath.replace(/'/g, "''")}'`,
    ], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();

    update({ needsFirewallHint: true, message: '已请求管理员权限添加防火墙规则，请在 UAC 弹窗里点「是」。' });
  } catch (err) {
    update({ message: `打开防火墙设置失败：${err.message}` });
  }
}

// MARK: - IPC

ipcMain.handle('snapshot', () => state);
ipcMain.handle('restart', () => {
  restartService();
  return true;
});
ipcMain.handle('copyPairUrl', () => {
  if (!state.pairURL) return false;
  clipboard.writeText(state.pairURL);
  return true;
});
ipcMain.handle('openFirewall', () => {
  openFirewallRule();
  return true;
});
ipcMain.handle('openPage', () => {
  const url = state.listeningURL || `http://127.0.0.1:${PORT}/`;
  shell.openExternal(url);
  return true;
});
ipcMain.handle('openLogs', () => {
  appPaths.ensureDir(LOGS_DIR);
  shell.openPath(LOGS_DIR);
  return true;
});

// 设备管理：只暴露这四个动作，渲染进程拿不到任意 HTTP 能力
ipcMain.handle('approve', (_event, id) => deviceAction('approve', id));
ipcMain.handle('reject', (_event, id) => deviceAction('reject', id));
ipcMain.handle('disconnect', (_event, id) => deviceAction('disconnect', id));
ipcMain.handle('remove', (_event, id) => deviceAction('remove', id));

// MARK: - 生命周期

/**
 * 启动自检：Electron 运行时文件 + 应用文件是否齐全。
 * 不通过就直接用原生弹窗说明原因（此时界面还没起来，只能靠弹窗）。
 */
function runPreflight() {
  if (!app.isPackaged) return true; // 源码跑的时候目录结构不一样，不做检查

  const exeDir = path.dirname(process.execPath);
  const runtime = checkRuntime(exeDir);
  const appFiles = checkApp(app.getAppPath());
  const problems = [...runtime.problems, ...appFiles.problems];
  if (problems.length === 0) {
    logger.info('启动自检通过');
    return true;
  }

  logger.error(`启动自检失败：${problems.map((item) => `${item.file}(${item.reason})`).join(', ')}`);
  try {
    dialog.showErrorBox('手机触控板无法启动', describeProblems(problems, LOGS_DIR));
  } catch {
    // 弹窗失败也只能靠日志
  }
  return false;
}

app.on('child-process-gone', (_event, details) => {
  logger.error(`子进程退出：${details.type} ${details.reason} exitCode=${details.exitCode}`);
});

if (!app.requestSingleInstanceLock()) {
  logger.error('已有实例在运行，本实例退出');
  try {
    dialog.showErrorBox('手机触控板已在运行',
      `已经有一个手机触控板窗口在运行（可能被最小化，或在任务栏里）。\r\n\r\n日志目录：\r\n${LOGS_DIR}`);
  } catch {
    // ignore
  }
  app.quit();
} else {
  app.on('second-instance', () => {
    logger.info('再次启动，聚焦已有窗口');
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else {
      createWindow();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    app.setAppUserModelId('com.phonetouchpad.app');
    if (!runPreflight()) {
      app.quit();
      return;
    }
    createWindow();
    startService();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    pushState();
  });

  app.on('before-quit', () => {
    quitting = true;
    logger.info('退出应用');
    stopService();
    logger.close();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
