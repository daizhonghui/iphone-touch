'use strict';

// 启动自检：确认 Electron 运行时与应用文件都在。
//
// 背景：有 Windows 机器启动即退出，Chromium 只留下一行
//   Invalid file descriptor to ICU data received.
// 也就是 icudtl.dat 读不到（被杀软隔离 / 安装不完整 / 路径异常）。
// 这类问题发生在窗口出现之前，唯一能让用户看见原因的办法就是：
// 主进程尽早做一次自检，缺文件就用系统原生弹窗说明原因和日志位置。
const fs = require('node:fs');
const path = require('node:path');

/** Electron 运行时文件（相对安装根目录），minBytes 用来抓 0 字节/被截断的情况 */
const RUNTIME_FILES = [
  { file: 'icudtl.dat', minBytes: 5 * 1024 * 1024, note: 'Chromium 的 ICU 数据' },
  { file: 'resources.pak', minBytes: 1024 * 1024, note: 'Chromium 资源包' },
  { file: 'chrome_100_percent.pak', minBytes: 100 * 1024, note: 'Chromium 资源包' },
  { file: 'chrome_200_percent.pak', minBytes: 100 * 1024, note: 'Chromium 资源包' },
  { file: 'snapshot_blob.bin', minBytes: 100 * 1024, note: 'V8 快照' },
  { file: 'v8_context_snapshot.bin', minBytes: 100 * 1024, note: 'V8 快照' },
  { file: 'ffmpeg.dll', minBytes: 100 * 1024, note: 'Electron 运行时 DLL' },
  { file: 'd3dcompiler_47.dll', minBytes: 100 * 1024, note: 'Electron 运行时 DLL' },
  { file: 'vk_swiftshader.dll', minBytes: 100 * 1024, note: '软件渲染回退' },
  { file: path.join('locales', 'zh-CN.pak'), minBytes: 10 * 1024, note: '中文界面语言包' },
];

/** 应用自身文件（相对 resources/app），少一个都跑不起来 */
const APP_FILES = [
  'package.json',
  'win/main.js',
  'win/preload.js',
  'win/app-paths.js',
  'win/preflight.js',
  'win/host-api.js',
  'win/ui/index.html',
  'win/ui/renderer.js',
  'win/ui/style.css',
  'server/index.js',
  'server/bridge.js',
  'server/windows.js',
  'server/devices.js',
  'server/net.js',
  'server/win32/api.js',
  'server/win32/keys.js',
  'public/index.html',
  'public/app.js',
  'public/style.css',
  path.join('node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'),
];

function inspectFile(root, relative, minBytes) {
  const full = path.join(root, relative);
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    return { file: relative, reason: 'missing', size: 0 };
  }
  if (!stat.isFile()) return { file: relative, reason: 'not-a-file', size: 0 };
  if (stat.size <= 0) return { file: relative, reason: 'empty', size: 0 };
  if (minBytes && stat.size < minBytes) return { file: relative, reason: 'truncated', size: stat.size };
  return { file: relative, reason: null, size: stat.size };
}

function checkRuntime(root) {
  const problems = [];
  for (const entry of RUNTIME_FILES) {
    const result = inspectFile(root, entry.file, entry.minBytes);
    if (result.reason) problems.push({ ...result, note: entry.note });
  }
  return { ok: problems.length === 0, problems };
}

function checkApp(appDir) {
  const problems = [];
  for (const relative of APP_FILES) {
    const result = inspectFile(appDir, relative, 0);
    if (result.reason) problems.push({ ...result, note: '应用文件' });
  }
  return { ok: problems.length === 0, problems };
}

/** 给弹窗用的可读说明：列出缺什么、可能原因、该怎么办 */
function describeProblems(problems, logDir) {
  const lines = problems.slice(0, 8).map((item) => {
    const detail = item.reason === 'truncated'
      ? `文件不完整（只有 ${item.size} 字节）`
      : item.reason === 'empty'
        ? '文件是 0 字节'
        : item.reason === 'not-a-file'
          ? '不是正常文件'
          : '文件不存在';
    return `· ${item.file}：${detail}`;
  });
  if (problems.length > 8) lines.push(`· 还有 ${problems.length - 8} 个文件同样异常`);

  return [
    '安装目录里的运行时文件不完整，应用无法启动。',
    '',
    ...lines,
    '',
    '常见原因：',
    '1. 杀毒软件（360 / 火绒 / Windows Defender）隔离了安装目录里的文件；',
    '2. 安装过程被中断、磁盘空间不足，或被杀软替换成了自己的副本；',
    '3. 安装路径里有特殊字符，或装在了网络盘/移动硬盘上。',
    '',
    '建议：',
    '1. 到杀毒软件的「隔离区 / 保护历史」里恢复被隔离的文件，并把安装目录加入白名单；',
    '2. 卸载后重新运行安装包（默认装在 C:\\Program Files\\PhoneTouch）；',
    '3. 仍然打不开，请把下面这个目录里的日志发给我们：',
    `   ${logDir}`,
  ].join('\r\n');
}

module.exports = { RUNTIME_FILES, APP_FILES, checkRuntime, checkApp, describeProblems };
