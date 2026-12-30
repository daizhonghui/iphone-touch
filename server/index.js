'use strict';

// 手机触控板 —— 被控端服务
// HTTP：托管手机端页面 / WebSocket：指令通道 / 原生 helper：鼠标与窗口控制
const http = require('http');
const nodeNet = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode-terminal');
const { createBridge } = require('./bridge');
const { createDeviceStore, publicId } = require('./devices');
const { lanAddress, hostName } = require('./net');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
// 打包成 .app 后 bundle 内是只读的，宿主会通过 TOUCHPAD_DATA_DIR 指到
// ~/Library/Application Support/...；命令行直接跑时仍落在项目 data/ 下。
const DATA_DIR = process.env.TOUCHPAD_DATA_DIR
  ? path.resolve(process.env.TOUCHPAD_DATA_DIR)
  : path.join(ROOT, 'data');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '0.0.0.0';
// 端口被占用时向后找空闲端口（8788 → 8789 → …），最多试这么多个
const PORT_TRIES = Number(process.env.PORT_TRIES || 10);
// 实际监听的端口：默认等于 PORT，被占用时回退，二维码与状态行都用它
let activePort = PORT;
const VERSION = require(path.join(ROOT, 'package.json')).version;

const log = {
  info: (msg) => console.log(`› ${msg}`),
  ok: (msg) => console.log(`✓ ${msg}`),
  warn: (msg) => console.warn(`! ${msg}`),
  error: (msg) => console.error(`✗ ${msg}`),
};

/** 给宿主 App 解析的稳定状态行，避免去匹配中文日志 */
const signal = (kind, value) => console.log(`[touchpad] ${kind} ${value}`);

