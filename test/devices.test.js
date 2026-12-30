'use strict';

// 已配对设备存储：配对记录、旧格式迁移、公开列表不泄露 token
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDeviceStore, publicId } = require('../server/devices');

const quiet = { warn: () => {} };

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touchpad-devices-'));
  return path.join(dir, 'devices.json');
}

test('public id 稳定且不暴露 token 本身', () => {
  const token = 'super-secret-session-token';
  const id = publicId(token);
  assert.equal(id, publicId(token));
  assert.equal(id.length, 12);
  assert.ok(!id.includes(token));
  assert.notEqual(publicId(token), publicId(`${token}x`));
});

test('配对成功后可按 token 找回，并按最近活跃时间排序', () => {
  const file = tempFile();
  let clock = 1000;
  const store = createDeviceStore({ file, log: quiet, now: () => (clock += 1000) });

  const phone = store.add({ token: 't-phone', name: 'iPhone', ip: '192.168.1.7' });
  const pad = store.add({ token: 't-pad', name: 'iPad', ip: '192.168.1.8' });

  assert.equal(store.count(), 2);
  assert.equal(store.findByToken('t-phone').id, phone.id);
  assert.equal(store.findById(pad.id).name, 'iPad');

  store.touch(store.findByToken('t-phone'));
  assert.equal(store.list()[0].name, 'iPhone', '刚活跃的设备排在最前');
});

test('公开列表不含会话 token', () => {
  const store = createDeviceStore({ file: tempFile(), log: quiet });
  store.add({ token: 'secret-token', name: 'iPhone', ip: '192.168.1.7' });
  const [device] = store.list();
  assert.deepEqual(Object.keys(device).sort(), ['id', 'ip', 'lastSeen', 'name', 'pairedAt']);
  assert.ok(!JSON.stringify(store.list()).includes('secret-token'));
});

test('移除设备后无法再用原 token 鉴权', () => {
  const store = createDeviceStore({ file: tempFile(), log: quiet });
  const device = store.add({ token: 't-1', name: 'iPhone' });
  assert.ok(store.findByToken('t-1'));
  store.remove(device.id);
  assert.equal(store.findByToken('t-1'), null);
  assert.equal(store.count(), 0);
});

test('落盘后可重新加载（含 v2 格式）', () => {
  const file = tempFile();
  const store = createDeviceStore({ file, log: quiet });
  store.add({ token: 't-keep', name: 'iPhone', ip: '192.168.1.9' });

  const reloaded = createDeviceStore({ file, log: quiet });
  reloaded.load();
  assert.equal(reloaded.count(), 1);
  assert.equal(reloaded.findByToken('t-keep').name, 'iPhone');
  assert.equal(reloaded.list()[0].ip, '192.168.1.9');
  // 文件权限：只有本人可读
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('旧版 { token: {name, pairedAt, lastSeen} } 格式能平滑迁移', () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({
    'legacy-token-a': { name: 'iPhone', pairedAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-02T00:00:00.000Z' },
    'legacy-token-b': { name: 'Android', pairedAt: '2026-01-03T00:00:00.000Z', lastSeen: '2026-01-04T00:00:00.000Z' },
  }));

  const store = createDeviceStore({ file, log: quiet });
  store.load();
  assert.equal(store.count(), 2);
  assert.equal(store.findByToken('legacy-token-a').name, 'iPhone');
  assert.equal(store.findById(publicId('legacy-token-b')).name, 'Android');
  assert.ok(store.list()[0].lastSeen >= store.list()[1].lastSeen);
});

test('文件损坏时按空列表处理，不影响服务启动', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{ not json');
  const store = createDeviceStore({ file, log: quiet });
  assert.deepEqual(store.load(), []);
  assert.equal(store.count(), 0);
});
