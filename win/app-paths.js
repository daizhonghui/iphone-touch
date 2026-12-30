'use strict';

// 运行期目录与日志。
//
// 所有可写文件都必须落在 %APPDATA%\PhoneTouchpad 下，绝不能落在
// process.cwd()：从桌面快捷方式启动时 cwd 就是桌面，Chromium 自己会把
// 相对路径的 debug.log 写到那儿（用户反馈的「桌面出现 debug 文件」）。
const fs = require('node:fs');
const path = require('node:path');

const APP_DIR_NAME = 'PhoneTouchpad';
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

function appRoot(appDataPath) {
  return path.join(appDataPath, APP_DIR_NAME);
}

function logsDir(appDataPath) {
  return path.join(appRoot(appDataPath), 'logs');
}

function logFile(appDataPath, name) {
  return path.join(logsDir(appDataPath), name);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 超过上限就把旧日志改名为 <file>.1（只留一份），Windows 上要先删同名文件 */
function rotateIfLarge(file, maxBytes = DEFAULT_MAX_BYTES) {
  try {
    const stat = fs.statSync(file);
    if (stat.size <= maxBytes) return false;
    const backup = `${file}.1`;
    fs.rmSync(backup, { force: true });
    fs.renameSync(file, backup);
    return true;
  } catch {
    return false; // 文件不存在/被占用：不影响启动
  }
}

/**
 * 简单文件日志。写失败（磁盘满、被杀软锁住）不能影响主流程。
 * @param {string} file 日志文件绝对路径
 */
function createLogger(file, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  ensureDir(path.dirname(file));
  rotateIfLarge(file, maxBytes);

  const write = (level, message) => {
    const text = message === undefined ? '' : String(message);
    const line = `[${new Date().toISOString()}] ${level} ${text}\r\n`;
    try {
      // 同步追加：崩溃/被杀进程时日志不会卡在缓冲区里丢掉
      fs.appendFileSync(file, line, 'utf8');
    } catch {
      // 日志只是诊断手段，写不进去就算了
    }
  };

  return {
    file,
    write,
    info: (message) => write('INFO', message),
    warn: (message) => write('WARN', message),
    error: (message) => write('ERROR', message),
    close: () => {},
  };
}

module.exports = {
  APP_DIR_NAME,
  DEFAULT_MAX_BYTES,
  appRoot,
  logsDir,
  logFile,
  ensureDir,
  rotateIfLarge,
  createLogger,
};
