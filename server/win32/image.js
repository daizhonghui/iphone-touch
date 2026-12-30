'use strict';

// 图标处理：Win32 拿到的位图是 BGRA，手机端要 PNG，这里做
// 「BGRA → RGBA → 缩小 → PNG」的纯 JS 处理，不依赖任何原生图像库。
const zlib = require('zlib');

// MARK: - 像素转换

/** BGRA（GDI 的 32bpp DIB，自下而上）→ RGBA（自上而下） */
function bgraToRgba(bgra, width, height, { bottomUp = true } = {}) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcRow = bottomUp ? height - 1 - y : y;
    for (let x = 0; x < width; x += 1) {
      const src = (srcRow * width + x) * 4;
      const dst = (y * width + x) * 4;
      rgba[dst] = bgra[src + 2];
      rgba[dst + 1] = bgra[src + 1];
      rgba[dst + 2] = bgra[src];
      rgba[dst + 3] = bgra[src + 3];
    }
  }
  return rgba;
}

/** 整张图完全没有 alpha（老式图标）：全部当不透明，避免整块变透明 */
function ensureOpaque(rgba) {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 0) return rgba;
  }
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return rgba;
}

/** 平均缩放到不超过 max 的方形（图标最大 256px，手机上显示 40px，够用且省流量） */
function downscale(rgba, width, height, max) {
  const scale = max / Math.max(width, height);
  if (scale >= 1) return { data: rgba, width, height };

  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));
  const out = Buffer.alloc(outWidth * outHeight * 4);

  for (let y = 0; y < outHeight; y += 1) {
    const y0 = Math.floor((y * height) / outHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / outHeight));
    for (let x = 0; x < outWidth; x += 1) {
      const x0 = Math.floor((x * width) / outWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / outWidth));

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const src = (sy * width + sx) * 4;
          r += rgba[src];
          g += rgba[src + 1];
          b += rgba[src + 2];
          a += rgba[src + 3];
          count += 1;
        }
      }
      const dst = (y * outWidth + x) * 4;
      out[dst] = Math.round(r / count);
      out[dst + 1] = Math.round(g / count);
      out[dst + 2] = Math.round(b / count);
      out[dst + 3] = Math.round(a / count);
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

// MARK: - PNG 编码

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** RGBA → PNG（8bit/通道，真彩 + alpha，每行 filter 0，zlib 压缩） */
function encodePng(rgba, width, height) {
  if (rgba.length !== width * height * 4) {
    throw new Error(`像素数据长度与尺寸不匹配：${rgba.length} != ${width * height * 4}`);
  }

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: truecolor + alpha
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 一步到位：BGRA(DIB) → PNG base64，尺寸超过 max 时先缩小 */
function dibToPngBase64(bgra, width, height, max = 72) {
  const rgba = ensureOpaque(bgraToRgba(bgra, width, height));
  const scaled = downscale(rgba, width, height, max);
  return encodePng(scaled.data, scaled.width, scaled.height).toString('base64');
}

module.exports = { bgraToRgba, ensureOpaque, downscale, encodePng, dibToPngBase64, crc32 };
