'use strict';

// 打包后自检：产物里该有的文件是否都在、是否 0 字节。
//
// 起因：有 Windows 机器启动即退出，报 "Invalid file descriptor to ICU data
// received."。打包机是 macOS，没法直接跑 exe，所以至少要在打包结束时把
// Electron 运行时文件（icudtl.dat / *.pak / *.bin / *.dll）和 koffi 原生模块
// 逐个验一遍，并生成可让用户核对的 SHA-256 清单。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { checkRuntime, checkApp, RUNTIME_FILES, APP_FILES } = require('../win/preflight');

const DIST = path.resolve(process.argv[2] || path.join(__dirname, '..', 'dist', 'setup'));
const UNPACKED = path.join(DIST, 'win-unpacked');
const problems = [];
const warnings = [];

function sha256(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function fail(message) {
  problems.push(message);
}

function warn(message) {
  warnings.push(message);
}

function main() {
  if (!fs.existsSync(UNPACKED)) {
    console.error(`✗ 找不到 ${UNPACKED}，先跑 npm run build:win`);
    process.exit(1);
  }

  // 1. Electron 运行时 + 应用文件
  const runtime = checkRuntime(UNPACKED);
  for (const item of runtime.problems) {
    fail(`运行时 ${item.file}：${item.reason}${item.size ? `（${item.size} 字节）` : ''}`);
  }

  const appDir = path.join(UNPACKED, 'resources', 'app');
  const app = checkApp(appDir);
  for (const item of app.problems) fail(`应用文件 ${item.file}：${item.reason}`);

  // 2. 主程序 exe
  const exe = path.join(UNPACKED, 'PhoneTouch.exe');
  if (!fs.existsSync(exe)) fail('缺少 PhoneTouch.exe');
  const pkg = path.join(appDir, 'package.json');
  if (fs.existsSync(pkg)) {
    const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'));
    if (parsed.main !== 'win/main.js') fail(`package.json main 指向 ${parsed.main}，应为 win/main.js`);
  }

  // 3. 不要把这些东西打进产物
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^\.DS_Store$/i.test(entry.name)) fail(`产物里混进了 .DS_Store：${path.relative(DIST, full)}`);
      else if (/\.log$/i.test(entry.name)) fail(`产物里混进了日志文件：${path.relative(DIST, full)}`);
    }
  };
  walk(appDir);
  if (fs.existsSync(path.join(appDir, 'data'))) fail('产物里混进了运行期 data/ 目录（不该带配对记录）');

  // 4. zip 内必须包含 ICU 等关键文件（防止打包/压缩阶段丢文件）
  const zipName = fs.readdirSync(DIST).find((name) => name.endsWith('.zip'));
  if (!zipName) {
    warn('没找到免安装 zip，跳过压缩包内容检查');
  } else {
    try {
      const listing = execFileSync('unzip', ['-Z1', path.join(DIST, zipName)], { encoding: 'utf8' });
      const entries = new Set(listing.split('\n').map((line) => line.trim()));
      for (const entry of ['icudtl.dat', 'resources.pak', 'PhoneTouch.exe', 'locales/zh-CN.pak']) {
        if (!entries.has(entry)) fail(`${zipName} 里缺少 ${entry}`);
      }
      if (listing.includes('.DS_Store')) fail(`${zipName} 里混进了 .DS_Store`);
    } catch (err) {
      warn(`无法读取 ${zipName}（${err.message}），跳过压缩包检查`);
    }
  }

  // 5. 生成可核对的清单
  const manifest = {
    electron: require(path.join(__dirname, '..', 'node_modules', 'electron', 'package.json')).version,
    generatedAt: new Date().toISOString(),
    files: [],
  };
  for (const entry of RUNTIME_FILES.map((item) => item.file)) {
    const file = path.join(UNPACKED, entry);
    if (!fs.existsSync(file)) continue;
    manifest.files.push({ file: entry, size: fs.statSync(file).size, sha256: sha256(file) });
  }
  for (const entry of APP_FILES) {
    const file = path.join(appDir, entry);
    if (!fs.existsSync(file)) continue;
    manifest.files.push({ file: path.join('resources', 'app', entry), size: fs.statSync(file).size, sha256: sha256(file) });
  }
  fs.writeFileSync(path.join(DIST, 'runtime-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const lines = [];
  for (const name of fs.readdirSync(DIST)) {
    const full = path.join(DIST, name);
    if (!/\.(exe|zip)$/i.test(name)) continue;
    const size = fs.statSync(full).size;
    lines.push(`${sha256(full)}  ${name}  (${(size / 1024 / 1024).toFixed(1)} MB)`);
  }
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);

  // 6. 结果
  for (const message of warnings) console.warn(`! ${message}`);
  if (problems.length) {
    for (const message of problems) console.error(`✗ ${message}`);
    process.exit(1);
  }

  const icu = manifest.files.find((item) => item.file === 'icudtl.dat');
  console.log('✓ 产物自检通过');
  console.log(`  icudtl.dat  ${icu ? `${icu.size} 字节  sha256 ${icu.sha256.slice(0, 16)}…` : '缺失'}`);
  for (const line of lines) console.log(`  ${line}`);
  console.log(`  清单：${path.relative(process.cwd(), path.join(DIST, 'runtime-manifest.json'))}`);
}

main();
