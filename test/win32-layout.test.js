'use strict';

// Win32 结构体布局校验：只在能加载 koffi 的机器上跑（darwin/linux/win 都行）。
// 目的：在没有 Windows 机器的情况下，仍然能验证 x64 上的 sizeof/offset
// 与 MSDN 一致 —— 这是 koffi 调用 SendInput / GetDIBits 不出错的前提。
const test = require('node:test');
const assert = require('node:assert/strict');

let koffi = null;
try {
  koffi = require('koffi');
} catch {
  koffi = null;
}

const api = require('../server/win32/api');

test('WIN32 结构体布局符合 x64 ABI', { skip: !koffi && 'koffi 未安装（macOS 以外的机器可能是这样）' }, () => {
  if (!koffi) return;
  const T = api.types();

  // INPUT（x64：40 字节，union 从偏移 8 开始）
  assert.equal(koffi.sizeof(T.MOUSEINPUT), 32, 'MOUSEINPUT 应该是 32 字节');
  assert.equal(koffi.sizeof(T.KEYBDINPUT), 24, 'KEYBDINPUT 应该是 24 字节');
  assert.equal(koffi.sizeof(T.INPUT), 40, 'INPUT 应该是 40 字节（SendInput 的 cbSize）');
  assert.equal(koffi.offsetof(T.INPUT, 'u'), 8, 'INPUT 的 union 应在偏移 8');

  // GDI / 图标
  assert.equal(koffi.sizeof(T.POINT), 8);
  assert.equal(koffi.sizeof(T.RECT), 16);
  assert.equal(koffi.sizeof(T.BITMAP), 32);
  assert.equal(koffi.sizeof(T.BITMAPINFOHEADER), 40, 'BITMAPINFOHEADER 应该是 40 字节');
  assert.equal(koffi.sizeof(T.BITMAPINFO), 44, 'BITMAPINFO = header + 1 个 RGBQUAD');
  assert.equal(koffi.sizeof(T.ICONINFO), 32, 'ICONINFO 含两个 HBITMAP');
});

test('FFI 原型表结构自检', () => {
  const names = Object.keys(api.DECLS);
  assert.ok(names.length > 20, '原型数量看起来不对');

  // 关键函数必须在表里（拼错名字在这里就能暴露）
  const required = [
    'SendInput', 'GetCursorPos', 'GetForegroundWindow', 'GetWindow', 'GetTopWindow',
    'GetWindowThreadProcessId', 'GetWindowTextW', 'GetClassNameW', 'ShowWindow',
    'SetForegroundWindow', 'AttachThreadInput', 'PrivateExtractIconsW', 'GetDIBits',
    'DwmGetWindowAttribute', 'GetFileVersionInfoW', 'QueryFullProcessImageNameW',
  ];
  for (const name of required) {
    assert.ok(name in api.DECLS, `缺少原型：${name}`);
  }

  for (const [name, [dll, signature]] of Object.entries(api.DECLS)) {
    assert.ok(api.DLLS[dll], `${name} 用了未登记的 dll 别名：${dll}`);
    assert.match(
      signature,
      new RegExp(`^[A-Za-z0-9_ ]+\\*?\\s+(__stdcall\\s+)?${name}\\(.*\\)$`),
      `${name} 的原型格式不正确：${signature}`,
    );
    assert.ok(signature.includes('(') && signature.trim().endsWith(')'), `${name} 原型缺少参数表`);
  }
});

test('机构体字段前置声明不被 dll 加载影响（types() 可独立调用）', { skip: !koffi && 'koffi 未安装' }, () => {
  if (!koffi) return;
  const T = api.types();
  assert.equal(T.INPUT, api.types().INPUT, '类型声明应缓存复用');
});
