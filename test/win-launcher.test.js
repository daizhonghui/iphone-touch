'use strict';

// Windows 外壳「启动即退出 / 桌面出现 debug.log」这两类问题的回归测试。
//
// 真机不在线，能验证的是：
//   - 运行期目录与日志轮转（%APPDATA%\PhoneTouchpad\logs）
//   - 启动自检能识别缺失/0 字节/被截断的运行时文件
//   - 主进程/安装脚本里那些关键动作确实写了（chdir、--log-file、弹窗、快捷方式工作目录）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appPaths = require('../win/app-paths');
const { RUNTIME_FILES, APP_FILES, checkRuntime, checkApp, describeProblems } = require('../win/preflight');

const ROOT = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `touchpad-${label}-`));
}

function touch(file, size = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  if (size > 0) fs.truncateSync(file, size); // 稀疏文件，不占真实磁盘
}

// MARK: - 目录与日志

test('运行期目录固定在 %APPDATA%\\PhoneTouchpad 及其 logs 子目录', () => {
  const appData = path.join(path.sep, 'Users', 'x', 'AppData', 'Roaming');
  assert.equal(appPaths.appRoot(appData), path.join(appData, 'PhoneTouchpad'));
  assert.equal(appPaths.logsDir(appData), path.join(appData, 'PhoneTouchpad', 'logs'));
  assert.equal(appPaths.logFile(appData, 'main.log'), path.join(appData, 'PhoneTouchpad', 'logs', 'main.log'));
});

test('日志超过上限会轮转成 .1，且只保留一份', () => {
  const dir = tmpDir('log');
  const file = path.join(dir, 'main.log');
  fs.writeFileSync(file, 'x'.repeat(2048));

  assert.equal(appPaths.rotateIfLarge(file, 1024), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.statSync(`${file}.1`).size, 2048);

  // 再次轮转应覆盖旧的 .1，而不是报错
  fs.writeFileSync(file, 'y'.repeat(4096));
  assert.equal(appPaths.rotateIfLarge(file, 1024), true);
  assert.equal(fs.statSync(`${file}.1`).size, 4096);

  // 文件不存在时返回 false，不抛
  assert.equal(appPaths.rotateIfLarge(path.join(dir, 'nope.log'), 10), false);
});

test('logger 写盘带时间戳和级别，目录不存在会自动建', () => {
  const dir = tmpDir('logger');
  const file = path.join(dir, 'nested', 'main.log');
  const logger = appPaths.createLogger(file);

  logger.info('启动');
  logger.error('端口被占用');
  logger.close();

  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /INFO 启动/);
  assert.match(text, /ERROR 端口被占用/);
  assert.match(text, /\d{4}-\d{2}-\d{2}T/);
});

// MARK: - 启动自检

test('自检：目录为空时把所有运行时文件都报出来', () => {
  const dir = tmpDir('preflight-missing');
  const { ok, problems } = checkRuntime(dir);
  assert.equal(ok, false);
  assert.equal(problems.length, RUNTIME_FILES.length);
  assert.ok(problems.every((item) => item.reason === 'missing'));
});

test('自检：文件齐全且大小正常时通过', () => {
  const dir = tmpDir('preflight-ok');
  for (const entry of RUNTIME_FILES) touch(path.join(dir, entry.file), entry.minBytes + 1);
  const { ok, problems } = checkRuntime(dir);
  assert.deepEqual(problems, []);
  assert.equal(ok, true);
});

test('自检：0 字节和被截断的 icudtl.dat 都能识别（正是 ICU 报错的形态）', () => {
  const dir = tmpDir('preflight-bad');
  for (const entry of RUNTIME_FILES) touch(path.join(dir, entry.file), entry.minBytes + 1);
  fs.writeFileSync(path.join(dir, 'icudtl.dat'), ''); // 0 字节

  let result = checkRuntime(dir);
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems.map((item) => item.file), ['icudtl.dat']);
  assert.equal(result.problems[0].reason, 'empty');

  fs.truncateSync(path.join(dir, 'icudtl.dat'), 1024); // 被截断
  result = checkRuntime(dir);
  assert.equal(result.problems[0].reason, 'truncated');
});

