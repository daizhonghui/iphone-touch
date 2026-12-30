'use strict';

// Win32 调用层（koffi FFI）。
//
// 设计要点：
//   - 句柄一律用 uintptr_t 承载（x64 上指针就是 64 位整数），JS 侧拿到的是普通数字，
//     可以当 Map key、可以直接比较，不用处理 opaque 指针对象。
//   - 结构体全部用定宽类型（int32_t / uint32_t / uintptr_t），保证 x64 Windows 上的
//     布局与 macOS 上跑单测时的布局完全一致（koffi 也支持在 mac 上声明这些类型，
//     所以 sizeof/offsetof 是可以跨平台验证的）。
//   - 所有函数原型集中在 DECLS 表里，方便静态走查；单测会校验表结构。
//   - koffi 只在真正跑在 Windows 上时才 require：macOS 打包产物里没有 koffi，
//     不能因为顶层 import 把 macOS 版本带崩。
const C = require('./constants');
const { parseVersionInfo, pickAppName } = require('./version');
const image = require('./image');

const ICON_REQUEST = 64; // 向系统要 64px 图标
const ICON_MAX = 64; // 手机端按 40px 展示，64 足够清晰且体积小

// MARK: - 函数原型表
//   [dll, 原型字符串]；原型里用 PT_ 前缀的结构体名，避免和别的库撞名
const DECLS = {
  // user32 —— 输入注入
  SendInput: ['user32', 'uint32_t __stdcall SendInput(uint32_t cInputs, PT_INPUT *pInputs, int cbSize)'],
  MapVirtualKeyW: ['user32', 'uint32_t __stdcall MapVirtualKeyW(uint32_t uCode, uint32_t uMapType)'],
  GetCursorPos: ['user32', 'int __stdcall GetCursorPos(_Out_ PT_POINT *lpPoint)'],
  GetSystemMetrics: ['user32', 'int __stdcall GetSystemMetrics(int nIndex)'],
  keybd_event: ['user32', 'void __stdcall keybd_event(uint8_t bVk, uint8_t bScan, uint32_t dwFlags, uintptr_t dwExtraInfo)'],

  // user32 —— 窗口
  GetForegroundWindow: ['user32', 'uintptr_t __stdcall GetForegroundWindow()'],
  GetTopWindow: ['user32', 'uintptr_t __stdcall GetTopWindow(uintptr_t hWnd)'],
  GetWindow: ['user32', 'uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32_t uCmd)'],
  FindWindowExW: ['user32', 'uintptr_t __stdcall FindWindowExW(uintptr_t hWndParent, uintptr_t hWndChildAfter, const char16_t *lpszClass, const char16_t *lpszWindow)'],
  IsWindow: ['user32', 'int __stdcall IsWindow(uintptr_t hWnd)'],
  IsWindowVisible: ['user32', 'int __stdcall IsWindowVisible(uintptr_t hWnd)'],
  IsIconic: ['user32', 'int __stdcall IsIconic(uintptr_t hWnd)'],
  GetWindowTextLengthW: ['user32', 'int __stdcall GetWindowTextLengthW(uintptr_t hWnd)'],
  GetWindowTextW: ['user32', 'int __stdcall GetWindowTextW(uintptr_t hWnd, _Out_ uint8_t *lpString, int nMaxCount)'],
  GetClassNameW: ['user32', 'int __stdcall GetClassNameW(uintptr_t hWnd, _Out_ uint8_t *lpClassName, int nMaxCount)'],
  GetWindowThreadProcessId: ['user32', 'uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *lpdwProcessId)'],
  GetWindowLongPtrW: ['user32', 'intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)'],
  GetWindowRect: ['user32', 'int __stdcall GetWindowRect(uintptr_t hWnd, _Out_ PT_RECT *lpRect)'],
  ShowWindow: ['user32', 'int __stdcall ShowWindow(uintptr_t hWnd, int nCmdShow)'],
  BringWindowToTop: ['user32', 'int __stdcall BringWindowToTop(uintptr_t hWnd)'],
  SetForegroundWindow: ['user32', 'int __stdcall SetForegroundWindow(uintptr_t hWnd)'],
  SetActiveWindow: ['user32', 'uintptr_t __stdcall SetActiveWindow(uintptr_t hWnd)'],
  AttachThreadInput: ['user32', 'int __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, int fAttach)'],

  // user32 —— 图标
  PrivateExtractIconsW: ['user32', 'uint32_t __stdcall PrivateExtractIconsW(const char16_t *szFileName, int nIconIndex, int cxIcon, int cyIcon, _Out_ uintptr_t *phicon, _Out_ uint32_t *piconid, uint32_t nIcon, uint32_t flags)'],
  GetIconInfo: ['user32', 'int __stdcall GetIconInfo(uintptr_t hIcon, _Out_ PT_ICONINFO *piconinfo)'],
  DestroyIcon: ['user32', 'int __stdcall DestroyIcon(uintptr_t hIcon)'],

  // kernel32
  OpenProcess: ['kernel32', 'uintptr_t __stdcall OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)'],
  CloseHandle: ['kernel32', 'int __stdcall CloseHandle(uintptr_t hObject)'],
  QueryFullProcessImageNameW: ['kernel32', 'int __stdcall QueryFullProcessImageNameW(uintptr_t hProcess, uint32_t dwFlags, _Out_ uint8_t *lpExeName, _Inout_ uint32_t *lpdwSize)'],
  GetCurrentThreadId: ['kernel32', 'uint32_t __stdcall GetCurrentThreadId()'],

  // gdi32
  CreateCompatibleDC: ['gdi32', 'uintptr_t __stdcall CreateCompatibleDC(uintptr_t hdc)'],
  DeleteDC: ['gdi32', 'int __stdcall DeleteDC(uintptr_t hdc)'],
  GetObjectW: ['gdi32', 'int __stdcall GetObjectW(uintptr_t h, int c, _Out_ PT_BITMAP *pv)'],
  GetDIBits: ['gdi32', 'int __stdcall GetDIBits(uintptr_t hdc, uintptr_t hbm, uint32_t start, uint32_t cLines, _Out_ uint8_t *lpvBits, _Inout_ PT_BITMAPINFO *lpbmi, uint32_t usage)'],
  DeleteObject: ['gdi32', 'int __stdcall DeleteObject(uintptr_t ho)'],

  // dwmapi —— 过滤 UWP 隐藏窗口
  DwmGetWindowAttribute: ['dwmapi', 'int __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t dwAttribute, _Out_ uint32_t *pvAttribute, uint32_t cbAttribute)'],

  // version —— 读 exe 的「文件说明」当应用名
  GetFileVersionInfoSizeW: ['version', 'uint32_t __stdcall GetFileVersionInfoSizeW(const char16_t *lptstrFilename, _Out_ uint32_t *lpdwHandle)'],
  GetFileVersionInfoW: ['version', 'int __stdcall GetFileVersionInfoW(const char16_t *lptstrFilename, uint32_t dwHandle, uint32_t dwLen, _Out_ uint8_t *lpData)'],
};

