'use strict';

// Windows 外壳访问本机服务的设备管理接口。
//
// 服务和 macOS 版是同一份 server/index.js，接口只监听回环地址，所以这里
// 用普通 http 请求即可（不需要鉴权头）。把「请求构造 + 响应归一化」拆成纯函数，
// 打包机是 macOS、没有 Windows 也能单测。
const http = require('node:http');

/** 允许的设备操作：允许/拒绝配对、断开在线连接、移除配对记录 */
const ACTIONS = new Set(['approve', 'reject', 'disconnect', 'remove']);

function actionPath(action) {
  if (!ACTIONS.has(action)) throw new Error(`未知设备操作: ${action}`);
  return `/api/devices/${action}`;
}

/**
 * 相对时间（界面里「最近活跃」那一列）。
 * @param {number} at 毫秒时间戳
 * @param {number} [now]
 */
function relativeTime(at, now = Date.now()) {
  const value = Number(at);
  if (!Number.isFinite(value) || value <= 0) return '未知';
  const seconds = Math.max(0, Math.round((now - value) / 1000));
  if (seconds < 45) return '刚刚';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/**
 * 把 GET /api/devices 的响应整理成界面直接能用的结构。
 * 服务端已经把 token 过滤掉了，这里再兜一层：没有 id 的条目直接丢弃。
 */
function normalizeDevices(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};

  const pending = (Array.isArray(source.pending) ? source.pending : [])
    .filter((item) => item && typeof item.id === 'string' && item.id)
    .map((item) => ({
      id: item.id,
      name: typeof item.name === 'string' && item.name ? item.name : '手机',
      ip: typeof item.ip === 'string' ? item.ip : '',
      at: Number(item.at) || 0,
    }))
    .sort((a, b) => a.at - b.at); // 先来的排前面：先处理等得最久的

  const devices = (Array.isArray(source.devices) ? source.devices : [])
    .filter((item) => item && typeof item.id === 'string' && item.id)
    .map((item) => ({
      id: item.id,
      name: typeof item.name === 'string' && item.name ? item.name : '手机',
      ip: typeof item.ip === 'string' ? item.ip : '',
      pairedAt: Number(item.pairedAt) || 0,
      lastSeen: Number(item.lastSeen) || 0,
      connected: Boolean(item.connected),
    }))
    .sort((a, b) => b.lastSeen - a.lastSeen);

  return { pending, devices };
}

/** 设备操作的请求体：服务端要求 JSON Content-Type，并拒绝带 Origin 的请求 */
function actionRequest(action, id) {
  if (typeof id !== 'string' || !id) throw new Error('缺少设备 id');
  return {
    method: 'POST',
    path: actionPath(action),
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(JSON.stringify({ id })),
    },
    body: JSON.stringify({ id }),
  };
}

/**
 * 极简 HTTP 客户端。
 * @param {object} options
 * @param {number|string} options.port 服务端口
 * @param {string} [options.host] 固定回环地址
 * @param {number} [options.timeout] 单次请求超时（毫秒）
 * @param {object} [options.httpModule] 便于单测注入
 */
function createClient({ port, host = '127.0.0.1', timeout = 2500, httpModule = http }) {
  function request(method, path, { headers, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = httpModule.request({ host, port, path, method, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const reason = parsed && parsed.error ? parsed.error : `HTTP ${res.statusCode}`;
            reject(new Error(reason));
            return;
          }
          resolve(parsed);
        });
      });
      req.setTimeout(timeout, () => req.destroy(new Error('本机服务响应超时')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  return {
    devices: () => request('GET', '/api/devices').then(normalizeDevices),
    act: (action, id) => {
      const spec = actionRequest(action, id);
      return request(spec.method, spec.path, spec);
    },
  };
}

module.exports = { ACTIONS, actionPath, actionRequest, relativeTime, normalizeDevices, createClient };
