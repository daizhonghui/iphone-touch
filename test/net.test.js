'use strict';

// 局域网地址挑选（纯函数）—— Windows 的默认路由与虚拟网卡启发式
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickLanAddress, isPrivateIPv4, scoreInterface, parseRoutePrint } = require('../server/net');

test('默认路由给出的地址优先', () => {
  const candidates = [
    { name: 'vEthernet (WSL)', address: '172.29.0.1' },
    { name: 'Wi-Fi', address: '192.168.1.20' },
  ];
  assert.equal(pickLanAddress(candidates, { preferred: '192.168.1.20' }), '192.168.1.20');
});

test('默认路由地址不在候选里时退回启发式', () => {
  const candidates = [{ name: 'Wi-Fi', address: '192.168.1.20' }];
  assert.equal(pickLanAddress(candidates, { preferred: '10.0.0.2' }), '192.168.1.20');
});

test('虚拟网卡让位于真实 Wi-Fi', () => {
  const candidates = [
    { name: 'vEthernet (Default Switch)', address: '172.28.16.1' },
    { name: 'VMware Network Adapter VMnet8', address: '192.168.79.1' },
    { name: 'WLAN', address: '192.168.1.44' },
  ];
  assert.equal(pickLanAddress(candidates), '192.168.1.44');
});

test('有线和无线都在时优先 Wi-Fi（笔记本常见同时插网线）', () => {
  const candidates = [
    { name: 'Ethernet', address: '10.1.1.5' },
    { name: 'Wi-Fi', address: '192.168.1.8' },
  ];
  assert.equal(pickLanAddress(candidates), '192.168.1.8');
});

test('只剩虚拟网卡时也能给出一个地址（比返回 null 强）', () => {
  const candidates = [{ name: 'vEthernet (WSL)', address: '172.29.0.1' }];
  assert.equal(pickLanAddress(candidates), '172.29.0.1');
});

test('公网地址排在私网地址之后', () => {
  const candidates = [
    { name: 'Ethernet 2', address: '203.0.113.9' },
    { name: 'Ethernet', address: '192.168.0.5' },
  ];
  assert.equal(pickLanAddress(candidates), '192.168.0.5');
});

test('没有网卡时返回 null', () => {
  assert.equal(pickLanAddress([]), null);
  assert.equal(pickLanAddress(null), null);
});

test('私网地址判定', () => {
  assert.equal(isPrivateIPv4('10.1.2.3'), true);
  assert.equal(isPrivateIPv4('172.16.0.1'), true);
  assert.equal(isPrivateIPv4('172.31.255.254'), true);
  assert.equal(isPrivateIPv4('172.32.0.1'), false);
  assert.equal(isPrivateIPv4('192.168.1.1'), true);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
});

test('虚拟网卡打分更高（排序时靠后）', () => {
  assert.ok(scoreInterface({ name: 'vEthernet (WSL)', address: '172.29.0.1' })
    > scoreInterface({ name: 'Wi-Fi', address: '192.168.1.2' }));
});

// Windows：`route print -4` 的输出解析（真实格式，含中文表头与多块网卡信息）
const ROUTE_PRINT_ZH = `
===========================================================================
接口列表
 12...00 15 5d 8f 11 22 ......Hyper-V Virtual Ethernet Adapter
  4...3c 52 82 aa bb cc ......Intel(R) Wi-Fi 6 AX201 160MHz
===========================================================================
IPv4 路由表
===========================================================================
活动路由:
网络目标        网络掩码          网关       接口   跃点数
          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.20     35
        127.0.0.0        255.0.0.0            在链路上         127.0.0.1    331
    192.168.1.0    255.255.255.0            在链路上      192.168.1.20    291
===========================================================================
永久路由:
  无
`;

test('Windows 默认路由：取跃点数最小的默认路由的接口地址', () => {
  assert.equal(parseRoutePrint(ROUTE_PRINT_ZH), '192.168.1.20');
});

test('Windows 默认路由：多条默认路由时选跃点数最小的（VPN 抢路由的真实场景）', () => {
  const output = [
    '          0.0.0.0          0.0.0.0         10.8.0.1        10.8.0.6     25',
    '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.20     35',
  ].join('\r\n');
  assert.equal(parseRoutePrint(output), '10.8.0.6');
});

test('Windows 默认路由：没有默认路由时返回 null（交给网卡启发式兜底）', () => {
  assert.equal(parseRoutePrint('        127.0.0.0        255.0.0.0            在链路上         127.0.0.1    331'), null);
  assert.equal(parseRoutePrint(''), null);
  assert.equal(parseRoutePrint(null), null);
});
