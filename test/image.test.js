'use strict';

// PNG 编码 / 像素转换（纯 JS）—— 跨平台可测
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const image = require('../server/win32/image');

/** 只解我们自己的编码器产物：签名 + IHDR + IDAT + IEND，逐行 filter 都是 0 */
function decodePng(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  let offset = 8;
  let header = null;
  const idat = [];

  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    offset += 12 + length;
  }

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = header.width * 4 + 1;
  assert.equal(raw.length, stride * header.height, '解压后的数据长度应与尺寸吻合');

  const pixels = Buffer.alloc(header.width * header.height * 4);
  for (let y = 0; y < header.height; y += 1) {
    assert.equal(raw[y * stride], 0, '每行的 filter 字节应为 0');
    raw.copy(pixels, y * header.width * 4, y * stride + 1, (y + 1) * stride);
  }
  return { ...header, pixels };
}

test('BGRA(自下而上) 转 RGBA(自上而下)', () => {
  // 2x2：左下角红、右下角绿、左上角蓝、右上角白
  const bgra = Buffer.from([
    0, 0, 255, 255, 0, 255, 0, 255, // 下面一行（BGR）
    255, 0, 0, 255, 255, 255, 255, 255, // 上面一行
  ]);
  const rgba = image.bgraToRgba(bgra, 2, 2);
  assert.deepEqual([...rgba.subarray(0, 4)], [0, 0, 255, 255], '左上角应是蓝色');
  assert.deepEqual([...rgba.subarray(8, 12)], [255, 0, 0, 255], '左下角应是红色');
});

test('PNG 编码可被正确解回像素', () => {
  const width = 3;
  const height = 2;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = i * 10;
    rgba[i * 4 + 1] = 255 - i * 10;
    rgba[i * 4 + 2] = 7;
    rgba[i * 4 + 3] = 200;
  }
  const png = image.encodePng(rgba, width, height);
  const decoded = decodePng(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.equal(decoded.bitDepth, 8);
  assert.equal(decoded.colorType, 6);
  assert.deepEqual([...decoded.pixels], [...rgba]);
});

test('尺寸不匹配时报错而不是产出坏 PNG', () => {
  assert.throws(() => image.encodePng(Buffer.alloc(10), 2, 2), /长度与尺寸不匹配/);
});

test('缩小到目标边长以内', () => {
  const width = 256;
  const height = 128;
  const rgba = Buffer.alloc(width * height * 4, 128);
  const scaled = image.downscale(rgba, width, height, 64);
  assert.equal(scaled.width, 64);
  assert.equal(scaled.height, 32);
  assert.equal(scaled.data.length, 64 * 32 * 4);
  // 平均色保持不变
  assert.equal(scaled.data[0], 128);
});

test('本身已经够小时不放大', () => {
  const rgba = Buffer.alloc(32 * 32 * 4, 10);
  const scaled = image.downscale(rgba, 32, 32, 64);
  assert.equal(scaled.width, 32);
  assert.equal(scaled.height, 32);
  assert.equal(scaled.data, rgba);
});

test('全透明位图会被当成不透明（老式无 alpha 图标兜底）', () => {
  const rgba = Buffer.from([1, 2, 3, 0, 4, 5, 6, 0]);
  image.ensureOpaque(rgba);
  assert.deepEqual([...rgba], [1, 2, 3, 255, 4, 5, 6, 255]);
});

test('带 alpha 的位图不会被改动', () => {
  const rgba = Buffer.from([1, 2, 3, 0, 4, 5, 6, 255]);
  image.ensureOpaque(rgba);
  assert.deepEqual([...rgba], [1, 2, 3, 0, 4, 5, 6, 255]);
});

test('DIB → PNG base64 一步到位', () => {
  const width = 4;
  const height = 4;
  const bgra = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    bgra[i * 4] = 30; // B
    bgra[i * 4 + 1] = 60; // G
    bgra[i * 4 + 2] = 90; // R
    bgra[i * 4 + 3] = 255;
  }
  const base64 = image.dibToPngBase64(bgra, width, height, 72);
  const png = Buffer.from(base64, 'base64');
  const decoded = decodePng(png);
  assert.deepEqual([...decoded.pixels.subarray(0, 4)], [90, 60, 30, 255]);
});

test('crc32 与已知值一致', () => {
  assert.equal(image.crc32(Buffer.from('123456789')), 0xcbf43926);
});
