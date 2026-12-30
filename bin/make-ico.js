'use strict';

// 从 public/icon-512.png 生成 Windows 用的 .ico（多尺寸）。
//
// 为什么不在构建机上装 ImageMagick / wine：macOS 自带 sips 就能缩放，
// ICO 容器按规范自己拼（png-to-ico 负责把 PNG 转成 32bpp BMP 条目，
// 这样 NSIS 的图标解析器才认）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pngToIco = require('png-to-ico');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'public', 'icon-512.png');
const OUTPUT = path.join(ROOT, 'build', 'icon.ico');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

async function main() {
  if (!fs.existsSync(SOURCE)) throw new Error(`找不到源图标：${SOURCE}`);
  if (process.platform !== 'darwin') throw new Error('这个脚本用 macOS 的 sips 缩放图片，需要在 macOS 上运行');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'touchpad-ico-'));
  try {
    const pngPaths = SIZES.map((size) => {
      const target = path.join(tmp, `icon-${size}.png`);
      execFileSync('sips', ['-z', String(size), String(size), SOURCE, '--out', target], { stdio: 'ignore' });
      return target;
    });

    const ico = await pngToIco(pngPaths);
    fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
    fs.writeFileSync(OUTPUT, ico);
    console.log(`✓ 生成 ${path.relative(ROOT, OUTPUT)}（${SIZES.join('/')}px，${(ico.length / 1024).toFixed(1)} KB）`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`✗ 生成 ico 失败：${err.message}`);
  process.exit(1);
});