// 不管哪个平台，崩溃都要留一句可读原因再退，宿主外壳才能把原因显示给用户
process.on('uncaughtException', (err) => {
  console.error(`✗ 未捕获异常：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error(`✗ 未处理的 Promise 拒绝：${reason && reason.stack ? reason.stack : reason}`);
  process.exit(1);
});

/** 原生能力桥接：macOS 走 Swift helper，Windows 走 koffi + Win32 */
const native = createBridge(log);

// MARK: - 设备与配对 token

/** 已配对设备（id / token / name / ip / pairedAt / lastSeen），落盘在 devices.json（0600） */
const devices = createDeviceStore({ file: DEVICES_FILE, log });
/** 当前二维码里的一次性配对 token，成功配对后立即作废 */
let pairToken = null;
/** 等待电脑端确认的配对请求：id -> { id, name, ip, at, decision, timer } */
const pending = new Map();
/** 电脑端等待确认的最长时间，超时按拒绝处理 */
const PAIR_CONFIRM_MS = Number(process.env.PAIR_CONFIRM_MS || 60_000);
/** 最近被移除的设备（token 哈希），用来给手机一个准确的「已被移除」提示 */
const removedIds = new Set();

const token = () => crypto.randomBytes(16).toString('base64url');

/** 定长比较，避免 token 校验被时间差探测 */
function sameToken(a, b) {
  if (!a || !b) return false;
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function loadDevices() {
  return devices.load();
}

function pairingUrl() {
  const ip = lanAddress();
  if (!ip) return null;
  return `http://${ip}:${activePort}/?t=${pairToken}`;
}

function printPairing() {
  const url = pairingUrl();
  if (!url) {
    log.warn('没找到局域网 IPv4 地址，请确认已连接 Wi-Fi 后再重启服务。');
    return;
  }
  console.log('');
  console.log(`  手机扫码配对（同一 Wi-Fi）：${url}`);
  console.log('');
  QRCode.generate(url, { small: true }, (qr) => console.log(qr));
  console.log('  二维码是一次性的：配对成功后会立即失效，并为下一台设备重新生成。');
}

function rotatePairToken() {
  pairToken = token();
  return pairToken;
}

// MARK: - 配对确认

/** 把待确认请求列表给电脑端界面用 */
function pendingList() {
  return [...pending.values()]
    .sort((a, b) => a.at - b.at)
    .map((entry) => ({ id: entry.id, name: entry.name, ip: entry.ip, at: entry.at }));
}

/**
 * 建一个待确认请求，返回的 decision Promise 最终给出 'approved' | 'rejected' | 'timeout'。
 * 一次性 token 在请求创建的瞬间就被消费并换新，避免同一张码被反复尝试。
 */
function createPairRequest({ name, ip }) {
  const id = crypto.randomBytes(6).toString('hex');
  const entry = { id, name: name || '手机', ip: ip || '', at: Date.now(), timer: null };
  entry.decision = new Promise((resolve) => { entry.resolve = resolve; });
  pending.set(id, entry);
  entry.timer = setTimeout(() => settlePairRequest(id, 'timeout'), PAIR_CONFIRM_MS);
  entry.timer.unref?.();

  rotatePairToken();
  signal('devices', devices.count());
  signal('pair', pairingUrl());
  log.info(`新设备请求配对：${entry.name}（${entry.ip}），等待电脑端确认…`);
  signal('pair-request', JSON.stringify({ id: entry.id, name: entry.name, ip: entry.ip }));
  if (process.stdin.isTTY) {
    console.log('  → 在终端输入 y 允许、n 拒绝（也可以在上面的应用窗口里点）。');
  }
  return entry;
}

function settlePairRequest(id, reason) {
  const entry = pending.get(id);
  if (!entry) return false;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.resolve(reason);
  return true;
}

/** 命令行直接跑时也能确认，不必非开着 App 窗口 */
function setupCliApproval() {
  if (!process.stdin.isTTY) return;
  process.stdin.setEncoding('utf8');
  process.stdin.resume();
  process.stdin.on('data', (chunk) => {
    const text = String(chunk).trim().toLowerCase();
    if (!text) return;
    const list = [...pending.values()].sort((a, b) => a.at - b.at);
    const target = list[list.length - 1];
    if (!target) return;
    if (text === 'y' || text === 'yes' || text === '是') {
      log.ok(`已允许 ${target.name}（${target.ip}）`);
      settlePairRequest(target.id, 'approved');
    } else if (text === 'n' || text === 'no' || text === '否') {
      log.warn(`已拒绝 ${target.name}（${target.ip}）`);
      settlePairRequest(target.id, 'rejected');
    }
  });
}

// MARK: - 静态文件

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, relative);

  // 防目录穿越：解析后必须仍在 public/ 内
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      // 手机端页面需要内联脚本/样式的最小权限，这里不引入外部资源
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

// MARK: - HTTP

/** 只接受本机回环地址：设备管理接口暴露到局域网就等于把「允许连接」交给了同一个 Wi-Fi 里的任何人 */
function isLoopback(req) {
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function readJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** 有会话在线的设备 id 集合 */
function connectedDeviceIds() {
  const ids = new Set();
  for (const ws of clients) {
    if (ws.paired && ws.deviceId) ids.add(ws.deviceId);
  }
  return ids;
}

/** 把某台设备的在线连接踢掉：disconnect 保留配对记录，remove 连记录一起删 */
function kickDevice(deviceId, code, reason) {
  let kicked = 0;
  for (const ws of clients) {
    if (ws.deviceId === deviceId) {
      ws.kicked = true;
      try { ws.close(code, reason); } catch { /* 已经断了 */ }
      clients.delete(ws);
      kicked += 1;
    }
  }
  return kicked;
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  const method = req.method || 'GET';

  if (route === '/api/devices' && method === 'GET') {
    if (!isLoopback(req)) return json(res, 403, { ok: false, error: 'loopback only' });
    const online = connectedDeviceIds();
    return json(res, 200, {
      ok: true,
      host: hostName(),
      pending: pendingList(),
      devices: devices.list().map((device) => ({ ...device, connected: online.has(device.id) })),
    });
  }

  if (!route.startsWith('/api/devices/') || method !== 'POST') {
    return json(res, 404, { ok: false, error: 'not found' });
  }

  // 本地接口的 CSRF 防护：浏览器发起的跨站请求一定带 Origin，且不会是我们自己的页面
  if (!isLoopback(req)) return json(res, 403, { ok: false, error: 'loopback only' });
  if (req.headers.origin) return json(res, 403, { ok: false, error: 'origin not allowed' });
  if (!/application\/json/i.test(String(req.headers['content-type'] || ''))) {
    return json(res, 415, { ok: false, error: 'expect application/json' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return json(res, 400, { ok: false, error: err.message });
  }
  const id = typeof body.id === 'string' ? body.id : '';
  const action = route.slice('/api/devices/'.length);

  switch (action) {
    case 'approve':
    case 'reject': {
      const entry = pending.get(id);
      if (!entry) return json(res, 404, { ok: false, error: 'request-not-found' });
      settlePairRequest(id, action === 'approve' ? 'approved' : 'rejected');
      log.ok(`${action === 'approve' ? '已允许' : '已拒绝'} ${entry.name}（${entry.ip}）`);
      return json(res, 200, { ok: true, id, action });
    }

    case 'disconnect': {
      const device = devices.findById(id);
      if (!device) return json(res, 404, { ok: false, error: 'device-not-found' });
      const kicked = kickDevice(id, 4002, 'disconnected by host');
      log.info(`${kicked ? '已断开' : '未在线，忽略'} ${device.name}`);
      return json(res, 200, { ok: true, id, kicked });
    }

    case 'remove': {
      const device = devices.remove(id);
      if (!device) return json(res, 404, { ok: false, error: 'device-not-found' });
      removedIds.add(device.id);
      if (removedIds.size > 50) removedIds.delete(removedIds.values().next().value);
      kickDevice(id, 4003, 'device removed');
      log.info(`已移除设备 ${device.name}（${device.ip || '未知地址'}）`);
      return json(res, 200, { ok: true, id });
    }

    default:
      return json(res, 404, { ok: false, error: 'unknown action' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/api/health') {
    const permission = await permissionDetails();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({
      ok: true,
      host: hostName(),
      version: VERSION,
      pairedDevices: devices.count(),
      pending: pending.size,
      trusted: permission.trusted,
      // 判定依据：能不能真的把事件投递进去（AXIsProcessTrusted 只是其中一项）
      axTrusted: permission.axTrusted,
      postAccess: permission.postAccess,
    }));
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (err) {
      log.warn(`设备管理接口出错：${err.message}`);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' });
    }
    return;
  }

  serveStatic(req, res, url.pathname);
});

// MARK: - WebSocket

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

/** 已鉴权连接 */
const clients = new Set();

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function broadcast(payload) {
  const data = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

let trustedCache = { at: 0, details: { trusted: false, axTrusted: false, postAccess: false } };

/**
 * 权限详情。判定以「实际能不能投递事件」为准：
 * helper 作为 node 的子进程，TCC 会按 responsible process 判定，
 * 经常出现 AXIsProcessTrusted()=false 但注入完全正常的情况，
 * 只看 AX 会把可用状态误报成未授权。
 */
async function permissionDetails() {
  // 宿主 App 每 2 秒轮询一次健康检查，这里做短缓存避免反复打 helper
  if (Date.now() - trustedCache.at < 1200) return trustedCache.details;
  try {
    const status = await native.request('status', {}, 4000);
    const axTrusted = status.axTrusted === undefined ? Boolean(status.trusted) : Boolean(status.axTrusted);
    const postAccess = status.postAccess === undefined ? Boolean(status.trusted) : Boolean(status.postAccess);
    trustedCache = {
      at: Date.now(),
      details: { trusted: Boolean(status.trusted) || postAccess, axTrusted, postAccess },
    };
    return trustedCache.details;
  } catch {
    return trustedCache.details;
  }
}

async function permissionState() {
  return (await permissionDetails()).trusted;
}

async function appsPayload() {
  const result = await native.request('apps', {}, 10_000);
  return (result.apps || []).map((app) => ({
    pid: app.pid,
    name: app.name,
    bundleId: app.bundleId || '',
    active: Boolean(app.active),
    icon: app.icon ? `data:image/png;base64,${app.icon}` : null,
  }));
}

/**
 * 鉴权：老设备凭会话 token 直接进；新设备必须拿一次性配对 token 发起请求，
 * 并且要等电脑端（应用窗口 / 终端）点头才算配对成功。
 */
async function authenticate(ws, message) {
  const sessionToken = typeof message.sessionToken === 'string' ? message.sessionToken : '';
  const incomingPair = typeof message.pairToken === 'string' ? message.pairToken : '';

  const known = devices.findByToken(sessionToken);
  if (known) {
    devices.touch(known);
    return { ok: true, sessionToken, device: known };
  }

  if (incomingPair && sameToken(incomingPair, pairToken)) {
    const entry = createPairRequest({
      name: String(message.device || '手机').slice(0, 40),
      ip: String(ws.remote || '').replace(/^::ffff:/, ''),
    });
    send(ws, {
      t: 'pending',
      requestId: entry.id,
      host: hostName(),
      timeout: PAIR_CONFIRM_MS,
    });

    const decision = await entry.decision;
    if (decision !== 'approved') {
      log.warn(`配对请求被${decision === 'timeout' ? '超时作废' : '拒绝'}：${entry.name}（${entry.ip || '未知地址'}）`);
      return { ok: false, reason: decision === 'timeout' ? 'pair-timeout' : 'rejected' };
    }

    const record = devices.add({ token: token(), name: entry.name, ip: entry.ip });
    log.ok(`新设备已配对：${record.name}（${record.ip || '未知地址'}），二维码已刷新。`);
    signal('devices', devices.count());
    if (process.stdout.isTTY) printPairing();
    else if (pairingUrl()) log.info(`新的配对地址：${pairingUrl()}`);
    return { ok: true, sessionToken: record.token, device: record };
  }

  if (sessionToken && removedIds.has(publicId(sessionToken))) {
    return { ok: false, reason: 'removed' };
  }

  return { ok: false, reason: 'pair-token-invalid' };
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.paired = false;
  ws.remote = req.socket.remoteAddress;

  ws.on('pong', () => { ws.isAlive = true; });

  // 未在当前连接上完成鉴权的会话，8 秒后断开；
  // 一旦进入「等用户确认」阶段，就把窗口放宽到确认超时之后。
  let authTimer = setTimeout(() => {
    if (!ws.paired) ws.close(4001, 'auth timeout');
  }, 8000);

  ws.on('message', async (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (message.t === 'hello') {
      clearTimeout(authTimer);
      authTimer = setTimeout(() => {
        if (!ws.paired) ws.close(4001, 'auth timeout');
      }, PAIR_CONFIRM_MS + 10_000);

      const result = await authenticate(ws, message);
      if (!result.ok) {
        send(ws, { t: 'denied', reason: result.reason });
        try { ws.close(4001, 'unauthorized'); } catch { /* 已断开 */ }
        return;
      }
      if (ws.readyState !== ws.OPEN) return; // 确认期间手机自己断了

      clearTimeout(authTimer);
      ws.paired = true;
      ws.sessionToken = result.sessionToken;
      ws.deviceId = result.device.id;
      clients.add(ws);

      const trusted = await permissionState();
      send(ws, {
        t: 'ready',
        sessionToken: result.sessionToken,
        host: hostName(),
        version: VERSION,
        permission: { trusted },
        platform: native.platformLabel,
        device: { id: result.device.id, name: result.device.name },
      });
      return;
    }

    if (!ws.paired) return;

    // 最近活跃时间只在内存里更新，靠下面的定时器批量落盘
    devices.touch(devices.findById(ws.deviceId));

    try {
      await handleCommand(ws, message);
    } catch (err) {
      send(ws, { t: 'error', message: err.message, for: message.t });
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    clients.delete(ws);
    devices.saveIfDirty();
  });

  ws.on('error', () => {});
});

async function handleCommand(ws, message) {
  switch (message.t) {
    case 'move':
      native.fire('move', { dx: num(message.dx), dy: num(message.dy) });
      return;

    case 'scroll':
      native.fire('scroll', {
        dx: num(message.dx),
        dy: num(message.dy),
        ...(message.phase ? { phase: String(message.phase) } : {}),
      });
      return;

    case 'click':
      native.fire('click', {
        button: message.button || 'left',
        count: num(message.count) || 1,
        // state=2 表示这次按下/抬起要被识别成双击的第二次点击
        ...(message.state ? { state: num(message.state) } : {}),
      });
      return;

    case 'text': {
      const text = String(message.text || '').slice(0, 4000);
      if (!text) {
        send(ws, { t: 'error', message: '没有可输入的文字' });
        return;
      }
      await native.request('text', { text }, 8000);
      send(ws, { t: 'texted', chars: [...text].length });
      return;
    }

    case 'down':
      native.fire('down', { button: message.button || 'left' });
      return;

    case 'up':
      native.fire('up', { button: message.button || 'left' });
      return;

    case 'key':
      native.fire('key', { combo: String(message.combo || '') });
      return;

    case 'apps':
      send(ws, { t: 'apps', apps: await appsPayload() });
      return;

    case 'activate': {
      const pid = num(message.pid);
      const result = await native.request('activate', { pid }, 6000);
      send(ws, {
        t: 'activated',
        ok: Boolean(result.ok),
        pid,
        frontmost: result.frontmost || null,
      });
      // 前台变了，同步刷新所有已连手机的列表
      broadcast({ t: 'apps', apps: await appsPayload() });
      return;
    }

    case 'permission': {
      const trusted = await permissionState();
      send(ws, { t: 'permission', trusted });
      return;
    }

    case 'requestPermission':
      await native.request('requestPermission', {}, 5000);
      send(ws, { t: 'permission', trusted: await permissionState(), prompted: true });
      return;

    case 'ping':
      send(ws, { t: 'pong', at: Date.now() });
      return;

    default:
      send(ws, { t: 'error', message: `未知指令: ${message.t}` });
  }
}

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// 心跳：清理手机切后台/断网后残留的连接
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25_000);

// 「最近活跃」的落盘节奏：每条指令都写磁盘太浪费，攒 20 秒批量写一次
const persistTimer = setInterval(() => devices.saveIfDirty(), 20_000);

// MARK: - 启动

async function main() {
  loadDevices();
  rotatePairToken();
  setupCliApproval();

  if (!native.ensureBuilt()) {
    process.exit(1);
  }

  try {
    await native.start();
  } catch (err) {
    log.error(`原生能力层启动失败：${err.message}`);
    process.exit(1);
  }

  const trusted = await permissionState();

  // 绑定端口：被占用就自动往后找（本地预览服务还占着 8788 是常见情况）
  try {
    activePort = await pickPort(PORT);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(activePort, HOST, resolve);
    });
  } catch (err) {
    console.error(`✗ 无法监听 ${PORT}~${PORT + PORT_TRIES - 1}：${err.message}`);
    process.exit(1);
  }
  bindingPhase = false;
  if (activePort !== PORT) {
    log.warn(`端口 ${PORT} 已被占用，改用 ${activePort}。`);
  }

  signal('listening', `http://${lanAddress() || '127.0.0.1'}:${activePort}`);
  signal('host', hostName());
  signal('trusted', trusted);
  signal('devices', devices.count());
  if (pairingUrl()) signal('pair', pairingUrl());

  console.log('');
  console.log(`  手机触控板  v${VERSION}   被控端：${hostName()}`);
  console.log(`  ────────────────────────────────────────────`);

  if (!native.requiresAccessibility) {
    // Windows：没有一次性授权，只要不被 UIPI 拦（目标窗口是管理员权限）就能注入
    log.ok('输入注入已就绪（Windows 无需额外授权）。');
    log.info('目标窗口若以管理员身份运行，注入会被 UIPI 拦截，需以管理员身份启动本应用。');
  } else if (!trusted) {
    log.warn('未获得「辅助功能」权限：鼠标/键盘注入不会生效。');
    log.warn('正在打开 系统设置 → 隐私与安全性 → 辅助功能，请把「终端」(或启动本服务的 App) 勾选上。');
    log.warn('授权后无需重启服务，点「重新检测」即可。');
    try {
      await native.request('requestPermission', {}, 5000);
    } catch {
      // 打开设置面板失败不影响服务
    }
    console.log('');
  } else {
    log.ok('辅助功能权限已就绪。');
  }

  printPairing();
  console.log(`  已配对设备：${devices.count()} 台（记录在 ${DEVICES_FILE}）`);
  console.log('  新设备首次连接需要确认：在应用窗口里点「允许 / 拒绝」，或直接在本终端输入 y / n。');
  console.log('  按 Ctrl+C 退出');
  console.log('');
}

/** 用一次性探针测试端口能否绑定（避免在同一个 server 上反复 listen 触发重复 error） */
function portAvailable(port) {
  return new Promise((resolve) => {
    const probe = nodeNet.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, HOST);
  });
}

/** 依次尝试 PORT、PORT+1…，返回真正可以绑定的端口 */
async function pickPort(base) {
  for (let i = 0; i < PORT_TRIES; i += 1) {
    const candidate = base + i;
    if (await portAvailable(candidate)) return candidate;
  }
  throw new Error(`端口 ${base}~${base + PORT_TRIES - 1} 都被占用`);
}

// 端口被占用时给出可读的错误，而不是只抛一个 stack
let bindingPhase = true; // 绑定端口期间出现的 EADDRINUSE 交给 bindPort 回退，不在这里退出

server.on('error', (err) => {
  if (bindingPhase && err.code === 'EADDRINUSE') return;
  if (err.code === 'EADDRINUSE') {
    console.error(`✗ 端口 ${activePort} 已被占用：可能已经有一个实例在运行，或换一个端口（PORT=${activePort + 1}）。`);
  } else {
    console.error(`✗ 服务启动失败：${err.message}`);
  }
  process.exit(1);
});

function shutdown() {
  clearInterval(heartbeat);
  clearInterval(persistTimer);
  devices.saveIfDirty();
  for (const ws of wss.clients) ws.terminate();
  wss.close();
  native.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// 被宿主 App 拉起时（TOUCHPAD_PARENT_PID 由 App 注入），父进程若被强杀，
// 这里主动退出，避免留下占着端口的孤儿 node 进程。
if (process.env.TOUCHPAD_PARENT_PID) {
  const parentPid = Number(process.env.TOUCHPAD_PARENT_PID);
  if (Number.isInteger(parentPid) && parentPid > 0) {
    setInterval(() => {
      if (process.ppid !== parentPid) {
        shutdown();
        return;
      }
      try {
        process.kill(parentPid, 0);
      } catch {
        shutdown();
      }
    }, 3000).unref();
  }
}

main().catch((err) => {
  log.error(err.stack || err.message);
  process.exit(1);
});
