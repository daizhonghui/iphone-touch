'use strict';

// 解析 Windows 版本资源（VS_VERSIONINFO）缓冲区，取「文件说明」当应用名。
//
// 为什么不直接调 VerQueryValueW：它要传 void** 出参，FFI 写错就直接崩，
// 而这段二进制结构是公开且稳定的，用 JS 解析既能跨平台单测，也不会挂。
// 结构（每个块都是）：
//   WORD wLength; WORD wValueLength; WORD wType; WCHAR szKey[]; padding;
//   BYTE Value[wValueLength]; padding; Children[]

const VALUE_TEXT = 1;

function readWideZ(buffer, offset, end) {
  let cursor = offset;
  let text = '';
  while (cursor + 1 < end) {
    const code = buffer.readUInt16LE(cursor);
    cursor += 2;
    if (code === 0) break;
    text += String.fromCharCode(code);
  }
  return { text, next: cursor };
}

const align4 = (value) => (value + 3) & ~3;

/**
 * 递归收集所有字符串键值对（StringFileInfo 下的 FileDescription / ProductName 等）。
 * @returns {Record<string,string>}
 */
function parseVersionInfo(buffer) {
  const out = {};
  if (!Buffer.isBuffer(buffer) || buffer.length < 6) return out;

  const visit = (start, end, depth) => {
    if (depth > 4) return;
    let cursor = start;
    const limit = Math.min(end, buffer.length);

    while (cursor + 6 <= limit) {
      const length = buffer.readUInt16LE(cursor);
      const valueLength = buffer.readUInt16LE(cursor + 2);
      const type = buffer.readUInt16LE(cursor + 4);
      if (length < 6) return; // 结构损坏，停止

      const blockEnd = Math.min(cursor + length, limit);
      const { text: key, next } = readWideZ(buffer, cursor + 6, blockEnd);
      let valueStart = align4(next);

      // 文本值以 WCHAR 计数；二进制值（VS_FIXEDFILEINFO）以字节计数
      const valueBytes = type === VALUE_TEXT ? valueLength * 2 : valueLength;
      if (key && type === VALUE_TEXT && valueLength > 1) {
        const raw = buffer.slice(valueStart, Math.min(valueStart + valueBytes, blockEnd));
        out[key] = raw.toString('utf16le').replace(/\u0000+$/, '');
      }

      const childStart = align4(valueStart + valueBytes);
      if (childStart < blockEnd) visit(childStart, blockEnd, depth + 1);
      cursor = blockEnd;
    }
  };

  visit(0, buffer.length, 0);
  return out;
}

/** 从版本资源里挑一个适合当应用名的字段 */
function pickAppName(info, fallback) {
  const candidates = [info.FileDescription, info.ProductName];
  for (const candidate of candidates) {
    const name = String(candidate || '').trim();
    if (name) return name;
  }
  return fallback;
}

module.exports = { parseVersionInfo, pickAppName };
