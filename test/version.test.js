'use strict';

// 版本资源（VS_VERSIONINFO）解析：用构造出来的二进制验证，不依赖 Windows
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVersionInfo, pickAppName } = require('../server/win32/version');

const pad4 = (buffer) => {
  const rest = buffer.length % 4;
  return rest === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(4 - rest)]);
};

/** 造一个文本块：wType=1，wValueLength 以 WCHAR 计 */
function textBlock(key, value) {
  const keyBuffer = Buffer.from(`${key}\u0000`, 'utf16le');
  const valueBuffer = Buffer.from(`${value}\u0000`, 'utf16le');
  const head = Buffer.alloc(6);
  head.writeUInt16LE(value.length + 1, 2);
  head.writeUInt16LE(1, 4);
  const body = pad4(Buffer.concat([head, keyBuffer]));
  const full = pad4(Buffer.concat([body, valueBuffer]));
  full.writeUInt16LE(full.length, 0);
  return full;
}

/** 造一个容器块（无文本值），children 依次拼接 */
function containerBlock(key, children, valueLength = 0) {
  const keyBuffer = Buffer.from(`${key}\u0000`, 'utf16le');
  const head = Buffer.alloc(6);
  head.writeUInt16LE(valueLength, 2);
  head.writeUInt16LE(0, 4);
  const body = pad4(Buffer.concat([head, keyBuffer]));
  const full = pad4(Buffer.concat([body, ...children]));
  full.writeUInt16LE(full.length, 0);
  return full;
}

function buildVersionInfo(strings) {
  const table = containerBlock('040904B0', Object.entries(strings).map(([key, value]) => textBlock(key, value)));
  const stringFileInfo = containerBlock('StringFileInfo', [table]);
  const fixed = Buffer.alloc(52); // VS_FIXEDFILEINFO 占位
  const root = containerBlock('VS_VERSION_INFO', [stringFileInfo], fixed.length);
  const head = root.subarray(0, 6);
  return Buffer.concat([pad4(Buffer.concat([head, Buffer.from('VS_VERSION_INFO\u0000', 'utf16le')])), fixed, stringFileInfo]);
}

test('能取出 FileDescription 与 ProductName', () => {
  const buffer = buildVersionInfo({
    CompanyName: 'Microsoft Corporation',
    FileDescription: '记事本',
    FileVersion: '10.0.19041.1',
    ProductName: 'Microsoft® Windows® Operating System',
  });
  // 修正根块的 wLength（上面的拼装为了可读性省略了长度计算）
  buffer.writeUInt16LE(buffer.length, 0);

  const info = parseVersionInfo(buffer);
  assert.equal(info.FileDescription, '记事本');
  assert.equal(info.ProductName, 'Microsoft® Windows® Operating System');
  assert.equal(info.FileVersion, '10.0.19041.1');
});

test('pickAppName 优先 FileDescription，其次 ProductName，最后兜底', () => {
  assert.equal(pickAppName({ FileDescription: 'Chrome', ProductName: 'Google Chrome' }, 'x'), 'Chrome');
  assert.equal(pickAppName({ ProductName: 'Google Chrome' }, 'x'), 'Google Chrome');
  assert.equal(pickAppName({}, 'chrome'), 'chrome');
  assert.equal(pickAppName({ FileDescription: '   ' }, 'chrome'), 'chrome');
});

test('损坏或不完整的缓冲区不会抛异常', () => {
  assert.deepEqual(parseVersionInfo(Buffer.alloc(0)), {});
  assert.deepEqual(parseVersionInfo(Buffer.from([1, 2, 3])), {});
  assert.deepEqual(parseVersionInfo(Buffer.alloc(64, 0xff)), {});
  assert.deepEqual(parseVersionInfo(null), {});
});

test('空字符串值的键不会写成空名字', () => {
  const buffer = buildVersionInfo({ FileDescription: '', ProductName: '有名字' });
  buffer.writeUInt16LE(buffer.length, 0);
  const info = parseVersionInfo(buffer);
  assert.equal(pickAppName(info, 'fallback'), '有名字');
});
