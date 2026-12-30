'use strict';

// Windows 外壳这一层的可跨平台验证部分：
//   - 设备管理接口的请求构造与响应归一化（纯函数）
//   - host-api 客户端与真实 HTTP 服务（本机回环，模拟 server/index.js 的返回）
//   - 外壳接线静态检查：preload 暴露的方法与 main 注册的 IPC 一一对应
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const {
  ACTIONS,
  actionPath,
  actionRequest,
  relativeTime,
  normalizeDevices,
  createClient,
} = require('../win/host-api');

const ROOT = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

// MARK: - 纯函数

test('相对时间：刚刚 / 分钟 / 小时 / 天', () => {
  const now = 1_700_000_000_000;
  assert.equal(relativeTime(now, now), '刚刚');
  assert.equal(relativeTime(now - 20_000, now), '刚刚');
  assert.equal(relativeTime(now - 60_000, now), '1 分钟前');
  assert.equal(relativeTime(now - 5 * 60_000, now), '5 分钟前');
  assert.equal(relativeTime(now - 59 * 60_000, now), '59 分钟前');
  assert.equal(relativeTime(now - 3 * 3600_000, now), '3 小时前');
  assert.equal(relativeTime(now - 50 * 3600_000, now), '2 天前');
});

test('相对时间：缺失或非法时间戳不显示「NaN 分钟前」', () => {
  assert.equal(relativeTime(0), '未知');
  assert.equal(relativeTime(undefined), '未知');
  assert.equal(relativeTime('abc'), '未知');
});

test('设备列表归一化：丢弃没有 id 的脏数据，补默认值并排序', () => {
  const { pending, devices } = normalizeDevices({
    pending: [
      { id: 'b', name: 'Android', ip: '192.168.1.9', at: 200 },
      { name: '没有 id' },
      { id: 'a', at: 100 },
    ],
    devices: [
      { id: 'd1', name: 'iPhone', ip: '192.168.1.5', pairedAt: 10, lastSeen: 100, connected: true },
      { id: 'd2', lastSeen: 300 },
      null,
    ],
  });

  // 待确认请求：先来的排前面，缺字段用兜底值
  assert.deepEqual(pending.map((item) => item.id), ['a', 'b']);
  assert.equal(pending[0].name, '手机');
  assert.equal(pending[0].ip, '');

  // 已配对：按最近活跃倒序，connected 缺省为 false
  assert.deepEqual(devices.map((item) => item.id), ['d2', 'd1']);
  assert.equal(devices[0].name, '手机');
  assert.equal(devices[0].connected, false);
  assert.equal(devices[1].connected, true);
});

test('设备列表归一化：字段类型不对时返回空列表而不是抛错', () => {
  assert.deepEqual(normalizeDevices(null), { pending: [], devices: [] });
  assert.deepEqual(normalizeDevices({ pending: 'x', devices: 5 }), { pending: [], devices: [] });
});

test('动作白名单：只接受允许/拒绝/断开/移除', () => {
  assert.deepEqual([...ACTIONS].sort(), ['approve', 'disconnect', 'reject', 'remove']);
  assert.equal(actionPath('approve'), '/api/devices/approve');
  assert.throws(() => actionPath('rm -rf'), /未知设备操作/);
  assert.throws(() => actionRequest('approve', ''), /缺少设备 id/);
});

test('动作请求：JSON Content-Type + 正确的 Content-Length（服务端会校验）', () => {
  const spec = actionRequest('disconnect', 'abc123');
  assert.equal(spec.method, 'POST');
  assert.equal(spec.path, '/api/devices/disconnect');
  assert.match(spec.headers['Content-Type'], /application\/json/);
  assert.equal(Number(spec.headers['Content-Length']), Buffer.byteLength(spec.body));
  assert.deepEqual(JSON.parse(spec.body), { id: 'abc123' });
});

// MARK: - HTTP 客户端（对着真实的本机服务）

function stubServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

test('客户端：拉设备列表并归一化', async () => {
  const { server, port } = await stubServer((req, res) => {
    assert.equal(req.url, '/api/devices');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      pending: [{ id: 'p1', name: 'Pixel', ip: '10.0.0.8', at: 1 }],
      devices: [{ id: 'd1', name: 'iPhone', lastSeen: 2, connected: true }],
    }));
  });

  try {
    const client = createClient({ port });
    const result = await client.devices();
    assert.equal(result.pending[0].id, 'p1');
    assert.equal(result.devices[0].connected, true);
  } finally {
    server.close();
  }
});

test('客户端：动作请求把 id 发到对应的路径', async () => {
  const seen = [];
  const { server, port } = await stubServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, contentType: req.headers['content-type'], body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  try {
    const client = createClient({ port });
    await client.act('approve', 'req-1');
    await client.act('remove', 'dev-2');
    assert.deepEqual(seen.map((item) => [item.method, item.url]), [
      ['POST', '/api/devices/approve'],
      ['POST', '/api/devices/remove'],
    ]);
    assert.deepEqual(seen.map((item) => JSON.parse(item.body).id), ['req-1', 'dev-2']);
  } finally {
    server.close();
  }
});

test('客户端：403/404 被转成可读错误，界面能直接显示', async () => {
  const { server, port } = await stubServer((req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'loopback only' }));
  });

  try {
    const client = createClient({ port });
    await assert.rejects(() => client.act('approve', 'x'), /loopback only/);
  } finally {
    server.close();
  }
});

// MARK: - 外壳接线静态检查（没有 Windows 机器也能守住回归）

test('preload 暴露的设备动作与 main 注册的 IPC 一一对应', () => {
  const preload = read('win/preload.js');
  const main = read('win/main.js');

  for (const action of ACTIONS) {
    assert.match(preload, new RegExp(`${action}: \\(id\\) => ipcRenderer\\.invoke\\('${action}'`),
      `preload 没有暴露 ${action}`);
    assert.match(main, new RegExp(`ipcMain\\.handle\\('${action}'`),
      `main 没有注册 ${action} 的 IPC`);
  }
});

test('主进程接上了状态行里的 pair-request，并会抢焦点提醒', () => {
  const main = read('win/main.js');
  assert.match(main, /case 'pair-request'/);
  assert.match(main, /announcePending/);
  assert.match(main, /flashFrame\(true\)/);
});

test('外壳每 2 秒轮询设备接口，退出时停掉定时器', () => {
  const main = read('win/main.js');
  assert.match(main, /setInterval\(pollDevices, 2000\)/);
  assert.match(main, /stopDevicePolling\(\)/);
});

test('手机页面仍按被控端平台渲染 ⌘ / Ctrl（不能因为 Windows 改动而退化）', () => {
  const app = read('public/app.js');
  assert.match(app, /platform !== remotePlatform/);
  assert.match(app, /label: 'Ctrl\+W'/);
  assert.match(app, /label: '⌘W'/);

  // 服务端把 Windows 的平台名给到手机（ready.platform）
  assert.match(read('server/windows.js'), /platformLabel = 'Windows'/);
});