test('自检：应用文件缺失（含 koffi 原生模块）也会被拦下', () => {
  const dir = tmpDir('preflight-app');
  const { ok, problems } = checkApp(dir);
  assert.equal(ok, false);
  assert.ok(problems.some((item) => item.file.includes('koffi.node')));
  assert.equal(problems.length, APP_FILES.length);
});

test('自检说明里包含文件名、常见原因和日志目录', () => {
  const text = describeProblems(
    [{ file: 'icudtl.dat', reason: 'missing', size: 0 }],
    'C:\\Users\\me\\AppData\\Roaming\\PhoneTouchpad\\logs',
  );
  assert.match(text, /icudtl.dat/);
  assert.match(text, /杀毒软件/);
  assert.match(text, /logs/);
});

// MARK: - 主进程接线（静态检查）

test('主进程把 cwd、userData、crashDumps、logs 全部钉到 %APPDATA%\\PhoneTouchpad', () => {
  const main = read('win/main.js');
  assert.match(main, /process\.chdir\(APP_ROOT\)/);
  assert.match(main, /app\.setPath\('userData', APP_ROOT\)/);
  assert.match(main, /app\.setPath\('crashDumps'/);
  assert.match(main, /app\.setAppLogsPath\(LOGS_DIR\)/);
  assert.doesNotMatch(main, /app\.getPath\('userData'\)/, '不应再依赖默认 userData 目录');
  assert.match(main, /log-file/);
  assert.match(main, /server\.log/);
});

test('内置服务的 cwd 是 APP_ROOT，而不是继承来的桌面目录', () => {
  const main = read('win/main.js');
  assert.match(main, /cwd: APP_ROOT/);
  assert.doesNotMatch(main, /cwd: ROOT/);
});

test('启动失败不再静默：弹窗 + 崩溃日志 + 单实例提示', () => {
  const main = read('win/main.js');
  assert.match(main, /dialog\.showErrorBox/);
  assert.match(main, /process\.on\('uncaughtException'/);
  assert.match(main, /process\.on\('unhandledRejection'/);
  assert.match(main, /render-process-gone/);
  assert.match(main, /did-fail-load/);
  assert.match(main, /ready-to-show 超时/);
  assert.match(main, /已在运行/);
  assert.match(main, /runPreflight\(\)/);
});

test('服务崩溃时把真实原因（端口占用/koffi 失败）带进界面和日志', () => {
  const main = read('win/main.js');
  assert.match(main, /lastServerError/);
  assert.match(read('server/index.js'), /未捕获异常/);
  assert.match(read('server/index.js'), /EADDRINUSE/);
});

test('安装脚本重建快捷方式，并在 CreateShortCut 前 SetOutPath 到安装目录', () => {
  const nsh = read('build/installer.nsh');
  const install = nsh.slice(nsh.indexOf('!macro customInstall'), nsh.indexOf('!macro customUnInstall'));

  // NSIS 的快捷方式「起始位置」取自执行时的 $OUTDIR，所以必须紧邻 SetOutPath
  const desktop = install.indexOf('CreateShortCut "$newDesktopLink"');
  const start = install.indexOf('CreateShortCut "$newStartMenuLink"');
  assert.ok(desktop > 0 && start > 0, '应该重建桌面和开始菜单快捷方式');
  assert.match(install.slice(0, desktop), /SetOutPath "\$INSTDIR"/);
  assert.match(install.slice(0, start), /SetOutPath "\$INSTDIR"/);
  // 参数个数必须是 8 个（多传一个会被 NSIS 当成热键并报错）
  assert.match(install, /CreateShortCut "\$newDesktopLink" "\$appExe" "" "\$appExe" 0 "" "" "\$\{APP_DESCRIPTION\}"/);
});

test('打包流程里有产物自检，且脚本真的会跑它', () => {
  const script = read('bin/build-win.sh');
  assert.match(script, /verify-win-dist\.js/);
  const verify = read('bin/verify-win-dist.js');
  assert.match(verify, /icudtl\.dat/);
  assert.match(verify, /runtime-manifest\.json/);
  assert.match(verify, /SHA256SUMS\.txt/);
});