const DLLS = {
  user32: 'user32.dll',
  kernel32: 'kernel32.dll',
  gdi32: 'gdi32.dll',
  dwmapi: 'dwmapi.dll',
  version: 'version.dll',
};

/** 声明所有结构体类型（单独导出，测试里不加载任何 dll 也能校验布局） */
function declareTypes(koffi) {
  const POINT = koffi.struct('PT_POINT', { x: 'int32_t', y: 'int32_t' });
  const RECT = koffi.struct('PT_RECT', {
    left: 'int32_t',
    top: 'int32_t',
    right: 'int32_t',
    bottom: 'int32_t',
  });
  const MOUSEINPUT = koffi.struct('PT_MOUSEINPUT', {
    dx: 'int32_t',
    dy: 'int32_t',
    mouseData: 'uint32_t',
    dwFlags: 'uint32_t',
    time: 'uint32_t',
    dwExtraInfo: 'uintptr_t',
  });
  const KEYBDINPUT = koffi.struct('PT_KEYBDINPUT', {
    wVk: 'uint16_t',
    wScan: 'uint16_t',
    dwFlags: 'uint32_t',
    time: 'uint32_t',
    dwExtraInfo: 'uintptr_t',
  });
  const HARDWAREINPUT = koffi.struct('PT_HARDWAREINPUT', {
    uMsg: 'uint32_t',
    wParamL: 'uint16_t',
    wParamH: 'uint16_t',
  });
  const INPUT = koffi.struct('PT_INPUT', {
    type: 'uint32_t',
    u: koffi.union('PT_INPUT_UNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT }),
  });
  const BITMAP = koffi.struct('PT_BITMAP', {
    bmType: 'int32_t',
    bmWidth: 'int32_t',
    bmHeight: 'int32_t',
    bmWidthBytes: 'int32_t',
    bmPlanes: 'uint16_t',
    bmBitsPixel: 'uint16_t',
    bmBits: 'uintptr_t',
  });
  const BITMAPINFOHEADER = koffi.struct('PT_BITMAPINFOHEADER', {
    biSize: 'uint32_t',
    biWidth: 'int32_t',
    biHeight: 'int32_t',
    biPlanes: 'uint16_t',
    biBitCount: 'uint16_t',
    biCompression: 'uint32_t',
    biSizeImage: 'uint32_t',
    biXPelsPerMeter: 'int32_t',
    biYPelsPerMeter: 'int32_t',
    biClrUsed: 'uint32_t',
    biClrImportant: 'uint32_t',
  });
  const BITMAPINFO = koffi.struct('PT_BITMAPINFO', {
    bmiHeader: BITMAPINFOHEADER,
    bmiColors: koffi.array('uint8_t', 4),
  });
  const ICONINFO = koffi.struct('PT_ICONINFO', {
    fIcon: 'int32_t',
    xHotspot: 'uint32_t',
    yHotspot: 'uint32_t',
    hbmMask: 'uintptr_t',
    hbmColor: 'uintptr_t',
  });

  return { POINT, RECT, MOUSEINPUT, KEYBDINPUT, HARDWAREINPUT, INPUT, BITMAP, BITMAPINFOHEADER, BITMAPINFO, ICONINFO };
}

let cached = null;
let cachedTypes = null;

/** 只声明类型，不加载 dll（测试用来校验 x64 布局） */
function types() {
  if (!cachedTypes) cachedTypes = declareTypes(require('koffi'));
  return cachedTypes;
}

function load() {
  if (cached) return cached;

  const koffi = require('koffi');
  const T = types();

  // MARK: - 绑定函数

  const libs = {};
  for (const [alias, dll] of Object.entries(DLLS)) libs[alias] = koffi.load(dll);

  const F = {};
  for (const [name, [alias, signature]] of Object.entries(DECLS)) {
    F[name] = libs[alias].func(signature);
  }

  const {
    SendInput, MapVirtualKeyW, GetCursorPos, GetSystemMetrics, keybd_event,
    GetForegroundWindow, GetTopWindow, GetWindow, FindWindowExW, IsWindow, IsWindowVisible,
    IsIconic, GetWindowTextLengthW, GetWindowTextW, GetClassNameW, GetWindowThreadProcessId,
    GetWindowLongPtrW, GetWindowRect, ShowWindow, BringWindowToTop, SetForegroundWindow,
    SetActiveWindow, AttachThreadInput, PrivateExtractIconsW, GetIconInfo, DestroyIcon,
    OpenProcess, CloseHandle, QueryFullProcessImageNameW, GetCurrentThreadId,
    CreateCompatibleDC, DeleteDC, GetObjectW, GetDIBits, DeleteObject,
    DwmGetWindowAttribute, GetFileVersionInfoSizeW, GetFileVersionInfoW,
  } = F;

  const inputSize = koffi.sizeof(T.INPUT);

  // MARK: - 小工具

  function readWide(buffer, chars) {
    if (chars <= 0) return '';
    return buffer.toString('utf16le', 0, Math.min(chars * 2, buffer.length)).replace(/\u0000+$/, '');
  }

  function windowText(hwnd) {
    const length = GetWindowTextLengthW(hwnd);
    if (length <= 0) return '';
    const buffer = Buffer.alloc((length + 2) * 2);
    const copied = GetWindowTextW(hwnd, buffer, length + 2);
    return readWide(buffer, copied);
  }

  function className(hwnd) {
    const buffer = Buffer.alloc(512);
    const copied = GetClassNameW(hwnd, buffer, 256);
    return readWide(buffer, copied);
  }

  function windowPid(hwnd) {
    const out = [0];
    GetWindowThreadProcessId(hwnd, out);
    return out[0] >>> 0;
  }

  /** GetWindowThreadProcessId 的返回值就是窗口所属的线程 id */
  function windowThreadId(hwnd) {
    const out = [0];
    const threadId = GetWindowThreadProcessId(hwnd, out);
    return threadId >>> 0;
  }

  function isCloaked(hwnd) {
    const out = [0];
    const hr = DwmGetWindowAttribute(hwnd, C.DWMWA_CLOAKED, out, 4);
    return hr === 0 && out[0] !== 0;
  }

  /** UWP 的顶层窗口属于 ApplicationFrameHost.exe，真正的应用进程在 CoreWindow 子窗口上 */
  function resolveAppPid(hwnd, fallbackPid, cls) {
    if (cls !== 'ApplicationFrameWindow') return fallbackPid;
    try {
      const child = FindWindowExW(hwnd, 0, 'Windows.UI.Core.CoreWindow', null);
      if (child) {
        const pid = windowPid(child);
        if (pid) return pid;
      }
    } catch {
      // 解析失败就当普通进程处理
    }
    return fallbackPid;
  }

  const exePathCache = new Map(); // pid -> 路径（60 秒 TTL，避免 PID 复用导致错名）
  const exePathStamp = new Map();

  function processImagePath(pid) {
    const now = Date.now();
    if (exePathCache.has(pid) && now - (exePathStamp.get(pid) || 0) < 60_000) {
      return exePathCache.get(pid);
    }

    let result = null;
    let handle = 0;
    try {
      handle = OpenProcess(C.PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (handle) {
        const buffer = Buffer.alloc(4096 * 2);
        const size = [4096];
        if (QueryFullProcessImageNameW(handle, 0, buffer, size)) {
          result = readWide(buffer, size[0]) || null;
        }
      }
    } catch {
      result = null;
    } finally {
      if (handle) CloseHandle(handle);
    }

    exePathCache.set(pid, result);
    exePathStamp.set(pid, now);
    return result;
  }

  const descriptionCache = new Map(); // exe 路径 -> 文件说明

  function fileDescription(exePath) {
    if (!exePath) return null;
    if (descriptionCache.has(exePath)) return descriptionCache.get(exePath);

    let description = null;
    try {
      const handleOut = [0];
      const size = GetFileVersionInfoSizeW(exePath, handleOut);
      if (size > 0) {
        const buffer = Buffer.alloc(size);
        if (GetFileVersionInfoW(exePath, 0, size, buffer)) {
          description = pickAppName(parseVersionInfo(buffer), null);
        }
      }
    } catch {
      description = null;
    }

    descriptionCache.set(exePath, description);
    return description;
  }

  const iconCache = new Map(); // exe 路径 -> base64 PNG

  function iconBase64(exePath, max = ICON_MAX) {
    if (!exePath) return null;
    const key = `${exePath}@${max}`;
    if (iconCache.has(key)) return iconCache.get(key);

    let encoded = null;
    const hicon = [0];
    const iconId = [0];
    try {
      const count = PrivateExtractIconsW(exePath, 0, ICON_REQUEST, ICON_REQUEST, hicon, iconId, 1, 0);
      if (count > 0 && hicon[0]) encoded = hiconToPng(hicon[0], max);
    } catch {
      encoded = null;
    } finally {
      if (hicon[0]) {
        try {
          DestroyIcon(hicon[0]);
        } catch {
          // 忽略
        }
      }
    }

    iconCache.set(key, encoded);
    return encoded;
  }

  function hiconToPng(handle, max) {
    const info = { fIcon: 0, xHotspot: 0, yHotspot: 0, hbmMask: 0, hbmColor: 0 };
    if (!GetIconInfo(handle, info)) return null;

    try {
      if (!info.hbmColor) return null; // 单色图标，交给手机端用首字母兜底
      const bitmap = { bmType: 0, bmWidth: 0, bmHeight: 0, bmWidthBytes: 0, bmPlanes: 0, bmBitsPixel: 0, bmBits: 0 };
      if (!GetObjectW(info.hbmColor, koffi.sizeof(T.BITMAP), bitmap)) return null;

      const width = bitmap.bmWidth;
      const height = Math.abs(bitmap.bmHeight);
      if (width <= 0 || height <= 0 || width > 1024 || height > 1024) return null;

      const stride = width * 4;
      const bits = Buffer.alloc(stride * height);
      // biHeight 为负 = 自上而下，省掉一次翻转
      const bmi = {
        bmiHeader: {
          biSize: koffi.sizeof(T.BITMAPINFOHEADER),
          biWidth: width,
          biHeight: -height,
          biPlanes: 1,
          biBitCount: 32,
          biCompression: C.BI_RGB,
          biSizeImage: stride * height,
          biXPelsPerMeter: 0,
          biYPelsPerMeter: 0,
          biClrUsed: 0,
          biClrImportant: 0,
        },
        bmiColors: [0, 0, 0, 0],
      };

      const hdc = CreateCompatibleDC(0);
      if (!hdc) return null;
      let lines = 0;
      try {
        lines = GetDIBits(hdc, info.hbmColor, 0, height, bits, bmi, C.DIB_RGB_COLORS);
      } finally {
        DeleteDC(hdc);
      }
      if (!lines) return null;

      return image.dibToPngBase64(bits, width, height, max);
    } finally {
      if (info.hbmColor) DeleteObject(info.hbmColor);
      if (info.hbmMask) DeleteObject(info.hbmMask);
    }
  }

  // MARK: - 窗口枚举

  /**
   * 按 Z 序（前台在前）枚举顶层窗口。
   * 用 GetTopWindow + GetWindow(GW_HWNDNEXT) 遍历，等价于 EnumWindows，
   * 但不需要注册回调，FFI 面更小、更不容易出错。
   */
  function enumerateWindows() {
    const records = [];
    let hwnd = GetTopWindow(0);
    let guard = 0;

    while (hwnd && guard < 4096) {
      guard += 1;
      try {
        const cls = className(hwnd);
        const pid = windowPid(hwnd);
        if (pid) {
          const visible = Boolean(IsWindowVisible(hwnd));
          records.push({
            hwnd,
            pid,
            appPid: resolveAppPid(hwnd, pid, cls),
            className: cls,
            title: visible ? windowText(hwnd) : '',
            visible,
            cloaked: visible ? isCloaked(hwnd) : false,
            owner: GetWindow(hwnd, C.GW.OWNER) || 0,
            exStyle: Number(GetWindowLongPtrW(hwnd, C.GWL_EXSTYLE)) || 0,
          });
        }
      } catch {
        // 单个窗口取信息失败（进程正在退出之类）不影响其它窗口
      }
      hwnd = GetWindow(hwnd, C.GW.HWNDNEXT);
    }

    return records;
  }

  const api = {
    inputSize: () => inputSize,

    // 输入注入
    sendInput: (inputs) => SendInput(inputs.length, inputs, inputSize),
    virtualKeyToScan: (vk) => MapVirtualKeyW(vk, 0),
    cursorPosition: () => {
      const point = { x: 0, y: 0 };
      return GetCursorPos(point) ? point : null;
    },
    virtualScreen: () => ({
      x: GetSystemMetrics(C.SM.XVIRTUALSCREEN),
      y: GetSystemMetrics(C.SM.YVIRTUALSCREEN),
      width: GetSystemMetrics(C.SM.CXVIRTUALSCREEN),
      height: GetSystemMetrics(C.SM.CYVIRTUALSCREEN),
    }),

    // 窗口
    enumerateWindows,
    windowText,
    className,
    windowPid,
    windowThreadId,
    windowRect: (hwnd) => {
      const rect = { left: 0, top: 0, right: 0, bottom: 0 };
      return GetWindowRect(hwnd, rect) ? rect : null;
    },
    foregroundWindow: () => GetForegroundWindow() || 0,
    isWindow: (hwnd) => Boolean(IsWindow(hwnd)),
    isIconic: (hwnd) => Boolean(IsIconic(hwnd)),
    showWindow: (hwnd, cmd) => Boolean(ShowWindow(hwnd, cmd)),
    bringWindowToTop: (hwnd) => Boolean(BringWindowToTop(hwnd)),
    setForegroundWindow: (hwnd) => Boolean(SetForegroundWindow(hwnd)),
    setActiveWindow: (hwnd) => SetActiveWindow(hwnd),
    attachThreadInput: (attach, attachTo, on) => Boolean(AttachThreadInput(attach, attachTo, on ? 1 : 0)),
    currentThreadId: () => GetCurrentThreadId(),
    tapAlt: () => {
      keybd_event(C.VK_MENU, 0, 0, 0);
      keybd_event(C.VK_MENU, 0, C.KEYEVENTF.KEYUP, 0);
    },
    appPidForWindow: (hwnd) => resolveAppPid(hwnd, windowPid(hwnd), className(hwnd)),

    // 进程与图标
    processImagePath,
    fileDescription,
    iconBase64,
  };

  cached = api;
  return api;
}

module.exports = { load, types, declareTypes, DECLS, DLLS, ICON_MAX, ICON_REQUEST };
