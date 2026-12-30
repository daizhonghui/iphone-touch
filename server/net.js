'use strict';

const os = require('os');
const { execFileSync } = require('child_process');

/**
 * 选一个手机能访问到的局域网 IPv4。
 *
 * macOS：优先「默认路由所在的网卡」——手机只有在同一张网络里才连得上，
 * 而多网卡（Wi-Fi + USB 网卡）时优先 en0 可能选到不出口的那张。
 * 其次 Wi-Fi(en0)，再次任意非回环网卡；过滤 169.254 自分配地址。
 *
 * Windows：先用 `route print -4` 解析默认路由的本地接口地址（最准），
 * 再退回接口名启发式（排除 Hyper-V / VMware / VPN 之类的虚拟网卡）。
 */

// 虚拟网卡 / VPN：装了 Docker、WSL、VMware、Tailscale 的机器上很容易被误选
const VIRTUAL_HINTS = /(vEthernet|Hyper-V|Virtual|VMware|VirtualBox|Loopback|Bluetooth|TAP-|TUN|Docker|WSL|Npcap|ZeroTier|Tailscale|WireGuard|OpenVPN|AnyConnect|VPN)/i;
const WIFI_HINTS = /(Wi-?Fi|WLAN|Wireless|无线)/i;
const ETHERNET_HINTS = /(Ethernet|以太网)/i;

function isPrivateIPv4(address) {
  return /^10\./.test(address)
    || /^192\.168\./.test(address)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

/** 这些地址手机连不上（回环 / 自分配 / 不是 IPv4） */
function isUsableIPv4(info) {
  if (!info) return false;
  if (info.family !== 'IPv4' && info.family !== 4) return false;
  if (info.internal) return false;
  if (info.address.startsWith('169.254.')) return false;
  return true;
}

function lanCandidates() {
  const candidates = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const info of addresses || []) {
      if (!isUsableIPv4(info)) continue;
      candidates.push({ name, address: info.address });
    }
  }
  return candidates;
}

/**
 * 纯函数版的挑选逻辑（可单测）：给定候选网卡，挑一个最可能被手机访问到的。
 * @param {Array<{name:string,address:string}>} candidates
 * @param {{preferred?:string|null}} [options] preferred = 默认路由的本地地址
 */
function pickLanAddress(candidates, options = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const preferred = options.preferred;
  if (preferred && candidates.some((item) => item.address === preferred)) return preferred;

  const scored = candidates.map((item) => ({ ...item, score: scoreInterface(item) }));
  scored.sort((a, b) => a.score - b.score || a.address.localeCompare(b.address));
  return scored[0] ? scored[0].address : null;
}

function scoreInterface(item) {
  let score = 0;
  if (VIRTUAL_HINTS.test(item.name)) score += 100;
  if (!isPrivateIPv4(item.address)) score += 50;
  if (WIFI_HINTS.test(item.name)) score += 0;
  else if (ETHERNET_HINTS.test(item.name)) score += 5;
  else score += 10;
  return score;
}

/** macOS：默认路由所在网卡的接口名 */
function darwinDefaultRouteInterface() {
  try {
    const output = execFileSync('route', ['-n', 'get', 'default'], { encoding: 'utf8' });
    const matched = output.match(/interface:\s*(\S+)/);
    return matched ? matched[1] : null;
  } catch {
    return null;
  }
}

let windowsRouteCache = { value: null, at: 0 };

/**
 * 解析 `route print -4` 的输出，取默认路由（0.0.0.0/0）里度量值最小的那条的
 * 「Interface」列 —— 就是本机出口网卡的地址。
 * 只匹配 IP 与数字，不受系统语言影响（中文系统表头是中文也照样能解析）。
 */
function parseRoutePrint(output) {
  let value = null;
  let bestMetric = Infinity;
  for (const line of String(output || '').split(/\r?\n/)) {
    const matched = line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)/);
    if (!matched) continue;
    const metric = Number(matched[3]);
    if (metric < bestMetric) {
      bestMetric = metric;
      value = matched[2];
    }
  }
  return value;
}

function windowsDefaultRouteAddress() {
  if (Date.now() - windowsRouteCache.at < 5000) return windowsRouteCache.value;

  let value = null;
  try {
    const output = execFileSync('route', ['print', '-4'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    value = parseRoutePrint(output);
  } catch {
    value = null;
  }

  windowsRouteCache = { value, at: Date.now() };
  return value;
}

function lanAddress() {
  const candidates = lanCandidates();
  if (candidates.length === 0) return null;

  if (process.platform === 'win32') {
    return pickLanAddress(candidates, { preferred: windowsDefaultRouteAddress() });
  }

  const routed = darwinDefaultRouteInterface();
  const byRoute = routed && candidates.find((item) => item.name === routed);
  if (byRoute) return byRoute.address;

  const wifi = candidates.find((item) => item.name === 'en0');
  return (wifi || candidates[0]).address;
}

let cachedName = null;

/** 电脑名：macOS 优先用系统设置里显示的 ComputerName（os.hostname() 常返回 bogon 之类） */
function hostName() {
  if (cachedName) return cachedName;

  if (process.platform === 'win32') {
    // Windows 上 COMPUTERNAME 就是「此电脑」里显示的名字
    cachedName = process.env.COMPUTERNAME || os.hostname() || 'Windows';
    return cachedName;
  }

  try {
    const name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim();
    if (name) {
      cachedName = name;
      return name;
    }
  } catch {
    // scutil 不可用时退回 hostname
  }
  cachedName = os.hostname().replace(/\.local$/i, '') || 'Mac';
  return cachedName;
}

module.exports = {
  lanAddress,
  hostName,
  pickLanAddress,
  lanCandidates,
  isPrivateIPv4,
  scoreInterface,
  parseRoutePrint,
};
