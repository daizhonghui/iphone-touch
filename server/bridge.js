'use strict';

// 原生能力桥接的入口：按平台挑实现，上层（server/index.js）只依赖这套接口：
//   ensureBuilt() / start() / request(cmd, args, timeout) / fire(cmd, args) / stop()
const { MacBridge } = require('./mac');

function createBridge(log) {
  if (process.platform === 'win32') {
    // 惰性 require：macOS 上没有 koffi 也能正常跑
    const { WindowsBridge } = require('./windows');
    return new WindowsBridge(log);
  }
  return new MacBridge(log);
}

module.exports = { createBridge };
