'use strict';

// 原生 helper 的 Node 侧桥接：按行 JSON 双向通信。
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'native', 'touchpad-helper');
const SRC = path.join(ROOT, 'native', 'TouchpadHelper.swift');
const BUILD_SCRIPT = path.join(ROOT, 'bin', 'build-helper.sh');

class MacBridge {
  constructor(log = console) {
    this.log = log;
    this.platformLabel = 'macOS';
    // macOS 需要用户手动勾选「辅助功能」权限，缺失时页面要显示授权引导
    this.requiresAccessibility = true;
    this.proc = null;
    this.seq = 0;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.starting = null;
  }

  /** 二进制缺失或源码更新过就重新编译；返回 true 表示可用 */
  ensureBuilt() {
    const needBuild = !fs.existsSync(BIN)
      || (fs.existsSync(SRC) && fs.statSync(SRC).mtimeMs > fs.statSync(BIN).mtimeMs);
    if (!needBuild) return true;

    this.log.info('首次运行（或源码有更新），正在编译原生 helper ...');
    const result = spawnSync('bash', [BUILD_SCRIPT], { stdio: 'inherit' });
    if (result.status !== 0 || !fs.existsSync(BIN)) {
      this.log.error('原生 helper 编译失败。请确认已安装 Xcode Command Line Tools：xcode-select --install');
      return false;
    }
    return true;
  }

  start() {
    if (this.proc) return Promise.resolve();
    if (this.starting) return this.starting;

    if (!this.ensureBuilt()) {
      return Promise.reject(new Error('原生 helper 不可用'));
    }

    this.starting = new Promise((resolve, reject) => {
      const proc = spawn(BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = proc;
      const timer = setTimeout(() => reject(new Error('原生 helper 启动超时')), 10_000);

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => this._onData(chunk));

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + chunk).slice(-2000);
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        this.proc = null;
        this.starting = null;
        reject(err);
      });

      proc.on('exit', (code) => {
        this.proc = null;
        this.starting = null;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`原生 helper 已退出 (code ${code})`));
        }
        this.pending.clear();
      });

      // helper 启动后第一行就是 ready，收到即认为可用
      this._onReady = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    this.starting.catch(() => {});
    return this.starting;
  }

  _onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }

      if (message.event === 'ready') {
        this.trusted = Boolean(message.trusted);
        if (this._onReady) this._onReady();
        continue;
      }

      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok === false) {
        entry.reject(new Error(message.error || '原生 helper 返回失败'));
      } else {
        entry.resolve(message);
      }
    }
  }

  _write(payload) {
    if (!this.proc || !this.proc.stdin.writable) throw new Error('原生 helper 未运行');
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  /** 需要结果时用 request（apps / activate / status ...） */
  async request(cmd, args = {}, timeout = 6000) {
    await this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`原生 helper 响应超时: ${cmd}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._write({ id, cmd, ...args });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** 高频输入（移动/滚动）不关心回包，直接写管道，省掉一次往返 */
  fire(cmd, args = {}) {
    if (!this.proc) {
      this.start().catch(() => {});
      return;
    }
    try {
      this._write({ cmd, ...args });
    } catch {
      // 进程刚退出时丢弃这一帧，下一次输入会自动重启 helper
    }
  }

  stop() {
    if (this.proc) {
      this.proc.kill('SIGTERM');
      this.proc = null;
    }
  }
}

module.exports = { MacBridge };
