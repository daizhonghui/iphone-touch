'use strict';

// 已配对设备的存储与查询。
// 每一台被允许的设备都有：稳定的公开 id（给电脑端界面用，可安全出现在本地 HTTP 里）、
// 会话 token（真正的凭据，写在 data/devices.json，权限 0600）以及最近活跃时间。
// 纯逻辑 + 文件读写，不碰网络，方便单测直接跑。

const crypto = require('crypto');

/** 公开 id：token 的哈希前缀。反过来推不出 token，也不会因为界面展示而泄露凭据 */
function publicId(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

function createDeviceStore({ file, log = console, now = () => Date.now() }) {
  /** id -> { id, token, name, ip, pairedAt, lastSeen } */
  const records = new Map();
  let dirty = false;

  function load() {
    let raw = null;
    try {
      raw = JSON.parse(require('fs').readFileSync(file, 'utf8'));
    } catch {
      raw = null;
    }
    records.clear();

    if (Array.isArray(raw)) {
      // v2：数组形式
      for (const item of raw) adopt(item);
    } else if (raw && Array.isArray(raw.devices)) {
      for (const item of raw.devices) adopt(item);
    } else if (raw && typeof raw === 'object') {
      // v1（旧版）：{ sessionToken: { name, pairedAt, lastSeen } }
      for (const [token, value] of Object.entries(raw)) {
        adopt({ token, name: value && value.name, pairedAt: value && value.pairedAt, lastSeen: value && value.lastSeen });
      }
    }
    return list();
  }

  function adopt(item) {
    if (!item || typeof item.token !== 'string' || !item.token) return;
    const id = typeof item.id === 'string' && item.id ? item.id : publicId(item.token);
    const pairedAt = Number(item.pairedAt) || now();
    records.set(id, {
      id,
      token: item.token,
      name: typeof item.name === 'string' && item.name ? item.name.slice(0, 40) : '手机',
      ip: typeof item.ip === 'string' ? item.ip : '',
      pairedAt,
      lastSeen: Number(item.lastSeen) || pairedAt,
    });
  }

  function save() {
    const data = JSON.stringify({ version: 2, devices: [...records.values()] }, null, 2);
    try {
      const fs = require('fs');
      const path = require('path');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { mode: 0o600 });
      dirty = false;
    } catch (err) {
      log.warn(`保存配对设备失败：${err.message}`);
    }
  }

  function saveIfDirty() {
    if (dirty) save();
  }

  /** 配对成功：为这台设备建记录（token 由调用方保证是全新随机的） */
  function add({ token, name, ip }) {
    const id = publicId(token);
    const at = now();
    records.set(id, {
      id,
      token,
      name: name ? String(name).slice(0, 40) : '手机',
      ip: ip || '',
      pairedAt: at,
      lastSeen: at,
    });
    save();
    return records.get(id);
  }

  function findByToken(token) {
    if (!token) return null;
    const record = records.get(publicId(token));
    return record && record.token === token ? record : null;
  }

  function findById(id) {
    return records.get(id) || null;
  }

  /** 更新最近活跃时间（只在内存里改，定时落盘，避免每条指令都写磁盘） */
  function touch(record) {
    if (!record) return;
    record.lastSeen = now();
    dirty = true;
  }

  function remove(id) {
    const record = records.get(id);
    if (!record) return null;
    records.delete(id);
    save();
    return record;
  }

  /** 给电脑端界面用的列表：不含 token */
  function list() {
    return [...records.values()]
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((record) => ({
        id: record.id,
        name: record.name,
        ip: record.ip || '',
        pairedAt: record.pairedAt,
        lastSeen: record.lastSeen,
      }));
  }

  return { load, save, saveIfDirty, add, findByToken, findById, touch, remove, list, count: () => records.size };
}

module.exports = { createDeviceStore, publicId };
